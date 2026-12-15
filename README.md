# Rabbit AI / Community OS

**Local implementation | v1.0 specification baseline | 2026-12-15**

Rabbit AI is the successor to Rabbit Bot 2025 for Rabbit Community. The original specification is preserved in commit `1705e18`. This repository now includes the TypeScript monorepo, SQL migrations, runtime services, dashboard, tests and operations tooling. It is a local development baseline; no production deployment or real Discord/provider usage is authorized or claimed. See [PROGRESS](PROGRESS.md), the [acceptance matrix](docs/implementation/traceability.md) and [remaining gates](docs/implementation/known-gaps.md).

## Start here

1. Read `AGENTS.md` before changing code.
2. Read `docs/00-decisions-and-scope.md` and `docs/01-product-spec.md`.
3. Follow `docs/17-implementation-roadmap.md` and the existing `docs/implementation/tasks.json` board. Do not confuse implemented source with acceptance evidence.
4. Load the relevant `.agents/skills/*/SKILL.md` for each task. These are repository-local instructions for coding agents, not a requirement to install ChatGPT skills. If the agent does not auto-discover this directory, read these files explicitly.
5. Run tests at each increment; do not mark a feature as implemented without evidence. Production deploy is not authorized merely by this handoff.

## Run locally (synthetic test environment)

Use Node 26.15.0 and pnpm 11.24.0. Run `pnpm install --frozen-lockfile`, then `docker compose -f docker-compose.dev.yml up -d --wait`. The local compose exposes dedicated PostgreSQL and Redis on loopback; use only its synthetic test credentials when running integration tests. Set `APP_ENV=test`, `TEST_DATABASE_URL` and `TEST_REDIS_URL` explicitly, based on the dev compose ports. Never point these tests at an existing application database.

Run `pnpm check:trace`, `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`, `pnpm test:security`, `pnpm test:ai:mock`, `pnpm test:integration`, `pnpm test:ai:eval`, `pnpm test:load`, and `pnpm build`. Install a supported Playwright browser and run `pnpm test:e2e` plus `pnpm exec playwright test -c apps/dashboard/playwright.config.ts` for the browser regression suite. The isolated E2E fixture launches the real API/database and dashboard using synthetic boundary data; it is never an alternative production login. See [operations](infra/README.md) for release prerequisites.

## Reading map

| Document | What it controls |
|---|---|
| [00 Decisions & scope](docs/00-decisions-and-scope.md) | Approved decisions, proposed defaults, owner inputs |
| [01 Product specification](docs/01-product-spec.md) | Requirements and acceptance IDs |
| [02 Architecture](docs/02-system-architecture.md) | Runtime services, monorepo, event boundaries |
| [03 Data model](docs/03-database-erd.md) | ERD, SQL schema contracts, migrations |
| [04 Event and queue contracts](docs/04-event-queue-contracts.md) | Outbox, retries, idempotency, reliability |
| [05 AI orchestration](docs/05-ai-orchestration.md) | Decision engine, buffering, router, cost controls |
| [06 AI moderation](docs/06-ai-moderation.md) | Context, scoring, batching, decisions, policy |
| [07 Chat, memory & RAG](docs/07-chat-memory-knowledge.md) | Conversation, aliases, privacy, personality |
| [08 Learning & evaluation](docs/08-learning-evaluation.md) | Feedback, evals, improvement gates |
| [09 Community modules](docs/09-community-modules.md) | Level, Coin, Report, Warn/Jail, engagement |
| [10 Legacy migration](docs/10-legacy-migration.md) | Verified old source, mappings, cutover |
| [11 API & commands](docs/11-api-discord-contracts.md) | REST, Discord interaction contracts |
| [12 Design system](docs/12-rabbit-rose-design.md) | Visual rules, tokens, accessibility |
| [13 UX screens](docs/13-dashboard-ux.md) | Page layouts, states, workflows |
| [14 Security & privacy](docs/14-security-privacy.md) | Threat model, tenant isolation, data limits |
| [15 Testing](docs/15-testing-qa.md) | Required tests, fixtures, quality gates |
| [16 VPS / CI/CD](docs/16-deployment-operations.md) | Deploy, monitoring, backup, rollback |
| [17 Implementation roadmap](docs/17-implementation-roadmap.md) | Task order and definition of done |
| [18 Prompts & model contracts](docs/18-prompts-and-model-contracts.md) | Prompt templates, schema, tool boundaries |
| [19 References](docs/19-references.md) | Source provenance and live documentation |
| [20 Environment & configuration](docs/20-configuration.md) | Environment variables, runtime settings |
| [21 Test cases](docs/21-acceptance-test-cases.md) | Concrete acceptance and regression matrix |

## Document language

Technical specifications are written in English for coding-agent consistency; Vietnamese member-facing UI and bot behavior are required by the product spec. The legacy rank names are preserved in Vietnamese.

## Core idea

Use existing remote LLMs via an OpenAI-compatible adapter. Do not train on Discord messages. Keep deterministic business operations in code. AI is invoked only for semantic work with scoped context, queue limits, model routing and policy enforcement. Implement a white / soft rose dashboard and preserve the distinctive Rabbit progression and report workflow.

Owner must supply deployment domain, VPS access, Discord apps and guild settings, model provider(s) and consent/compliance decisions. No real tokens, old source archive, production database, or personal data are bundled. The old ZIP contains secrets and must be kept private and rotated if still valid.
