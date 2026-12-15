# Integrated local verification — 2026-12-15

Baseline `1705e18`; implementation developed and exercised on the local Windows workspace. Node 26.15.0 (via `npm exec --yes --package=node@26.15.0 --`), pnpm 11.24.0, PostgreSQL 17.12 and Redis via isolated loopback Docker Compose. Test inputs are synthetic. No production database, live Discord application, real model provider, remote CI run or release/deploy operation was used.

## Executed checks

| Command (Node 26) | Observed result |
|---|---|
| `pnpm install --frozen-lockfile` | exit 0; 18 workspace projects |
| `pnpm audit --json` | exit 0; 0 advisories across 414 dependencies after removing unused drizzle-kit development tool (GHSA-67mh-4wv8-2f99 previously reported for its transitive esbuild); Drizzle ORM and reviewed SQL migration runner retained |
| `pnpm lint`; `pnpm typecheck`; `pnpm build` | exit 0 for each, integrated run 13:42 local; dashboard JS 486.09 kB / 144.51 kB gzip, CSS 12.88 kB / 3.47 kB gzip |
| `pnpm test:integration` | final 48/48 across 12 files, 43.15 s, start 13:44:16 local (includes added signed structured-report runtime test); previous integrated run 47/47 |
| `pnpm test:unit` | 33/33 across 9 files, 1.75 s |
| `pnpm test:security` | 16/16 across 3 files, 2.13 s |
| `pnpm test:ai:mock` | 8/8 across 2 files, 1.13 s |
| `pnpm test:ai:eval` | exit 0; 130 synthetic scenarios, mock-only transport, 0 invalid responses, `actualProvider=false`, `eligible=false`; dataset `rabbit-synthetic-v1-b10b9837eb469012` |
| `pnpm test:load` | exit 0; mixed workload details below |
| `pnpm test:e2e` | earlier browser run 2/2 passed against actual fixture API and PostgreSQL |
| `pnpm exec playwright test -c apps/dashboard/playwright.config.ts` | earlier regression browser run 5/5 passed (2.7 min); selected 1440/1024/390/360 viewport and axe, ambiguous daily-claim retry, session revocation, protected attachment, engagement config |
| `pnpm exec playwright test -c apps/dashboard/playwright.config.ts --grep 'rank preference\|owner permission grants' --trace off` | 2/2 passed after fixing implicit-select locator, 1.4 min; responsive/PNG regression also rerun and passed. Seven distinct regression cases passed across runs, not a final combined seven-case rerun. |
| `docker compose -f docker-compose.prod.yml config --quiet` | exit 0 with synthetic manifest/env values, no deployment |
| `docker build -f Dockerfile.app -t rabbit-ai-app:local-final .`; `docker build -f Dockerfile.web -t rabbit-ai-web:local-final .` | both exit 0; local image IDs `sha256:92b66025f18e81f6135b3fe9fec9c37094cdf10d8efe21d3cc211ef90bafd7d5` and `sha256:ea199509f9a160e28a59e8ce49ca33dade7e27b238961b7ec7e887e15dcc5904` respectively. No push; source snapshots include final runtime/dashboard changes. |

For integration and E2E, set `APP_ENV=test`, `TEST_DATABASE_URL` and `TEST_REDIS_URL` to the dedicated local test services before invocation. Browser used installed Microsoft Edge (`RABBIT_TEST_BROWSER=msedge`). See `privacy-recovery.md` for actual dump/restore and source-cache regression. These are executed suite results, not a claim of all 69 acceptance cases.

## Defects found and corrected

- Root TypeScript caught invalid synthetic-evaluation array comparison and Fastify injection test payload type. Corrected, rechecked.
- The integrated privacy test initially returned 42 passed/1 failed: a cache row referenced a source only, not the deleted subject ID. Source-overlap cleanup now resolves evidence/incident message and knowledge document IDs, purges overlapping cache entries and invalidates surviving case revisions. Focused 5/5 privacy/legacy/queue integration, fresh dump/restore and integrated 47/47 passed after correction.
- Dependency audit initially reported one moderate dev-only advisory. Removed unused drizzle-kit rather than disabling the audit; frozen install and complete audit passed. Runtime uses Drizzle plus committed SQL migrations.
- The release workflow builds both images, scans for high/critical vulnerabilities and secrets, then publishes with SBOM/digest artifacts. These remote steps have not run. The scripts require immutable image inputs, explicit owner approval and a separate migration DB credential. Local test deployment is isolated from production.

## Load observations

- 300 concurrent XP events across 30 members: 31 awards and 31 ledger rows, 2,179 ms elapsed, p50 106 ms, p95 449 ms, process RSS 151 MiB. Timing-dependent award count is not expected to be constant because the real cooldown is used; ledger equality is asserted.
- Mixed run: 200 message events scheduled at 20/s, 30 simultaneous synthetic AI requests, real PG/Redis admission and one actual Sharp rank render. 4 completed / 26 shed, peak active AI 4, PNG 24,826 bytes, elapsed 10,027 ms, XP p95 918 ms, peak process RSS 166 MiB, process CPU 1,249 ms, combined ledger rows 140. Every unexpected AI error, ledger mismatch or invalid PNG fails the harness.
- This is host-process evidence, not end-to-end live gateway/provider latency or aggregate VPS CPU/RAM evidence. The real 2 CPU/4 GiB deployment gate is not measured.

## Evaluation boundary

The independent fictional corpus is split by scenario family. Mock predictions test schema/orchestration and metric calculation, not semantic accuracy. The local gate flagged 18/40 positive cases, 20/70 negative cases, and 5/20 uncertain cases; these are screening observations, not punishment decisions. Actual model precision/recall, approved scope, policy approval and guarded-auto activation remain unverified.

## Isolated image runtime smoke

Ran locally on Docker using a newly created synthetic PostgreSQL database and separate Redis container, no host-facing application ports and no Discord or AI integration enabled. Applied all nine migrations (0001–0008 and 0010), replay applied none, `node dist/scripts/db-check.js` verified nine checksums. Deliberately changed one checksum in the disposable database; check exited nonzero, then recreated that disposable database from reviewed migrations. Started the compiled API, worker and bot images. API readiness returned 503 before worker started, 200 once healthy, 503 after stopping worker and 200 after restarting it. Auth/me returned 401, Discord OAuth start returned 503 as disabled. Caddy returned 200 for root, SPA deep link and proxied readiness. All smoke assertions passed. Temporary smoke containers/database are removed; shared synthetic development PG/Redis are kept. This is not production auth, TLS, migration-role privilege or VPS deployment evidence.

Worker/runtime focused checks also passed 11/11 integration and 6/6 unit, including actual PG/BullMQ/signed bot-worker bridge and one case advisory; the report path denies missing private scope before loading evidence, then sends one advisory with no durable job text through synthetic Discord/provider boundaries. Counts overlap the full suites and must not be added again.

## Database and runtime boundaries

SQL migrations are authoritative; schema mirrors do not yet cover all additions. Actual integration runs use real database transactions, Redis queue references, signed broker requests and mock external ports. They verify meaningful persistence, concurrency, stale evidence, authorization, privacy and replay invariants. They do not assert real external effects. See `../known-gaps.md` and the original acceptance matrix for release blockers.
