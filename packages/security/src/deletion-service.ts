import {AppError,uuidSchema} from '@rabbit/contracts';
import type {Database,PoolClient} from '@rabbit/database';
import {PgDeletionLedger} from './privacy-postgres.js';
import {validateScope,type DeletionEntry,type DeletionLedger,type DeletionScope} from './privacy.js';

export interface PrivacyReferences {
  resourceIds:readonly string[];
  actionIds:readonly string[];
  eventIds:readonly string[];
  aiRequestIds:readonly string[];
}
export interface PrivacyTransientPurge {
  // Must acknowledge cancellation/eviction of queued and in-process context,
  // and removal of external subject-owned assets, if any. Idempotent.
  purge(scope:DeletionScope,refs:PrivacyReferences):Promise<void>;
}
type EntryRow={deletion_id:string;scope_kind:'guild'|'member';guild_id:string;user_id:string|null;requested_at:Date;completed_at:Date|null};
function entryFromRow(row:EntryRow):DeletionEntry{
  const scope:DeletionScope=row.scope_kind==='guild'?{kind:'guild',guildId:row.guild_id}:{kind:'member',guildId:row.guild_id,userId:row.user_id??''};
  validateScope(scope);
  return {deletionId:row.deletion_id,scope,requestedAt:row.requested_at,completedAt:row.completed_at};
}
const entryColumns='deletion_id,scope_kind,guild_id,user_id,requested_at,completed_at';
type QueryPort=Pick<Database,'query'>;
// Every statement is tenant-scoped. Exact snowflake columns are preferred;
// opaque UUIDs in structured receipts are matched only after resolving their
// authoritative owning rows in the same guild.
const matchesRefs=(column:string,index:number)=>`EXISTS(SELECT 1 FROM unnest($${index}::text[]) AS r(ref) WHERE CASE WHEN r.ref ~ '^[0-9]+$' THEN COALESCE(${column}::text,'') ~ ('(^|[^0-9])'||r.ref||'($|[^0-9])') ELSE strpos(COALESCE(${column}::text,''),r.ref)>0 END)`;
const knowledgeReferences=`(
    (d.title||' '||d.body||' '||d.source||' '||d.access_scope::text) ~ ('(^|[^0-9])'||$2||'($|[^0-9])') OR
    EXISTS(SELECT 1 FROM knowledge_document_revisions r WHERE r.guild_id=d.guild_id AND r.document_id=d.id AND (r.title||' '||r.body||' '||r.source||' '||r.access_scope::text) ~ ('(^|[^0-9])'||$2||'($|[^0-9])')) OR
    EXISTS(SELECT 1 FROM knowledge_document_drafts r WHERE r.guild_id=d.guild_id AND r.document_id=d.id AND (r.title||' '||r.body||' '||r.source||' '||r.access_scope::text) ~ ('(^|[^0-9])'||$2||'($|[^0-9])')))`;
async function collectReferences(db:QueryPort,scope:DeletionScope):Promise<PrivacyReferences>{
  if(scope.kind==='guild')return {resourceIds:[],actionIds:[],eventIds:[],aiRequestIds:[]};
  const args=[scope.guildId,scope.userId];
  const result=await db.query<{id:string}>(`WITH affected_reports AS (
      SELECT id,case_id FROM reports WHERE guild_id=$1 AND (reporter_user_id=$2 OR accused_user_id=$2)
    ), affected_cases AS (
      SELECT id FROM moderation_cases WHERE guild_id=$1 AND target_user_id=$2
      UNION SELECT case_id FROM affected_reports
    ), affected_evidence AS (
      SELECT id,report_id,case_id,message_id FROM report_evidence WHERE guild_id=$1 AND
      (report_id IN (SELECT id FROM affected_reports) OR case_id IN (SELECT id FROM affected_cases) OR
       id IN (SELECT evidence_id FROM evidence_assets WHERE guild_id=$1 AND uploaded_by=$2))
    ), affected_warnings AS (
      SELECT id FROM warnings WHERE guild_id=$1 AND (user_id=$2 OR report_id IN (SELECT id FROM affected_reports))
    )
    SELECT id::text FROM affected_cases
    UNION SELECT id::text FROM affected_reports
    UNION SELECT id::text FROM affected_warnings
    UNION SELECT id::text FROM appeals WHERE guild_id=$1 AND (appellant_user_id=$2 OR report_id IN (SELECT id FROM affected_reports))
    UNION SELECT id::text FROM jail_records WHERE guild_id=$1 AND user_id=$2
    UNION SELECT id::text FROM affected_evidence
    UNION SELECT case_id::text FROM affected_evidence WHERE case_id IS NOT NULL
    UNION SELECT report_id::text FROM affected_evidence WHERE report_id IS NOT NULL
    UNION SELECT message_id FROM affected_evidence WHERE message_id IS NOT NULL
    UNION SELECT message_id FROM incident_evidence_keys WHERE guild_id=$1 AND case_id IN (SELECT id FROM affected_cases)
    UNION SELECT id::text FROM evidence_assets WHERE guild_id=$1 AND (uploaded_by=$2 OR report_id IN (SELECT id FROM affected_reports))
    UNION SELECT id::text FROM community_events WHERE guild_id=$1 AND created_by=$2
    UNION SELECT id::text FROM community_polls WHERE guild_id=$1 AND created_by=$2
    UNION SELECT id::text FROM giveaways WHERE guild_id=$1 AND created_by=$2
    UNION SELECT id::text FROM minigame_sessions WHERE guild_id=$1 AND created_by=$2
    UNION SELECT id::text FROM tickets WHERE guild_id=$1 AND requester_user_id=$2
    UNION SELECT id::text FROM confessions WHERE guild_id=$1 AND author_user_id=$2
    UNION SELECT b.batch_id::text FROM legacy_batch_members b JOIN legacy_import_records r USING(guild_id,source_namespace,source_key) WHERE b.guild_id=$1 AND r.user_id=$2
    UNION SELECT d.id::text FROM knowledge_documents d WHERE d.guild_id=$1 AND ${knowledgeReferences}`,args);
  const resourceIds=[...new Set([scope.userId,...result.rows.map(r=>r.id)])];
  const actionIds=(await db.query<{id:string}>(`SELECT action_id::text id FROM action_executions WHERE guild_id=$1 AND
    (target=$2 OR actor->>'id'=$2 OR ${matchesRefs('desired_state',3)} OR ${matchesRefs('idempotency_key',3)})`,[...args,resourceIds])).rows.map(r=>r.id);
  const eventIds=(await db.query<{id:string}>(`SELECT event_id::text id FROM outbox_events WHERE guild_id=$1 AND
    (actor->>'id'=$2 OR entity_id=ANY($3::text[]) OR ${matchesRefs('payload',3)})`,[...args,[...resourceIds,...actionIds]])).rows.map(r=>r.id);
  const aiRequestIds=(await db.query<{id:string}>(`SELECT request_id id FROM ai_admissions WHERE guild_id=$1 AND user_id=$2
    UNION SELECT request_id::text id FROM ai_structured_jobs WHERE guild_id=$1 AND (actor_id=$2 OR resource_id::text=ANY($3::text[]))`,[...args,resourceIds])).rows.map(r=>r.id);
  return {resourceIds,actionIds,eventIds,aiRequestIds};
}
async function purgeMember(c:PoolClient,guildId:string,userId:string):Promise<void>{
  const scope={kind:'member' as const,guildId,userId},args=[guildId,userId];
  const refs=await collectReferences(c,scope);
  const allRefs=[...refs.resourceIds,...refs.actionIds,...refs.eventIds,...refs.aiRequestIds];
  // Receipts and asynchronous work must not expose data or replay effects
  // through references after the owning rows are removed.
  await c.query('DELETE FROM action_confirmations WHERE guild_id=$1 AND actor_id=$2',args);
  await c.query(`DELETE FROM idempotency_records WHERE guild_id=$1 AND (actor_id=$2 OR ${matchesRefs('key',3)} OR ${matchesRefs('result',3)})`,[...args,allRefs]);
  await c.query('DELETE FROM event_reminders WHERE guild_id=$1 AND (user_id=$2 OR action_id::text=ANY($3::text[]))',[...args,refs.actionIds]);
  await c.query('DELETE FROM outbox_events WHERE guild_id=$1 AND event_id::text=ANY($2::text[])',[guildId,refs.eventIds]);
  await c.query('DELETE FROM action_executions WHERE guild_id=$1 AND action_id::text=ANY($2::text[])',[guildId,refs.actionIds]);
  await c.query('DELETE FROM ai_admissions WHERE guild_id=$1 AND (user_id=$2 OR request_id=ANY($3::text[]))',[...args,refs.aiRequestIds]);
  await c.query('DELETE FROM ai_structured_jobs WHERE guild_id=$1 AND (actor_id=$2 OR resource_id::text=ANY($3::text[]))',[...args,refs.resourceIds]);
  await c.query('DELETE FROM ai_analysis_cache WHERE guild_id=$1 AND ($2=ANY(subject_ids) OR source_ids && $3::text[])',[...args,refs.resourceIds]);
  await c.query(`UPDATE audit_logs SET actor_kind='system',actor_id='deleted',resource_id='redacted',
    request_id='privacy:'||id::text,before_after='{}'::jsonb WHERE guild_id=$1 AND
    (actor_id=$2 OR resource_id=ANY($3::text[]) OR ${matchesRefs('before_after',3)} OR ${matchesRefs('request_id',3)})`,[...args,allRefs]);
  // Keep other users' immutable monetary amounts. Redact linked metadata;
  // do not issue compensating credit/debit or reopen a reward.
  await c.query(`UPDATE coin_transactions SET reason='Deleted subject reference',source_id='privacy:'||id::text,
    idempotency_key='privacy:'||id::text WHERE guild_id=$1 AND wallet_user_id<>$2 AND
    (${matchesRefs('source_id',3)} OR ${matchesRefs('idempotency_key',3)} OR ${matchesRefs('reason',3)})`,[...args,allRefs]);
  // Invalidate surviving case/report snapshots before removing evidence.
  // A repeated purge does not advance the versions again.
  await c.query(`UPDATE moderation_cases SET version=version+1 WHERE guild_id=$1 AND target_user_id<>$2 AND
    (id IN (SELECT case_id FROM reports WHERE guild_id=$1 AND reporter_user_id=$2) OR
     id IN (SELECT e.case_id FROM report_evidence e JOIN evidence_assets a ON a.guild_id=e.guild_id AND a.evidence_id=e.id WHERE e.guild_id=$1 AND a.uploaded_by=$2))`,args);
  await c.query(`UPDATE reports SET version=version+1,updated_at=now() WHERE guild_id=$1 AND reporter_user_id<>$2 AND accused_user_id<>$2 AND
    (case_id IN (SELECT case_id FROM reports WHERE guild_id=$1 AND reporter_user_id=$2) OR
     id IN (SELECT report_id FROM evidence_assets WHERE guild_id=$1 AND uploaded_by=$2))`,args);
  // Delete attached evidence owned by the uploader, including its pointer.
  await c.query('DELETE FROM report_evidence WHERE guild_id=$1 AND id IN (SELECT evidence_id FROM evidence_assets WHERE guild_id=$1 AND uploaded_by=$2)',args);
  // Preserve another member's established warning/jail if its reporter is
  // erased, but unlink the report and remove the reporter-authored reason.
  await c.query(`UPDATE warnings SET report_id=NULL,source_key='privacy:'||id::text,reason='Deleted report evidence'
    WHERE guild_id=$1 AND user_id<>$2 AND report_id IN
      (SELECT id FROM reports WHERE guild_id=$1 AND reporter_user_id=$2)`,args);
  // Remove feedback derived from cases involving the erased subject.
  await c.query('DELETE FROM feedback_records WHERE guild_id=$1 AND case_id::text=ANY($2::text[])',[guildId,refs.resourceIds]);
  await c.query(`DELETE FROM report_evidence WHERE guild_id=$1 AND report_id IN
    (SELECT id FROM reports WHERE guild_id=$1 AND reporter_user_id=$2)`,args);
  // Case-level message fingerprints may originate in the deleted report.
  // Keep independently established sanction state, not associated evidence.
  await c.query(`DELETE FROM incident_evidence_keys WHERE guild_id=$1 AND case_id IN
    (SELECT case_id FROM reports WHERE guild_id=$1 AND reporter_user_id=$2)`,args);
  await c.query(`DELETE FROM incident_evidence_digests WHERE guild_id=$1 AND case_id IN
    (SELECT case_id FROM reports WHERE guild_id=$1 AND reporter_user_id=$2)`,args);
  await c.query(`DELETE FROM report_evidence WHERE guild_id=$1 AND report_id IS NULL AND case_id IN
    (SELECT case_id FROM reports WHERE guild_id=$1 AND reporter_user_id=$2)`,args);
  await c.query(`UPDATE reports SET reviewed_by=CASE WHEN reviewed_by=$2 THEN NULL ELSE reviewed_by END,
    assigned_to=CASE WHEN assigned_to=$2 THEN NULL ELSE assigned_to END,
    resolution_reason=CASE WHEN reviewed_by=$2 THEN NULL ELSE resolution_reason END
    WHERE guild_id=$1 AND (reviewed_by=$2 OR assigned_to=$2)`,args);
  await c.query("UPDATE moderation_cases SET reviewer=NULL,review_reason=NULL WHERE guild_id=$1 AND reviewer=$2",args);
  await c.query("UPDATE warnings SET actor_id='deleted',reason='Deleted actor attribution' WHERE guild_id=$1 AND actor_id=$2",args);
  await c.query("UPDATE warnings SET revoked_by=NULL,revoke_reason=NULL WHERE guild_id=$1 AND revoked_by=$2",args);
  await c.query("UPDATE jail_records SET actor_id='deleted',reason='Deleted actor attribution' WHERE guild_id=$1 AND actor_id=$2",args);
  await c.query("UPDATE appeals SET reviewer=NULL,outcome_reason=NULL WHERE guild_id=$1 AND reviewer=$2",args);
  // Preserve legacy cross-batch dedup for other members, while no longer
  // retaining the deleted member's source record or original batch digest.
  await c.query(`UPDATE legacy_import_batches SET summary='{"redacted":true}'::jsonb,manifest_sha256=repeat('0',64)
    WHERE guild_id=$1 AND batch_id IN (
      SELECT b.batch_id FROM legacy_batch_members b JOIN legacy_import_records r USING(guild_id,source_namespace,source_key)
      WHERE b.guild_id=$1 AND r.user_id=$2)`,args);
  await c.query('UPDATE counting_state SET last_user_id=NULL,version=version+1 WHERE guild_id=$1 AND last_user_id=$2',args);
  // Engagement content authored by the deleted member is removed. Entry
  // cascades do not mint a replacement giveaway or game reward.
  for(const table of ['community_events','community_polls','giveaways','minigame_sessions'] as const){
    await c.query('DELETE FROM '+table+' WHERE guild_id=$1 AND created_by=$2',args);
  }
  await c.query('UPDATE tickets SET assignee_user_id=NULL,version=version+1 WHERE guild_id=$1 AND assignee_user_id=$2',args);
  await c.query('UPDATE confessions SET reviewer_id=NULL,version=version+1 WHERE guild_id=$1 AND reviewer_id=$2',args);
  await c.query(`DELETE FROM engagement_receipts WHERE guild_id=$1 AND (user_id=$2 OR ${matchesRefs('result',3)} OR ${matchesRefs('source_id',3)})`,[...args,allRefs]);
  // Guild-owned configuration survives, without staff identity attribution.
  await c.query("UPDATE rule_versions SET created_by='deleted' WHERE guild_id=$1 AND created_by=$2",args);
  await c.query("UPDATE personalities SET created_by='deleted' WHERE guild_id=$1 AND created_by=$2",args);
  await c.query("UPDATE xp_seasons SET created_by='deleted' WHERE guild_id=$1 AND created_by=$2",args);
  await c.query("UPDATE evaluation_runs SET approval_status='revoked',approved_by=NULL,approved_at=NULL WHERE guild_id=$1 AND approved_by=$2",args);
  await c.query("UPDATE ai_providers SET approval=NULL,enabled=false,config_version=config_version+1 WHERE guild_id=$1 AND approval->>'approvedBy'=$2",args);
  // Approved knowledge documents have no member author field. Remove any
  // document/revision/draft containing an explicit subject identifier.
  await c.query(`DELETE FROM knowledge_documents d WHERE d.guild_id=$1 AND ${knowledgeReferences}`,args);
  // Explicitly remove jails before warnings/cases for non-cascading trigger FK.
  await c.query('DELETE FROM jail_records WHERE guild_id=$1 AND user_id=$2',args);
  // Reporter-owned reports cascade without removing the surviving warning
  // (unlinked above). Remove now-orphaned report cases without sanctions.
  await c.query(`DELETE FROM moderation_cases m WHERE m.guild_id=$1 AND m.target_user_id<>$2
    AND m.id IN (SELECT case_id FROM reports WHERE guild_id=$1 AND reporter_user_id=$2)
    AND NOT EXISTS(SELECT 1 FROM reports r WHERE r.guild_id=m.guild_id AND r.case_id=m.id AND r.reporter_user_id<>$2)
    AND NOT EXISTS(SELECT 1 FROM warnings w WHERE w.guild_id=m.guild_id AND w.case_id=m.id)`,args);
  // All directly-owned relational tables (wallet, XP, consent, registrations,
  // votes, legacy source mappings, reports, etc.) cascade from guild_members.
  await c.query('DELETE FROM guild_members WHERE guild_id=$1 AND user_id=$2',args);
  // Dashboard identity is global. Keep sessions for other active guilds;
  // otherwise remove all sessions for this now-unassociated member.
  await c.query(`DELETE FROM dashboard_sessions s WHERE s.user_id=$1 AND NOT EXISTS(
    SELECT 1 FROM guild_members m JOIN guilds g ON g.id=m.guild_id AND g.active WHERE m.user_id=s.user_id AND m.status='active')`,[userId]);
}
async function purgeGuild(c:PoolClient,guildId:string):Promise<void>{
  // Session rows are global; preserve identities active in another guild.
  await c.query(`DELETE FROM dashboard_sessions s WHERE EXISTS(SELECT 1 FROM guild_members m WHERE m.guild_id=$1 AND m.user_id=s.user_id)
    AND NOT EXISTS(SELECT 1 FROM guild_members m JOIN guilds g ON g.id=m.guild_id AND g.active WHERE m.guild_id<>$1 AND m.user_id=s.user_id AND m.status='active')`,[guildId]);
  // Explicit order for RESTRICT/NO ACTION edges before cascading guild rows.
  await c.query('DELETE FROM inventory WHERE guild_id=$1',[guildId]);
  await c.query('DELETE FROM jail_records WHERE guild_id=$1',[guildId]);
  await c.query('DELETE FROM event_reminders WHERE guild_id=$1',[guildId]);
  await c.query('DELETE FROM guilds WHERE id=$1',[guildId]);
}

export class PrivacyDeletionService{
  readonly ledger:PgDeletionLedger;
  constructor(private readonly db:Database,private readonly transient:PrivacyTransientPurge,private readonly clock:()=>Date=()=>new Date()){
    this.ledger=new PgDeletionLedger(db);
  }
  async request(input:{scope:DeletionScope;deletionId:string;authorize:(scope:DeletionScope)=>Promise<boolean>}):Promise<DeletionEntry>{
    validateScope(input.scope);
    if(!uuidSchema.safeParse(input.deletionId).success)throw new AppError('VALIDATION','Invalid deletion request');
    if(!await input.authorize(input.scope))throw new AppError('FORBIDDEN','Deletion not authorized');
    return this.ledger.record({deletionId:input.deletionId,scope:input.scope,requestedAt:this.clock()});
  }
  private async read(deletionId:string):Promise<DeletionEntry>{
    if(!uuidSchema.safeParse(deletionId).success)throw new AppError('VALIDATION','Invalid deletion request');
    const row=(await this.db.query<EntryRow>('SELECT '+entryColumns+' FROM deletion_ledger WHERE deletion_id=$1',[deletionId])).rows[0];
    if(!row)throw new AppError('NOT_FOUND','Deletion request not found');
    return entryFromRow(row);
  }
  async process(deletionId:string,options:{reapply?:boolean}={}):Promise<DeletionEntry>{
    const entry=await this.read(deletionId);
    if(entry.completedAt&&!options.reapply)return entry;
    // Tombstone is committed before any cleanup. Transient cleanup runs
    // outside the database transaction; any failure leaves request pending.
    const refs=await collectReferences(this.db,entry.scope);
    await this.transient.purge(entry.scope,refs);
    return this.db.transaction(async client=>{
      // Exclusive guild fence serializes every cooperating mutation during
      // relational erasure, including references authored by other members.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['rabbit:privacy:guild:'+entry.scope.guildId]);
      const row=(await client.query<EntryRow>('SELECT '+entryColumns+' FROM deletion_ledger WHERE deletion_id=$1 FOR UPDATE',[deletionId])).rows[0];
      if(!row)throw new AppError('NOT_FOUND','Deletion request not found');
      const current=entryFromRow(row);
      if(current.completedAt&&!options.reapply)return current;
      if(current.scope.kind==='guild')await purgeGuild(client,current.scope.guildId);
      else await purgeMember(client,current.scope.guildId,current.scope.userId);
      // Completion and relational purge commit together. Restore retains the
      // authoritative completion timestamp where available.
      const completedAt=current.completedAt??this.clock();
      await client.query('UPDATE deletion_ledger SET completed_at=$2 WHERE deletion_id=$1',[deletionId,completedAt]);
      return {...current,completedAt};
    });
  }
  async processPending(limit=10):Promise<{completed:number;pending:number}>{
    if(!Number.isInteger(limit)||limit<1||limit>100)throw new AppError('VALIDATION','Invalid deletion batch size');
    const rows=(await this.db.query<{deletion_id:string}>('SELECT deletion_id FROM deletion_ledger WHERE completed_at IS NULL ORDER BY requested_at,deletion_id LIMIT $1',[limit])).rows;
    let completed=0,pending=0;
    for(const row of rows){
      try{await this.process(row.deletion_id);completed++;}
      catch{pending++;} // no raw DB or Discord data in logs/response
    }
    return {completed,pending};
  }
  // Caller must keep all application processors/traffic disabled and supply
  // the authoritative ledger from OUTSIDE the restored database snapshot.
  async restore(authoritative:DeletionLedger):Promise<number>{
    let cursor:string|null=null,count=0;
    const seen=new Set<string>();
    do{
      const page=await authoritative.list(cursor,100);
      if(page.entries.length>100||(page.nextCursor!==null&&seen.has(page.nextCursor)))throw new Error('Invalid authoritative ledger page');
      for(const entry of page.entries){
        await this.ledger.record({deletionId:entry.deletionId,scope:entry.scope,requestedAt:entry.requestedAt});
        await this.process(entry.deletionId,{reapply:true});
        if(entry.completedAt)await this.db.query('UPDATE deletion_ledger SET completed_at=$2 WHERE deletion_id=$1',[entry.deletionId,entry.completedAt]);
        count++;
      }
      cursor=page.nextCursor;
      if(cursor!==null)seen.add(cursor);
    }while(cursor!==null);
    return count;
  }
}
