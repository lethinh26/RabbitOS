# Implementation roadmap and agent execution plan

Build in vertical slices. All phases are required to reach the full product; do not invent completion or leave dummy pages. A phase can be divided into small PRs, each traceable to requirements/test IDs. Start with mocks and fictional seed guild. Production approval is separate. Maintain `PROGRESS.md` from template and ADRs.

| Phase / task IDs | Implement in order | Exit evidence / gate |
|---|---|---|
| 0 / P0-01..03 | Initialize pnpm/Turbo TS strict workspace, lint/test, contracts/config/logger, CI skeleton, local Compose PG/Redis; pin compatible versions; docs and mock data | frozen install/build/lint/typecheck, health endpoints, schema migration fresh test, no secrets |
| 1 / P1-01..04 | Drizzle guild/member/config/permissions, OAuth/session API, setup flags, Discord test bot gateway/commands, AppShell Rabbit Rose | R16, setup checks, IDOR/CSRF tests, screenshots, separate test bot |
| 2 / P2-01..04 | Domain events/outbox, queue, local gate + context buffer, fake provider adapter, router/budget/decision traces | R2/R7/R18, duplicate/retry/cap tests, no calls for ordinary events |
| 3 / P3-01..04 | Level XP/cooldown, Coin ledger, reward roles, render rank card, leaderboard, web/Discord commands | R10-12, legacy regression and concurrency, zero AI call |
| 4 / P4-01..04 | Report create/review, evidence ACL, Warn/Jail state machine, appeals, SSE inbox, audit | R13-15/R24, acceptance atomicity and restart expiry, responsive review UI |
| 5 / P5-01..04 | Chat debounce/session, mention/reply/dedicated channel, exact intent/FAQ, personality preview, optional confirmed alias | R1/R5/R6, session and privacy tests, real UI flow |
| 6 / P6-01..04 | Local risk detector, context retrieval, structured moderation batches, shadow/review, model capability fallback | R3/R4/R19, DM/quote/context regression, no semantic punishment default |
| 7 / P7-01..04 | Knowledge FTS/optional pgvector, versioned prompts/rules, feedback/eval dashboard, AI Control Center | R6/R8/R18/R21, synthetic eval workflow and privacy gates |
| 8 / P8-01..04 | Natural-language admin tools + confirmation, remaining engagement (AFK/counting/welcome/events/tickets/giveaway/minigames), advanced rank studio/season/voice XP | R9/R23, tool abuse and feature-specific tests, all page controls functional |
| 9 / P9-01..04 | Legacy migration CLI + synthetic fixtures, release/deploy/rollback workflows, backup/restore, load/security/visual QA, runbooks | R20/R22, test restore/cutover, measured resource and CI results |
| 10 / P10-01..03 | Owner supplies authorized prod inputs, verify policies and provider terms, test guild live integration, release and shadow rollout with owner approval | actual smoke, no open critical risks, staff training; auto-warning separately gated |

## Task execution checklist

- [ ] Read root instructions + applicable skills, relevant specs, current repository state.
- [ ] Identify requirement/test IDs and scope; identify needed permissions, config defaults, API/data migrations and failure states.
- [ ] Write acceptance and negative tests (failing before fix where practical), implement minimal complete slice.
- [ ] Run targeted tests + lint/typecheck/build; integrate real DB/Redis tests, E2E screenshots and accessibility when UI; do not call live APIs without permission.
- [ ] Review security, data minimization, idempotency, quota, errors, performance; update docs and ADR for any deviation.
- [ ] Record exact commands/output and blockers in progress; mark done only with verified evidence. Open focused PR/commit only if authorized.

## Start prompt for coding agent

> Read AGENTS.md and the complete reading map in README.md. Treat the approved decisions and acceptance IDs as authoritative. Inspect the repository and existing work. Begin with phase 0, create a task board and ADR log, and implement one verifiable vertical slice at a time. Read the relevant local skill before coding. Use synthetic fixtures and mock providers, never production secrets/data or direct model calls outside AI Core. Run tests and report exact results; stop before unauthorized production changes. Continue through the roadmap, preserving Rabbit Rose design and legacy domain behavior. If a prerequisite is missing, implement the safe mock/disabled flow and list the owner input rather than fabricating it.

## Definition of done and release checklist

All R-IDs mapped to implemented tests; no placeholders or disabled features presented as complete; test output linked; schema/permissions/API docs updated; actual UI screenshots; security scan and tenant isolation pass; queue/backpressure tested; provider disabled fallback working; rollback and restore exercised in isolated environment; release digest manifest; owner approval and required Discord/provider prerequisites before production. Record what is untested. Do not mark semantic automated moderation enabled merely because shadow evaluation is green.
