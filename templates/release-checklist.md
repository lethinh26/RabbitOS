# Release gate

- [ ] CI passed for exact main SHA; tag and immutable manifest verified; scans clean/approved.
- [ ] Owner inputs, Discord permissions/intent review, privacy notice and provider data approval verified.
- [ ] Semantic moderation off/shadow unless independent evaluation and explicit approval.
- [ ] Preflight, backup checksum/offsite, migration compatibility, rollback version available.
- [ ] Prod deployment explicitly authorized; concurrency lock; no build on VPS or volume deletion.
- [ ] Smoke: HTTPS, API, DB, Redis, gateway, worker heartbeat, synthetic canary, actual release version.
- [ ] Degraded behavior, pending action reconciliation, monitoring and backup alerts working.
- [ ] Record manifest, deploy actor, time, actual evidence, known gaps and rollback conditions.
