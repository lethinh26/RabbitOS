import {createCipheriv,createDecipheriv,createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {AppError,type Actor,type Permission} from '@rabbit/contracts';
import {acquireDataFence,type Database} from '@rabbit/database';
import {PgIdempotencyStore,idempotencyBinding,sanitizeEvidence,issueEvidenceLink,authorizeEvidenceDownload} from '@rabbit/security';
import type {EvidenceRef} from '@rabbit/community';

type Authorize=(actor:Actor,permission:Permission)=>Promise<void>;
type Verify=(actor:Actor,targetId:string,refs:EvidenceRef[])=>Promise<void>;
type Report={id:string;case_id:string;reporter_user_id:string;accused_user_id:string;status:string;version:number;case_version:number};
type Metadata={id:string;report_id:string;mime:string;width:number;height:number;byte_count:number;sha256:string;created_at:Date};
type Asset=Metadata&{key_version:number;nonce:Buffer;tag:Buffer;ciphertext:Buffer};
const dto=(r:Metadata)=>({id:r.id,mime:r.mime,width:r.width,height:r.height,byteCount:r.byte_count,sha256:r.sha256,createdAt:r.created_at.toISOString()});
const aad=(guildId:string,reportId:string,id:string,mime:string,width:number,height:number,sha256:string,version:number)=>Buffer.from(JSON.stringify(['rabbit-evidence-v1',guildId,reportId,id,mime,width,height,sha256,version]));
export interface EvidenceKey {key:Buffer;version:number}
export class EvidenceAssets {
  private readonly receipts:PgIdempotencyStore;
  private readonly signingKey?:Buffer;
  constructor(private readonly db:Database,private readonly authorize:Authorize,private readonly verify:Verify|undefined,private readonly config?:EvidenceKey){
    this.receipts=new PgIdempotencyStore(db);
    if(config){
      if(config.key.length!==32||!Number.isSafeInteger(config.version)||config.version<1)throw new Error('Invalid evidence key');
      this.signingKey=createHmac('sha256',config.key).update('rabbit-evidence-link-key-v1').digest();
    }
  }
  private key(){if(!this.config||!this.signingKey)throw new AppError('UNAVAILABLE','Evidence storage not configured');return {key:this.config.key,version:this.config.version,signingKey:this.signingKey};}
  private async report(a:Actor,reportId:string,upload=false):Promise<Report>{
    await this.authorize(a,'reports.create');
    const r=(await this.db.query<Report>("SELECT r.id,r.case_id,r.reporter_user_id,r.accused_user_id,r.status,r.version,c.version AS case_version FROM reports r JOIN moderation_cases c ON c.guild_id=r.guild_id AND c.id=r.case_id WHERE r.guild_id=$1 AND r.id=$2 AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=r.guild_id AND (d.scope_kind='guild' OR d.user_id=ANY(ARRAY[r.reporter_user_id,r.accused_user_id,$3])))",[a.guildId,reportId,a.id])).rows[0];
    if(!r)throw new AppError('NOT_FOUND','Report unavailable');
    if(r.reporter_user_id!==a.id){
      if(upload)throw new AppError('NOT_FOUND','Report unavailable');
      await this.authorize(a,'reports.read');await this.authorize(a,'evidence.read');
    }
    const refs=(await this.db.query<{channel_id:string;message_id:string;revision:string}>("SELECT channel_id,message_id,revision FROM report_evidence WHERE guild_id=$1 AND report_id=$2 AND evidence_type='message' AND (expires_at IS NULL OR expires_at>now()) ORDER BY created_at,id LIMIT 3",[a.guildId,reportId])).rows.map(r=>({channelId:r.channel_id,messageId:r.message_id,revision:Number(r.revision)}));
    // Never grant attachment access from guild membership alone; verify the report's
    // original message ACL/current revision. If the source is unavailable, fail closed.
    if(!this.verify||!refs.length)throw new AppError('FORBIDDEN','Current evidence access unavailable');
    await this.verify(a,r.accused_user_id,refs);
    return r;
  }
  async upload(a:Actor,reportId:string,input:{expectedVersion:number;idempotencyKey:string;bytes:Buffer;mime:string}){
    const k=this.key();const r=await this.report(a,reportId,true);
    const image=await sanitizeEvidence(input.bytes,input.mime);
    const binding=idempotencyBinding({guildId:a.guildId,actorId:a.id,actionType:'evidence.upload',key:input.idempotencyKey,payload:{reportId,expectedVersion:input.expectedVersion,sha256:image.sha256,mime:image.mime}});
    return this.receipts.execute(binding,async client=>{
      await acquireDataFence(client,a.guildId,[a.id,r.accused_user_id]);
      const settings=(await client.query<{settings:{features:{reports:boolean};privacy:{noticeVersion:string|null;evidenceAfterResolutionDays:number}}}>('SELECT settings FROM guild_settings WHERE guild_id=$1 FOR SHARE',[a.guildId])).rows[0]?.settings;
      if(!settings?.features.reports||!settings.privacy.noticeVersion)throw new AppError('FORBIDDEN','Evidence collection not enabled');
      const current=(await client.query<Report>('SELECT id,case_id,reporter_user_id,accused_user_id,status,version FROM reports WHERE guild_id=$1 AND id=$2 FOR UPDATE',[a.guildId,reportId])).rows[0];
      if(!current||current.reporter_user_id!==a.id||current.version!==input.expectedVersion||!['pending','in_review','needs_info'].includes(current.status))throw new AppError('CONFLICT','Report changed or closed');
      const lockedCase=(await client.query<{version:number}>('SELECT version FROM moderation_cases WHERE guild_id=$1 AND id=$2 FOR UPDATE',[a.guildId,current.case_id])).rows[0];
      if(!lockedCase||lockedCase.version!==r.case_version)throw new AppError('CONFLICT','Case evidence changed');
      const n=Number((await client.query<{n:string}>('SELECT count(*) n FROM evidence_assets WHERE guild_id=$1 AND report_id=$2',[a.guildId,reportId])).rows[0]?.n??0);
      if(n>=3)throw new AppError('CONFLICT','Attachment limit reached');
      const id=randomUUID(),evidenceId=randomUUID(),nonce=randomBytes(12);
      const cipher=createCipheriv('aes-256-gcm',k.key,nonce);
      cipher.setAAD(aad(a.guildId,reportId,id,image.mime,image.width,image.height,image.sha256,k.version));
      const ciphertext=Buffer.concat([cipher.update(image.bytes),cipher.final()]);
      const expiresAt=new Date(Date.now()+settings.privacy.evidenceAfterResolutionDays*86400000);
      await client.query("INSERT INTO report_evidence(guild_id,id,report_id,case_id,evidence_type,storage_ref,checksum,expires_at) VALUES($1,$2,$3,$4,'attachment',$5,$6,$7)",[a.guildId,evidenceId,reportId,current.case_id,id,image.sha256,expiresAt]);
      const row=(await client.query<Metadata>('INSERT INTO evidence_assets(guild_id,id,report_id,evidence_id,uploaded_by,mime,width,height,byte_count,sha256,key_version,nonce,tag,ciphertext) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id,report_id,mime,width,height,byte_count,sha256,created_at',[a.guildId,id,reportId,evidenceId,a.id,image.mime,image.width,image.height,image.bytes.length,image.sha256,k.version,nonce,cipher.getAuthTag(),ciphertext])).rows[0]!;
      await client.query('UPDATE moderation_cases SET version=version+1 WHERE guild_id=$1 AND id=$2',[a.guildId,current.case_id]);
      const version=(await client.query<{version:number}>('UPDATE reports SET version=version+1,updated_at=now() WHERE guild_id=$1 AND id=$2 RETURNING version',[a.guildId,reportId])).rows[0]!.version;
      await client.query("INSERT INTO audit_logs(guild_id,actor_kind,actor_id,action,resource_type,resource_id,request_id,before_after,outcome) VALUES($1,$2,$3,'evidence.upload','report',$4,$5,$6,'success')",[a.guildId,a.kind,a.id,reportId,input.idempotencyKey,{assetId:id,byteCount:image.bytes.length}]);
      await client.query("INSERT INTO outbox_events(guild_id,type,entity_id,actor,correlation_id,payload) VALUES($1,'report.created',$2,$3,$4,$5)",[a.guildId,reportId,{kind:a.kind,id:a.id},randomUUID(),{reportId,caseId:current.case_id,version}]);
      return {...dto(row),reportVersion:version};
    });
  }
  async list(a:Actor,reportId:string){
    await this.report(a,reportId);
    const rows=(await this.db.query<Metadata>('SELECT a.id,a.report_id,a.mime,a.width,a.height,a.byte_count,a.sha256,a.created_at FROM evidence_assets a JOIN report_evidence e ON e.guild_id=a.guild_id AND e.id=a.evidence_id WHERE a.guild_id=$1 AND a.report_id=$2 AND (e.expires_at IS NULL OR e.expires_at>now()) ORDER BY a.created_at,a.id LIMIT 3',[a.guildId,reportId])).rows;
    return rows.map(dto);
  }
  private async available(a:Actor,reportId:string,id:string){
    await this.report(a,reportId);
    return !!(await this.db.query('SELECT 1 FROM evidence_assets a JOIN report_evidence e ON e.guild_id=a.guild_id AND e.id=a.evidence_id WHERE a.guild_id=$1 AND a.report_id=$2 AND a.id=$3 AND (e.expires_at IS NULL OR e.expires_at>now())',[a.guildId,reportId,id])).rowCount;
  }
  async link(a:Actor,reportId:string,id:string){
    const k=this.key();
    const token=await issueEvidenceLink({guildId:a.guildId,actorId:a.id,assetId:id,secret:k.signingKey,now:new Date(),authorize:()=>this.available(a,reportId,id)});
    return {token,expiresIn:60};
  }
  async download(a:Actor,reportId:string,id:string,token:string){
    const k=this.key();
    await authorizeEvidenceDownload({token,guildId:a.guildId,actorId:a.id,assetId:id,secret:k.signingKey,now:new Date(),authorize:()=>this.available(a,reportId,id)});
    const r=await this.report(a,reportId);
    return this.db.transaction(async client=>{
      await acquireDataFence(client,a.guildId,[a.id,r.reporter_user_id,r.accused_user_id]);
      const row=(await client.query<Asset>('SELECT a.* FROM evidence_assets a JOIN report_evidence e ON e.guild_id=a.guild_id AND e.id=a.evidence_id JOIN moderation_cases c ON c.guild_id=e.guild_id AND c.id=e.case_id WHERE a.guild_id=$1 AND a.report_id=$2 AND a.id=$3 AND c.version=$4 AND (e.expires_at IS NULL OR e.expires_at>now()) FOR SHARE OF a,e,c',[a.guildId,reportId,id,r.case_version])).rows[0];
      if(!row)throw new AppError('NOT_FOUND','Attachment unavailable');
      if(row.key_version!==k.version)throw new AppError('UNAVAILABLE','Evidence key version unavailable');
      try{
        const decipher=createDecipheriv('aes-256-gcm',k.key,row.nonce);
        decipher.setAAD(aad(a.guildId,reportId,id,row.mime,row.width,row.height,row.sha256,row.key_version));decipher.setAuthTag(row.tag);
        const bytes=Buffer.concat([decipher.update(row.ciphertext),decipher.final()]);
        if(bytes.length!==row.byte_count||createHash('sha256').update(bytes).digest('hex')!==row.sha256)throw new Error('Evidence integrity mismatch');
        return {bytes,mime:row.mime};
      }catch{throw new AppError('UNAVAILABLE','Evidence integrity verification failed');}
    });
  }
}
