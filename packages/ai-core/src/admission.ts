import { createHash } from 'node:crypto';
import { acquireDataFence, type Database } from '@rabbit/database';
import { AiError, type AdmissionStore, type Reservation, type Settlement, type ConcurrencyGate } from './types.js';

interface Entry { reservation: Reservation; settlement?: Settlement }
const day = (now: number) => Math.floor(now / 86_400_000);
function sameProvider(a: Reservation, b: Reservation): boolean { return a.guildId === b.guildId && a.providerId === b.providerId; }

/** Deterministic local test adapter; production uses PostgreSQL plus Redis. */
export class MemoryAdmissionStore implements AdmissionStore {
  readonly entries = new Map<string, Entry>();
  async reserve(r: Reservation): Promise<void> {
    if (this.entries.has(r.id) || (r.attempt === 0 && [...this.entries.values()].some(e => e.reservation.guildId === r.guildId && e.reservation.requestId === r.requestId))) throw new AiError('DUPLICATE');
    const all = [...this.entries.values()];
    const active = all.filter(e => !e.settlement && e.reservation.deadlineAt > r.now);
    if (active.length >= 4 || (!r.urgent && active.filter(e=>!e.reservation.urgent).length>=3) || active.filter(e => sameProvider(e.reservation, r)).length >= r.concurrency) throw new AiError('BUSY');
    const minute = all.filter(e => sameProvider(e.reservation, r) && e.reservation.now > r.now - 60_000);
    if (minute.length >= r.rpm || minute.reduce((n,e) => n + e.reservation.estimatedTokens, 0) + r.estimatedTokens > r.tpm) throw new AiError('RATE_LIMITED');
    const todays = all.filter(e => day(e.reservation.now) === day(r.now));
    const guild = todays.filter(e => e.reservation.guildId === r.guildId);
    const user = guild.filter(e => e.reservation.userId === r.userId);
    const cost = (entries: Entry[]) => entries.reduce((n,e) => n + (e.settlement?.costMicroUsd ?? e.reservation.estimatedCost), 0);
    if (cost(todays) + r.estimatedCost > r.budget.globalDailyMicroUsd || cost(guild) + r.estimatedCost > r.budget.guildDailyMicroUsd ||
      cost(user) + r.estimatedCost > r.budget.userDailyMicroUsd || guild.length >= r.budget.guildDailyRequests || user.length >= r.budget.userDailyRequests) throw new AiError('BUDGET');
    this.entries.set(r.id, {reservation: {...r}});
  }
  async settle(r: Reservation, settlement: Settlement): Promise<void> {
    const entry = this.entries.get(r.id);
    if (entry && !entry.settlement) entry.settlement = {...settlement};
  }
}

/** Durable attempt-level ledger. Reserving charges an estimate; unknown/crashed attempts
 * remain charged. A single short transaction serializes admission across processes/queues. */
export class PostgresAdmissionStore implements AdmissionStore {
  constructor(private readonly db: Pick<Database, 'transaction' | 'query'>) {}
  async reserve(r: Reservation): Promise<void> {
    await this.db.transaction(async client => {
      await acquireDataFence(client,r.guildId,[r.userId]);
      await client.query('SELECT pg_advisory_xact_lock(171442717,1)');
      const duplicate = await client.query('SELECT 1 FROM ai_admissions WHERE guild_id=$1 AND request_id=$2 AND ($3::int=0 OR attempt=$3) LIMIT 1',[r.guildId,r.requestId,r.attempt]);
      if (duplicate.rowCount) throw new AiError('DUPLICATE');
      const totals = (await client.query<{
        active:string; normal_active:string; provider_active:string; rpm:string; tpm:string; global_cost:string; guild_cost:string; user_cost:string; guild_requests:string; user_requests:string;
      }>(`SELECT count(*) FILTER (WHERE status='reserved' AND deadline_at > $1::timestamptz) AS active,
        count(*) FILTER (WHERE status='reserved' AND NOT urgent AND deadline_at > $1::timestamptz) AS normal_active,
        count(*) FILTER (WHERE status='reserved' AND deadline_at > $1::timestamptz AND guild_id=$2 AND provider_id=$3) AS provider_active,
        count(*) FILTER (WHERE started_at > $1::timestamptz-interval '60 seconds' AND guild_id=$2 AND provider_id=$3) AS rpm,
        coalesce(sum(estimated_tokens) FILTER (WHERE started_at > $1::timestamptz-interval '60 seconds' AND guild_id=$2 AND provider_id=$3),0) AS tpm,
        coalesce(sum(charged_micro_usd) FILTER (WHERE started_at >= $5::timestamptz),0) AS global_cost,
        coalesce(sum(charged_micro_usd) FILTER (WHERE started_at >= $5::timestamptz AND guild_id=$2),0) AS guild_cost,
        coalesce(sum(charged_micro_usd) FILTER (WHERE started_at >= $5::timestamptz AND guild_id=$2 AND user_id=$4),0) AS user_cost,
        count(*) FILTER (WHERE started_at >= $5::timestamptz AND guild_id=$2) AS guild_requests,
        count(*) FILTER (WHERE started_at >= $5::timestamptz AND guild_id=$2 AND user_id=$4) AS user_requests
        FROM ai_admissions WHERE started_at >= LEAST($5::timestamptz,$1::timestamptz-interval '60 seconds') OR (status='reserved' AND deadline_at > $1::timestamptz)`,
        [new Date(r.now),r.guildId,r.providerId,r.userId,new Date(day(r.now)*86_400_000)])).rows[0]!;
      if (Number(totals.active) >= 4 || (!r.urgent && Number(totals.normal_active)>=3) || Number(totals.provider_active) >= r.concurrency) throw new AiError('BUSY');
      if (Number(totals.rpm) >= r.rpm || Number(totals.tpm) + r.estimatedTokens > r.tpm) throw new AiError('RATE_LIMITED');
      if (BigInt(totals.global_cost)+BigInt(r.estimatedCost)>BigInt(r.budget.globalDailyMicroUsd) ||
        BigInt(totals.guild_cost)+BigInt(r.estimatedCost)>BigInt(r.budget.guildDailyMicroUsd) ||
        BigInt(totals.user_cost)+BigInt(r.estimatedCost)>BigInt(r.budget.userDailyMicroUsd) ||
        Number(totals.guild_requests)>=r.budget.guildDailyRequests || Number(totals.user_requests)>=r.budget.userDailyRequests) throw new AiError('BUDGET');
      await client.query(`INSERT INTO ai_admissions(id,request_id,guild_id,user_id,provider_id,task,attempt,price_version,started_at,deadline_at,estimated_tokens,charged_micro_usd,urgent,status)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'reserved')`,
        [r.id,r.requestId,r.guildId,r.userId,r.providerId,r.task,r.attempt,r.priceVersion,new Date(r.now),new Date(r.deadlineAt),r.estimatedTokens,r.estimatedCost,r.urgent]);
    });
  }
  async settle(r: Reservation, settlement: Settlement): Promise<void> {
    await this.db.transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(171442717,1)');
      await client.query(`UPDATE ai_admissions SET status=$3,charged_micro_usd=coalesce($4,charged_micro_usd),input_tokens=$5,output_tokens=$6,cached_tokens=$7,settled_at=now() WHERE guild_id=$1 AND id=$2 AND status='reserved'`,
        [r.guildId,r.id,settlement.status,settlement.costMicroUsd,settlement.usage?.inputTokens??null,settlement.usage?.outputTokens??null,settlement.usage?.cachedTokens??null]);
    });
  }
}

export interface RedisEvalPort { eval(script: string, numberOfKeys: number, ...args: (string | number)[]): Promise<unknown> }
const ACQUIRE = `local now=tonumber(ARGV[1]); local deadline=tonumber(ARGV[2]); local id=ARGV[3]; local urgent=tonumber(ARGV[4])==1
for i=1,3 do redis.call('ZREMRANGEBYSCORE',KEYS[i],'-inf',now) end
if redis.call('ZSCORE',KEYS[1],id) then return -1 end
if redis.call('ZCARD',KEYS[1])>=4 or redis.call('ZCARD',KEYS[2])>=tonumber(ARGV[5]) or (not urgent and redis.call('ZCARD',KEYS[3])>=3) then return 0 end
for i=1,2 do redis.call('ZADD',KEYS[i],deadline,id); redis.call('PEXPIRE',KEYS[i],120000) end
if not urgent then redis.call('ZADD',KEYS[3],deadline,id); redis.call('PEXPIRE',KEYS[3],120000) end
return 1`;
const RELEASE = `for i=1,3 do redis.call('ZREM',KEYS[i],ARGV[1]) end return 1`;
export class RedisConcurrencyGate implements ConcurrencyGate {
  constructor(private readonly redis: RedisEvalPort, private readonly namespace = 'rabbit:ai') {}
  private keys(r: Reservation) {
    const provider = createHash('sha256').update(JSON.stringify([r.guildId,r.providerId])).digest('hex');
    return [this.namespace+':active', this.namespace+':provider:'+provider,this.namespace+':normal'] as const;
  }
  async acquire(r: Reservation): Promise<void> {
    const result = await this.redis.eval(ACQUIRE,3,...this.keys(r),r.now,r.deadlineAt,r.id,r.urgent?1:0,r.concurrency);
    if (Number(result) !== 1) throw new AiError(Number(result) === -1 ? 'DUPLICATE' : 'BUSY');
  }
  async release(r: Reservation): Promise<void> { await this.redis.eval(RELEASE,3,...this.keys(r),r.id); }
}
