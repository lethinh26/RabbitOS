import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { acquireDataFence, type Database, type PoolClient } from '@rabbit/database';
import { AppError } from '@rabbit/contracts';
import { memoryCandidateSchema, memoryKeySchema, type MemoryCandidate } from './model-contracts.js';

export type MemoryKey=z.infer<typeof memoryKeySchema>;
export interface MemoryConsent {enabled:boolean;version:number;noticeVersion:string|null}
export interface MemoryPreference {key:MemoryKey;value:string;visibility:'self'|'guild';confirmedAt:Date}
const hash=(token:string)=>createHash('sha256').update(token).digest('hex');
function normalizeValue(value:string):string{return value.normalize('NFKC').trim().toLocaleLowerCase('vi').replace(/\s+/g,' ');}
export function validatePreference(key:MemoryKey,value:string):string {
  memoryKeySchema.parse(key);
  const clean=value.normalize('NFKC').trim();
  if(clean.length<1||clean.length>100||/[\p{Cc}\p{Cf}<>@]/u.test(clean)||/https?:|(?:key|password|token|secret)\s*[:=]|\d{7,}/i.test(clean))throw new AppError('VALIDATION','Unsupported memory preference');
  if(key==='language'&&!['vi','en'].includes(clean))throw new AppError('VALIDATION','Unsupported language');
  if(key==='tone'&&!['casual','professional','playful','brief'].includes(clean))throw new AppError('VALIDATION','Unsupported tone');
  return clean;
}
type ConsentRow={enabled:boolean;version:number;notice_version:string};
export class PgMemoryStore {
  constructor(private readonly db:Database,private readonly invalidate:(guildId:string,userId:string)=>Promise<void>=async()=>{}){}
  private async lock(client:PoolClient,guildId:string,userId:string):Promise<string|null>{
    await acquireDataFence(client,guildId,[userId]);
    // Serialize consent changes and candidate writes by the member row.
    const member=(await client.query('SELECT 1 FROM guild_members WHERE guild_id=$1 AND user_id=$2 AND status=\'active\' FOR UPDATE',[guildId,userId])).rowCount;
    const deleted=(await client.query("SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind='guild' OR user_id=$2) LIMIT 1",[guildId,userId])).rowCount;
    if(!member||deleted)throw new AppError('FORBIDDEN','Memory unavailable');
    return (await client.query<{notice:string|null}>("SELECT settings #>> '{privacy,noticeVersion}' notice FROM guild_settings WHERE guild_id=$1 FOR SHARE",[guildId])).rows[0]?.notice??null;
  }
  async consent(guildId:string,userId:string):Promise<MemoryConsent>{
    const row=(await this.db.query<ConsentRow&{current_notice:string|null}>(`SELECT c.enabled,c.version,c.notice_version,g.settings #>> '{privacy,noticeVersion}' current_notice
      FROM guild_settings g JOIN guild_members m ON m.guild_id=g.guild_id AND m.user_id=$2 AND m.status='active'
      LEFT JOIN memory_consents c ON c.guild_id=g.guild_id AND c.user_id=m.user_id
      WHERE g.guild_id=$1 AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=g.guild_id AND (d.scope_kind='guild' OR d.user_id=$2))`,[guildId,userId])).rows[0];
    return {enabled:!!row?.enabled&&row.notice_version===row.current_notice,version:row?.version??0,noticeVersion:row?.current_notice??null};
  }
  async setConsent(guildId:string,userId:string,noticeVersion:string,enabled:boolean):Promise<MemoryConsent>{
    const result=await this.db.transaction(async client=>{
      const current=await this.lock(client,guildId,userId);
      if(enabled&&(!current||current!==noticeVersion))throw new AppError('CONFLICT','Privacy notice changed');
      const consent=(await client.query<ConsentRow>(`INSERT INTO memory_consents(guild_id,user_id,notice_version,enabled) VALUES($1,$2,$3,$4)
        ON CONFLICT(guild_id,user_id) DO UPDATE SET notice_version=excluded.notice_version,enabled=excluded.enabled,version=memory_consents.version+1,updated_at=now()
        RETURNING enabled,version,notice_version`,[guildId,userId,current??noticeVersion,enabled])).rows[0]!;
      await client.query('DELETE FROM memory_candidates WHERE guild_id=$1 AND user_id=$2',[guildId,userId]);
      if(!enabled)await client.query('DELETE FROM user_preferences WHERE guild_id=$1 AND user_id=$2',[guildId,userId]);
      return {enabled:consent.enabled,version:consent.version,noticeVersion:current};
    });
    await this.invalidate(guildId,userId);return result;
  }
  async list(guildId:string,userId:string):Promise<MemoryPreference[]>{
    const rows=(await this.db.query<{key:MemoryKey;value:string;visibility:'self'|'guild';confirmed_at:Date}>(`SELECT p.key,p.value,p.visibility,p.confirmed_at FROM user_preferences p
      JOIN memory_consents c USING(guild_id,user_id) JOIN guild_settings g USING(guild_id)
      JOIN guild_members m USING(guild_id,user_id)
      WHERE p.guild_id=$1 AND p.user_id=$2 AND c.enabled AND c.notice_version=g.settings #>> '{privacy,noticeVersion}' AND m.status='active'
      AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=p.guild_id AND (d.scope_kind='guild' OR d.user_id=p.user_id))
      ORDER BY p.key`,[guildId,userId])).rows;
    return rows.map(r=>({key:r.key,value:r.value,visibility:r.visibility,confirmedAt:r.confirmed_at}));
  }
  private async enabledConsent(client:PoolClient,guildId:string,userId:string):Promise<ConsentRow>{
    const current=await this.lock(client,guildId,userId);
    const row=(await client.query<ConsentRow>('SELECT enabled,version,notice_version FROM memory_consents WHERE guild_id=$1 AND user_id=$2 FOR UPDATE',[guildId,userId])).rows[0];
    if(!row?.enabled||row.notice_version!==current)throw new AppError('FORBIDDEN','Explicit memory consent required');
    return row;
  }
  /** Only call on explicit user request. No provider call. Confirmation token is actor-bound and single-use. */
  async propose(guildId:string,userId:string,candidate:MemoryCandidate,now=new Date()):Promise<{token:string;expiresAt:Date}>{
    const data=memoryCandidateSchema.parse(candidate),value=validatePreference(data.key,data.value);
    const token=randomBytes(32).toString('base64url'),expiresAt=new Date(now.getTime()+600_000);
    await this.db.transaction(async client=>{
      const c=await this.enabledConsent(client,guildId,userId);
      await client.query('DELETE FROM memory_candidates WHERE guild_id=$1 AND user_id=$2',[guildId,userId]);
      await client.query(`INSERT INTO memory_candidates(guild_id,user_id,token_hash,key,value,source_turn_id,consent_version,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[guildId,userId,hash(token),data.key,value,data.sourceTurnId,c.version,expiresAt]);
    });
    return {token,expiresAt};
  }
  async confirm(guildId:string,userId:string,token:string,visibility:'self'|'guild'='self',now=new Date()):Promise<MemoryPreference>{
    if(!/^[A-Za-z0-9_-]{43}$/.test(token)||!['self','guild'].includes(visibility))throw new AppError('VALIDATION','Invalid memory confirmation');
    const result=await this.db.transaction(async client=>{
      const c=await this.enabledConsent(client,guildId,userId);
      const row=(await client.query<{key:MemoryKey;value:string}>(`DELETE FROM memory_candidates WHERE guild_id=$1 AND user_id=$2 AND token_hash=$3 AND consent_version=$4 AND expires_at>$5
        RETURNING key,value`,[guildId,userId,hash(token),c.version,now])).rows[0];
      if(!row)throw new AppError('CONFLICT','Memory candidate expired or unavailable');
      const v=validatePreference(row.key,row.value),safeVisibility=row.key==='alias'||row.key==='preferred_name'?visibility:'self';
      await client.query(`INSERT INTO user_preferences(guild_id,user_id,key,value,normalized_value,visibility,confirmed_at) VALUES($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(guild_id,user_id,key) DO UPDATE SET value=excluded.value,normalized_value=excluded.normalized_value,visibility=excluded.visibility,confirmed_at=excluded.confirmed_at`,
        [guildId,userId,row.key,v,normalizeValue(v),safeVisibility,now]);
      // Revision invalidates stale queued retrieval and all outstanding confirmation tokens.
      await client.query('UPDATE memory_consents SET version=version+1,updated_at=now() WHERE guild_id=$1 AND user_id=$2',[guildId,userId]);
      return {key:row.key,value:v,visibility:safeVisibility as 'self'|'guild',confirmedAt:now};
    });
    await this.invalidate(guildId,userId);return result;
  }
  async delete(guildId:string,userId:string,key?:MemoryKey):Promise<void>{
    if(key)memoryKeySchema.parse(key);
    await this.db.transaction(async client=>{
      await this.lock(client,guildId,userId);
      await client.query('DELETE FROM user_preferences WHERE guild_id=$1 AND user_id=$2 AND ($3::text IS NULL OR key=$3)',[guildId,userId,key??null]);
      await client.query('DELETE FROM memory_candidates WHERE guild_id=$1 AND user_id=$2',[guildId,userId]);
      await client.query('UPDATE memory_consents SET version=version+1,updated_at=now() WHERE guild_id=$1 AND user_id=$2',[guildId,userId]);
    });
    await this.invalidate(guildId,userId);
  }
  async resolveAlias(guildId:string,alias:string):Promise<{kind:'none'|'ambiguous'}|{kind:'one';userId:string}>{
    const rows=(await this.db.query<{user_id:string}>(`SELECT DISTINCT p.user_id FROM user_preferences p
      JOIN memory_consents c USING(guild_id,user_id) JOIN guild_settings g USING(guild_id)
      JOIN guild_members m USING(guild_id,user_id)
      WHERE p.guild_id=$1 AND p.key IN ('preferred_name','alias') AND p.visibility='guild' AND p.normalized_value=$2 AND c.enabled
      AND c.notice_version=g.settings #>> '{privacy,noticeVersion}' AND m.status='active'
      AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=p.guild_id AND (d.scope_kind='guild' OR d.user_id=p.user_id)) LIMIT 2`,[guildId,normalizeValue(alias)])).rows;
    return rows.length===0?{kind:'none'}:rows.length>1?{kind:'ambiguous'}:{kind:'one',userId:rows[0]!.user_id};
  }
  async purgeExpired(now=new Date()):Promise<number>{return (await this.db.query('DELETE FROM memory_candidates WHERE expires_at<=$1',[now])).rowCount??0;}
}
export {PgMemoryStore as MemoryService};
