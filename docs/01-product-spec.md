# Product requirements (PRD)

## Vision

Rabbit AI is an AI-assisted Discord community operating system: a friendly labeled bot, a context-aware moderation assistant, and a complete web/Discord management experience. It must support ordinary chat naturally, user-controlled memory, staff decisions, level/economy engagement and configurable server policy, while avoiding blanket LLM calls.

## Actors

- Member: chat with bot, confirm preferred name, view personal rank/balance/report status, report a message, appeal, customize own rank card, join community activities.
- Moderator: review evidence, triage cases, decide report outcomes, warn/jail with permission, handle appeals, view relevant audit events; not manage provider secrets by default.
- Admin: configure guild channels, feature flags, rules, roles, personality, queue routing, level rewards, analytics and approved providers if granted.
- Owner: all permitted server settings, security and production approvals; may delegate least-privilege roles. Discord owner and application operator are distinct; platform operator does not automatically see guild data.
- Bot/worker: scoped machine actors, not human administrators.

## Functional requirements

| ID | Requirement | Acceptance summary |
|---|---|---|
| R-01 | Dedicated AI channel, mention and reply chat; bounded follow-up sessions | Multi-message burst becomes a turn; unrelated chat gets no reply |
| R-02 | Real-time event processing with rule-first AI gate | Ordinary chat, XP, direct commands do not invoke model |
| R-03 | Contextual moderation for Vietnamese and Discord slang | Distinguish DM terminology, profanity, quotes, direct harassment and ambiguity; evidence IDs |
| R-04 | Authorized cross-channel context retrieval | Only clearly linked, permitted messages; no private-to-public disclosure |
| R-05 | User-controlled memory and alias registry | Explicit confirmation, view/edit/delete, never covert profiles |
| R-06 | Configurable personality and rules | Versioned, previewable, testable, rollback; per-channel overrides |
| R-07 | Multi-provider model routing | Runtime capability check, fallback approved providers only, quotas, metrics |
| R-08 | Improvement over time | Staff feedback, aggregate error taxonomy, synthetic evals, staged rollout |
| R-09 | Rich community engagement | Welcome, reactions, AFK, counting, polls, events, mini games, giveaway; bounded and user-initiated/opted-in |
| R-10 | Legacy Level and XP | +5 per eligible message, 2s cooldown, threshold current level x100, carry excess, 10 Coin per crossed level |
| R-11 | Rank and Level Up cards | Personalized templates and reward roles, web preview and Discord output |
| R-12 | Rabbit Coin | Transaction ledger, balance, daily/shop/inventory, no real-money value |
| R-13 | Report workflow | Target/reason/evidence/anonymity; staff accept/reject; reward once, warn once; status and appeals |
| R-14 | Warn / Jail / unjail | Configurable fifth-warning milestones; safe role changes and expiry reconciliation |
| R-15 | Shared administrative use cases | Discord and web produce same audited state transitions |
| R-16 | Discord OAuth2, RBAC, multi-guild tenant isolation | Cannot access other guild or forbidden channel/member data |
| R-17 | Polished Rabbit Rose UI | Responsive pages, accessible white/rose visual language, real states, no fake stats |
| R-18 | Provider cost dashboard | Token/cost/latency by route, queue backlog, budget, decision reason codes |
| R-19 | Reliability under provider outage | Non-AI features work; rule moderation remains active; semantic cases go to review |
| R-20 | Production deployment | CI -> immutable image -> approved VPS deploy -> health/smoke -> rollback compatible image |
| R-21 | Data protection and lifecycle | Consent/notice, permissions, retention, deletion, no training on API messages |
| R-22 | Legacy migration | Dry-run, reconciliation, repeatable import, rollback rehearsal |
| R-23 | Admin natural-language actions | Tool allowlist, preview and confirmation, independent authorization |
| R-24 | Realtime management inbox | SSE invalidation and refetch, reconnection and permission isolation |

## User experience flows

**Chat:** member messages in AI channel or mentions bot -> local intent routing -> buffer -> permitted context -> model if necessary -> validate output -> send short response / reaction / no response. Simple balance, XP and FAQ bypass model. Bot must not impersonate a person, generate fake activity, spam public channels or expose moderator-only information.

**Moderation:** incoming enabled message -> deterministic rules -> risk signals -> context batch -> fast semantic model if justified -> validated per-message verdict -> policy engine -> no action / staff review / approved low-risk warning. Threats or urgent serious harm route promptly to staff and appropriate platform reporting; no automatic severe punishment.

**Report:** member invokes `/report` or message context menu -> modal confirms evidence and anonymity -> receipt -> review inbox -> optional AI analysis -> staff decision with rule and rationale -> transaction + outbox -> member notified by opted-in surface -> appeal route. Reporter identity is restricted; no public naming by default.

**Level:** eligible activity -> transactional XP progression -> reward ledger and rank role desired state -> queued render and notification -> member can inspect rank/leaderboard or personalize. No model needed.

**Setup:** owner signs in -> selects accessible guild with bot installed -> wizard checks permissions/intents -> configures channels and staff roles -> defines rules/notice/retention -> configures provider test and data approval -> enables modules one by one. AI disabled until prerequisites pass.

## Release scope

P0 (foundation): auth, DB, queue, rule-first event engine, observability, setup, provider mock, base shell. P1 (core launch): chat, confirmed alias/memory, Level/Coin, Report/Warn/Jail, contextual moderation shadow, accessible dashboard, deployment. P2 (full product): advanced RAG/personality/evals, appeals, natural-language admin tools, Rank Card Studio, events, leveling seasons/voice XP, ticket/minigames, performance tuning. Full spec is the destination; do not implement empty P2 pages that pretend to work. Show disabled state with reason until real feature is ready.

## Non-functional design targets (validate, not promises)

- Typical deterministic message handler p95 <50ms excluding network/DB; event loop lag p95 <50ms under agreed baseline; explicit interaction ACK before Discord deadline.
- Chat p95 <=12s including up to 5s debounce for normal provider; moderation normal batch starts within 5s under healthy queue, urgent review immediately queued. Timeouts degrade safely.
- Queue concurrency initially global AI 4; CPU-heavy render concurrency 1. Bounded contexts and caches. VPS steady memory target <3 GiB, no OOM under synthetic peak. No zero-downtime promise.
- Zero duplicate reward/warn transactions under replay and concurrent review; zero cross-tenant/private context leakage in tests. Semantic moderation precision target >=95% for automated warning categories on independent labeled synthetic test data; recall tracked by category; no activation from score alone.
- Privacy: no raw message corpus; only necessary evidence/temporary context, no arbitrary export or third-party disclosure.

See `21-acceptance-test-cases.md` for concrete tests, `17-implementation-roadmap.md` for milestones and `00-decisions-and-scope.md` for owner decisions.
