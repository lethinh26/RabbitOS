# Mandatory repository instructions for AI coding agents

## Authority and scope

Read `docs/00-decisions-and-scope.md` and the relevant specs before editing. User-approved requirements outrank suggested defaults. Never silently replace the stack, redesign the product, change a default affecting member balances or punishment, or widen data collection. Record unavoidable decisions in an ADR using `templates/adr.md`; ask owner only when a decision is irreversible, production-sensitive or materially ambiguous. Otherwise implement the reversible default and record it.

This is a specification repository initially. Do not claim an implementation, live test, deployment, credential rotation or database migration has happened unless you actually ran it and captured evidence.

## Non-negotiable constraints

- TypeScript, Node 26 LTS, pnpm workspace/Turborepo; Discord.js, Fastify, React/Vite, PostgreSQL 17/Drizzle, Redis/BullMQ, Caddy, GHCR/GitHub Actions. Check exact compatible dependency versions at scaffold time; commit lockfile. No new service without ADR and measured need.
- Use modular monolith with bot/API/worker entrypoints; static dashboard. Target one 2 vCPU / 4 GB VPS, no local LLM. Use validated environment config, strict TS, parameterized queries and small bounded queues.
- No direct model calls outside `packages/ai-core`; no LLM per message, no unbounded history, no indiscriminate embedding, no hidden profiling or training on Discord API message content. No provider receives Discord data until approved under the data policy. Default semantic moderation shadow mode.
- Discord/web use cases are shared. AI proposes; server authorizes. Never use AI to grant permissions, mint currency, invent user data, choose punishment length, execute arbitrary commands or bypass confirmation. Real actions pass policy, tenant/role checks, durable idempotency and audit.
- Guild isolation on every query/job/cache/action; no private channel content leaks into public replies. Do not log prompts, keys, raw messages, OAuth tokens, or report evidence by default. Use synthetic test data. Secrets are runtime only.
- Rabbit Rose: white dominant, muted rose accent, deep rose for accessible actionable text; polished responsive, accessible, no generic AI-gradient design. All screens include loading/empty/error/permission states. Discord native components are not recolorable.
- No destructive operations, production writes, public deployment, real provider calls or migration against live data without explicit authorized execution context. Do not read or reuse secret values from old bot.

## Agent workflow (repeat for every slice)

1. Inspect repository and existing tests; read the relevant spec and local skill(s). Link task and requirement IDs.
2. Produce a small implementation plan, identify schema/API/UI/permissions and failure paths, then write or update acceptance tests.
3. Implement a vertical slice (domain -> persistence -> API/bot -> UI if relevant); no placeholder controls or fake production metrics. Use deterministic mocks in CI.
4. Run targeted unit/integration tests, lint, typecheck, build; run browser E2E and capture screenshots for UI. Check negative paths, concurrency and retry behavior. Fix issues rather than weakening tests.
5. Update docs, configuration examples, migration notes, progress and evidence. Report exact commands/results and any unverified gaps. Do not mark done if a gate failed.
6. Commit a focused change if authorized; use PR review and CI. Do not bypass branch protection.

## Required skills

| Task | Skill to read |
|---|---|
| Every implementation task | `.agents/skills/rabbit-workflow/SKILL.md` |
| Backend, data, events | `.agents/skills/rabbit-architecture/SKILL.md` |
| AI routes, prompts, context, moderation | `.agents/skills/rabbit-ai-integration/SKILL.md` |
| Web / Discord presentation | `.agents/skills/rabbit-ui-design/SKILL.md` |
| Unit/integration/E2E/evals | `.agents/skills/rabbit-testing/SKILL.md` |
| Auth, privacy, moderation, providers | `.agents/skills/rabbit-security/SKILL.md` |
| Docker, CI/CD, VPS | `.agents/skills/rabbit-deployment/SKILL.md` |
| PR and release review | `.agents/skills/rabbit-review/SKILL.md` |

## Definition of done

Acceptance criteria passed, no unresolved critical security/data issues, no skipped required tests without documented reason, typecheck/lint/build clean, migrations tested from empty and previous schema, reversible deploy path, accessible UI including states, docs updated, and actual evidence captured. External requirements (Discord approval, provider approval, real deployment credentials) remain explicitly blocked until owner supplies them.
