import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError, actorSchema, guildSettingsSchema, idempotencyKeySchema, snowflakeSchema, type Actor, type Permission, type GuildSettings } from '@rabbit/contracts';
import { acquireDataFence, type Database, type PoolClient } from '@rabbit/database';
import { insertOutbox } from '@rabbit/events';

export type CommunityAuthorizer = (actor: Actor, permission: Permission, targetUserId?: string) => Promise<void>;
export type Queryable = Pick<Database,'query'>;
export const evidenceRefSchema = z.object({channelId:snowflakeSchema,messageId:snowflakeSchema,revision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)}).strict();
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;
export type EvidenceVerifier = (actor:Actor,targetId:string,refs:EvidenceRef[])=>Promise<void>;
export type RuleResolver = (actor:Actor,ruleId:string)=>Promise<number>;
export type CommunityChannelVerifier=(actor:Actor,channelId:string)=>Promise<void>;
export const evidenceRefsSchema = z.array(evidenceRefSchema).min(1).max(3).refine(refs=>new Set(refs.map(r=>r.channelId+':'+r.messageId)).size===refs.length,'Duplicate evidence');
export const reasonSchema=z.string().trim().min(1).max(2000);
export const ruleIdSchema=z.string().min(1).max(128).regex(/^[a-zA-Z0-9._:-]+$/);
export const keySchema=idempotencyKeySchema;
export const signedAmountSchema=z.string().regex(/^-?(0|[1-9][0-9]*)$/).max(20).refine(s=>{const v=BigInt(s);return v>=-9223372036854775807n&&v<=9223372036854775807n;});
export const MAX_BIGINT=9223372036854775807n;
export function parse<T>(schema:z.ZodType<T>,value:unknown):T {
  const result=schema.safeParse(value);
  if(!result.success) throw new AppError('VALIDATION','Invalid community operation input');
  return result.data;
}
export function first<T>(rows:readonly T[],message='Resource unavailable'):T {
  const row=rows[0];
  if(!row)throw new AppError('NOT_FOUND',message);
  return row;
}
export type MemberRow={user_id:string;status:'active'|'left';role_ids:string[];display_name:string|null};
export type LevelRow={level:number;xp:string;lifetime_xp:string|null;last_award_at:Date|null;version:number};
export type WalletRow={balance:string;version:number};
export const validateLimit=(limit:number)=>parse(z.number().int().min(1).max(100),limit);
export function encodeCursor(value:unknown):string {return Buffer.from(JSON.stringify(value)).toString('base64url');}
export function decodeCursor<T>(schema:z.ZodType<T>,value:string|undefined):T|null {
  if(value===undefined)return null;
  try {
    if(value.length>512||!/^[A-Za-z0-9_-]+$/.test(value))throw new Error();
    return parse(schema,JSON.parse(Buffer.from(value,'base64url').toString('utf8')));
  }catch{throw new AppError('VALIDATION','Invalid cursor');}
}
function canonical(value:unknown):unknown {
  if(Array.isArray(value))return value.map(canonical);
  if(value!==null&&typeof value==='object')return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,canonical(v)]));
  return value;
}
export function localDate(now:Date,timezone:string):string {
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
  const get=(type:string)=>parts.find(p=>p.type===type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
export function levelProgress(level:number,xp:bigint,delta:bigint,thresholdBase:number):{level:number;xp:bigint} {
  const base=BigInt(thresholdBase);
  const cumulative=(l:bigint)=>base*l*(l-1n)/2n;
  const total=cumulative(BigInt(level))+xp+delta;
  if(total<0n)throw new AppError('CONFLICT','XP cannot be negative');
  let low=1n,high=2147483647n;
  if(total>=cumulative(high+1n))throw new AppError('CONFLICT','XP level limit exceeded');
  while(low<high){const mid=(low+high+1n)/2n;if(cumulative(mid)<=total)low=mid;else high=mid-1n;}
  return {level:Number(low),xp:total-cumulative(low)};
}

export class CommunityCore {
  constructor(protected readonly db:Database,protected readonly authorize:CommunityAuthorizer,
    protected readonly verifyEvidence?:EvidenceVerifier,protected readonly resolveRule?:RuleResolver,
    protected readonly clock:()=>Date=()=>new Date(),protected readonly verifyChannel?:CommunityChannelVerifier) {}
  protected async permit(actor:Actor,permission:Permission,target?:string):Promise<void> {
    parse(actorSchema,actor);
    if(actor.kind==='system')throw new AppError('FORBIDDEN','Human actor required');
    if(target!==undefined)parse(snowflakeSchema,target);
    await this.authorize(actor,permission,target);
    const membership=await this.db.query('SELECT 1 FROM guild_members m JOIN guilds g ON g.id=m.guild_id WHERE m.guild_id=$1 AND m.user_id=$2 AND m.status=\'active\' AND g.active AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=m.guild_id AND (d.scope_kind=\'guild\' OR d.user_id=ANY($3::text[])))',[actor.guildId,actor.id,[actor.id,...(target?[target]:[])]]);
    if(!membership.rowCount)throw new AppError('FORBIDDEN','Guild membership unavailable');
  }
  protected async hasPermission(actor:Actor,permission:Permission):Promise<boolean>{
    try {await this.permit(actor,permission);return true;}catch(error){if(error instanceof AppError&&error.code==='FORBIDDEN')return false;throw error;}
  }
  protected async settings(client:Queryable,guildId:string,lock=true):Promise<GuildSettings> {
    parse(snowflakeSchema,guildId);
    if(lock)await acquireDataFence(client,guildId);
    const guild=await client.query('SELECT id FROM guilds WHERE active AND id=$1 AND NOT EXISTS(SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND scope_kind=\'guild\')'+(lock?' FOR SHARE':''),[guildId]);
    if(!guild.rowCount)throw new AppError('NOT_FOUND','Guild unavailable');
    const row=first((await client.query<{settings:unknown;version:number}>('SELECT settings,version FROM guild_settings WHERE guild_id=$1'+(lock?' FOR SHARE':''),[guildId])).rows,'Guild unavailable');
    return guildSettingsSchema.parse({...row.settings as object,version:row.version});
  }
  protected async members(client:PoolClient,guildId:string,ids:string[],allowLeft=false):Promise<Map<string,MemberRow>> {
    const unique=[...new Set(ids)].sort();
    await acquireDataFence(client,guildId,unique);
    const result=await client.query<MemberRow>('SELECT user_id,status,role_ids,display_name FROM guild_members WHERE guild_id=$1 AND user_id=ANY($2::text[]) ORDER BY user_id FOR UPDATE',[guildId,unique]);
    if(result.rows.length!==unique.length||(!allowLeft&&result.rows.some(m=>m.status!=='active')))throw new AppError('NOT_FOUND','Guild member unavailable');
    return new Map(result.rows.map(m=>[m.user_id,m]));
  }
  protected async wallet(client:PoolClient,guildId:string,userId:string):Promise<WalletRow> {
    await client.query('INSERT INTO wallets(guild_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[guildId,userId]);
    return first((await client.query<WalletRow>('SELECT balance,version FROM wallets WHERE guild_id=$1 AND user_id=$2 FOR UPDATE',[guildId,userId])).rows);
  }
  protected async level(client:PoolClient,guildId:string,userId:string):Promise<LevelRow> {
    await client.query('INSERT INTO member_levels(guild_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[guildId,userId]);
    return first((await client.query<LevelRow>('SELECT level,xp,lifetime_xp,last_award_at,version FROM member_levels WHERE guild_id=$1 AND user_id=$2 FOR UPDATE',[guildId,userId])).rows);
  }
  protected async idempotent<T>(client:PoolClient,actor:Actor,key:string,operation:string,input:unknown,perform:()=>Promise<T>):Promise<T> {
    parse(keySchema,key);
    const hash=createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
    await client.query('INSERT INTO idempotency_records(guild_id,actor_id,key,operation,request_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[actor.guildId,actor.id,key,operation,hash]);
    const row=first((await client.query<{operation:string;request_hash:string;result:T|null}>('SELECT operation,request_hash,result FROM idempotency_records WHERE guild_id=$1 AND actor_id=$2 AND key=$3 FOR UPDATE',[actor.guildId,actor.id,key])).rows);
    if(row.operation!==operation||row.request_hash!==hash)throw new AppError('CONFLICT','Idempotency key was used for a different operation');
    if(row.result!==null){
      if(typeof row.result==='object'&&(row.result as {retentionExpired?:boolean}).retentionExpired===true)
        throw new AppError('CONFLICT','Prior operation receipt expired');
      return row.result;
    }
    const result=await perform();
    await client.query('UPDATE idempotency_records SET result=$4 WHERE guild_id=$1 AND actor_id=$2 AND key=$3',[actor.guildId,actor.id,key,JSON.stringify(result)]);
    return result;
  }
  protected async event(client:PoolClient,actor:Actor,type:string,entityId:string,payload:Record<string,unknown>,correlationId=randomUUID()):Promise<void> {
    await insertOutbox(client,{eventId:randomUUID(),type,schemaVersion:1,guildId:actor.guildId,entityId,actor:{kind:actor.kind,id:actor.id},correlationId,occurredAt:this.clock().toISOString(),payload});
  }
  protected async audit(client:PoolClient,actor:Actor,action:string,resourceType:string,resourceId:string,requestId:string,metadata:Record<string,unknown>={}):Promise<void> {
    await client.query('INSERT INTO audit_logs(guild_id,actor_kind,actor_id,action,resource_type,resource_id,request_id,before_after,outcome) VALUES($1,$2,$3,$4,$5,$6,$7,$8,\'success\')',[actor.guildId,actor.kind,actor.id,action,resourceType,resourceId,requestId,metadata]);
  }
  protected async action(client:PoolClient,actor:Actor,type:string,target:string,key:string,desiredState:Record<string,unknown>):Promise<string> {
    const row=first((await client.query<{action_id:string}>('INSERT INTO action_executions(guild_id,idempotency_key,action_type,target,desired_state,actor) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(guild_id,idempotency_key) DO UPDATE SET idempotency_key=EXCLUDED.idempotency_key RETURNING action_id',[actor.guildId,key,type,target,desiredState,{kind:actor.kind,id:actor.id}])).rows);
    return row.action_id;
  }
  protected async credit(client:PoolClient,actor:Actor,userId:string,delta:bigint,reason:string,sourceType:string,sourceId:string,key:string):Promise<{balance:string;applied:boolean}> {
    const wallet=await this.wallet(client,actor.guildId,userId);
    const previous=(await client.query<{wallet_user_id:string;delta:string;balance_after:string}>('SELECT wallet_user_id,delta,balance_after FROM coin_transactions WHERE guild_id=$1 AND idempotency_key=$2',[actor.guildId,key])).rows[0];
    if(previous){
      if(previous.wallet_user_id!==userId||BigInt(previous.delta)!==delta)throw new AppError('CONFLICT','Ledger source already used');
      return {balance:previous.balance_after,applied:false};
    }
    if(delta===0n)return {balance:wallet.balance,applied:false};
    const balance=BigInt(wallet.balance)+delta;
    if(balance<0n)throw new AppError('CONFLICT','Insufficient Rabbit Coin');
    if(balance>MAX_BIGINT)throw new AppError('CONFLICT','Wallet balance limit exceeded');
    await client.query('UPDATE wallets SET balance=$3,version=version+1 WHERE guild_id=$1 AND user_id=$2',[actor.guildId,userId,balance.toString()]);
    await client.query('INSERT INTO coin_transactions(guild_id,wallet_user_id,delta,reason,source_type,source_id,idempotency_key,balance_after) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[actor.guildId,userId,delta.toString(),reason,sourceType,sourceId,key,balance.toString()]);
    await this.event(client,actor,delta>0n?'community.coin.credited':'community.coin.debited',userId,{userId,sourceType,sourceId});
    return {balance:balance.toString(),applied:true};
  }
  protected async staff(client:PoolClient,guildId:string,member:MemberRow,settings:GuildSettings):Promise<boolean> {
    if(member.role_ids.some(role=>settings.roles.staff.includes(role)))return true;
    const result=await client.query('SELECT 1 FROM staff_permissions WHERE guild_id=$1 AND role_id=ANY($2::text[]) AND permission=ANY($3::text[]) LIMIT 1',[guildId,member.role_ids,['reports.review','warnings.write','jail.write','guild.configure','guild.permissions','appeals.review']]);
    return Boolean(result.rowCount);
  }
  protected async validateEvidence(actor:Actor,targetId:string,refs:EvidenceRef[]):Promise<void> {
    if(!this.verifyEvidence)throw new AppError('UNAVAILABLE','Evidence verification unavailable');
    await this.verifyEvidence(actor,targetId,refs);
  }
  protected async permitChannel(actor:Actor,channelId:string):Promise<void>{
    parse(snowflakeSchema,channelId);
    if(!this.verifyChannel)throw new AppError('UNAVAILABLE','Current channel permissions unavailable');
    await this.verifyChannel(actor,channelId);
  }
  protected async rule(actor:Actor,ruleId:string):Promise<number> {
    if(!this.resolveRule)throw new AppError('UNAVAILABLE','Published rule validation unavailable');
    return parse(z.number().int().min(1).max(2147483647),await this.resolveRule(actor,ruleId));
  }
}
