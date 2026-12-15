import {randomUUID} from 'node:crypto';
import type {ChatInputCommandInteraction} from 'discord.js';
import {AppError,uuidSchema} from '@rabbit/contracts';
import type {Database} from '@rabbit/database';
import {DiscordRoleProvider,messageRevision,reportBridgeRefSchema,reportContextSchema,type ReportBridgeContext,type ReportBridgePort,type ReportBridgeRef} from '@rabbit/discord';
import {PgStructuredJobStore,registerStructuredJob,redactSensitive} from '@rabbit/intelligence';
import type {RabbitQueue} from '@rabbit/queue';
import {actorFor} from './commands.js';

interface Pending {ref:ReportBridgeRef;interaction:ChatInputCommandInteraction;targetId:string;refs?:ReportBridgeContext['refs'];delivering:boolean}
export class DiscordReportTasks implements ReportBridgePort {
  private readonly pending=new Map<string,Pending>();
  private readonly store:PgStructuredJobStore;
  constructor(private readonly db:Database,private readonly roles:DiscordRoleProvider,private readonly queue:RabbitQueue,private readonly enabled:boolean){
    this.store=new PgStructuredJobStore(db);
  }
  private find(ref:ReportBridgeRef){
    const p=this.pending.get(ref.requestId);
    return p&&JSON.stringify(p.ref)===JSON.stringify(reportBridgeRefSchema.parse(ref))&&p.ref.deadlineAt>Date.now()&&!p.delivering?p:null;
  }
  private async current(p:Pending){
    const r=p.ref;
    if(!this.enabled||!this.find(r))return false;
    const m=await this.roles.getMembership(r.guildId,r.actorId);
    if(!m?.permissions.includes('reports.review')||!m.permissions.includes('evidence.read')||!await this.roles.checkChannel(r.guildId,r.actorId,p.interaction.channelId))return false;
    const s=await this.db.getGuildSettings(r.guildId);
    if(!s?.features.reports||!s.privacy.noticeVersion||s.version!==r.configVersion||s.channels.excluded.includes(p.interaction.channelId))return false;
    const row=(await this.db.query<{target_user_id:string;version:number;policy_version:number}>("SELECT c.target_user_id,c.version,coalesce((SELECT version FROM rule_versions WHERE guild_id=c.guild_id AND status='active'),0) policy_version FROM moderation_cases c WHERE c.guild_id=$1 AND c.id=$2 AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=c.guild_id AND (d.scope_kind='guild' OR d.user_id IN(c.target_user_id,$3)))",[r.guildId,r.resourceId,r.actorId])).rows[0];
    if(!row||row.target_user_id!==p.targetId||row.version!==r.revision||row.policy_version!==r.policyVersion)return false;
    if(p.refs?.length){
      const checked=await Promise.all(p.refs.map(ref=>this.roles.checkEvidence({guildId:r.guildId,userId:r.actorId,targetUserId:p.targetId,channelId:ref.channelId,messageId:ref.messageId,revision:ref.revision})));
      if(checked.some(v=>!v))return false;
    }
    return !!this.find(r);
  }
  async submit(i:ChatInputCommandInteraction){
    if(!this.enabled||!i.guildId||this.pending.size>=32)throw new AppError('UNAVAILABLE','AI analysis unavailable');
    const a=await actorFor(this.roles,this.db,i.guildId,i.user.id,'reports.review');
    const caseId=uuidSchema.parse(i.options.getString('id',true));
    const s=await this.db.getGuildSettings(a.guildId);
    const row=(await this.db.query<{target_user_id:string;version:number;policy_version:number}>("SELECT target_user_id,version,coalesce((SELECT version FROM rule_versions WHERE guild_id=$1 AND status='active'),0) policy_version FROM moderation_cases WHERE guild_id=$1 AND id=$2",[a.guildId,caseId])).rows[0];
    if(!s||!row)throw new AppError('NOT_FOUND','Case unavailable');
    const ref=reportBridgeRefSchema.parse({kind:'report',guildId:a.guildId,requestId:randomUUID(),actorId:a.id,resourceId:caseId,revision:row.version,configVersion:s.version,policyVersion:row.policy_version,deadlineAt:Date.now()+120_000});
    const p:Pending={ref,interaction:i,targetId:row.target_user_id,delivering:false};this.pending.set(ref.requestId,p);
    try{
      const {queueRef}=await registerStructuredJob(this.store,async()=>this.current(p),ref);
      await this.queue.enqueue(queueRef,2);
    }catch(e){this.pending.delete(ref.requestId);await this.store.cancel(ref.guildId,ref.actorId,ref.requestId).catch(()=>false);throw e;}
  }
  async authorizeReport(ref:ReportBridgeRef){
    const p=this.find(ref);if(!p)return false;
    try{return await this.current(p);}catch{return false;}
  }
  async loadReport(ref:ReportBridgeRef):Promise<ReportBridgeContext>{
    const p=this.find(ref);if(!p||!await this.current(p)||p.refs)throw new AppError('FORBIDDEN','Case context unavailable');
    const evidence=(await this.db.query<{id:string;channel_id:string|null;message_id:string|null;revision:string;evidence_type:string;expires_at:Date|null}>(
      'SELECT id,channel_id,message_id,revision,evidence_type,expires_at FROM report_evidence WHERE guild_id=$1 AND case_id=$2 ORDER BY created_at,id LIMIT 25',[ref.guildId,ref.resourceId])).rows;
    const guild=await this.roles.guild(ref.guildId);if(!guild)throw new AppError('FORBIDDEN','Guild unavailable');
    const refs:ReportBridgeContext['refs']=[],rows:ReportBridgeContext['rows']=[],missingIds:string[]=[];
    const seen=new Set<string>();
    for(const e of evidence){
      if(refs.length>=10||e.evidence_type!=='message'||!e.channel_id||!e.message_id||e.expires_at&&e.expires_at<=new Date()){
        missingIds.push(e.id);continue;
      }
      if(seen.has(e.message_id))continue;seen.add(e.message_id);
      const revision=Number(e.revision);
      try{
        if(!await this.roles.checkEvidence({guildId:ref.guildId,userId:ref.actorId,targetUserId:p.targetId,channelId:e.channel_id,messageId:e.message_id,revision}))throw new Error('Evidence unavailable');
        const c=await guild.channels.fetch(e.channel_id,{force:true});
        if(!c?.isTextBased()||!('messages'in c))throw new Error('Evidence unavailable');
        const m=await c.messages.fetch({message:e.message_id,cache:false,force:true});
        if(m.guildId!==ref.guildId||m.channelId!==e.channel_id||m.author.id!==p.targetId||messageRevision(m)!==revision||m.author.bot||m.webhookId)throw new Error('Evidence changed');
        refs.push({guildId:ref.guildId,channelId:e.channel_id,messageId:e.message_id,authorId:p.targetId,revision,scope:'case_evidence',linked:true,required:true});
        rows.push({messageId:m.id,revision,text:redactSensitive(m.content).slice(0,2000)});
      }catch{missingIds.push(e.id);}
    }
    if(!refs.length)throw new AppError('FORBIDDEN','No current authorized evidence');
    p.refs=refs;
    if(!await this.current(p))throw new AppError('FORBIDDEN','Case context changed');
    // Evidence-only advisory: do not load unrelated claims or reporter identity.
    return reportContextSchema.parse({channelId:p.interaction.channelId,targetId:p.targetId,refs,rows,missingIds,claim:''});
  }
  async deliverReport(ref:ReportBridgeRef,reply:string){
    const p=this.find(ref);if(!p||!p.refs?.length||!await this.current(p))return false;
    p.delivering=true;
    try{
      await p.interaction.editReply({content:('Phân tích AI tham khảo (chỉ dựa trên bằng chứng hiện có; cần staff quyết định):\n'+redactSensitive(reply)).slice(0,1900),allowedMentions:{parse:[]}});
      return true;
    }finally{this.pending.delete(ref.requestId);}
  }
  purge(guildId:string){for(const [id,p] of this.pending)if(p.ref.guildId===guildId)this.pending.delete(id);}
  async tick(){
    for(const [id,p] of this.pending){
      if(p.delivering)continue;
      if(p.ref.deadlineAt<=Date.now()||['failed','expired','cancelled'].includes((await this.store.get(p.ref.guildId,id))?.status??'')){
        this.pending.delete(id);
        try{if(await this.roles.getMembership(p.ref.guildId,p.ref.actorId))await p.interaction.editReply({content:'Không thể hoàn tất phân tích AI. Vui lòng kiểm tra quyền và cấu hình nhà cung cấp.',allowedMentions:{parse:[]}});}catch{/* interaction may have expired */}
      }
    }
  }
}
