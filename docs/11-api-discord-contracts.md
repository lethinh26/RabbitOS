# REST, OAuth, SSE and Discord commands

Base `/api/v1`. JSON, Zod validated request and response, generated OpenAPI. REST response `{data,meta:{requestId,...}}`; error `{error:{code,message,details?},requestId}` sanitized. Status 400 validation, 401 no session, 403 insufficient permission, 404 absent/hidden resource, 409 revision/state/idempotency conflict, 429 rate/budget (retry-after), 503 dependency unavailable. All guild routes enforce membership+permission server-side; never trust URL/body actor. Snowflakes strings, bigint amounts serialized decimal strings, UTC timestamps ISO8601. Cursor pagination `?limit=25&cursor=...` max100; stable ordering and scoped filters. Mutations require CSRF + `Idempotency-Key` when side effects, `If-Match` or version for edits, reject conflicting reuse. Audit request ID. Do not return secrets or raw logs.

## Auth and setup

| Method/path | Permission / contract |
|---|---|
| GET `/auth/discord/start` | generate state, PKCE if supported, redirect to configured OAuth URL |
| GET `/auth/discord/callback` | validate state/session binding, exchange code server-side, rotate opaque session; no token in URL |
| GET `/auth/me` | minimal user DTO and locale |
| POST `/auth/logout` | revoke session; CSRF |
| GET `/guilds` | authorized user guilds intersect bot installed/accessible; setup status |
| GET `/guilds/:guildId/setup` | owner/admin; required permissions/intents/roles/provider approval status |
| PATCH `/guilds/:guildId/settings` | admin scoped validated settings/version; audit |
| GET/PATCH `/guilds/:guildId/channels/:channelId/settings` | admin; channel exists/allowed, explicit flags |
| GET/PATCH `/guilds/:guildId/permissions` | owner/delegated; validate Discord hierarchy and prevent self escalation |

OAuth code flow scope `identify guilds` initially, only add scopes when justified. Short-lived opaque server session cookie HttpOnly Secure SameSite=Lax, session hash in DB; rotate after login, expiry/revoke, validate current Discord permissions for high impact. Redirect allowlist local paths, no open redirect. Use one origin Caddy route, CSRF token + Origin check for mutations.

## Module endpoints (guild prefix `/guilds/:guildId`)

| Method & suffix | Behavior / authorization |
|---|---|
| GET `/overview` | permitted aggregate counters; time range, actual data only |
| GET `/members` | authorized limited searchable member metadata, cursor |
| GET `/levels/me`, `/leaderboard` | own rank and configured public leaderboard |
| GET/PATCH `/levels/config` | admin; rate, cooldown, exclusions, role rewards; versioned |
| POST `/levels/adjust` | authorized staff; userId, amount, reason; ledger and audit |
| GET/PATCH `/rank-card/me` | self template/accent/asset/ping; preview endpoint rate limited |
| GET `/economy/me`, `/economy/transactions` | self or explicit ledger permission |
| POST `/economy/daily`, `/economy/purchase` | atomic member actions; itemId / idempotency |
| POST `/economy/adjust` | staff; target, delta, reason; no negative balance |
| GET/POST `/reports` | member own/authorized staff list; create targetId/reason/evidenceRefs/anonymous |
| GET `/reports/:id` | reporter own status; accused only authorized outcome; staff full scoped DTO |
| POST `/reports/:id/{assign,investigate,accept,reject}` | staff, expectedVersion + ruleId/reason; shared use case |
| POST `/reports/:id/withdraw` | reporter before terminal; no reward |
| GET `/moderation/cases` | staff, filters, cursor |
| POST `/moderation/cases/:id/review` | staff verdict, rule/reason, optional confirm warning |
| GET `/warnings/me`, `/warnings?userId=` | own summary / scoped staff evidence |
| POST `/warnings`, `/warnings/:id/revoke` | authorized moderation, reason/evidence, idempotent |
| POST `/jail`, `/jail/:id/release` | authorized staff, duration/reason, confirmation if high impact |
| GET/POST `/appeals`, POST `/appeals/:id/resolve` | owner-of-case create/status; staff independent review |
| GET/PATCH/DELETE `/memory/me` | self opted-in confirmed keys, remove invalidates caches |
| POST `/memory/confirm` | actor-bound opaque candidate ID; expiry and consent |
| GET/POST/PATCH `/knowledge/documents` | admin draft; visibility scoped |
| POST `/knowledge/documents/:id/{publish,archive,reindex}` | admin, immutable version; embedding opt-in |
| GET/POST `/rules/versions`, POST `/rules/:id/{publish,rollback}` | admin preview + publish; policy gate |
| GET/POST `/personality/versions`, POST `/personality/:id/{preview,publish,rollback}` | admin, mock preview label / approved real provider |
| GET/POST `/ai/providers`, PATCH/DELETE `/ai/providers/:id` | privileged, write-only key; masked metadata |
| POST `/ai/providers/:id/test` | privileged; harmless synthetic probe; no arbitrary URL |
| GET/PATCH `/ai/routes`, `/ai/budget` | privileged; versions/capabilities/limits; no direct raw call |
| POST `/ai/playground` | staff authorized, synthetic inputs by default, explicit cost scope |
| GET `/ai/usage`, `/ai/decisions`, `/ai/queue-status` | aggregates and reason metadata, not full prompt |
| GET/POST `/learning/evaluations`, POST `/learning/:id/{approve,rollback}` | authorized, synthetic eval workflow and approval |
| GET `/audit`, `/system/status` | staff with explicit scope, redacted metadata |
| GET `/events/stream` | authenticated SSE scoped to guild; heartbeat, invalidate IDs, no raw content |

File upload endpoint: authenticated multipart, MIME sniff, size/pixel/count limits (proposed 8MiB per evidence, 3 per report), opaque asset ID, checksum, private object/storage; signed short-lived authorized download, no arbitrary URL fetch. Validate and sanitize SVG or reject user SVG. Strip EXIF. Do not expose source/private URLs. Errors and loading state consistent.

Example report review body: `{"expectedVersion":3,"ruleId":"RULE_03","reason":"Verified against linked evidence"}`. Reply accepted `{data:{id,status:"accepted",warningId,coinAwarded:"50",externalActionStatus:"pending",version:4},meta:{requestId}}`. If reused accepted idempotency key same response, conflicting action returns 409. Never show Jail applied until Discord executor acknowledges.

Health: `GET /health/live` process only, `GET /health/ready` core DB/Redis readiness, public limited status; Discord gateway/worker heartbeat and optional AI provider degraded in protected `/system/status` or internal endpoint. Keep detailed health internal. Separate readiness from provider availability.

## Discord commands

| Command | Input / outcome |
|---|---|
| `/chat`, `/ask` | free text; ACK/defer immediately, route through chat gate; default private if sensitive |
| `/memory view`, `/memory set`, `/memory edit`, `/memory delete` | self, approved keys only, confirmation and deletion |
| `/level`, `/rank`, `/leaderboard` | own/optional permitted member; period/pagination; render card |
| `/balance`, `/daily`, `/shop`, `/inventory` | self; ledger-backed, confirmation for purchase |
| `/report create` (or `/report` shortcut), `/report status` | target, reason, evidence, anonymity; case receipt ephemeral |
| Message context menu `Report message` | prefill target/revision, modal reason/anonymous; authorize evidence |
| `/appeal` | case ID/reason; private receipt |
| `/warn`, `/warnlist`, `/delwarn` | permitted actor/target/rule/reason/evidence; delwarn revokes not deletes |
| `/jail`, `/unjail` | target/duration/reason/confirmation as appropriate |
| `/afk`, `/counting`, `/hug`, `/pet`, `/avatar`, `/poll`, `/event`, `/giveaway`, `/ticket`, `/trivia` | scoped deterministic interactions, cooldown, flags |
| `/setup`, `/config`, `/dashboard`, `/admin ask` | permission checks, links/setup panels; admin ask proposes tools |

Discord does not allow a command simultaneously as plain top-level and subcommand group; choose consistent implementation `/report create` and `/report status`, context menu, optionally separate `/report-quick` alias if needed. ACK initial interactions within 3s; target <1s; defer for I/O/AI, edit original/followup within token validity, persist outcomes when token expired. Buttons use opaque custom ID mapping to guild, actor/permission, action, resource version, expiry; verify live on click (not trust visual controls); handle stale buttons/duplicate clicks with ephemeral notice. Register test guild commands in dev; global command updates explicit release task, not every startup. No blanket Administrator permission; request minimum enabled feature permissions/intents, verify hierarchy; honor rate limits and Discord embed/component limits.
