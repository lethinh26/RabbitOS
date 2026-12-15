import { z } from 'zod';
import { acquireDataFence,type Database } from '@rabbit/database';
import { AppError,snowflakeSchema,uuidSchema,revisionSchema } from '@rabbit/contracts';
import { AiError,type AiGateway,type AiResult,type RequestScope } from '@rabbit/ai-core';
import { runReport,runSummary,runAdminPlan,type ModerationResponse } from './model-contracts.js';
import type { CachedModerationService } from './analysis-cache.js';

export const structuredJobSchema=z.object({guildId:snowflakeSchema,requestId:uuidSchema,actorId:snowflakeSchema,
  kind:z.enum(['report','summary','admin']),resourceId:uuidSchema,revision:revisionSchema,
  configVersion:z.number().int().positive().max(2147483647),policyVersion:z.number().int().nonnegative().max(2147483647),
  deadlineAt:z.number().int().positive().max(Number.MAX_SAFE_INTEGER)}).strict();
export type StructuredJobRef=z.infer<typeof structuredJobSchema>;
export type StructuredJobStatus='queued'|'running'|'delivered'|'failed'|'expired'|'cancelled';
export interface StructuredJobState extends StructuredJobRef {status:StructuredJobStatus;outcome:string|null}
export type StructuredQueueRef=
  |{kind:'ai.analysis';schemaVersion:1;guildId:string;requestId:string;caseId:string;revision:number;deadline:string}
  |{kind:'ai.background';schemaVersion:1;guildId:string;requestId:string;resourceId:string;revision:number;deadline:string};
function refOnly(r:StructuredJobRef):StructuredJobRef{
  return structuredJobSchema.parse({guildId:r.guildId,requestId:r.requestId,actorId:r.actorId,kind:r.kind,resourceId:r.resourceId,
    revision:r.revision,configVersion:r.configVersion,policyVersion:r.policyVersion,deadlineAt:r.deadlineAt});
}
export function structuredQueueRef(ref:StructuredJobRef):StructuredQueueRef{
  const r=structuredJobSchema.parse(ref);
  const base={schemaVersion:1 as const,guildId:r.guildId,requestId:r.requestId,revision:r.revision,deadline:new Date(r.deadlineAt).toISOString()};
  return r.kind==='report'?{...base,kind:'ai.analysis',caseId:r.resourceId}:{...base,kind:'ai.background',resourceId:r.resourceId};
}
function sameRef(a:StructuredJobRef,b:StructuredJobRef){
  return a.guildId===b.guildId&&a.requestId===b.requestId&&a.actorId===b.actorId&&a.kind===b.kind&&a.resourceId===b.resourceId&&
    a.revision===b.revision&&a.configVersion===b.configVersion&&a.policyVersion===b.policyVersion&&a.deadlineAt===b.deadlineAt;
}
type JobRow={guild_id:string;request_id:string;actor_id:string;kind:StructuredJobRef['kind'];resource_id:string;revision:string;config_version:number;
  policy_version:number;deadline_at:Date;status:StructuredJobStatus;outcome:string|null};
function fromRow(r:JobRow):StructuredJobState{
  return {...structuredJobSchema.parse({guildId:r.guild_id,requestId:r.request_id,actorId:r.actor_id,kind:r.kind,resourceId:r.resource_id,
    revision:Number(r.revision),configVersion:r.config_version,policyVersion:r.policy_version,deadlineAt:r.deadline_at.getTime()}),status:r.status,outcome:r.outcome};
}
export interface StructuredJobStore {
  create(ref:StructuredJobRef):Promise<StructuredJobState>;
  get(guildId:string,requestId:string):Promise<StructuredJobState|null>;
  claim(ref:StructuredJobRef):Promise<boolean>;
  isCurrent(ref:StructuredJobRef):Promise<boolean>;
  finish(ref:StructuredJobRef,status:'delivered'|'failed'|'expired',outcome:string):Promise<boolean>;
}
export class PgStructuredJobStore implements StructuredJobStore {
  constructor(private readonly db:Database){}
  async create(ref:StructuredJobRef):Promise<StructuredJobState>{
    const r=structuredJobSchema.parse(ref);
    return this.db.transaction(async c=>{
      await acquireDataFence(c,r.guildId,[r.actorId]);
      const membership=await c.query("SELECT 1 FROM guild_members m JOIN guilds g ON g.id=m.guild_id WHERE m.guild_id=$1 AND m.user_id=$2 AND m.status='active' AND g.active",[r.guildId,r.actorId]);
      if(!membership.rowCount)throw new AppError('FORBIDDEN','AI request not authorized');
      // Expired duplicate requests are not replayed. Existing metadata remains
      // an idempotency tombstone for the short lifecycle.
      const existing=(await c.query<JobRow>('SELECT * FROM ai_structured_jobs WHERE guild_id=$1 AND request_id=$2',[r.guildId,r.requestId])).rows[0];
      if(existing){
        const job=fromRow(existing);if(!sameRef(job,r))throw new AppError('CONFLICT','AI request ID already bound');return job;
      }
      const now=Date.now();if(r.deadlineAt<=now||r.deadlineAt>now+600_000)throw new AppError('VALIDATION','Invalid AI job deadline');
      // Verify current config/rules before enqueue; resolve port verifies resource revisions.
      const valid=await c.query(`SELECT 1 FROM guild_settings gs WHERE gs.guild_id=$1 AND gs.version=$2
        AND coalesce((SELECT version FROM rule_versions WHERE guild_id=$1 AND status='active'),0)=$3`,[r.guildId,r.configVersion,r.policyVersion]);
      if(!valid.rowCount)throw new AppError('CONFLICT','AI configuration changed');
      if(r.kind==='report'){
        const exists=await c.query('SELECT 1 FROM moderation_cases WHERE guild_id=$1 AND id=$2 AND version=$3',[r.guildId,r.resourceId,r.revision]);
        if(!exists.rowCount)throw new AppError('NOT_FOUND','Report case unavailable');
      }
      await c.query(`INSERT INTO ai_structured_jobs(guild_id,request_id,actor_id,kind,resource_id,revision,config_version,policy_version,deadline_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(guild_id,request_id) DO NOTHING`,
        [r.guildId,r.requestId,r.actorId,r.kind,r.resourceId,r.revision,r.configVersion,r.policyVersion,new Date(r.deadlineAt)]);
      const row=(await c.query<JobRow>('SELECT * FROM ai_structured_jobs WHERE guild_id=$1 AND request_id=$2',[r.guildId,r.requestId])).rows[0]!;
      const result=fromRow(row);if(!sameRef(result,r))throw new AppError('CONFLICT','AI request ID already bound');return result;
    });
  }
  /** Worker-only: status reads by API must reauthorize actor/resource first. */
  async get(guildId:string,requestId:string):Promise<StructuredJobState|null>{
    const row=(await this.db.query<JobRow>(`SELECT j.* FROM ai_structured_jobs j WHERE j.guild_id=$1 AND j.request_id=$2
      AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=j.guild_id AND (d.scope_kind='guild' OR d.user_id=j.actor_id))`,[guildId,requestId])).rows[0];
    return row?fromRow(row):null;
  }
  async claim(r:StructuredJobRef):Promise<boolean>{
    structuredJobSchema.parse(r);
    return this.db.transaction(async c=>{
      await acquireDataFence(c,r.guildId,[r.actorId]);
      const result=await c.query(`UPDATE ai_structured_jobs j SET status='running'
        WHERE j.guild_id=$1 AND j.request_id=$2 AND j.actor_id=$3 AND j.kind=$4 AND j.resource_id=$5 AND j.revision=$6
        AND j.config_version=$7 AND j.policy_version=$8 AND j.deadline_at=$9 AND j.deadline_at>now() AND j.status='queued'
        AND EXISTS(SELECT 1 FROM guild_members m JOIN guilds g ON g.id=m.guild_id WHERE m.guild_id=j.guild_id AND m.user_id=j.actor_id AND m.status='active' AND g.active)
        AND EXISTS(SELECT 1 FROM guild_settings s WHERE s.guild_id=j.guild_id AND s.version=j.config_version)
        AND coalesce((SELECT version FROM rule_versions WHERE guild_id=j.guild_id AND status='active'),0)=j.policy_version
        AND (j.kind<>'report' OR EXISTS(SELECT 1 FROM moderation_cases mc WHERE mc.guild_id=j.guild_id AND mc.id=j.resource_id AND mc.version=j.revision))`,
        [r.guildId,r.requestId,r.actorId,r.kind,r.resourceId,r.revision,r.configVersion,r.policyVersion,new Date(r.deadlineAt)]);
      return !!result.rowCount;
    });
  }
  async isCurrent(r:StructuredJobRef):Promise<boolean>{
    const result=await this.db.query(`SELECT 1 FROM ai_structured_jobs j
      WHERE j.guild_id=$1 AND j.request_id=$2 AND j.actor_id=$3 AND j.kind=$4 AND j.resource_id=$5 AND j.revision=$6
      AND j.config_version=$7 AND j.policy_version=$8 AND j.deadline_at=$9 AND j.deadline_at>now() AND j.status IN ('queued','running')
      AND EXISTS(SELECT 1 FROM guild_members m JOIN guilds g ON g.id=m.guild_id WHERE m.guild_id=j.guild_id AND m.user_id=j.actor_id AND m.status='active' AND g.active)
      AND EXISTS(SELECT 1 FROM guild_settings s WHERE s.guild_id=j.guild_id AND s.version=j.config_version)
      AND coalesce((SELECT version FROM rule_versions WHERE guild_id=j.guild_id AND status='active'),0)=j.policy_version
      AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=j.guild_id AND (d.scope_kind='guild' OR d.user_id=j.actor_id))
      AND (j.kind<>'report' OR EXISTS(SELECT 1 FROM moderation_cases mc WHERE mc.guild_id=j.guild_id AND mc.id=j.resource_id AND mc.version=j.revision))`,
      [r.guildId,r.requestId,r.actorId,r.kind,r.resourceId,r.revision,r.configVersion,r.policyVersion,new Date(r.deadlineAt)]);
    return !!result.rowCount;
  }
  async finish(r:StructuredJobRef,status:'delivered'|'failed'|'expired',outcome:string):Promise<boolean>{
    if(!['delivered','failed','expired'].includes(status)||!/^[A-Z_]{2,32}$/.test(outcome))throw new AiError('SECURITY');
    return this.db.transaction(async c=>{
      await acquireDataFence(c,r.guildId,[r.actorId]);
      const result=await c.query(`UPDATE ai_structured_jobs SET status=$4,outcome=$5,finished_at=now()
        WHERE guild_id=$1 AND request_id=$2 AND actor_id=$3 AND status='running'`,[r.guildId,r.requestId,r.actorId,status,outcome]);
      return !!result.rowCount;
    });
  }
  async cancel(guildId:string,actorId:string,requestId:string):Promise<boolean>{
    return !!(await this.db.query("UPDATE ai_structured_jobs SET status='cancelled',outcome='CANCELLED',finished_at=now() WHERE guild_id=$1 AND actor_id=$2 AND request_id=$3 AND status='queued'",[guildId,actorId,requestId])).rowCount;
  }
  async purgeExpired():Promise<number>{
    await this.db.query("UPDATE ai_structured_jobs SET status='expired',outcome='DEADLINE',finished_at=now() WHERE deadline_at<=now() AND status IN ('queued','running')");
    // Only metadata; retain bounded one-day replay tombstones.
    return (await this.db.query("DELETE FROM ai_structured_jobs WHERE deadline_at<=now()-interval '1 day'")).rowCount??0;
  }
  async purgeSubject(guildId:string,actorId?:string):Promise<number>{
    return (await this.db.query('DELETE FROM ai_structured_jobs WHERE guild_id=$1 AND ($2::text IS NULL OR actor_id=$2)',[guildId,actorId??null])).rowCount??0;
  }
}
type ReportInput=Parameters<typeof runReport>[1];
type SummaryInput=Parameters<typeof runSummary>[1];
type AdminInput=Parameters<typeof runAdminPlan>[1];
type CachedInput=Parameters<CachedModerationService['reuseForReport']>[0];
export type StructuredJobInput=
  |{kind:'report';input:ReportInput;priorModeration?:CachedInput}
  |{kind:'summary';input:SummaryInput}
  |{kind:'admin';input:AdminInput};
export type StructuredJobOutput=
  |{kind:'report';result:Awaited<ReturnType<typeof runReport>>}
  |{kind:'prior_analysis';result:AiResult<ModerationResponse>}
  |{kind:'summary';result:Awaited<ReturnType<typeof runSummary>>}
  |{kind:'admin';result:Awaited<ReturnType<typeof runAdminPlan>>};
export interface StructuredJobPort {
  /** Current actor, tenant, resource version, policy, ACL, consent and audience. */
  authorize(ref:StructuredJobRef):Promise<boolean>;
  /** Worker-only fresh resolution. Must not load raw content before authorize.
   * Summary/admin content is volatile, never stored in the job. Report evidence
   * must resolve from its exact authorized case (not arbitrary IDs). */
  resolve(ref:StructuredJobRef):Promise<StructuredJobInput|null>;
  /** Deliver proposal/result only, with a final independent recheck. Admin
   * must bind a confirmation token; never execute actions here. Report stays
   * advisory. Summary store must be short-lived and source-delete aware. */
  deliver(ref:StructuredJobRef,output:StructuredJobOutput):Promise<void>;
}
function matchScope(r:StructuredJobRef,s:RequestScope,now:number):boolean{
  return s.guildId===r.guildId&&s.userId===r.actorId&&s.requestId===r.requestId&&s.task===r.kind&&
    s.configVersion===r.configVersion&&s.policyVersion===r.policyVersion&&s.deadlineAt<=r.deadlineAt&&s.deadlineAt>now&&s.deadlineAt<=now+30_000;
}
export async function registerStructuredJob(store:StructuredJobStore,authorize:(ref:StructuredJobRef)=>Promise<boolean>,ref:StructuredJobRef):Promise<{state:StructuredJobState;queueRef:StructuredQueueRef}>{
  const r=structuredJobSchema.parse(ref);
  if(r.deadlineAt<=Date.now()||!await authorize(r))throw new AiError('FORBIDDEN');
  const state=await store.create(r);
  return {state,queueRef:structuredQueueRef(r)};
}
export async function readStructuredJobStatus(store:StructuredJobStore,input:{guildId:string;requestId:string;actorId:string;authorize:(ref:StructuredJobRef)=>Promise<boolean>}):Promise<StructuredJobState|null>{
  const row=await store.get(input.guildId,input.requestId);
  if(!row||row.actorId!==input.actorId||!await input.authorize(refOnly(row)))return null;
  return row;
}
export class StructuredJobService {
  constructor(private readonly store:StructuredJobStore,private readonly gateway:Pick<AiGateway,'complete'>,
    private readonly port:StructuredJobPort,private readonly cache?:CachedModerationService){}
  /** API/bot only registers references and enqueues queueRef, never calls gateway. */
  async register(ref:StructuredJobRef):Promise<{state:StructuredJobState;queueRef:StructuredQueueRef}>{
    return registerStructuredJob(this.store,r=>this.port.authorize(r),ref);
  }
  /** Worker-only. At-most-one claimed execution. No replay after ambiguous delivery. */
  async execute(job:StructuredQueueRef,signal?:AbortSignal):Promise<'delivered'|'skipped'>{
    const state=await this.store.get(job.guildId,job.requestId);
    if(!state||state.status!=='queued')return 'skipped';
    const row=refOnly(state);
    if(JSON.stringify(structuredQueueRef(row))!==JSON.stringify({schemaVersion:job.schemaVersion,guildId:job.guildId,requestId:job.requestId,revision:job.revision,deadline:job.deadline,
      kind:job.kind,...(job.kind==='ai.analysis'?{caseId:job.caseId}:{resourceId:job.resourceId})}))throw new AiError('FORBIDDEN');
    const guard=async()=>!signal?.aborted&&row.deadlineAt>Date.now()&&await this.store.isCurrent(row)&&await this.port.authorize(row);
    if(!await guard())throw new AiError('FORBIDDEN');
    if(!await this.store.claim(row))return 'skipped';
    let delivering=false;
    try {
      if(!await guard())throw new AiError('FORBIDDEN');
      const resolved=await this.port.resolve(row);
      if(!resolved||resolved.kind!==row.kind||!matchScope(row,resolved.input.scope,Date.now()))throw new AiError('FORBIDDEN');
      const original=resolved.input.scope.authorize;
      const authorize=async()=>await guard()&&await original()&&(resolved.kind==='admin'||await resolved.input.context.authorize());
      const scope={...resolved.input.scope,authorize};
      if(!await authorize())throw new AiError('FORBIDDEN');
      let output:StructuredJobOutput;
      if(resolved.kind==='report'){
        let prior:AiResult<ModerationResponse>|null=null;
        // Resolver must explicitly deem old verdict sufficient and supply the
        // same exact context/rules/targets; any new claim goes through report.
        if(this.cache&&resolved.priorModeration&&resolved.input.missingIds.length===0&&resolved.input.claim.trim()===''){
          const old=resolved.priorModeration;
          if(!matchScope(row,old.scope,Date.now())||old.context.fingerprint!==resolved.input.context.fingerprint||
            JSON.stringify(old.context.messages)!==JSON.stringify(resolved.input.context.messages)||
            JSON.stringify(old.context.refs)!==JSON.stringify(resolved.input.context.refs)||
            JSON.stringify(old.rules)!==JSON.stringify(resolved.input.rules))throw new AiError('FORBIDDEN');
          prior=await this.cache.reuseForReport({...old,scope:{...old.scope,authorize:async()=>await authorize()&&await old.scope.authorize()}});
        }
        output=prior?{kind:'prior_analysis',result:prior}:{kind:'report',result:await runReport(this.gateway,{...resolved.input,scope})};
      }else if(resolved.kind==='summary')output={kind:'summary',result:await runSummary(this.gateway,{...resolved.input,scope})};
      else output={kind:'admin',result:await runAdminPlan(this.gateway,{...resolved.input,scope})};
      if(!await authorize())throw new AiError('FORBIDDEN');
      delivering=true;
      await this.port.deliver(row,output);
      if(!await this.store.finish(row,'delivered','DELIVERED'))throw new AiError('FORBIDDEN');
      return 'delivered';
    }catch(error){
      const outcome=delivering?'DELIVERY_UNKNOWN':error instanceof AiError?error.code:'UPSTREAM';
      try{await this.store.finish(row,outcome==='DEADLINE'?'expired':'failed',outcome);}catch{/* row remains running; expiry prevents replay */}
      throw error instanceof AiError?error:new AiError('UPSTREAM');
    }
  }
}
