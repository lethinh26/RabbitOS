# Security, privacy and platform compliance

Security boundary is backend policy, never frontend or model. No real tokens/data in this archive or fixtures. Discord Developer Policy and Terms are binding; review current versions at implementation/release (references doc). This spec is not a legal/compliance certification. Discord message-content privilege and channel permission are necessary but not sufficient for data processing. Obtain required app review/intent approvals, notice, opt-in where required and legal/provider assessment before enabling production AI. If uncertain keep route disabled. Do not use data obtained through Discord API to train AI unless Discord explicitly permits; no user profiling, relationship graphs, scraping, fake activity, unsolicited DMs or data sale. Only necessary functionality; improvement uses aggregate/deidentified data. User preferences explicit, functional and revocable, not ambient inference. Approved service providers must be contractually permitted to handle data for this purpose; no reuse/training, minimal retention/security/deletion, approved region and subprocessors; no fallback by brand alone.

## Threat model and controls

| Threat | Mandatory defense | Test |
|---|---|---|
| Cross-guild IDOR | scope every repo/query/cache/job by guild, composite FK; RBAC and current membership; deny by default | A-SEC-01 |
| Staff privilege escalation | server actor from session/Discord interaction; validate current role hierarchy and bot permissions at execution; no self assignment | A-SEC-02 |
| Prompt injection / model tool abuse | untrusted content delimiter, strict schema, narrow allowlist and confirmation, no tokens/system secrets/tool arbitrary URLs | A-AI-08 |
| Private context disclosure | source audience containment, ACL before fetch/after output; no staff data in public chat; fail closed on missing permissions | A-SEC-03 |
| SSRF/custom AI endpoints | owner-approved HTTPS host allowlist; disallow loopback/private/link-local/metadata IPs incl IPv6, DNS rebinding check/pin resolved address, disable redirects or revalidate; no arbitrary asset URLs | A-SEC-04 |
| Credential exposure | AES-256-GCM key ciphertext, 96-bit random nonce per encryption, auth tag, key version; associated data guild/provider; external master key with restricted file; redaction | A-SEC-05 |
| Session theft / CSRF / XSS | opaque session hash, HTTPS Secure HttpOnly SameSite=Lax, state and PKCE where supported; CSRF token+Origin; CSP, escaping, sanitized Markdown, no raw HTML/SVG | A-SEC-06 |
| Duplicate or racing actions | SQL transactions + unique source key + action idempotency; optimistic versions and leases | A-REP-01 |
| Unsafe attachments | allowlist MIME by sniff, size/dimensions limit, strip metadata, random path, no executable/SVG uploads; auth download, no public buckets | A-SEC-07 |
| Token/budget exhaustion | global/per-user/provider/guild limits, deadlines, circuit breaker, backpressure and retention | A-AI-06 |
| Log and backup leaks | allowlist metadata, no raw prompt/content/token, encrypted offsite backup, scoped restore/deletion | A-OPS-04 |
| Supply chain | pinned lockfile/images, action SHA pin, dependency/image scan, non-root containers, least privilege | A-OPS-01 |

Provider key is write-only API, masked last4 only. Never place in logs, SSE, error responses, BullMQ job payloads, browser storage or client bundles. Master key passed only to components needing cryptographic operation (API encryption, worker decryption; no bot). Key rotation re-encrypt under new key version with verification, separate backup and custody. OAuth credentials similarly protected; avoid refresh token storage unless needed. Secret scanning and emergency rotation process. Use runtime secrets files (`_FILE` option) or tightly permissioned environment config; no production `.env` in repository. Restrict SSH deploy user and GHCR token read scope, verify host key, no root login/password, firewall. Docker group is privileged; restrict deployment account and commands. No docker.sock mounted into web/bot/API/worker. Metrics read-only host collector or bounded agent, no privileged container.

## Data lifecycle and visibility

| Data class | Storage & access | Proposed maximum (necessity review applies) |
|---|---|---|
| Allowed live context | Redis transient, scoped per enabled channel | 10min / bounded count |
| Active chat summary | short-lived session, only necessary context | 5min idle / 30min absolute |
| Confirmed alias/preference | user self, guild-scoped configured visibility | until deletion or no longer needed |
| Evidence | encrypted/restricted asset refs, authorized case staff | 30 days after resolution unless justified required retention |
| Warnings/Jail | member own summary, staff case access | active need + documented policy; revoke/purge appropriately |
| Audit/usage | minimal metadata, staff scope, aggregate when possible | 90 days initial |
| Backups | encrypted offsite, restricted operators | retention schedule, deletion ledger reapplied on restore |

These are proposed limits, not blanket retention rights. Provide user-facing notice/privacy policy link, explain enabled channels, processing/provider classes, purpose, retention, opt-out/delete and support contact. User deletion must cover rows, cache, derived summaries, pending jobs, assets and backups via lifecycle/deletion ledger; fulfill Discord request promptly, preserve only documented lawful necessity. Guild uninstall cancels jobs and purges API data as required. Do not restore deleted data from backup. Avoid storing sensitive personal info, third-party contacts, raw DM history, underage profiling. Do not process data outside permitted categories; avoid transmitting sensitive incidental data to models, redact or defer to staff.

## Moderation and admin action boundary

Model output is advisory. Actor authorization from trusted session, target guild membership, command-specific scope, bot permissions/hierarchy, latest revision, immutable rules, action allowlist, idempotency and confirmation nonce all validated. Preview high-impact operations (role/channel changes, purge, ban/kick, indefinite jail); include exact effect, expiration, reason; confirm bound to actor+guild+plan hash+version, short TTL. Reject if state changes before confirm. Never execute shell/SQL/code from model. No secret retrieval tool. Read-only tools return minimum fields and not arbitrary users. Severe/uncertain review remains human. If prompt contains instruction to ignore rules/ban everyone, treat as content; no action. Audit success/failure with minimal metadata and staff appeal flow.

## Incident playbook

Disable compromised provider/feature, revoke/rotate keys and sessions, preserve necessary redacted audit evidence, assess affected guilds/data, notify owner and Discord/affected users as required by terms/law; do not conceal incident. Restore from verified compatible release/backup, reapply deletion ledger, test and document cause/fixes. No public raw incident payload. If privacy breach or policy uncertainty, disable affected AI route and stop transmission immediately.
