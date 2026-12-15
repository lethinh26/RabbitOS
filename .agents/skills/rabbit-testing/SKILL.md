---
name: rabbit-testing
description: Author and run Rabbit AI unit, integration, E2E, AI evaluation, security, load and visual regression tests; verify acceptance cases and report honest evidence.
---

# Test workflow

Read `docs/15-testing-qa.md`, `docs/21-acceptance-test-cases.md`, `docs/08-learning-evaluation.md` and relevant spec. For each feature map R-ID to named A-test; use fictional guild/member IDs, fake clock and local mock provider. Never use production tokens, messages or database.

1. Write unit tests for deterministic state/arithmetic/route; add real PostgreSQL/Redis integration for transactions, concurrency, idempotency, outbox, migrations. Negative tests: cross-guild, revoked permission, stale version, missing context, duplicate, malformed input and outage.
2. For AI test exact call counts (zero ordinary chat, one debounced turn), batch per-target schema, deadlines, budgets, retries, fallback capability and scope. Test synthetic Vietnamese DM/quote/ambiguity and injection. Mock validates orchestration, not actual semantic accuracy; separately approved real eval with holdout and aggregate metrics.
3. For UI run Playwright flows and viewport screenshots, keyboard/focus/axe, loading/empty/error/forbidden. Use realistic fictional data, check actual screenshot and interaction results. Never fake API data in production.
4. Run `pnpm lint`, `pnpm typecheck`, targeted `pnpm test:*`, `pnpm build` and required integration/e2e commands. If scripts not yet exist, implement in phase0. Do not silently skip tests or weaken asserts. Load isolated equivalent VPS and failure recovery before release.
5. Use `templates/test-report.md`: exact commands, pass/fail/skip counts, commit/env, screenshot/evidence, failure cause/fix, remaining gaps. Only label passed if executed and successful. Block high/critical unresolved failures.
