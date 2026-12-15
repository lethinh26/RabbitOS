import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {AppError,snowflakeSchema} from '@rabbit/contracts';
import {acquireDataFence,type Database} from '@rabbit/database';
const amountPattern=/^(0|[1-9][0-9]{0,18})$/;
const bigint=z.string().regex(amountPattern).refine(v=>amountPattern.test(v)&&BigInt(v)<=9223372036854775807n);
const bool=z.union([z.boolean(),z.enum(['Yes','No','true','false'])]).transform(v=>v===true||v==='Yes'||v==='true');
const sourceKey=z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
const timestamp=z.iso.datetime({offset:true}).refine(v=>Number.isFinite(Date.parse(v))).transform(v=>new Date(v).toISOString());
const reason=z.string().trim().min(1).max(2000);
const warning=z.object({sourceId:sourceKey,reason,actorId:snowflakeSchema,createdAt:timestamp,active:bool}).strict();
// Explicitly supported synthetic representation of parallel legacy arrays.
// Proofs must be unavailable/null; do not fetch or import old attachment URLs.
const warningArrays=z.object({count:z.number().int().min(0).max(1000),sourceIds:z.array(sourceKey).max(1000),
  reasons:z.array(reason).max(1000),actorIds:z.array(snowflakeSchema).max(1000),timestamps:z.array(timestamp).max(1000),
  active:z.array(bool).max(1000),proofs:z.array(z.null()).max(1000).optional()}).strict()
  .refine(v=>[v.sourceIds,v.reasons,v.actorIds,v.timestamps,v.active,...(v.proofs?[v.proofs]:[])].every(a=>a.length===v.count),'Mismatched warning arrays')
  .transform(v=>v.sourceIds.map((sourceId,i)=>({sourceId,reason:v.reasons[i]!,actorId:v.actorIds[i]!,createdAt:v.timestamps[i]!,active:v.active[i]!})));
const jail=z.object({sourceId:sourceKey,actorId:snowflakeSchema,reason,startsAt:timestamp,
  releaseDueAt:timestamp.nullable().default(null),releasedAt:timestamp.nullable().default(null),status:z.enum(['released','active'])}).strict()
  .refine(v=>(v.releaseDueAt===null||v.releaseDueAt>=v.startsAt)&&
    (v.status==='released'?v.releasedAt!==null&&v.releasedAt>=v.startsAt:v.releasedAt===null),'Invalid jail timeline');
const row=z.object({sourceId:sourceKey,userId:snowflakeSchema,displayName:z.string().max(200).nullable().default(null),
  level:z.number().int().min(1).max(1000000),xp:bigint,balance:bigint,pingOnLevelUp:bool.default(true),
  lifetimeProvenance:z.enum(['unknown','reconstructed']).default('unknown'),
  warnings:z.union([z.array(warning).max(1000),warningArrays]).default([]),jails:z.array(jail).max(1000).default([])}).strict()
  .refine(v=>amountPattern.test(v.xp)&&BigInt(v.xp)<BigInt(v.level)*100n,'XP outside current level');
const manifest=z.object({synthetic:z.literal(true),guildId:snowflakeSchema,sourceNamespace:sourceKey,snapshotAt:timestamp,timezone:z.literal('UTC'),members:z.array(z.unknown()).max(10000)}).strict();
type Member=z.output<typeof row>;
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const digest=(value:unknown)=>hash(JSON.stringify(value));
const compareSource=(a:{sourceId:string},b:{sourceId:string})=>a.sourceId<b.sourceId?-1:a.sourceId>b.sourceId?1:0;
function syntheticDestination(db:Database):void{
 const connection=db.pool.options.connectionString;
 if(typeof connection!=='string')throw new AppError('FORBIDDEN','Explicit local synthetic test database required');
 const u=new URL(connection),name=u.pathname.slice(1);
 if(!['postgresql:','postgres:'].includes(u.protocol)||!['127.0.0.1','localhost','[::1]','postgres'].includes(u.hostname)||
   !/^[a-zA-Z0-9_]+$/.test(name)||!/(^|_)test(_|$)/.test(name)||u.search||u.hash){
   throw new AppError('FORBIDDEN','Explicit local synthetic test database required');
 }
}
export function validateLegacy(input:unknown,guildId:string){
 const m=manifest.parse(input);if(m.guildId!==guildId)throw new AppError('FORBIDDEN','Manifest guild mismatch');
 const counts=new Map<string,number>(),sources=new Map<string,number>();
 for(const raw of m.members){if(raw&&typeof raw==='object'&&!Array.isArray(raw)){const r=raw as Record<string,unknown>;if(typeof r.userId==='string')counts.set(r.userId,(counts.get(r.userId)??0)+1);if(typeof r.sourceId==='string')sources.set(r.sourceId,(sources.get(r.sourceId)??0)+1);}}
 const accepted:Member[]=[],quarantine:{row:number;reason:string}[]=[];
 for(const [i,v] of m.members.entries()){
  // Some legacy values can fail downstream numeric/date refinements; quarantine
  // the row instead of exposing malformed content through a parser exception.
  let parsed:ReturnType<typeof row.safeParse>;
  try{parsed=row.safeParse(v);}catch{quarantine.push({row:i,reason:'invalid or unsupported normalized record'});continue;}
  if(!parsed.success){quarantine.push({row:i,reason:'invalid or unsupported normalized record'});continue;}
  const r=parsed.data;
  if((counts.get(r.userId)??0)>1||(sources.get(r.sourceId)??0)>1||
    new Set(r.warnings.map(w=>w.sourceId)).size!==r.warnings.length||new Set(r.jails.map(j=>j.sourceId)).size!==r.jails.length){
    quarantine.push({row:i,reason:'duplicate identity'});continue;
  }
  if(r.jails.some(j=>j.status==='active')){quarantine.push({row:i,reason:'active jail requires owner approval and verified current roles/due date'});continue;}
  if(r.warnings.some(w=>w.createdAt>m.snapshotAt)||r.jails.some(j=>j.startsAt>m.snapshotAt||j.releasedAt===null||j.releasedAt>m.snapshotAt)){
    quarantine.push({row:i,reason:'record timestamp outside snapshot'});continue;
  }
  accepted.push({...r,warnings:[...r.warnings].sort(compareSource),jails:[...r.jails].sort(compareSource)});
 }
 return {manifest:m,accepted,quarantine,sha256:digest(input),summary:{members:accepted.length,quarantined:quarantine.length,
   coin:accepted.reduce((n,r)=>n+BigInt(r.balance),0n).toString(),xp:accepted.reduce((n,r)=>n+BigInt(r.xp),0n).toString(),
   openingEntries:accepted.filter(r=>BigInt(r.balance)>0n).length,unknownLifetime:accepted.filter(r=>r.lifetimeProvenance==='unknown').length,
   warnings:accepted.reduce((n,r)=>n+r.warnings.length,0),activeWarnings:accepted.reduce((n,r)=>n+r.warnings.filter(w=>w.active).length,0),
   historicalJails:accepted.reduce((n,r)=>n+r.jails.length,0)}};
}
export async function importLegacy(db:Database,input:unknown,guildId:string,batchId:string){
 syntheticDestination(db);
 z.string().uuid().parse(batchId);const v=validateLegacy(input,guildId);
 if(v.quarantine.length)throw new AppError('CONFLICT','Resolve quarantined rows before import');
 if(v.accepted.length>1000)throw new AppError('VALIDATION','Split into batches of at most 1000 members');
 return db.transaction(async c=>{
  await acquireDataFence(c,guildId,v.accepted.map(r=>r.userId));
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['rabbit:legacy:'+guildId]);
  const settings=await c.query<{settings:{features:Record<string,unknown>}}>('SELECT settings FROM guild_settings WHERE guild_id=$1 FOR UPDATE',[guildId]);
  if(!settings.rowCount||Object.values(settings.rows[0]!.settings.features).some(x=>x!==false&&x!=='off'))throw new AppError('FORBIDDEN','Import requires all features disabled');
  await c.query('INSERT INTO legacy_import_batches(guild_id,batch_id,source_namespace,manifest_sha256,snapshot_at,summary) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',[guildId,batchId,v.manifest.sourceNamespace,v.sha256,v.manifest.snapshotAt,JSON.stringify(v.summary)]);
  const stored=(await c.query<{manifest_sha256:string}>('SELECT manifest_sha256 FROM legacy_import_batches WHERE guild_id=$1 AND batch_id=$2',[guildId,batchId])).rows[0];
  if(stored?.manifest_sha256!==v.sha256)throw new AppError('CONFLICT','Batch already bound to other data');
  let imported=0,replayed=0;
  for(const r of v.accepted){
    const h=digest(r),prev=(await c.query<{source_hash:string;user_id:string}>('SELECT source_hash,user_id FROM legacy_import_records WHERE guild_id=$1 AND source_namespace=$2 AND source_key=$3',[guildId,v.manifest.sourceNamespace,r.sourceId])).rows[0];
    if(prev){if(prev.source_hash!==h||prev.user_id!==r.userId)throw new AppError('CONFLICT','Changed source requires reviewed reconciliation');await c.query('INSERT INTO legacy_batch_members(guild_id,batch_id,source_namespace,source_key) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[guildId,batchId,v.manifest.sourceNamespace,r.sourceId]);replayed++;continue;}
    const existing=await c.query('SELECT 1 FROM member_levels WHERE guild_id=$1 AND user_id=$2 UNION ALL SELECT 1 FROM wallets WHERE guild_id=$1 AND user_id=$2 UNION ALL SELECT 1 FROM legacy_import_records WHERE guild_id=$1 AND user_id=$2',[guildId,r.userId]);
    if(existing.rowCount)throw new AppError('CONFLICT','Existing member state requires reviewed reconciliation');
    await c.query('INSERT INTO guild_members(guild_id,user_id,display_name) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[guildId,r.userId,r.displayName]);
    const lifetime=r.lifetimeProvenance==='reconstructed'?(100n*BigInt(r.level)*BigInt(r.level-1)/2n+BigInt(r.xp)).toString():null;
    await c.query("INSERT INTO member_levels(guild_id,user_id,level,xp,lifetime_xp,lifetime_provenance) VALUES($1,$2,$3,$4,$5,$6)",[guildId,r.userId,r.level,r.xp,lifetime,r.lifetimeProvenance]);
    await c.query('INSERT INTO wallets(guild_id,user_id,balance) VALUES($1,$2,$3)',[guildId,r.userId,r.balance]);
    if(BigInt(r.balance)>0n)await c.query("INSERT INTO coin_transactions(guild_id,wallet_user_id,delta,reason,source_type,source_id,idempotency_key,balance_after) VALUES($1,$2,$3,'legacy opening balance','legacy',$4,$5,$3)",[guildId,r.userId,r.balance,r.sourceId,'legacy:'+digest([v.manifest.sourceNamespace,r.sourceId])]);
    await c.query('INSERT INTO rank_card_settings(guild_id,user_id,ping_level_up) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[guildId,r.userId,r.pingOnLevelUp]);
    for(const w of r.warnings){
      const caseId=randomUUID();await c.query("INSERT INTO moderation_cases(guild_id,id,target_user_id,origin,status,created_at) VALUES($1,$2,$3,'legacy','confirmed',$4)",[guildId,caseId,r.userId,w.createdAt]);
      await c.query("INSERT INTO warnings(guild_id,user_id,case_id,source_key,rule_id,rule_version,actor_id,reason,status,created_at) VALUES($1,$2,$3,$4,'legacy-import',1,$5,$6,$7,$8)",[guildId,r.userId,caseId,'legacy:'+digest([v.manifest.sourceNamespace,r.sourceId,w.sourceId]),w.actorId,w.reason,w.active?'active':'expired',w.createdAt]);
    }
    for(const j of r.jails){
      // Only released history is accepted. No triggers, outbox, roles or
      // desired-state reconciliation are created by this import.
      await c.query("INSERT INTO jail_records(guild_id,user_id,reason,actor_id,starts_at,release_due_at,status,released_at,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,'released',$7,$5,$7)",
        [guildId,r.userId,j.reason,j.actorId,j.startsAt,j.releaseDueAt,j.releasedAt]);
    }
    await c.query('INSERT INTO legacy_import_records(guild_id,source_namespace,source_key,source_hash,batch_id,user_id) VALUES($1,$2,$3,$4,$5,$6)',[guildId,v.manifest.sourceNamespace,r.sourceId,h,batchId,r.userId]);await c.query('INSERT INTO legacy_batch_members(guild_id,batch_id,source_namespace,source_key) VALUES($1,$2,$3,$4)',[guildId,batchId,v.manifest.sourceNamespace,r.sourceId]);imported++;
  }
  return {imported,replayed,summary:v.summary};
 });
}
export async function reconcileLegacy(db:Database,guildId:string,batchId:string){
 syntheticDestination(db);snowflakeSchema.parse(guildId);z.string().uuid().parse(batchId);
 const batch=(await db.query<{summary:Record<string,unknown>;manifest_sha256:string}>('SELECT summary,manifest_sha256 FROM legacy_import_batches WHERE guild_id=$1 AND batch_id=$2',[guildId,batchId])).rows[0];if(!batch)throw new AppError('NOT_FOUND','Batch unavailable');
 const actual=(await db.query(`WITH members AS (
   SELECT r.guild_id,r.user_id FROM legacy_batch_members b JOIN legacy_import_records r USING(guild_id,source_namespace,source_key)
   WHERE b.guild_id=$1 AND b.batch_id=$2
 ) SELECT
   (SELECT count(*)::int FROM members) members,
   (SELECT coalesce(sum(l.xp),0)::text FROM members m JOIN member_levels l USING(guild_id,user_id)) xp,
   (SELECT coalesce(sum(w.balance),0)::text FROM members m JOIN wallets w USING(guild_id,user_id)) coin,
   (SELECT count(*)::int FROM members m JOIN member_levels l USING(guild_id,user_id) WHERE l.lifetime_provenance='unknown') "unknownLifetime",
   (SELECT count(*)::int FROM members m JOIN coin_transactions c ON c.guild_id=m.guild_id AND c.wallet_user_id=m.user_id WHERE c.source_type='legacy') "openingEntries",
   (SELECT coalesce(sum(c.delta),0)::text FROM members m JOIN coin_transactions c ON c.guild_id=m.guild_id AND c.wallet_user_id=m.user_id WHERE c.source_type='legacy') "openingCoin",
   (SELECT count(*)::int FROM members m JOIN warnings w USING(guild_id,user_id) WHERE w.rule_id='legacy-import') warnings,
   (SELECT count(*)::int FROM members m JOIN warnings w USING(guild_id,user_id) WHERE w.rule_id='legacy-import' AND w.status='active') "activeWarnings",
   (SELECT count(*)::int FROM members m JOIN jail_records j USING(guild_id,user_id) WHERE j.status='released') "historicalJails"`,[guildId,batchId])).rows[0];
 const fields=['members','xp','coin','unknownLifetime','openingEntries','warnings','activeWarnings','historicalJails'];
 const status=batch.summary.redacted===true?'redacted':fields.every(key=>actual?.[key]===batch.summary[key])&&actual?.openingCoin===batch.summary.coin?'matched':'mismatch';
 return {manifest:batch,actual,status};
}
