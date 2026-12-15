# Event, outbox and queue contracts

## Event envelope

All events versioned and validated by Zod. Example (synthetic IDs):

```json
{"eventId":"uuid","type":"report.accepted","schemaVersion":1,"guildId":"100000000000000001","entityId":"uuid","actor":{"kind":"staff","id":"100000000000000002"},"correlationId":"uuid","causationId":"uuid","occurredAt":"2026-12-14T00:00:00Z","payload":{"reportId":"uuid","warningId":"uuid"}}
```

Only references/metadata, no secret or raw history in durable queue. Short-lived context ref resolves to bounded Redis buffer; verify TTL/guild/permissions before use. Version payloads and maintain backward compatible consumers during rolling release. Job types and payload schemas explicit, no generic execute arbitrary command.

| Event | Producer | Consumer / effect |
|---|---|---|
| discord.message.created/updated/deleted | bot | local gate, XP only on create, invalidate stale jobs |
| community.xp.awarded / level.increased | XP transaction outbox | stats, reward role, rank notification |
| community.coin.credited/debited | wallet transaction | SSE invalidation |
| report.created | report use case | optional review job, staff notification |
| report.accepted/rejected | report transaction | notify, reconcile warn/jail, dashboard |
| moderation.review.requested | bot local gate / staff | AI moderation worker |
| moderation.violation.confirmed | staff/policy use case | warning action transaction |
| moderation.warning.created/revoked | warn use case | policy milestone/reconciliation |
| jail.requested/release.due | domain scheduler | bot role executor |
| guild.settings.updated | API/bot | invalidate cache, revision fences |
| ai.request.queued/completed/failed | worker/adapter | metadata metrics, SSE, reply action |
| system.release.deployed | deploy | audit/monitoring |

## Queues and deadlines

| Queue | Concurrency starting cap | Policy |
|---|---:|---|
| ai-chat | 3 | interactive, 20s job deadline, replace superseded unstarted turn |
| ai-moderation | 2 | urgent higher priority, normal 3-5s batching, stale -> staff if warranted |
| ai-analysis | 1 | reports, evidence change invalidates previous result |
| ai-background | 1 | session summary/eval, pause when foreground backlog or budget low |
| discord-actions | 2 | bot consumer only, Discord REST rate limits, no duplicate action |
| image-render | 1 | CPU bound, image pixel/byte caps |
| scheduled-jobs | 1 | durable due_at, reconcile on boot |
| maintenance | 1 | bounded cleanup/statistics, pause during incident |

Global AI concurrency cap 4 (not sum of queue caps), per-provider RPM/TPM/concurrency + per-guild and per-user limits, separate reserved capacity for urgent semantic review. Priority P1 urgent > P2 chat > P3 normal > P4 report > P5 summary > P6 eval; age escalation/fair round robin across guilds prevents starvation. P0 deterministic rules bypass AI queues. Max waiting depth proposed 1000 jobs global and 100/guild, tune with load tests. On overflow do not silently drop urgent reviews; persist minimal case ref, notify staff/degrade. Background jobs shed first. Keep queue completed/failed TTL and max count; dead-letter metadata with manual retry if still valid.

## Delivery and consistency

1. Insert outbox row in same SQL transaction as domain mutation. Dispatcher claims due rows using `FOR UPDATE SKIP LOCKED`/lease, enqueues with stable event ID-derived BullMQ job ID, then marks dispatched. Crash between enqueue and mark causes replay; consumer checks durable action/transaction idempotency, not BullMQ job retention alone.
2. Job handler claims attempt; checks guild still installed, config/version, context revision, actor permission, deadline and dedup. Retry temporary 429/5xx/timeouts (Retry-After, exponential backoff+jitter, max 2 extra attempts default), no retry invalid credentials or permission failures; circuit breaker. Never switch to unauthorized provider.
3. Separate DB effect from external Discord effect. Durable `action_executions` tracks requested -> executing -> applied/failed/unknown -> reconciled. Role changes desired state idempotent; message send may be ambiguous after timeout, use available Discord nonce/idempotency or check known result; do not guarantee exactly once message delivery. For irreversible actions with unknown outcome, manual review.
4. Crash recovery: reconcile pending outbox/jobs, expired locks, due Jail and role desired states. Redis AOF and noeviction, reject cache writes when queue memory pressure; PostgreSQL is source of truth. No data loss assumption based on queue alone.
5. Deletion/revocation: mark job cancelled, purge relevant refs/buffers, worker checks immediately before external call/side effect. After a call already transmitted, provider deletion/retention obligations apply; do not promise recall of transmitted content.

SSE events are authorized invalidation metadata (`type,resourceId,version`), not evidence. Clients refetch; if replay gap or expired session, reconnect/refetch; heartbeat, rate limits, disconnect cleanup.
