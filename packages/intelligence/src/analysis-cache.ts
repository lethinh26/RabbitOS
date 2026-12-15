import { createHash } from 'node:crypto';
import { z } from 'zod';
import { acquireDataFence,type Database } from '@rabbit/database';
import { AiError,type AiGateway,type AiResult,type ProviderBinding,type ProviderConfig,type ProviderRegistry,type RequestScope } from '@rabbit/ai-core';
import { moderationDecisionSchema,runModeration,validateModeration,type ModerationResponse } from './model-contracts.js';

type ModerationInput=Parameters<typeof runModeration>[1];
type CacheInput=Omit<ModerationInput,'mode'>;
const storedDecisionSchema=moderationDecisionSchema.omit({reason:true}).strict();
const storedSchema=z.array(storedDecisionSchema).min(1).max(10);
type StoredVerdicts=z.infer<typeof storedSchema>;
const fingerprintPattern=/^[a-f0-9]{64}$/;
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const idPattern=/^[1-9][0-9]{0,19}$/;
const ttlMs=600_000;
interface CacheKey {guildId:string;fingerprint:string;subjectIds:readonly string[];sourceIds:readonly string[]}
export interface AnalysisCache {
  /** Independent deletion-ledger check for every subject participating in analysis. */
  subjectsCurrent(guildId:string,subjectIds:readonly string[]):Promise<boolean>;
  get(key:CacheKey):Promise<StoredVerdicts|null>;
  put(key:CacheKey,verdicts:StoredVerdicts):Promise<void>;
}
function validKey(k:CacheKey):boolean {
  return idPattern.test(k.guildId)&&fingerprintPattern.test(k.fingerprint)&&k.subjectIds.length>0&&k.subjectIds.length<=26&&k.sourceIds.length>0&&k.sourceIds.length<=25&&
    k.subjectIds.every(v=>idPattern.test(v))&&k.sourceIds.every(v=>idPattern.test(v))&&
    new Set(k.subjectIds).size===k.subjectIds.length&&new Set(k.sourceIds).size===k.sourceIds.length;
}
export class PgAnalysisCache implements AnalysisCache {
  constructor(private readonly db:Database){}
  async subjectsCurrent(guildId:string,subjectIds:readonly string[]):Promise<boolean>{
    if(!idPattern.test(guildId)||!subjectIds.length||subjectIds.length>26||subjectIds.some(v=>!idPattern.test(v)))return false;
    return !(await this.db.query("SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind='guild' OR user_id=ANY($2::text[])) LIMIT 1",[guildId,subjectIds])).rowCount;
  }
  async get(k:CacheKey):Promise<StoredVerdicts|null>{
    if(!validKey(k))return null;
    const row=(await this.db.query<{verdicts:unknown}>(`SELECT verdicts FROM ai_analysis_cache c WHERE guild_id=$1 AND fingerprint=$2
      AND subject_ids=$3::text[] AND source_ids=$4::text[] AND expires_at>now()
      AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=c.guild_id AND (d.scope_kind='guild' OR d.user_id=ANY(c.subject_ids)))`,
      [k.guildId,k.fingerprint,k.subjectIds,k.sourceIds])).rows[0];
    const parsed=storedSchema.safeParse(row?.verdicts);return parsed.success?parsed.data:null;
  }
  async put(k:CacheKey,verdicts:StoredVerdicts):Promise<void>{
    if(!validKey(k))throw new AiError('SECURITY');
    const safe=storedSchema.parse(verdicts);
    await this.db.transaction(async c=>{
      await acquireDataFence(c,k.guildId,k.subjectIds);
      // A bounded global cache, serialized only for short SQL maintenance.
      await c.query('SELECT pg_advisory_xact_lock(171442717,8)');
      await c.query('DELETE FROM ai_analysis_cache WHERE expires_at<=now()');
      await c.query(`INSERT INTO ai_analysis_cache(guild_id,fingerprint,subject_ids,source_ids,verdicts,expires_at)
        VALUES($1,$2,$3,$4,$5,now()+interval '10 minutes') ON CONFLICT(guild_id,fingerprint) DO NOTHING`,
        [k.guildId,k.fingerprint,k.subjectIds,k.sourceIds,JSON.stringify(safe)]);
      await c.query(`DELETE FROM ai_analysis_cache WHERE guild_id=$1 AND fingerprint IN
        (SELECT fingerprint FROM ai_analysis_cache WHERE guild_id=$1 ORDER BY created_at DESC,fingerprint OFFSET 100)`,[k.guildId]);
      await c.query(`DELETE FROM ai_analysis_cache c USING
        (SELECT guild_id,fingerprint FROM ai_analysis_cache ORDER BY created_at DESC,guild_id,fingerprint OFFSET 1000) overflow
        WHERE (c.guild_id,c.fingerprint)=(overflow.guild_id,overflow.fingerprint)`);
    });
  }
  async purgeExpired():Promise<number>{return (await this.db.query('DELETE FROM ai_analysis_cache WHERE expires_at<=now()')).rowCount??0;}
  async purgeSubject(guildId:string,userId?:string):Promise<number>{
    return (await this.db.query('DELETE FROM ai_analysis_cache WHERE guild_id=$1 AND ($2::text IS NULL OR $2=ANY(subject_ids))',[guildId,userId??null])).rowCount??0;
  }
  async invalidateSource(guildId:string,messageId:string):Promise<number>{
    return (await this.db.query('DELETE FROM ai_analysis_cache WHERE guild_id=$1 AND $2=ANY(source_ids)',[guildId,messageId])).rowCount??0;
  }
}
/** Bounded deterministic cache for local tests; not a production store. */
export class MemoryAnalysisCache implements AnalysisCache {
  private readonly rows=new Map<string,{key:CacheKey;verdicts:StoredVerdicts;expiresAt:number}>();
  constructor(private readonly clock:()=>number=Date.now){}
  async subjectsCurrent(_guildId:string,_subjectIds:readonly string[]):Promise<boolean>{return true;}
  private key(k:CacheKey){return k.guildId+':'+k.fingerprint;}
  async get(k:CacheKey):Promise<StoredVerdicts|null>{
    const r=this.rows.get(this.key(k));
    if(!r||r.expiresAt<=this.clock()){if(r)this.rows.delete(this.key(k));return null;}
    if(JSON.stringify(r.key)!==JSON.stringify(k))return null;
    return structuredClone(r.verdicts);
  }
  async put(k:CacheKey,verdicts:StoredVerdicts):Promise<void>{
    if(!validKey(k))throw new AiError('SECURITY');
    this.rows.set(this.key(k),{key:structuredClone(k),verdicts:storedSchema.parse(verdicts),expiresAt:this.clock()+ttlMs});
    const own=[...this.rows.entries()].filter(([,r])=>r.key.guildId===k.guildId);
    for(const [id] of own.slice(0,Math.max(0,own.length-100)))this.rows.delete(id);
    while(this.rows.size>1000)this.rows.delete(this.rows.keys().next().value!);
  }
}
function binding(p:ProviderConfig):ProviderBinding|null{
  if(!p.modelId||!Number.isSafeInteger(p.modelVersion)||!p.modelVersion||p.approvalVersion<=0)return null;
  return {providerId:p.id,model:p.model,modelId:p.modelId,modelVersion:p.modelVersion,approvalVersion:p.approvalVersion,providerVersion:p.configVersion,priceVersion:p.priceVersion};
}
function scope(input:CacheInput,cache:AnalysisCache):RequestScope{
  const subjectIds=[...new Set([input.scope.userId,...input.context.refs.map(ref=>ref.authorId)])].sort();
  return {...input.scope,task:'moderation',scopes:[...new Set([...input.scope.scopes,...input.context.scopes])],
    authorize:async()=>Date.now()<input.scope.deadlineAt&&await input.scope.authorize()&&await input.context.authorize()&&
      await cache.subjectsCurrent(input.scope.guildId,subjectIds)};
}
function cacheKey(input:CacheInput,p:ProviderBinding,r:RequestScope):CacheKey|null{
  const context=input.context,d=context.destination;
  if(!d||d.guildId!==r.guildId||d.userId!==r.userId||!context.refs.length||context.refs.length!==context.messages.length||context.refs.some(ref=>ref.guildId!==r.guildId))return null;
  if(input.targets.length<1||input.targets.length>10||input.targets.some(t=>!context.refs.some(ref=>ref.messageId===t.messageId&&ref.revision===t.revision&&ref.channelId===t.channelId)))return null;
  if(context.messages.some((m,i)=>m.id!==context.refs[i]?.messageId||m.revision!==context.refs[i]?.revision))return null;
  const subjectIds=[...new Set([r.userId,...context.refs.map(ref=>ref.authorId)])].sort(),sourceIds=[...new Set(context.refs.map(ref=>ref.messageId))].sort();
  const key={guildId:r.guildId,subjectIds,sourceIds,fingerprint:hash([
    'rabbit:moderation-cache:v1',r.guildId,r.userId,r.task,r.tier,r.configVersion,r.policyVersion,r.promptVersion,[...r.scopes].sort(),
    [d.guildId,d.channelId,d.threadId??'',d.userId,d.visibility],context.fingerprint,
    context.refs.map(ref=>[ref.guildId,ref.channelId,ref.threadId??'',ref.messageId,ref.revision,ref.authorId,ref.scope]),
    context.messages.map(m=>[m.id,m.revision,m.speaker,hash(m.text)]),
    input.targets.map(t=>[t.messageId,t.revision,t.channelId]),input.rules.filter(rule=>rule.enabled),
    [p.providerId,p.model,p.modelId,p.modelVersion,p.approvalVersion,p.providerVersion,p.priceVersion],
  ])};
  return validKey(key)?key:null;
}
function verdictsOnly(response:ModerationResponse):StoredVerdicts{
  return storedSchema.parse(response.decisions.map(({reason:_reason,...rest})=>rest));
}
function restore(verdicts:StoredVerdicts,input:CacheInput):ModerationResponse{
  return validateModeration({decisions:verdicts.map(v=>({...v,reason:'Previously validated scoped analysis; review the original authorized evidence.'}))},input.targets,input.context.messages,input.rules);
}
export class CachedModerationService {
  // Single-flight within this worker. Across processes, durable request ID
  // admission still prevents duplicate execution of the same job.
  private readonly active=new Map<string,Promise<AiResult<ModerationResponse>|null>>();
  constructor(private readonly gateway:Pick<AiGateway,'complete'>,private readonly registry:ProviderRegistry,private readonly cache:AnalysisCache){}
  private async candidates(input:CacheInput,r:RequestScope){
    if(!await r.authorize())throw new AiError('FORBIDDEN');
    const providers=(await this.registry.list(r)).filter(p=>p.enabled&&p.guildId===r.guildId&&p.tier===r.tier&&r.scopes.every(s=>p.approvedScopes.includes(s)));
    return (r.fallbackEnabled?providers:providers.slice(0,1)).flatMap(p=>{
      const b=binding(p),key=b?cacheKey(input,b,r):null;return b&&key?[{p,b,key}]:[];
    });
  }
  private async lookup(input:CacheInput,r:RequestScope,candidates:Awaited<ReturnType<CachedModerationService['candidates']>>):Promise<AiResult<ModerationResponse>|null>{
    for(const c of candidates){
      if(!await r.authorize())throw new AiError('FORBIDDEN');
      if(!await this.registry.isCurrent(c.p,r))continue;
      const stored=await this.cache.get(c.key);
      if(!stored)continue;
      const output=restore(stored,input);
      if(!await r.authorize()||!await this.registry.isCurrent(c.p,r))throw new AiError('FORBIDDEN');
      return {output,providerId:c.b.providerId,model:c.b.model,approvalVersion:c.b.approvalVersion,providerBinding:c.b,
        usage:null,usageEstimated:false,costMicroUsd:0,attempts:0,latencyMs:0,cacheHit:true};
    }
    return null;
  }
  async run(input:ModerationInput):Promise<AiResult<ModerationResponse>|null>{
    if(input.mode==='off')return null;
    if(input.scope.task!=='moderation')throw new AiError('FORBIDDEN');
    const r=scope(input,this.cache),candidates=await this.candidates(input,r);
    const cached=await this.lookup(input,r,candidates);
    if(cached)return cached;
    const key=candidates[0]?.key.fingerprint;
    if(key){
      const pending=this.active.get(key);
      if(pending){
        await pending;
        const hit=await this.lookup(input,r,candidates);
        if(hit)return hit;
        // Do not issue a second request when the first could not be retained.
        throw new AiError('BUSY');
      }
      if(this.active.size>=128)throw new AiError('BUSY');
    }
    const work=(async()=>{
      const result=await runModeration(this.gateway,{...input,scope:r});
      if(!result)return null;
      if(!await r.authorize())throw new AiError('FORBIDDEN');
      const matched=candidates.find(c=>result.providerBinding&&hash(c.b)===hash(result.providerBinding));
      if(matched){
        if(!await this.registry.isCurrent(matched.p,r))throw new AiError('FORBIDDEN');
        // No generated free text persisted. Uncertain outputs may change as
        // evidence is gathered, so retain only determinate validated results.
        if(result.output.decisions.every(d=>d.verdict!=='uncertain')){
          await this.cache.put(matched.key,verdictsOnly(result.output));
        }
        if(!await r.authorize()||!await this.registry.isCurrent(matched.p,r))throw new AiError('FORBIDDEN');
      }
      return {...result,cacheHit:false};
    })();
    if(key)this.active.set(key,work);
    try{return await work;}finally{if(key)this.active.delete(key);}
  }
  /** Prior moderation is advisory evidence, not a generated report. A report
   * with a new claim, source, audience, or data class must run its own analysis. */
  async reuseForReport(input:CacheInput):Promise<AiResult<ModerationResponse>|null>{
    if(input.scope.task!=='report')throw new AiError('FORBIDDEN');
    const r=scope(input,this.cache);
    return this.lookup(input,r,await this.candidates(input,r));
  }
}
export function runModerationCached(gateway:Pick<AiGateway,'complete'>,registry:ProviderRegistry,cache:AnalysisCache,input:ModerationInput){
  return new CachedModerationService(gateway,registry,cache).run(input);
}
