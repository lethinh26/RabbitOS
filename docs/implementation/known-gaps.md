# Release boundary and remaining gates

The implementation is a locally exercised development baseline, not an approved production release. A blocked external dependency does not prove the corresponding workflow is complete. The task and acceptance registries keep partial cases open even when lower-level tests pass.

## Owner decisions and external evidence

- Separate Discord test application/guild, OAuth redirect, credentials, required intents, verified role hierarchy/channel ACLs, and live command/event/reconciliation receipts. Do not use the historical production bot for testing.
- Approved provider endpoint, capabilities, key custody, permitted data scopes, retention/no-training terms, pricing/limits and actual-provider semantic evaluations. Mock metrics cannot authorize guarded automatic moderation. Provisional policy values are synthetic; owner must approve actual guild rules, feature scopes, reward amounts and appeals.
- Sanitized legacy snapshot, provenance and owner review of active jail/ambiguous history; final-delta freeze, cutover reconciliation and preservation of writes after rollback. The CLI only imports explicit synthetic test manifests.
- Approved VPS/domain/TLS, restricted PostgreSQL runtime role and separate DDL migration role, authenticated Redis and least-privilege service access, secret-file ownership, image digest manifest, protected CI environments, review of image scans, backup key custody and offsite encrypted backup plus disaster recovery rehearsal. Local Docker is not an actual VPS deployment.

## Internal work not yet fully accepted

- Runtime command and UI parity across every product operation, complete live guild setup validation and feature enabling, real Discord role/channel/DM/notification delivery and failure-path receipts. External delivery is pending unless verified; no fake success.
- Voice XP has no trusted continuous participant/non-AFK interval adapter and stays disabled. Rank/season and engagement paths need the full acceptance matrix, especially retention of externally posted content. Full configurable rank studio and all optional integrations are not accepted.
- Chat/admin/summary integration and provider route approval/probe workflows are incomplete end to end; admin execution is intentionally fail-closed rather than delegating writes to the model. FTS exists; optional vectors remain disabled pending a compatible approved embedding provider. Actual semantic quality, exhaustive local-rule/XP classification and per-guild fairness are not established by mock contract tests.
- Privacy cleanup is exercised on relational data, isolated queues and local restored backups. External delivered messages, provider copies, incidental personal data in free text, offsite authoritative deletion-ledger custody and production restore gates require separate policy/evidence. No production deletion performed.
- Full UX failure-state coverage, 200% zoom/reduced-motion and visual verification of every page remain open; selected browser workflows and viewport/axe checks do not prove universal WCAG compliance.
- CI/release workflow definitions and manual deployment/rollback scripts are not remotely executed. Compatibility proof for rollback, remote deployment orchestration, production alerts/monitoring, resource limits on target 2 CPU/4 GiB, offsite RPO/RTO and operational runbook drills remain unverified.

Do not release until all P0 acceptance gaps are closed with the required evidence and owner authorizations. Keep production integrations disabled until the relevant gates are approved.
