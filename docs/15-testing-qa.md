# Test strategy and quality gates

Tests are part of implementation, not a final phase. Use synthetic Discord IDs/messages/assets and separate test guild/token; never production credentials or real history. Every PR must show exact commands and results. Mock provider contract tests do not demonstrate semantic model quality. Do not skip/flaky-retry a failed test to make CI green without investigating.

## Layers

| Layer | Tool | Required coverage |
|---|---|---|
| Unit | Vitest, fake clock | deterministic rules, cooldown, XP carry, money arithmetic, permissions, state transitions, score/routing, context budgets, parsing |
| Integration | Vitest + real PostgreSQL/Redis test services | migrations, transaction races, outbox replay, queue retries, RBAC/tenant, API contracts, cleanup, mock Discord REST |
| Provider contract | local mock HTTP OpenAI-compatible endpoint | JSON/schema, missing usage, tool calls, timeout, 429, 401, 5xx, capability mismatch, approved fallback, SSRF |
| E2E | Playwright | OAuth fixture session, setup, dashboard flows, report accept/reject, member memory, settings, rank card, provider disabled, mobile/keyboard |
| AI evaluation | independent synthetic labeled dataset | Vietnamese ambiguity, context/abstention, precision/recall, false positive, regression, cost, latency; real provider separately authorized |
| Load / resilience | synthetic event replay and HTTP workload (Node script or k6 external runner) | burst traffic, queue cap, CPU/RAM, Redis/DB outage/restart, slow provider, image rendering |
| Security | negative integration and browser checks; dependency/container/secret scan | IDOR, CSRF, XSS, SSRF, prompt injection, secrets, role escalation, evidence ACL |
| Visual/accessibility | Playwright screenshots + axe-core where available, human review | 1440/1024/390/360, Vietnamese strings, focus, contrast, empty/loading/error, reduced motion |

## Required scripts (implement in monorepo)

`pnpm lint`, `pnpm typecheck`, `pnpm test:unit`, `pnpm test:integration`, `pnpm test:e2e`, `pnpm test:ai:mock`, `pnpm test:ai:eval` (manual approval/budget), `pnpm test:load` (isolated), `pnpm build`, `pnpm db:migrate`, `pnpm db:check`, `pnpm test:security`. Names are contracts, not commands available in this documentation-only ZIP. Use `pnpm install --frozen-lockfile`. Root Turbo tasks depend on builds as needed; CI runs exact lockfile. Start clean test PostgreSQL 17/Redis, migrate, seed fixtures, isolate schema/test IDs per worker, tear down. Never point tests to production URLs. Fake clock for cooldown/jail; controlled random for reproducible unit tests; cryptographic random in production giveaway. Test role hierarchy and permission changes between enqueue and execute.

## Acceptance gates

- All required tests for changed features pass; no critical/high security issue unresolved. Propose 80% branch coverage in critical domain and AI routing/policy modules, but acceptance cases more important than global percentage. 100% coverage of ledger/state invariants by named cases. Baseline coverage measured before enforcing incremental threshold.
- Schema fresh/upgrade verified; backwards compatibility or explicit blocked rollback plan. No test relies on production state.
- No cross-tenant or private context leak, duplicate ledger/warn/reward, or bypass of human confirmation in negative tests. Model never directly executes actions.
- AI gate: ordinary messages generate zero chat calls; deterministic command/XP zero model; 3 fragments one request; batches return per-target decisions; global concurrency <=4, budgets enforced. Semantic auto mode disabled by default; category gates in learning doc.
- UI: actual data and real actions, permission errors, loading/empty/error and mobile tests, no obvious clipping or broken contrast; review screenshot evidence. Axe violations critical/serious resolved.
- Performance design baseline: replay 10k synthetic events/day equivalent and burst 20 msg/s for 5min (adjust after owner traffic profile); 30 concurrent chat requests queued, 1 image render; measure CPU, RSS, heap, queue wait, p95 event loop, API p95, DB pools. Target steady memory <3 GiB, no OOM, no unbounded queue, no duplicate reward; actual load test on isolated 2c/4GB equivalent before launch. Avoid production stress test.
- Operational: fresh deploy, smoke, compatible rollback, offsite backup restore, reboot reconciliation verified in test environment. Release manifest and evidence. Single VPS downtime acknowledged.

## Test reporting format

Per task: requirement IDs, test IDs, exact command, pass/fail counts, elapsed, environment/commit, screenshot artifact paths, known gaps, fixes. Failures classified defect/flaky/environment; resolve or explicitly block release. Do not claim ran tests when only authored. Preserve evidence in CI artifacts without personal data. See concrete matrix `21-acceptance-test-cases.md` and template `templates/test-report.md`.
