# Decision register and scope

Status: approved baseline from the design conversation, with additional implementation defaults labeled below. Date 2026-12-14.

## Approved decisions

| ID | Decision | Reason |
|---|---|---|
| D01 | Rabbit AI / Community OS; successor to Rabbit Bot 2025 | Chatbot and community management, not a generic bot |
| D02 | Rabbit Rose: white primary, soft red/pink accents | User-approved visual direction |
| D03 | OpenAI-compatible remote models; no fine-tuning initially | Flexible providers, low VPS inference load |
| D04 | Rule-first, context-aware, event-driven AI | No call for every message; batching, caching and model tiers |
| D05 | TypeScript / Node 26 LTS / pnpm / Turbo | Shared contracts and async runtime |
| D06 | Discord.js / Fastify / React+Vite static SPA | Lightweight backend and frontend |
| D07 | PostgreSQL 17 + Drizzle, pgvector optional | Transactions; no MongoDB in production |
| D08 | Redis + BullMQ, transactional outbox | Queue and short-lived cache |
| D09 | Modular monolith with bot/API/worker processes | One codebase; isolate workloads |
| D10 | Docker Compose / Caddy / Ubuntu 24.04 LTS | VPS 2 vCPU, 4 GB RAM |
| D11 | GitHub Actions, GHCR, immutable digests, tag release, explicit production deploy | Reproducibility and rollback |
| D12 | Discord OAuth2 and server RBAC, secure cookie | No custom passwords |
| D13 | Preserve XP, rank roles, Coin, Report, Warn/Jail, migrate if permitted | Community identity |
| D14 | Human review before semantic auto-punishment; feedback/eval-driven learning | Prevent false positives |
| D15 | Privacy-first memory and cross-channel context | No covert personal profiles; scoped access |

## Detailed defaults added by this handoff (reversible unless otherwise noted)

- Language: Vietnamese member-facing content by default; English identifiers and developer docs. Provide i18n dictionary (`vi`, `en`) for UI/bot. User-selectable locale. No hardcoded display strings in domain logic.
- Guild model: multiple guilds supported by schema and auth, initial rollout to one guild. No subscription/billing, multi-region or HA in v1.
- Redis queue + cache share one instance with bounded keys, noeviction and queue-first admission. Separate instances only when metrics require it.
- Use exact lookup/FTS first; enable pgvector only for approved knowledge documents, with per-model vector dimension and version. No embeddings of general chat.
- Proposed initial retention: context buffer 10 minutes, conversation session 5 minutes idle / 30 minutes maximum, optional confirmed preferences until deletion or necessity review, raw evidence 30 days after resolution unless justified exception, audit metadata 90 days, aggregate usage 90 days. These are ceilings subject to policy and owner approval; shorten when no longer necessary. Backup deletion ledger handled on restore. No durable raw chat corpus.
- Default semantic moderation modes: disabled until guild setup, then shadow; staff approval required for semantic warnings until category-specific evaluation gate and owner approval. Severe actions always human-confirmed.
- No voice recording/transcription. Voice XP optional and off initially. Presence/reaction activity only as needed for enabled features.
- Alias memory only opt-in, explicit user confirmation, scope within guild and visible only as configured; no mining third-party nickname or relationship history.
- CI mock AI in every PR; actual model evaluations separately approved/budgeted, synthetic fixtures only. Model score thresholds and latency targets provisional, not measured.
- Legacy leveling: level 1 starts at 0 XP, first eligible message +5 XP (legacy listeners could race); carry excess XP, 10 Coin per level crossed. Every fifth active Warn triggers default count-in-minutes Jail, use configurable rule policy. Do not retroactively punish imported records.
- Report reward: 50 Coin once per eligible accepted report/case, configurable daily cap (default 3 rewards/day), no rewards for duplicate or staff/self reports. Defaults can be adjusted with audit.
- Initial priority: P0 deterministic moderation, P1 severe review, P2 active chat, P3 batch moderation, P4 report, P5 summary, P6 eval; fairness and deadlines prevent starvation.

## Inputs owner must supply before production

| Item | Safe development default |
|---|---|
| Domain, DNS, SSH host/user/key, VPS architecture/disk | localhost/dev containers; no live deployment |
| Production/test Discord application IDs, bot tokens, OAuth client secret | mock and separate test application only |
| Guild/channel/role IDs (Staff, Member, Jail, rank rewards) | seed fictional IDs; no hardcode |
| Model base URLs, API keys, tiers, quotas, data handling approval | local mock endpoint, real AI disabled |
| Actual budget and SLO thresholds | example budget $2/day; no real bill without approval |
| Guild rules, language, warning expiry, role policy, evidence retention | sample rules marked draft; shadow only |
| Privacy policy URL, support contact, consent flows, App Review/intent approvals | development gates; no public production processing |
| Backup storage and encryption key custody | local encrypted restore exercise |
| Legacy DB export and asset rights | sanitized fixture; no live migration |

Never ship a default as a confirmed owner choice. Record changes using an ADR. All resource, cost, performance and acceptance targets in this package are design estimates, not observed production results.
