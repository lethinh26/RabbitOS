---
name: rabbit-review
description: Review Rabbit AI code, architecture, UI, AI safety and releases against approved specifications, identify defects and provide severity-ranked actionable evidence.
---

# Review checklist

Read `AGENTS.md`, changed module docs, `docs/21-acceptance-test-cases.md`, relevant skills. Inspect diff and tests, not merely author claims. Review actual code and screenshots when relevant.

1. Trace requirement -> implementation -> test evidence. Detect regressions against legacy XP +5/2s, level*100, +10 Coin, accepted Report +50 once, fifth Warn Jail; verify shared use case, immutable ledger and replay/concurrent accept.
2. Check trust boundaries: guild scope, role hierarchy, provider scopes, private context, memory confirmation, no training from Discord API content, no raw prompt/secrets, model advisory only. Check route call counts and no LLM per ordinary message.
3. Review migrations, event/queue TTL/retries, outbox and external action idempotency, degraded states, resource usage. Check CI tag/digest, backup/rollback and deployment authorization.
4. UI: Rabbit Rose tokens, white dominant, responsive/keyboard, real data and error/empty/loading states, no inert controls, readable Vietnamese, evidence screenshots. Verify permissions on server not just UI.
5. Run relevant tests where possible; distinguish observed failures from hypotheses. Report findings severity (critical/high/medium/low), file:line, reproduction, impact, minimal fix/test. Block critical/high issues; do not hide missing test or claim pass from inspection. Record decision and unresolved risks. Review should not make unrelated changes without authorization.
