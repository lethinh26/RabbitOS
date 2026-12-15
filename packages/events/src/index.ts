import {randomUUID} from 'node:crypto';
import {eventEnvelopeSchema, type EventEnvelope} from '@rabbit/contracts';
import type {PoolClient,QueryResult,QueryResultRow} from 'pg';

// Event payloads remain in PostgreSQL; only metadata references reach BullMQ.
export const eventTypes = [
  'discord.message.created','discord.message.updated','discord.message.deleted',
  'community.xp.awarded','community.level.increased','level.increased',
  'community.coin.credited','community.coin.debited',
  'report.created','report.accepted','report.rejected','report.withdrawn',
  'moderation.review.requested','moderation.violation.confirmed',
  'moderation.warning.created','moderation.warning.revoked',
  'jail.requested','jail.release.due','jail.release.requested',
  'guild.settings.updated','ai.request.queued','ai.request.completed','ai.request.failed',
  'engagement.ticket.requested','engagement.ticket.close_requested','engagement.confession.approved',
  'engagement.welcome.requested','engagement.activity.updated',
  'moderation.case.reviewed','moderation.warning.expired','engagement.event.reminder.due','engagement.ticket.purge_requested',
  'system.release.deployed',
] as const;
export type EventType = typeof eventTypes[number];
export interface SqlExecutor {
  query<T extends QueryResultRow=QueryResultRow>(text:string,values?:unknown[]):Promise<QueryResult<T>>;
}
interface EventRow extends QueryResultRow {
  guild_id:string;event_id:string;type:string;schema_version:number;entity_id:string;
  actor:unknown;correlation_id:string;causation_id:string|null;occurred_at:Date|string;
  payload:unknown;attempts:number;lease_token:string;
}
export interface EventClaim {event:EventEnvelope;leaseToken:string;attempt:number}
const toIso=(value:Date|string)=>new Date(value).toISOString();
function parseRow(row:EventRow):EventClaim {
  return {event:eventEnvelopeSchema.parse({guildId:row.guild_id,eventId:row.event_id,
    type:row.type,schemaVersion:row.schema_version,entityId:row.entity_id,actor:row.actor,
    correlationId:row.correlation_id,...(row.causation_id?{causationId:row.causation_id}:{}),
    occurredAt:toIso(row.occurred_at),payload:row.payload}),leaseToken:row.lease_token,attempt:row.attempts};
}
export async function insertOutbox(client:Pick<PoolClient,'query'>,event:EventEnvelope):Promise<void>{
  const e=eventEnvelopeSchema.parse(event);
  await client.query(`INSERT INTO outbox_events(guild_id,event_id,type,schema_version,entity_id,actor,correlation_id,causation_id,occurred_at,payload)
    VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10::jsonb) ON CONFLICT(event_id) DO NOTHING`,
    [e.guildId,e.eventId,e.type,e.schemaVersion,e.entityId,JSON.stringify(e.actor),e.correlationId,e.causationId??null,e.occurredAt,JSON.stringify(e.payload)]);
}
export class PgOutbox {
  constructor(private readonly db:SqlExecutor){}
  async claim(limit=20,leaseMs=60_000):Promise<EventClaim[]> {
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(leaseMs)||leaseMs<5000||leaseMs>300_000)throw new Error('Invalid outbox claim');
    const token=randomUUID();
    const result=await this.db.query<EventRow>(`WITH due AS (
      SELECT e.event_id FROM outbox_events e
      WHERE e.available_at<=now() AND (e.status='pending' OR (e.status='dispatching' AND e.lease_until<=now()))
      AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=e.guild_id AND (d.scope_kind='guild' OR d.user_id IN(e.actor->>'id',e.entity_id)))
      ORDER BY available_at,event_id LIMIT $1 FOR UPDATE SKIP LOCKED
    ) UPDATE outbox_events e SET status='dispatching',attempts=e.attempts+1,
      lease_token=$2,lease_until=now()+($3::integer * interval '1 millisecond')
      FROM due WHERE e.event_id=due.event_id RETURNING e.*`,[limit,token,leaseMs]);
    const claims:EventClaim[]=[];
    for(const row of result.rows){
      try{claims.push(parseRow(row));}
      catch{await this.fail(row.guild_id,row.event_id,token,row.attempts,true);}
    }
    return claims;
  }
  async publish(claim:EventClaim):Promise<boolean> {
    const result=await this.db.query(`UPDATE outbox_events SET status='published',published_at=now(),lease_until=NULL,lease_token=NULL
      WHERE guild_id=$1 AND event_id=$2 AND status='dispatching' AND lease_token=$3 AND lease_until>now()`,
      [claim.event.guildId,claim.event.eventId,claim.leaseToken]);
    return result.rowCount===1;
  }
  async fail(guildId:string,eventId:string,token:string,attempt:number,permanent=false):Promise<boolean>{
    // A queue outage must preserve durable work; capped exponential delay, no endless hot loop.
    const delay=Math.min(300_000,1000*2**Math.min(8,Math.max(0,attempt-1)));
    const result=await this.db.query(`UPDATE outbox_events SET status=$4,available_at=now()+($5::integer * interval '1 millisecond'),lease_until=NULL,lease_token=NULL
      WHERE guild_id=$1 AND event_id=$2 AND status='dispatching' AND lease_token=$3 AND lease_until>now()`,
      [guildId,eventId,token,permanent?'failed':'pending',delay]);
    return result.rowCount===1;
  }
  async get(guildId:string,eventId:string):Promise<EventEnvelope|null>{
    const r=await this.db.query<EventRow>(`SELECT e.* FROM outbox_events e WHERE e.guild_id=$1 AND e.event_id=$2 AND e.status IN ('dispatching','published')
      AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=e.guild_id AND (d.scope_kind='guild' OR d.user_id IN(e.actor->>'id',e.entity_id)))`,[guildId,eventId]);
    return r.rows[0]?parseRow(r.rows[0]).event:null;
  }
}
export class PermanentDispatchError extends Error {}
export async function dispatchOutbox(outbox:PgOutbox,enqueue:(event:EventEnvelope)=>Promise<void>,limit=20) {
  const claimed=await outbox.claim(limit);
  let published=0,failed=0;
  for(const claim of claimed){
    try{await enqueue(claim.event);if(await outbox.publish(claim))published++;}
    catch(error){await outbox.fail(claim.event.guildId,claim.event.eventId,claim.leaseToken,claim.attempt,error instanceof PermanentDispatchError);failed++;}
  }
  return {claimed:claimed.length,published,failed};
}
