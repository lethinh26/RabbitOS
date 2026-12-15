# Foundation evidence, 2026-12-15

Baseline Git commit: 1705e18. Workspace D:/Work/Rabbit/Rabbit AI (Windows).

Observed host Node v24.13.1; registry Node v26.15.0 was resolved and invoked by `npm exec --yes --package=node@26.15.0 -- node --version` (exit 0). pnpm 11.24.0. No system Node version change.

- Initial dependency install via host Node returned pnpm ERR_PNPM_IGNORED_BUILDS for optional msgpackr-extract. Explicitly deny its native build (JS fallback), retain esbuild and Sharp approvals, then use Node26.
- `npm exec --yes --package=node@26.15.0 -- pnpm install --no-frozen-lockfile`: exit 0.
- `npm exec --yes --package=node@26.15.0 -- pnpm install --frozen-lockfile`: exit 0, all 18 workspace projects.
- `npm exec --yes --package=node@26.15.0 -- pnpm exec vitest run packages/contracts/src/contracts.test.ts packages/config/src/config.test.ts --project unit`: exit 0, 2 files / 6 tests passed (317 ms). These are foundation tests, not fulfillment of all A-SEC or A-OPS cases.
- `node scripts/check-trace.mjs --write`: exit 0; 24 R-ID, 69 A-ID, 42 tasks, 20 additional audit regression groups; dependency graph valid. All original acceptance cases remain UNVERIFIED.
- Docker daemon was initially unavailable; started existing local Docker Desktop. `docker version` returned client/server 29.5.2. Verified existing PostgreSQL 17 and Redis 7 image repo digests; local isolated Compose only. No other projects' containers changed.
- First full workspace typecheck while workers were still creating package entrypoints failed with missing modules and pending AI transport types. Not an acceptance pass.

Pending: complete modules, full lint/typecheck/build, real database/Redis tests, browser QA, security/recovery/load, live credentials and production authorization. ESLint 9.39.5 registry deprecation warning requires compatibility review before final release; no suppression of runtime gates.
