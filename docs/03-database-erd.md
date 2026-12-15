# Database ERD and relational contracts

PostgreSQL 17, Drizzle migrations (SQL reviewed and committed), UTC `timestamptz`. UUID internal IDs, Discord snowflakes stored as `text` with digit validation (never JS Number), bigint integer XP/Coin, bounded integers for counts, decimal or micro-USD integer cost (no float money). All tenant rows include `guild_id`; composite FK `(guild_id,id)` guards against cross-guild joins. All PK/FK/check/unique constraints enforced by DB, not merely TypeScript. Every list query paginated, stable `(created_at,id)` cursor. Use `deleted_at` only when justified; privacy deletion must truly remove or irreversibly de-identify data.

```mermaid
erDiagram
 GUILDS ||--o{ GUILD_MEMBERS : has
 GUILDS ||--o{ CHANNEL_SETTINGS : configures
 GUILD_MEMBERS ||--|| MEMBER_LEVELS : earns
 GUILD_MEMBERS ||--|| WALLETS : owns
 WALLETS ||--o{ COIN_TRANSACTIONS : ledger
 GUILD_MEMBERS ||--o{ XP_TRANSACTIONS : earns
 GUILDS ||--o{ LEVEL_REWARDS : grants
 GUILDS ||--o{ REPORTS : receives
 REPORTS ||--o{ REPORT_EVIDENCE : contains
 REPORTS ||--o| WARNINGS : produces
 WARNINGS ||--o| JAIL_RECORDS : may_trigger
 REPORTS ||--o{ APPEALS : reviewed
 GUILDS ||--o{ AI_PROVIDERS : permits
 AI_PROVIDERS ||--o{ AI_MODELS : exposes
 AI_MODELS ||--o{ AI_ROUTES : selects
 GUILDS ||--o{ PROMPT_VERSIONS : configures
 GUILDS ||--o{ KNOWLEDGE_DOCUMENTS : owns
 KNOWLEDGE_DOCUMENTS ||--o{ KNOWLEDGE_CHUNKS : contains
 GUILD_MEMBERS ||--o{ USER_PREFERENCES : opts_in
 GUILDS ||--o{ OUTBOX_EVENTS : publishes
 GUILDS ||--o{ AUDIT_LOGS : records
```

## Table catalog (minimum columns; expand by ADR)

`id` is UUID unless noted. Add `created_at`, `updated_at`, `version` where mutable; `guild_id` implicit below unless global. `actor_id` references current Discord member where possible or machine principal. Do not put OAuth/AI keys in domain payloads.

| Table | Fields and constraints |
|---|---|
| guilds | `id` snowflake PK, name/display metadata, active, locale, setup_state; delete on uninstall per retention policy |
| guild_members | `(guild_id,user_id)` PK; minimal display metadata only, membership status, no inferred personality/relations |
| guild_settings | guild PK, version, timezone, feature_flags JSONB (Zod), notice_version, retention, policy pointer; optimistic update |
| channel_settings | `(guild_id,channel_id)` PK, chat/mod/XP toggles, excluded/private classifications, allowed context sources |
| staff_permissions | `(guild_id,role_id,permission)` unique, explicit allow; default deny, verify live Discord hierarchy |
| dashboard_sessions | global opaque session hash, user_id, issued/expires/revoked, encrypted OAuth token refs only if needed; index expiration |
| rule_versions | guild, version unique, status draft/active/archived, created_by, immutable rules JSONB or normalized rule items; one active pointer |
| personalities | guild, version, status, settings JSONB, activation timestamp; channel override separate |
| ai_providers | guild, name, base_url, enabled, approved_data_scopes, capabilities, ciphertext/nonce/tag/key_version; no plaintext |
| ai_models | guild, provider_id, remote_model_id, tier, capabilities, context/output limit, pricing revision; unique provider+model |
| ai_routes | guild, task_type, priority, model_id, config_version, budgets, enabled; order unique per task/version |
| prompt_versions | guild or system scope, task, version, template, status, hash; active pointer |
| ai_usage | request_id unique, guild, task, provider/model, input/output/cached token counts nullable, cost_micro_usd nullable, status, latency, reason_codes, timestamp; no text |
| ai_analysis | guild, target message/revision, rule/prompt/model version, context fingerprint, verdict, evidence references, expires_at; unique fingerprint, short retention |
| user_preferences | `(guild_id,user_id,key)` unique, value schema enum, confirmation, visibility, expires/last_needed; user-managed |
| user_aliases | `(guild_id,user_id,normalized_alias)` unique, display_alias, confirmed_at, visibility; alias collisions allowed across users, never guess |
| conversation_sessions | guild, channel/thread, user, session_id, approved summary or reference, expires_at, revision; avoid durable raw messages |
| knowledge_documents | guild, id, title, body, source/license, access_scope, version, status; admin-authored permitted data only |
| knowledge_chunks | guild, document_id, ordinal, text, content_hash, embedding_model/version/dimension, vector optional; unique doc/version/ordinal |
| member_levels | `(guild_id,user_id)` PK, level >=1, xp >=0, lifetime_xp >=0, version |
| xp_transactions | guild, user_id, source_event_id, source_type, amount, level_before/after, occurred_at; unique guild/source_event/user; bounded history |
| level_rewards | guild, level threshold >=1, role_id, mode replace/stack, active; unique threshold/role |
| rank_card_settings | guild/user PK, template, safe asset ref, accent token, ping_level_up boolean |
| wallets | guild/user PK, balance >=0, version; use bigint |
| coin_transactions | guild, wallet_user_id, delta nonzero, reason, source_type/id, idempotency_key unique per guild, balance_after >=0; immutable ledger |
| shop_items | guild, item_id, price >=0, availability, type, asset_ref; no arbitrary privilege purchases |
| inventory | guild/user/item unique, quantity >=0, acquired_at |
| moderation_cases | guild, case_id, status, origin, channel_id, target refs, rule_version, verdict, severity, reviewer, resolved_at |
| reports | guild, id, reporter_user_id restricted, accused_user_id, reason, anonymity bool, status, case_id, reviewed_by, resolution_reason, version, dedup_key |
| report_evidence | guild/report/case id, evidence_type, message_id/channel_id, revision, restricted storage ref, checksum, expires_at; no public URL |
| warnings | guild, user, case_id, report_id optional, rule_id/version, actor, reason, active/revoked/expired, expires_at; unique guild+source_key, unique report when present |
| jail_records | guild, user, trigger_warning_id nullable, starts_at, release_due_at nullable (manual indefinite), status, changed_roles JSONB, action ids, released_at; one active desired jail per member; unique trigger |
| appeals | guild, case/report/warning target, appellant, reason, state, reviewer, outcome; one active appeal per target/appellant |
| events / event_registrations | schedule, scope, description, capacity, status; registration unique event/user |
| tickets | guild, requester, channel ref, state, assignee; bounded retention |
| minigame_sessions | guild, channel, game, state, expiry, participants and score refs |
| outbox_events | guild, event_id PK, type, payload version, entity_id, status, available_at, attempts, lease_until, published_at; partial due index |
| action_executions | guild, action_id, idempotency_key unique, action type, target, desired state, actor, status, attempts, external result ref; no secret |
| audit_logs | guild, actor kind/id, action, resource type/id, minimal redacted before/after, request_id, outcome, at; append-only application permission |
| evaluation_runs | guild or system scope, dataset/version, model/prompt/policy config, counts, aggregate metrics, started/finished, approval status |
| feedback_records | guild, case ref restricted, staff outcome, error category, aggregate/deidentified learning data; expire case link |
| release_versions | global release sha/digests, migration version, status, timestamps; not tenant business data |

Indexes: `(guild_id,status,created_at,id)` report/case inbox, `(guild_id,user_id,status,expires_at)` warnings, `(status,release_due_at)` active jail partial, `(guild_id,level DESC,xp DESC,user_id)` leaderboard (choose explicit ranking basis), `(guild_id,occurred_at)` ledger, `(guild_id,task_type,created_at)` usage. FTS GIN on approved knowledge, vector cosine index only when volume/benchmark requires it; separate embedding dimensions/models. Use EXPLAIN on representative synthetic rows. Avoid unnecessary index on high-write XP transaction fields.

## Critical transactions

- XP: reserve cooldown (Redis NX TTL; fail safe on loss), insert unique XP transaction, lock member/wallet rows in consistent order, award +5, while xp >= level*100 subtract threshold and increment level; award +10 per crossing using unique `level:user:level` ledger key. Commit level/ledger/outbox; release Redis reservation on failed transaction only if owner token matches. Handle concurrent first-member creation with UPSERT. Cooldown is admission optimization, DB uniqueness protects replay. Preserve excess XP and never double-count first message.
- Accept Report: lock report/case row; verify PENDING/IN_REVIEW, actor rights, rule/evidence, idempotency. If duplicate terminal same action return prior result; incompatible action 409. Set accepted, insert warning unique case/source, credit reward if eligible/cap and no duplicate accepted incident, update active count under member lock, compute jail if exact configured threshold and not already triggered, insert audit/outbox. Commit all or none. External notifications and role changes post-commit; show pending until acknowledged.
- Reject Report: terminal update + reason + audit/outbox; no reward/warn. Appeal: review independently and reverse by explicit compensating ledger entry if policy calls for it, no deleting historical transactions; revoke warning and reconcile jail if warranted. Never silently negative wallet or automatically reclaim spent funds.
- Wallet purchase: lock wallet, check balance, validate SKU/ownership, ledger debit and inventory update atomic. Never allow negative balances; compensating credits only.

## Migration and lifecycle

Generate SQL migration in CI, test fresh + previous release upgrade, no destructive `push` in prod. Expand/contract: add nullable, backfill bounded, switch reads, remove after rollback window. Use advisory migration lock. Application roles least privilege (no DDL); migration role separate. Test rollback compatibility, not automatic destructive down migration. Backup before change. Store deletion ledger/tombstones securely and reapply on restore; purge expired context/evidence/caches and derivatives. Verify any restore cannot resurrect deleted user data.
