# Configuration and environment contract

Implement typed Zod env schema per process, fail startup on missing required values, redact values in errors/logs. `.env.example` generated in repo with placeholders only, never real secrets. Use `_FILE` secrets where supported; reject conflicting direct/file values. No public VITE variable containing secret. Values below are proposed startup defaults; adjust by ADR and tests.

| Variable | Process | Purpose/default |
|---|---|---|
| NODE_ENV / APP_ENV / RELEASE_VERSION | all | development/test/production, manifest version |
| DATABASE_URL / DATABASE_URL_FILE | bot/api/worker/migrate | restricted app DB role; migrate separate DDL role |
| REDIS_URL / REDIS_URL_FILE | bot/api/worker | private Redis auth and namespace |
| DISCORD_BOT_TOKEN_FILE | bot only | production or test app token |
| DISCORD_APPLICATION_ID | bot/api | app snowflake |
| DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET_FILE | api only | OAuth credentials |
| DISCORD_OAUTH_REDIRECT_URI | api | exact HTTPS callback |
| DISCORD_TEST_GUILD_ID | dev bot only | test slash command registration |
| APP_BASE_URL / CORS_ALLOWED_ORIGIN | api/web | same origin, no wildcard auth CORS |
| API_HOST / API_PORT | api | 0.0.0.0 internal / 3000 |
| API_TRUSTED_PROXY_IP | api | optional exact private IPv4 of dedicated immediate Caddy peer; unset ignores forwarded headers; never a CIDR, hop count or wildcard |
| SESSION_SECRET_FILE / SESSION_TTL_SECONDS | api | secure signing/opaque session, proposed 8h |
| AI_MASTER_KEY_FILE / AI_KEY_VERSION | API encrypt, worker decrypt | AES-256-GCM 32-byte key, rotate |
| AI_ENABLED / AI_MOCK_BASE_URL | worker | false in prod until approved; mock dev only |
| AI_GLOBAL_CONCURRENCY | worker | 4 |
| AI_QUEUE_MAX / AI_GUILD_QUEUE_MAX | worker/bot/api | 1000/100 |
| AI_DEFAULT_DAY_BUDGET_MICRO_USD | worker/api | 2000000 example, actual owner input |
| CONTEXT_TTL_SECONDS / CONTEXT_MAX_MESSAGES | bot/worker | 600 / 100 per allowed channel (context builder sends 10-25) |
| SESSION_IDLE_SECONDS / SESSION_MAX_SECONDS | bot/worker | 300/1800 |
| CHAT_DEBOUNCE_MS / CHAT_MAX_WAIT_MS / CHAT_MAX_FRAGMENTS | bot | 2000/5000/8 |
| MOD_BATCH_MS / MOD_MAX_TARGETS | bot/worker | 4000/10 |
| IMAGE_RENDER_CONCURRENCY / ASSET_MAX_BYTES | worker/api | 1 / 8388608 |
| LOG_LEVEL / LOG_REDACT | all | info, mandatory secret/content redaction |
| BACKUP_*_FILE / BACKUP_TARGET | backup runner only | offsite restricted key/credential |
| PUBLIC_DOMAIN / CADDY_EMAIL | web | TLS domain/cert contact |

No provider key in env examples; owner config through dashboard encrypted database or authorized seed mechanism. Separate test/prod Discord app, DB, Redis namespace, provider credentials, domain. Worker may need network outbound to approved model hosts; bot outbound Discord; API OAuth only. Do not allow arbitrary baseURL; security spec applies.

## Guild configuration versioned JSON (illustrative)

```json
{
  "locale":"vi", "timezone":"Asia/Ho_Chi_Minh", "version":1,
  "features":{"chat":false,"moderation":"off","leveling":false,"reports":false,"economy":false,"voiceXp":false,"knowledgeVector":false},
  "channels":{"aiChat":[],"moderationEnabled":[],"xpEnabled":[],"excluded":[],"staffInbox":null,"levelUp":null},
  "roles":{"staff":[],"member":null,"jail":null,"rankRewards":[]},
  "leveling":{"xpPerMessage":5,"cooldownSeconds":2,"thresholdBase":100,"coinPerLevel":10,"maxMultiplier":5},
  "reports":{"rewardCoin":50,"rewardDailyCap":3,"maxPer10min":3,"anonymousDefault":true,"appealDays":7},
  "warnings":{"expiryDays":null,"jailEvery":5,"durationMode":"active_count_minutes","extension":"max_due"},
  "personality":{"friendliness":85,"humor":70,"proactivity":35,"strictness":60,"style":"casual","emoji":true},
  "ai":{"routes":[],"dailyBudgetMicroUsd":2000000,"approvedProviderIds":[],"fallbackEnabled":false},
  "privacy":{"noticeVersion":null,"contextTtlSeconds":600,"evidenceAfterResolutionDays":30,"auditDays":90,"memoryOptIn":true}
}
```

Empty channel arrays mean disabled/no scope, not all channels. Feature setup validates channel/role existence and permissions before enable. `memoryOptIn:true` denotes requirement of per-user opt-in, not opt-in status of all users. Draft rules, providers, roles, policies and retention validated, publish atomically with version, cache invalidation, audit, rollback pointer. Strictness tone cannot change punishment policy. Config change must not retroactively apply imported warns. Never rely on hardcoded Discord IDs from legacy. Owner inputs in decisions doc. Validate timezones, nonnegative integer XP/coin, limits and safe defaults; reject unbounded context/queue/budget values. Record pricing and model capability versions. Separate policy rules from prompt/persona.
