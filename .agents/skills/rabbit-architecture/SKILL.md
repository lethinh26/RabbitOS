---
name: rabbit-architecture
description: Design or implement Rabbit AI backend, PostgreSQL schema, domain use cases, Redis/BullMQ, event contracts and modular TypeScript service boundaries.
---

# Architecture rules

Read `docs/02-system-architecture.md`, `03-database-erd.md`, `04-event-queue-contracts.md` (all under repository `docs/`). For community changes also read `docs/09-community-modules.md`.

- Keep TS strict, pnpm workspace, no new runtime service without ADR. Browser-safe contracts only in frontend; application logic shared by bot and API. Inject repository and provider ports. No direct DB mutation in handler or UI.
- Scope every query/foreign key/event/cache by guild; snowflakes strings; bigint money and XP serialized safely. Use explicit migrations, review SQL, test from clean and previous schema. No production schema push.
- For Report accept, XP crossing and Coin operations, lock relevant rows in consistent order, enforce unique source keys and immutable ledger, commit state + outbox atomically. Avoid double actions on retry. No network call inside critical DB transaction. Do not grant Coin or Warn based on model output.
- Define versioned event/job schema, idempotency and deadline. Outbox claim and replay; action executor reconciles desired state. Never assume exactly-once external message delivery. Keep bounded TTL/cache, Redis noeviction, global concurrency, no raw history in durable job.
- For failure paths, preserve committed state, expose pending/failed external effect, restart reconciliation. Maintain app memory budget and isolate AI worker from bot token.

Before done run real PG/Redis integration tests for race, replay, tenant isolation, migration upgrade, and outage paths. Record measured outcomes.
