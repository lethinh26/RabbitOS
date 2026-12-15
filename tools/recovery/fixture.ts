import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {Database} from '@rabbit/database';
import {createSession,type PrivacyTransientPurge,PgSessionStore} from '@rabbit/security';
import {importLegacy} from '../legacy-migration/index.js';

export const G='100000000000000001',H='100000000000000002',K='100000000000000003';
export const U='200000000000000001',V='200000000000000002',W='200000000000000003';
const CH='300000000000000001',MSG='400000000000000001';
export const memberScope={kind:'member' as const,guildId:G,userId:U};
export const guildScope={kind:'guild' as const,guildId:K};
// Only for isolated, offline synthetic DBs created by the rehearsal.
// No workers, bot, Redis or external assets are connected to those DBs.
export const offlineSyntheticPurge:PrivacyTransientPurge={async purge(){/* No transient resources in these fixtures. */}};

export async function seedRecoveryFixture(db:Database){
  for(const guildId of [G,H,K])await db.upsertGuild({id:guildId,name:'Synthetic recovery guild'});
  for(const [guildId,userId] of [[G,U],[G,V],[H,U],[K,W]] as const){
    await db.upsertMember({guildId,userId,displayName:'Synthetic fixture'});
  }
  const batchId=randomUUID();
  await importLegacy(db,{synthetic:true,guildId:G,sourceNamespace:'recovery-fixture',snapshotAt:'2026-01-01T00:00:00Z',timezone:'UTC',
    members:[{sourceId:'a',userId:U,level:1,xp:'5',balance:'0',warnings:[]},
      {sourceId:'b',userId:V,level:2,xp:'5',balance:'100',warnings:[]}]},G,batchId);
  const sessions=new PgSessionStore(db);
  await createSession(sessions,{userId:U,now:new Date(),ttlSeconds:3600});
  await createSession(sessions,{userId:W,now:new Date(),ttlSeconds:3600});
  const caseV=randomUUID(),reportV=randomUUID(),warningV=randomUUID(),jailV=randomUUID();
  const caseU=randomUUID(),reportU=randomUUID(),warningU=randomUUID(),jailU=randomUUID();
  const evidenceId=randomUUID(),assetId=randomUUID(),eventId=randomUUID(),actionId=randomUUID(),outboxId=randomUUID();
  const auditId=randomUUID(),keepAudit=randomUUID(),aiId=randomUUID(),docId=randomUUID(),confessionId=randomUUID();
  await db.transaction(async c=>{
    await c.query("INSERT INTO memory_consents(guild_id,user_id,notice_version,enabled) VALUES($1,$2,'fixture-v1',true)",[G,U]);
    await c.query("INSERT INTO user_preferences(guild_id,user_id,key,value,normalized_value) VALUES($1,$2,'preferred_name','Synthetic private name','synthetic private name')",[G,U]);
    await c.query("INSERT INTO memory_consents(guild_id,user_id,notice_version,enabled) VALUES($1,$2,'fixture-v1',true)",[H,U]);
    for(const [caseId,reportId,warningId,jailId,target,reporter] of [[caseV,reportV,warningV,jailV,V,U],[caseU,reportU,warningU,jailU,U,V]] as const){
      await c.query("INSERT INTO moderation_cases(guild_id,id,target_user_id,origin,status,reviewer,review_reason) VALUES($1,$2,$3,'report','confirmed',$4,'Synthetic review')",[G,caseId,target,reporter]);
      await c.query("INSERT INTO reports(guild_id,id,reporter_user_id,accused_user_id,case_id,reason,status) VALUES($1,$2,$3,$4,$5,'Synthetic private report','accepted')",[G,reportId,reporter,target,caseId]);
      await c.query("INSERT INTO warnings(guild_id,id,user_id,case_id,report_id,source_key,rule_id,rule_version,actor_id,reason) VALUES($1,$2,$3,$4,$5,$6,'RULE',1,$7,'Synthetic private reason')",[G,warningId,target,caseId,reportId,'fixture:'+reportId,reporter]);
      await c.query('UPDATE reports SET warning_id=$3 WHERE guild_id=$1 AND id=$2',[G,reportId,warningId]);
      await c.query("INSERT INTO jail_records(guild_id,id,user_id,trigger_warning_id,reason,actor_id,status,release_due_at) VALUES($1,$2,$3,$4,'Synthetic historical jail',$5,'active',now()+interval '5 minutes')",[G,jailId,target,warningId,reporter]);
      await c.query("INSERT INTO incident_evidence_keys(guild_id,target_user_id,channel_id,message_id,case_id) VALUES($1,$2,$3,$4,$5)",[G,target,CH,MSG,caseId]);
    }
    await c.query("INSERT INTO report_evidence(guild_id,id,report_id,case_id,evidence_type,storage_ref,checksum,expires_at) VALUES($1,$2,$3,$4,'attachment',$5,$6,now()+interval '1 day')",[G,evidenceId,reportV,caseV,assetId,'a'.repeat(64)]);
    await c.query("INSERT INTO evidence_assets(guild_id,id,report_id,evidence_id,uploaded_by,mime,width,height,byte_count,sha256,key_version,nonce,tag,ciphertext) VALUES($1,$2,$3,$4,$5,'image/png',1,1,3,$6,1,$7,$8,$9)",[G,assetId,reportV,evidenceId,U,'a'.repeat(64),Buffer.alloc(12),Buffer.alloc(16),Buffer.from([1,2,3])]);
    await c.query("INSERT INTO feedback_records(guild_id,case_id,error_category,staff_outcome,expires_at) VALUES($1,$2,'fixture','correct',now()+interval '1 day')",[G,caseV]);
    await c.query("INSERT INTO community_events(guild_id,id,channel_id,title,description,starts_at,capacity,created_by) VALUES($1,$2,$3,'Synthetic event','Synthetic event body',now()+interval '1 day',10,$4)",[G,eventId,CH,U]);
    await c.query('INSERT INTO event_registrations(guild_id,event_id,user_id,reminder) VALUES($1,$2,$3,true)',[G,eventId,V]);
    await c.query("INSERT INTO action_executions(guild_id,action_id,idempotency_key,action_type,target,desired_state,actor) VALUES($1,$2,$3,'event.reminder',$4,$5,$6)",[G,actionId,'event:'+eventId,V,{eventId},{kind:'system',id:'system'}]);
    await c.query("INSERT INTO event_reminders(guild_id,event_id,user_id,due_at,status,action_id) VALUES($1,$2,$3,now(),'queued',$4)",[G,eventId,V,actionId]);
    await c.query("INSERT INTO outbox_events(guild_id,event_id,type,entity_id,actor,correlation_id,payload) VALUES($1,$2,'fixture.event',$3,$4,$5,$6)",[G,outboxId,eventId,{kind:'member',id:U},randomUUID(),{actionId}]);
    await c.query("INSERT INTO counting_state(guild_id,channel_id,last_user_id,next_value) VALUES($1,$2,$3,5)",[G,CH,U]);
    await c.query("INSERT INTO confessions(guild_id,id,author_user_id,channel_id,content,status,reviewer_id,expires_at) VALUES($1,$2,$3,$4,'Synthetic private confession','approved',$5,now()+interval '1 day')",[G,confessionId,U,CH,V]);
    await c.query("INSERT INTO tickets(guild_id,requester_user_id,source_channel_id,subject,assignee_user_id,expires_at) VALUES($1,$2,$3,'Synthetic ticket',$4,now()+interval '1 day')",[G,V,CH,U]);
    await c.query("INSERT INTO afk_states(guild_id,user_id) VALUES($1,$2)",[G,U]);
    await c.query("INSERT INTO ai_analysis_cache(guild_id,fingerprint,subject_ids,source_ids,verdicts,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '1 minute')",[G,'b'.repeat(64),[U,V],[MSG],JSON.stringify([{verdict:'uncertain'}])]);
    await c.query("INSERT INTO ai_analysis_cache(guild_id,fingerprint,subject_ids,source_ids,verdicts,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '1 minute')",[G,'c'.repeat(64),[V],[MSG],JSON.stringify([{verdict:'uncertain'}])]);
    await c.query("INSERT INTO ai_structured_jobs(guild_id,request_id,actor_id,kind,resource_id,revision,config_version,policy_version,deadline_at) VALUES($1,$2,$3,'report',$4,1,1,1,now()+interval '1 minute')",[G,aiId,V,reportV]);
    await c.query("INSERT INTO knowledge_documents(guild_id,id,title,body,source,license,access_scope) VALUES($1,$2,'Synthetic doc',$3,'fixture','fixture','{}')",[G,docId,'Explicit synthetic subject '+U]);
    await c.query("INSERT INTO audit_logs(guild_id,id,actor_kind,actor_id,action,resource_type,resource_id,request_id,before_after,outcome) VALUES($1,$2,'staff',$3,'fixture.review','report',$4,'fixture-request',$5,'success')",[G,auditId,V,reportV,{subjectId:U}]);
    await c.query("INSERT INTO audit_logs(guild_id,id,actor_kind,actor_id,action,resource_type,resource_id,request_id,before_after,outcome) VALUES($1,$2,'member',$3,'fixture.unrelated','member',$3,'unrelated','{}','success')",[H,keepAudit,U]);
    await c.query("INSERT INTO idempotency_records(guild_id,actor_id,key,operation,request_hash,result) VALUES($1,$2,'fixture','fixture','hash',$3)",[G,V,{reportId:reportV}]);
    await c.query("INSERT INTO rule_versions(guild_id,version,status,rules,created_by) VALUES($1,1,'active','[]',$2)",[G,U]);
    await c.query("INSERT INTO xp_seasons(guild_id,name,starts_at,ends_at,created_by) VALUES($1,'Fixture',now(),now()+interval '1 day',$2)",[G,U]);
  });
  return {batchId,caseV,reportV,warningV,jailV,caseU,reportU,warningU,jailU,evidenceId,assetId,eventId,actionId,outboxId,auditId,keepAudit,aiId,docId,confessionId};
}
export type RecoveryFixture=Awaited<ReturnType<typeof seedRecoveryFixture>>;
export async function assertBefore(db:Database,f:RecoveryFixture){
  assert.equal((await db.query('SELECT 1 FROM guild_members WHERE guild_id=$1 AND user_id=$2',[G,U])).rowCount,1);
  assert.equal((await db.query('SELECT 1 FROM evidence_assets WHERE guild_id=$1 AND id=$2',[G,f.assetId])).rowCount,1);
  assert.equal((await db.query('SELECT 1 FROM ai_analysis_cache WHERE guild_id=$1',[G])).rowCount,2);
  assert.equal((await db.query('SELECT 1 FROM guilds WHERE id=$1',[K])).rowCount,1);
}
export async function assertErased(db:Database,f:RecoveryFixture){
  const none=async(sql:string,args:unknown[])=>assert.equal((await db.query(sql,args)).rowCount,0,sql);
  await none('SELECT 1 FROM guild_members WHERE guild_id=$1 AND user_id=$2',[G,U]);
  for(const table of ['member_levels','wallets','memory_consents','user_preferences','rank_card_settings','afk_states','legacy_import_records']){
    await none('SELECT 1 FROM '+table+' WHERE guild_id=$1 AND user_id=$2',[G,U]);
  }
  for(const [table,id] of [['reports',f.reportV],['reports',f.reportU],['warnings',f.warningU],['jail_records',f.jailU],
    ['moderation_cases',f.caseU],['evidence_assets',f.assetId],['report_evidence',f.evidenceId],['community_events',f.eventId],
    ['confessions',f.confessionId],['knowledge_documents',f.docId]] as const)await none('SELECT 1 FROM '+table+' WHERE guild_id=$1 AND id=$2',[G,id]);
  await none('SELECT 1 FROM event_reminders WHERE guild_id=$1 AND event_id=$2',[G,f.eventId]);
  await none('SELECT 1 FROM action_executions WHERE guild_id=$1 AND action_id=$2',[G,f.actionId]);
  await none('SELECT 1 FROM outbox_events WHERE guild_id=$1 AND event_id=$2',[G,f.outboxId]);
  await none('SELECT 1 FROM ai_structured_jobs WHERE guild_id=$1 AND request_id=$2',[G,f.aiId]);
  await none('SELECT 1 FROM ai_analysis_cache WHERE guild_id=$1',[G]);
  await none('SELECT 1 FROM feedback_records WHERE guild_id=$1 AND case_id=$2',[G,f.caseV]);
  await none('SELECT 1 FROM incident_evidence_digests WHERE guild_id=$1 AND case_id=$2',[G,f.caseV]);
  await none('SELECT 1 FROM idempotency_records WHERE guild_id=$1 AND key=$2',[G,'fixture']);
  await none('SELECT 1 FROM guilds WHERE id=$1',[K]);
  await none('SELECT 1 FROM dashboard_sessions WHERE user_id=$1',[W]);
  assert.equal((await db.query('SELECT 1 FROM dashboard_sessions WHERE user_id=$1',[U])).rowCount,1);
  assert.equal((await db.query('SELECT 1 FROM memory_consents WHERE guild_id=$1 AND user_id=$2',[H,U])).rowCount,1);
  assert.equal((await db.query('SELECT 1 FROM audit_logs WHERE guild_id=$1 AND id=$2 AND actor_id=$3',[H,f.keepAudit,U])).rowCount,1);
  const audit=(await db.query('SELECT actor_id,resource_id,before_after FROM audit_logs WHERE guild_id=$1 AND id=$2',[G,f.auditId])).rows[0];
  assert.deepEqual(audit,{actor_id:'deleted',resource_id:'redacted',before_after:{}});
  const warning=(await db.query('SELECT report_id,actor_id,reason,status FROM warnings WHERE guild_id=$1 AND id=$2',[G,f.warningV])).rows[0];
  assert.deepEqual(warning,{report_id:null,actor_id:'deleted',reason:'Deleted actor attribution',status:'active'});
  assert.equal((await db.query('SELECT version FROM moderation_cases WHERE guild_id=$1 AND id=$2',[G,f.caseV])).rows[0]?.version,2);
  assert.equal((await db.query("SELECT 1 FROM jail_records WHERE guild_id=$1 AND id=$2 AND status='active'",[G,f.jailV])).rowCount,1);
  assert.equal((await db.query<{balance:string}>('SELECT balance FROM wallets WHERE guild_id=$1 AND user_id=$2',[G,V])).rows[0]?.balance,'100');
  assert.equal((await db.query('SELECT 1 FROM coin_transactions WHERE guild_id=$1 AND wallet_user_id=$2',[G,V])).rowCount,1);
  assert.equal((await db.query('SELECT 1 FROM legacy_import_records WHERE guild_id=$1 AND user_id=$2',[G,V])).rowCount,1);
  assert.deepEqual((await db.query('SELECT summary,manifest_sha256 FROM legacy_import_batches WHERE guild_id=$1 AND batch_id=$2',[G,f.batchId])).rows[0],{summary:{redacted:true},manifest_sha256:'0'.repeat(64)});
  assert.equal((await db.query('SELECT last_user_id FROM counting_state WHERE guild_id=$1 AND channel_id=$2',[G,CH])).rows[0]?.last_user_id,null);
  assert.equal((await db.query('SELECT assignee_user_id FROM tickets WHERE guild_id=$1 AND requester_user_id=$2',[G,V])).rows[0]?.assignee_user_id,null);
  assert.equal((await db.query('SELECT created_by FROM rule_versions WHERE guild_id=$1 AND version=1',[G])).rows[0]?.created_by,'deleted');
  assert.equal((await db.query('SELECT created_by FROM xp_seasons WHERE guild_id=$1',[G])).rows[0]?.created_by,'deleted');
  await assert.rejects(db.upsertMember({guildId:G,userId:U}),/deleted/);
  await assert.rejects(db.upsertGuild({id:K,name:'Should be fenced'}),/deleted/);
}
