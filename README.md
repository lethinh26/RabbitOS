# Rabbit AI / Community OS

**Implementation handoff | v1.0 specification baseline | 2026-12-14**

This archive is a complete documentation-first handoff for a coding agent building Rabbit AI, the successor to Rabbit Bot 2025 for Rabbit Community. The approved direction is preserved; detailed implementation choices are supplied where necessary. All source documents are Markdown, with only the standard agent metadata YAML files as exceptions. This archive is not an implemented or deployed application.

## Start here

1. Extract this archive into the intended repository root (include hidden `.agents/` directory). Read `AGENTS.md` before generating code.
2. Read `docs/00-decisions-and-scope.md` and `docs/01-product-spec.md`.
3. Follow `docs/17-implementation-roadmap.md` in order, starting with phase 0. Create a working task board from `templates/task.md` and `templates/progress.md`.
4. Load the relevant `.agents/skills/*/SKILL.md` for each task. These are repository-local instructions for coding agents, not a requirement to install ChatGPT skills. If the agent does not auto-discover this directory, read these files explicitly.
5. Run tests at each increment; do not mark a feature as implemented without evidence. Production deploy is not authorized merely by this handoff.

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
