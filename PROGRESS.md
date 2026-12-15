# Rabbit AI progress

Baseline: 1705e18 (22 original specification documents, 24 R-IDs, 69 A-IDs). Local development baseline implemented and exercised; release not accepted. See [42-task registry](docs/implementation/tasks.json), [requirement traceability](docs/implementation/traceability.md), [ADR register](docs/implementation/adr), [evidence](docs/implementation/evidence) and [remaining gates](docs/implementation/known-gaps.md). No production deployment or real Discord/provider operation authorized.

| Phase/task | Requirement/test IDs | Status | Commit/PR | Evidence | Blocker/next step |
|---|---|---|---|---|---|
| M0 | P0-01..03 | IN_PROGRESS | local | pinned workspace, frozen install, trace, lint/typecheck/build, audit zero, both images built | remote CI/image scan gates |
| M1 | P1-01..04 | IN_PROGRESS | local | tenant constraints, OAuth/session/RBAC, signed broker, actual browser shell and grant tests | live Discord/OAuth/setup; complete UX matrix |
| M2 | P2-01..04 | IN_PROGRESS | local | real PG/Redis/BullMQ leases, AI mock admission, 4-concurrency cap and SSRF tests | full provider and outage/fairness matrix |
| M3 | P3-01..04 | IN_PROGRESS | local | XP/coin/shop/daily concurrency, real rank PNG, preference and season UI | real rank role delivery and command parity |
| M4 | P4-01..04 | IN_PROGRESS | local | atomic report/warn/jail/appeal, encrypted attachment, real SSE/revocation, case review | live Discord notification/reconciliation and full stale/reconnect matrix |
| M5 | P5-01..04 | IN_PROGRESS | local | ephemeral context, debounce, versioned persona/consent, memory browser flow | full runtime chat/memory matrix |
| M6 | P6-01..04 | IN_PROGRESS | local | local gate, validated batching, case analysis and staff review | actual model semantics, guarded-auto approval |
| M7 | P7-01..04 | IN_PROGRESS | local | FTS, rule versions, synthetic corpus 130 cases, usage/route APIs | actual-provider evaluations, optional vectors, analytics completeness |
| M8 | P8-01..04 | IN_PROGRESS | local | engagement, reminder scheduler, ticket receipts/retention, rank/season, UI | summary/admin execution and voice XP fail-closed; full feature parity |
| M9 | P9-01..04 | IN_PROGRESS | local | synthetic migration, actual local dump/restore/tombstones, mixed load, image smoke and checksum refusal | approved legacy cutover, remote release/VPS, image scan and offsite recovery |
| M10 | P10-01..03 | BLOCKED | - | no live execution | owner inputs and authorization |

## Open decisions / owner inputs

- See `docs/00-decisions-and-scope.md` and ADRs. Business values are provisional synthetic fixtures only.
- Discord app/token/OAuth/intents, provider approval/keys, sanitized legacy export, VPS/domain, offsite backup and key custody are external blockers.

## Latest verified commands

- Latest full Vitest: 48 integration, 33 unit, 16 security, 8 AI mock = 105 passing cases. Two original and seven distinct regression browser cases passed across separate runs. Frozen install, trace, lint, typecheck, build, audit (zero), synthetic eval and local mixed load passed; both Docker images built and isolated API/worker/bot/Caddy smoke passed. Local dump/restore and deletion replay passed. See evidence files for exact scope and timing.
- Task registry: 1 verified, 38 in progress, 3 blocked. Original acceptance cases: 10 verified within the specified local synthetic boundary, 57 partial, 2 blocked. This conservative status is not a percentage of implementation effort; all partial cases retain their specific missing gate. Regression scenarios remain open unless their exact combined assertions have been executed.

## Current release

- None deployed.
