# System architecture

## Stack and runtime topology

TypeScript strict, Node 26 LTS, pnpm workspaces + Turborepo, Discord.js, Fastify, Zod, Drizzle, PostgreSQL 17 + pgvector (optional), Redis + BullMQ, React/Vite/React Router/TanStack Query, shadcn/ui + Radix + Tailwind + Motion, Sharp/SVG, Pino, Vitest/Playwright, OpenAI SDK adapter, Caddy, Ubuntu 24.04, Docker Compose, GitHub Actions, GHCR. Pin compatible exact versions and image digests in implementation; do not use floating `latest`.

```mermaid
flowchart LR
  U[Member or Staff browser] -->|HTTPS| WEB[Caddy + static SPA]
  WEB -->|REST / SSE| API[Fastify API]
  D[Discord Gateway / REST] <-->|WSS / HTTPS| BOT[Discord Bot + Action Executor]
  subgraph VPS[Single VPS 2 vCPU / 4 GiB]
    WEB
    API
    BOT
    W[AI and background worker]
    PG[(PostgreSQL)]
    R[(Redis / BullMQ)]
    API --> PG
    BOT --> PG
    W --> PG
    API <--> R
    BOT <--> R
    W <--> R
  end
  W -->|approved scoped requests| LLM[External OpenAI-compatible providers]
  PG -->|encrypted off-site backup| B[Backup storage]
```

Bot, API and Worker share the application/domain packages and schema (not a single live in-memory object). Worker does not possess bot token; it enqueues typed Discord action/context jobs to Bot. Bot retrieves needed authorized context and executes actions after revalidation. API uses OAuth token only for allowed user auth/guild access, not bot token. Keep AI adapter in worker and a mock in tests. Caddy serves Vite output and proxies `/api/*` without stripping the prefix; only ports 80/443 public. Services on private Docker network with required outbound connectivity; no DB/Redis host ports. No arbitrary worker HTTP RPC.

## Monorepo shape

```text
apps/
  bot/src/{commands,events,interactions,listeners,executor}
  api/src/{routes,plugins,auth,middleware}
  worker/src/{processors,schedulers,jobs}
  dashboard/src/{pages,features,components,layouts,hooks,styles,i18n}
packages/
  ai-core/src/{decision-engine,model-router,provider-adapters,context-builder,message-buffer,prompt-manager,token-budget,response-validator,cache,evaluation}
  intelligence/src/{chat,moderation,memory,personality,knowledge,learning}
  community/src/{leveling,economy,reports,warnings,jail,events,minigames,tickets}
  database/src/{schema,migrations,repositories}
  security/src/{permissions,policy-engine,action-executor,privacy,audit}
  discord/src/              # Discord adapters/contracts; token runtime in bot only
  queue/src/                # Queue interfaces, BullMQ adapters
  events/src/               # Typed event contracts, outbox
  contracts/src/            # Shared Zod DTOs, enums, API errors; browser-safe
  config/src/               # Typed runtime environment; server-only secrets
  logger/src/
  renderer/src/             # SVG/Sharp, bounded asset fetch
  ui/src/                   # Design tokens, shared presentational components
infrastructure/{docker,caddy,monitoring,scripts}
tools/legacy-migration/
tests/{unit,integration,e2e,ai-evals,load,fixtures}
docs/
.github/workflows/{ci,release,deploy,rollback,ai-eval}.yml
```

Dependency direction: contracts/domain at core; application use cases depend on ports; infrastructure adapters implement ports. Apps compose dependencies. Dashboard imports only browser-safe contracts/ui; no DB/AI SDK or secret config. No cycles or deep sibling imports. Use workspace exports; no direct repository writes from UI or bot handlers. Keep abstractions proportionate: no generic repository factory for every simple table.

## Service ownership

| Service | Responsibilities | Forbidden |
|---|---|---|
| bot | Gateway session, slash/context menu, local message screening, authorized context capture, Discord actions, heartbeat | direct provider call, unvalidated AI action |
| api | REST, OAuth/session, guild RBAC, SSE, config, web use cases | exposing provider secret, arbitrary external URLs |
| worker | AI jobs, outbox dispatch, render, maintenance, eval jobs, expiry plans | Discord bot token, acting directly on model text |
| PostgreSQL | truth for business state, evidence metadata, config versions, outbox, usage | bulk indefinite chat storage |
| Redis | transient bounded cache, locks/leases, jobs; AOF | source of truth for balance/warn, eviction of queue keys |
| Caddy | static SPA/TLS/reverse proxy | unauthenticated admin API or secrets |

## Common execution patterns

- Repository and unit-of-work with explicit transaction boundaries. `AcceptReport` shared by API/Discord; every mutation takes actor, guild, validated input, idempotency key and context.
- Adapter pattern for providers and Discord. Strategy for scoring, model routing and reward policy. State machines for Report, Jail, AI job, release. Outbox for durable side effects.
- Local Event Dispatcher on `messageCreate` filters own bot, bot/webhook, unauthorized channel, duplicate event; update eligible activity; buffer allowed content; score signals; enqueue semantic jobs only when needed. `messageUpdate` increments revision and invalidates old analysis; no duplicate XP. `messageDelete` cancels stale jobs and evidence retention per policy.
- One primary bot gateway session per application in production initially. During release stop old bot before starting new one; no double event ownership. Future sharding with explicit partitioning, no self-bots.
- Independent failure domains: provider outage does not disable deterministic actions. Redis outage: reject/hold queue-backed operations safely, do not issue uncached cooldown rewards; persist outbox when DB available, expose degraded state. DB outage: fail closed for mutations and permission checks; no in-memory minting. Discord outage: queue/reconcile desired actions, not success claims.

## Data paths

1. Read path: browser -> Caddy -> API -> authorized read repository -> DTO. SSE broadcasts invalidation IDs, clients refetch authorized resource. No raw message in event.
2. Write path: validate -> authenticate -> tenant/RBAC check -> transactional domain use case -> outbox -> response committed -> asynchronous executor/reconciliation; show pending external action status.
3. AI: local gate -> queue reference -> worker assembles minimal approved context via Bot/DB -> route -> provider -> schema validation -> policy -> reply/action proposal. Revalidate current revision and permission before sending.
4. Scheduled tasks: repeatable jobs with durable due_at/leases; reconcile all overdue Jail, reward and pending outbox records at startup. Never rely on process-local timers for punishment expiry.

## Operational constraints

Two shared images: `rabbit-app` for bot/api/worker/migrate (entrypoint differs), `rabbit-web` for Caddy + SPA. Pin images to immutable digests. Static UI saves Node memory. Use non-root compatible ports and read-only filesystem where possible; Caddy data/config/assets volumes. One instance initially, not HA. No local model weights, no extra monitoring stack, no Kafka/K8s. See deployment doc for resource budget and failure drills.
