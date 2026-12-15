---
name: rabbit-security
description: Review or implement authentication, authorization, data retention, Discord policy, model provider safety, action confirmation, secrets and threat mitigations in Rabbit AI.
---

# Security review workflow

Read `docs/14-security-privacy.md`, `docs/11-api-discord-contracts.md`, `docs/19-references.md`. Verify current platform policy before real AI deployment.

- Map every data class, actor, permission, purpose, retention and external recipient. Deny by default. Scope by guild and channel/thread ACL; revalidate at execution. No ambient personal profiles, scraping, unsolicited DMs, training on Discord API messages, or unapproved provider transfer. User-controlled memory only. No live data without authorization.
- OAuth state, PKCE where supported, secure opaque cookie, CSRF + Origin, redirect allowlist; per-action RBAC/hierarchy. Never trust client or model actor IDs. Every write tool has typed schema, allowlist, plan preview/confirm and idempotency; no shell/SQL, no automatic severe AI sanction.
- Validate provider URL/attachments (SSRF, DNS, redirects, size/MIME/pixels, XSS); use AES-GCM random nonce/key version/AAD, external master key, write-only API, redacted logs. No secret in source/browser/jobs/prompt. Do not expose raw evidence; signed authorized downloads.
- Implement deletion cascade, queue cancellation, cache purge, backup restore deletion ledger. No overretention. Check dependency/image/secret scan and least privilege/nonroot Docker; no docker socket.
- Test A-SEC cases including cross-tenant/role revocation, private context leakage, SSRF, key exposure, CSRF, injection, deletion. Block release if high/critical issues remain; report limitations and required owner approvals.
