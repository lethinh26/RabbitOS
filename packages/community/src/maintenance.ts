import { AppError,guildSettingsSchema,type Actor } from '@rabbit/contracts';
import { acquireDataFence,type PoolClient } from '@rabbit/database';
import { CommunityActivities } from './activities';
import { first,validateLimit } from './core';

const RECEIPT_RETENTION_MS=7*86400000;
const REDACTED='[retention expired]';
const deletedGuard=(alias:string,userColumn:string)=>"NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id="+alias+".guild_id AND (d.scope_kind='guild' OR d.user_id="+alias+"."+userColumn+"))";
type Subject={guild_id:string;id:string;user_id:string};
type Ticket={id:string;requester_user_id:string;assignee_user_id:string|null;channel_id:string|null;subject:string;status:string;version:number;expires_at:Date;retention_purged_at:Date|null};
type Action={action_id:string;action_type:string;status:string;attempts:number;lease_until:Date|null};

export interface DomainRetentionResult {
  receipts:number;confessions:number;evidence:number;warningsExpired:number;warningsRedacted:number;ticketsRedacted:number;ticketsQueued:number;ticketsPurged:number;
}
export class CommunityMaintenance extends CommunityActivities {
  // Retention does not bypass an accepted deletion tombstone. The deletion
  // worker owns those scopes. Shared privacy locks and member row order
  // serialize cleanup with production writes.
  private async retained<T>(guildId:string,users:string[],fn:(c:PoolClient)=>Promise<T>,fallback:T):Promise<T>{
    try{return await this.db.transaction(async c=>{
      const ids=[...new Set(users)].sort();
      await acquireDataFence(c,guildId,ids);
      await c.query('SELECT id FROM guilds WHERE id=$1 FOR SHARE',[guildId]);
      if(ids.length)await c.query('SELECT user_id FROM guild_members WHERE guild_id=$1 AND user_id=ANY($2::text[]) ORDER BY user_id FOR UPDATE',[guildId,ids]);
      return fn(c);
    });}catch(e){if(e instanceof AppError&&['FORBIDDEN','NOT_FOUND'].includes(e.code))return fallback;throw e;}
  }
  private async expireReceipt(c:PoolClient,guildId:string,operationPrefix:string,id:string){
    await c.query("UPDATE idempotency_records SET result='{\"retentionExpired\":true}'::jsonb WHERE guild_id=$1 AND operation LIKE $2 AND result->>'id'=$3",[guildId,operationPrefix+'%',id]);
  }
  private async cancelActions(c:PoolClient,guildId:string,ids:string[]){
    if(!ids.length)return;
    await c.query("UPDATE action_executions SET status='cancelled',lease_token=NULL,lease_until=NULL,updated_at=now() WHERE guild_id=$1 AND action_id=ANY($2::uuid[]) AND status='requested' AND attempts=0",[guildId,ids]);
    await c.query("UPDATE outbox_events SET status='cancelled',lease_token=NULL,lease_until=NULL WHERE guild_id=$1 AND payload->>'actionId'=ANY($2::text[]) AND status='pending'",[guildId,ids]);
  }
  private async purgeReceipts(size:number,now:Date):Promise<number>{
    const cutoff=new Date(+now-RECEIPT_RETENTION_MS);
    const rows=await this.db.query<{guild_id:string;user_id:string;module:string;source_id:string}>("SELECT r.guild_id,r.user_id,r.module,r.source_id FROM engagement_receipts r WHERE r.created_at<=$1 AND "+deletedGuard('r','user_id')+" ORDER BY r.created_at,r.guild_id,r.module,r.source_id LIMIT $2",[cutoff,size]);
    let count=0;
    for(const r of rows.rows)count+=await this.retained(r.guild_id,[r.user_id],async c=>
      (await c.query('DELETE FROM engagement_receipts WHERE guild_id=$1 AND module=$2 AND source_id=$3 AND user_id=$4 AND created_at<=$5',[r.guild_id,r.module,r.source_id,r.user_id,cutoff])).rowCount??0,0);
    return count;
  }
  private async purgeConfessions(size:number,now:Date):Promise<number>{
    const rows=await this.db.query<Subject>("SELECT c.guild_id,c.id,c.author_user_id AS user_id FROM confessions c WHERE c.expires_at<=$1 AND "+deletedGuard('c','author_user_id')+" AND NOT EXISTS(SELECT 1 FROM action_executions a WHERE a.guild_id=c.guild_id AND a.action_type='confession.publish' AND a.desired_state->>'confessionId'=c.id::text AND a.status='executing' AND a.lease_until>$1) ORDER BY c.expires_at,c.guild_id,c.id LIMIT $2",[now,size]);
    let count=0;
    for(const r of rows.rows)count+=await this.retained(r.guild_id,[r.user_id],async c=>{
      const current=(await c.query<{id:string}>('SELECT id FROM confessions WHERE guild_id=$1 AND id=$2 AND expires_at<=$3 FOR UPDATE',[r.guild_id,r.id,now])).rows[0];
      if(!current)return 0;
      const actions=(await c.query<Action>("SELECT action_id,action_type,status,attempts,lease_until FROM action_executions WHERE guild_id=$1 AND action_type='confession.publish' AND desired_state->>'confessionId'=$2 FOR UPDATE",[r.guild_id,r.id])).rows;
      if(actions.some(a=>a.status==='executing'&&a.lease_until&&a.lease_until>now))return 0;
      await this.cancelActions(c,r.guild_id,actions.map(a=>a.action_id));
      await this.expireReceipt(c,r.guild_id,'confession.',r.id);
      // Local content retention; published Discord posts have a separate lifecycle.
      return (await c.query('DELETE FROM confessions WHERE guild_id=$1 AND id=$2 AND expires_at<=$3',[r.guild_id,r.id,now])).rowCount??0;
    },0);
    return count;
  }
  private async purgeTickets(size:number,now:Date):Promise<Pick<DomainRetentionResult,'ticketsRedacted'|'ticketsQueued'|'ticketsPurged'>>{
    const result={ticketsRedacted:0,ticketsQueued:0,ticketsPurged:0};
    const rows=await this.db.query<Subject&{assignee_user_id:string|null}>(
      "SELECT t.guild_id,t.id,t.requester_user_id AS user_id,t.assignee_user_id FROM tickets t WHERE t.expires_at<=$1 AND "+deletedGuard('t','requester_user_id')+
      " AND (t.subject<>$3 OR t.retention_purged_at IS NOT NULL OR (t.channel_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM action_executions a WHERE a.guild_id=t.guild_id AND a.action_type='ticket.purge' AND a.desired_state->>'ticketId'=t.id::text))) ORDER BY t.expires_at,t.guild_id,t.id LIMIT $2",[now,size,REDACTED]);
    for(const r of rows.rows){
      const changed=await this.retained(r.guild_id,[r.user_id,...(r.assignee_user_id?[r.assignee_user_id]:[])],async c=>{
        const ret={ticketsRedacted:0,ticketsQueued:0,ticketsPurged:0};
        const row=(await c.query<Ticket>('SELECT * FROM tickets WHERE guild_id=$1 AND id=$2 AND expires_at<=$3 FOR UPDATE',[r.guild_id,r.id,now])).rows[0];
        if(!row||row.assignee_user_id!==r.assignee_user_id)return ret;
        const actions=(await c.query<Action>("SELECT action_id,action_type,status,attempts,lease_until FROM action_executions WHERE guild_id=$1 AND action_type IN ('ticket.open','ticket.close','ticket.purge') AND desired_state->>'ticketId'=$2 FOR UPDATE",[r.guild_id,r.id])).rows;
        const open=actions.filter(a=>a.action_type==='ticket.open');
        const active=actions.some(a=>a.status==='executing'&&a.lease_until&&a.lease_until>now);
        await this.cancelActions(c,r.guild_id,actions.filter(a=>a.action_type!=='ticket.purge').map(a=>a.action_id));
        if(row.subject!==REDACTED){
          await c.query('UPDATE tickets SET subject=$3,updated_at=now() WHERE guild_id=$1 AND id=$2',[r.guild_id,r.id,REDACTED]);
          ret.ticketsRedacted++;
        }
        await this.expireReceipt(c,r.guild_id,'ticket.',r.id);
        // Keep channel reference until a trusted executor confirms its removal,
        // or prove that channel creation was never attempted.
        if(row.retention_purged_at||(!row.channel_id&&!active&&open.length>0&&open.every(a=>a.attempts===0&&['requested','cancelled'].includes(a.status)))){
          ret.ticketsPurged=(await c.query('DELETE FROM tickets WHERE guild_id=$1 AND id=$2',[r.guild_id,r.id])).rowCount??0;
          return ret;
        }
        if(row.channel_id&&!active&&!actions.some(a=>a.action_type==='ticket.purge')){
          const actor:Actor={kind:'system',id:r.user_id,guildId:r.guild_id};
          const actionId=await this.action(c,actor,'ticket.purge',r.user_id,'ticket.purge:'+r.id,{ticketId:r.id});
          await this.event(c,actor,'engagement.ticket.purge_requested',r.id,{ticketId:r.id,actionId});
          ret.ticketsQueued++;
        }
        return ret;
      },{ticketsRedacted:0,ticketsQueued:0,ticketsPurged:0});
      result.ticketsRedacted+=changed.ticketsRedacted;result.ticketsQueued+=changed.ticketsQueued;result.ticketsPurged+=changed.ticketsPurged;
    }
    return result;
  }
  private async purgeEvidence(size:number,now:Date):Promise<number>{
    const rows=await this.db.query<Subject&{case_id:string;reporter_user_id:string|null}>("SELECT e.guild_id,e.id,e.case_id,c.target_user_id AS user_id,r.reporter_user_id FROM report_evidence e JOIN moderation_cases c ON c.guild_id=e.guild_id AND c.id=e.case_id LEFT JOIN reports r ON r.guild_id=e.guild_id AND r.id=e.report_id WHERE e.expires_at<=$1 AND "+deletedGuard('c','target_user_id')+" ORDER BY e.expires_at,e.guild_id,e.id LIMIT $2",[now,size]);
    let count=0;
    for(const r of rows.rows)count+=await this.retained(r.guild_id,[r.user_id,...(r.reporter_user_id?[r.reporter_user_id]:[])],async c=>{
      const incident=(await c.query<{id:string}>('SELECT id FROM moderation_cases WHERE guild_id=$1 AND id=$2 AND target_user_id=$3 FOR UPDATE',[r.guild_id,r.case_id,r.user_id])).rows[0];
      if(!incident)return 0;
      // 0010_api uses ON DELETE CASCADE for encrypted evidence_assets.
      const removed=(await c.query<{channel_id:string|null;message_id:string|null;storage_ref:string|null}>('DELETE FROM report_evidence WHERE guild_id=$1 AND id=$2 AND case_id=$3 AND expires_at<=$4 RETURNING channel_id,message_id,storage_ref',[r.guild_id,r.id,r.case_id,now])).rows[0];
      if(!removed)return 0;
      if(removed.channel_id&&removed.message_id){
        await c.query("DELETE FROM incident_evidence_keys k WHERE guild_id=$1 AND target_user_id=$2 AND case_id=$3 AND channel_id=$4 AND message_id=$5 AND NOT EXISTS(SELECT 1 FROM report_evidence e WHERE e.guild_id=k.guild_id AND e.case_id=k.case_id AND e.channel_id=k.channel_id AND e.message_id=k.message_id)",[r.guild_id,r.user_id,r.case_id,removed.channel_id,removed.message_id]);
      }
      if(removed.storage_ref)await c.query("DELETE FROM idempotency_records WHERE guild_id=$1 AND operation='evidence.upload' AND result->>'id'=$2",[r.guild_id,removed.storage_ref]);
      await c.query('UPDATE moderation_cases SET version=version+1 WHERE guild_id=$1 AND id=$2',[r.guild_id,r.case_id]);
      return 1;
    },0);
    return count;
  }
  private async redactWarnings(size:number,now:Date):Promise<number>{
    const rows=await this.db.query<Subject>("SELECT w.guild_id,w.id,w.user_id FROM warnings w JOIN guild_settings s ON s.guild_id=w.guild_id WHERE w.status IN ('expired','revoked') AND w.retention_redacted_at IS NULL AND COALESCE(w.revoked_at,w.expires_at)<=$1::timestamptz-((s.settings->'privacy'->>'auditDays')::integer*interval '1 day') AND "+deletedGuard('w','user_id')+
      " AND NOT EXISTS(SELECT 1 FROM appeals a JOIN reports r ON r.guild_id=a.guild_id AND r.id=a.report_id WHERE r.guild_id=w.guild_id AND r.case_id=w.case_id AND a.state='pending') AND NOT EXISTS(SELECT 1 FROM jail_triggers t JOIN jail_records j ON j.guild_id=t.guild_id AND j.id=t.jail_id WHERE t.guild_id=w.guild_id AND t.warning_id=w.id AND j.status<>'released') ORDER BY COALESCE(w.revoked_at,w.expires_at),w.guild_id,w.id LIMIT $2",[now,size]);
    let count=0;
    for(const r of rows.rows)count+=await this.retained(r.guild_id,[r.user_id],async c=>{
      const settingsRow=first((await c.query<{settings:object;version:number}>('SELECT settings,version FROM guild_settings WHERE guild_id=$1 FOR SHARE',[r.guild_id])).rows);
      const settings=guildSettingsSchema.parse({...settingsRow.settings,version:settingsRow.version});
      const cutoff=new Date(+now-settings.privacy.auditDays*86400000);
      const changed=await c.query<{case_id:string}>("UPDATE warnings w SET reason=$3,revoke_reason=NULL,retention_redacted_at=$4 "+
        "WHERE guild_id=$1 AND id=$2 AND status IN ('expired','revoked') AND retention_redacted_at IS NULL AND COALESCE(revoked_at,expires_at)<=$5 "+
        "AND NOT EXISTS(SELECT 1 FROM appeals a JOIN reports r ON r.guild_id=a.guild_id AND r.id=a.report_id WHERE r.guild_id=w.guild_id AND r.case_id=w.case_id AND a.state='pending') "+
        "AND NOT EXISTS(SELECT 1 FROM jail_triggers t JOIN jail_records j ON j.guild_id=t.guild_id AND j.id=t.jail_id WHERE t.guild_id=w.guild_id AND t.warning_id=w.id AND j.status<>'released') RETURNING case_id",[r.guild_id,r.id,REDACTED,now,cutoff]);
      if(!changed.rowCount)return 0;
      await c.query('UPDATE moderation_cases SET review_reason=NULL WHERE guild_id=$1 AND id=$2',[r.guild_id,changed.rows[0]!.case_id]);
      await this.expireReceipt(c,r.guild_id,'warning.',r.id);
      return 1;
    },0);
    return count;
  }
  async purgeDomainRetention(limit=100):Promise<DomainRetentionResult>{
    const size=validateLimit(limit),now=this.clock();
    const warningsExpired=await this.reconcileExpiredWarnings(size);
    const receipts=await this.purgeReceipts(size,now);
    const confessions=await this.purgeConfessions(size,now);
    const tickets=await this.purgeTickets(size,now);
    const evidence=await this.purgeEvidence(size,now);
    const warningsRedacted=await this.redactWarnings(size,now);
    return {receipts,confessions,...tickets,evidence,warningsExpired,warningsRedacted};
  }
}

