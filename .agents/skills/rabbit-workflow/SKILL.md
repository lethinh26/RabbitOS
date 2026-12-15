---
name: rabbit-workflow
description: Plan and implement Rabbit AI tasks using the approved specs, requirement IDs, incremental vertical slices, ADRs and verified delivery. Use for every coding task in the Rabbit AI monorepo.
---

# Workflow

1. Read repository root `AGENTS.md`, `README.md`, `docs/00-decisions-and-scope.md` and the relevant module spec. Inspect existing code/tests and `PROGRESS.md`; do not restart completed work or overwrite user changes.
2. Pick the earliest unblocked roadmap task; state requirement and acceptance IDs, files/modules, dependencies, data/auth/AI impacts and exact test plan. Use `templates/task.md`.
3. Load architecture, security, testing, AI or UI skills as relevant. If a minor detail is missing, choose reversible documented default. Do not choose production credentials, widen data collection, change punishment/reward defaults, or silently replace stack. Record ADR with tradeoffs.
4. Implement a complete vertical slice, test-first where practical; mock external services, do not insert fake UI behavior. Keep change focused; no unrelated cleanup. Use shared contracts/use cases; update docs and examples.
5. Execute lint, typecheck, targeted tests, build and integration/E2E as needed. Fix failures, retain exact output. Verify acceptance cases and permission/error paths. Do not pretend tests were run.
6. Update `PROGRESS.md`, ADRs and `templates/test-report.md` equivalent. Report code changes, actual tests, screenshots, risks, blockers and next task. Never deploy or access live data without authorization.

Read `docs/17-implementation-roadmap.md` for phase order, `docs/21-acceptance-test-cases.md` for concrete regression gates. If prerequisites unavailable, implement mock/disabled flow and mark blocked, not completed.
