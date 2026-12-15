# CI/CD, VPS deployment, operations and recovery

Target Ubuntu Server 24.04 LTS, 2 vCPU, 4 GiB RAM. Docker Engine + Compose v2, Caddy, GHCR private images by default, GitHub Actions hosted runner builds images. Do not compile frontend or model on VPS. Actual architecture, domain, disk, access and quotas owner supplies. No production execution authorized by spec alone.

## Services and resource budget

| Service | Image / command | Planned memory MiB incl native overhead |
|---|---|---:|
| OS + Docker | host | 650 |
| postgres | pgvector-compatible PostgreSQL 17 pinned digest; named volume | 650 |
| redis | supported Redis pinned digest, AOF, noeviction | 300 |
| rabbit-bot | rabbit-app, bot entrypoint | 350 |
| rabbit-api | rabbit-app, api entrypoint | 300 |
| rabbit-worker | rabbit-app, worker entrypoint | 600 |
| rabbit-web | rabbit-web, static React + Caddy | 80 |
| reserve | headroom | 1166 |
| total | | 4096 |

Budget not measured. Start PostgreSQL shared_buffers=256MB, work_mem=4MB, max_connections=50; small pools per process (5-8) plus migration. Redis maxmemory 128-192MB, noeviction, AOF everysec, reserve memory for rewrite. Queue completed/failed bounded, cache TTL and admission. Node heap tune below container limit (e.g. 192-256 MiB bot/API, 384 worker initially, measure). 2GB swap optional safety margin not performance capacity. Render concurrency1, global AI4. Avoid overlapping build, backup and heavy eval. Log rotation 10MB x3 per service proposed, redacted logs. Restart unless-stopped, graceful SIGTERM drain (stop gateway intake, pause worker, finish bounded in-flight, recover pending jobs), health checks. Only Caddy binds host 80/443; SSH restricted via firewall. PG/Redis/API internal ports only. Named volumes `postgres_data`, `redis_data`, `caddy_data`, `caddy_config`, `rabbit_assets`; backups separate. Nonroot application user; read-only root FS when possible, tmpfs for temp, cap drop, no privileged or Docker socket. Do not blindly use internal network that blocks required outbound Discord/AI connections; allow controlled egress.

Compose implementation outline (not executable yet): `db`, `redis`, `bot`, `api`, `worker`, `web`, one-off `migrate`. Health DB `pg_isready`, Redis ping, API live/ready, worker heartbeat, bot gateway ready. `depends_on: service_healthy` for startup dependencies; app must still reconnect during runtime. Caddy serves SPA route fallback but API paths proxy first; preserve `/api/v1`; TLS via domain DNS/ports, optional Cloudflare with Full(strict) and origin validation. SSE buffering disabled/flush appropriate. Health details internal; public status limited. Do not expose Caddy admin port.

## Local and test

`docker-compose.dev.yml` exposes DB/Redis only loopback if needed, separate volumes and credentials. Local app mock provider by default, test Discord application and test guild separate from production. `docker-compose.prod.yml` references digest manifest and secrets, no build. Test staging on dev machine/CI or separate VPS; not full duplicate stack on 4GB prod. Before first deployment provision domain, DNS A/AAAA as valid, firewall 80/443 and restricted SSH, SSH key/known_hosts, nonroot deploy account, `/opt/rabbit/{releases,shared,backups}` with permissions, secure secrets and backup storage. Verify `uname -m`, disk and Docker version; build target architecture. Owner must approve environment. Do not run unverified remote install scripts blindly. Review OS security updates/reboot window.

## GitHub Flow and workflows

Protect main with CI and review, feature/*, fix/*, hotfix/*. Release SemVer annotated tag `vX.Y.Z` on tested main commit. Workflow actions pinned by full commit SHA; dependency lockfile. No production secrets on PRs/forks; avoid `pull_request_target` with untrusted checkout. Minimal permissions per job, environment production separate. Required reviewers if plan supports, otherwise explicit manual workflow_dispatch and authorized access. Concurrency production deploy group with cancel-in-progress false + VPS flock. Record actor, SHA, manifest, audit.

| Workflow | Trigger | Required jobs |
|---|---|---|
| ci.yml | PR/push main | checkout, Node26/pnpm, frozen install, lint/typecheck/unit, PG+Redis migration/integration, mock AI, build, E2E, dependency/secret scan, test artifacts |
| release.yml | v* tag | verify tag commit reachable main and CI passed for same SHA (or rerun required jobs); Buildx multi-stage, nonroot runtime, frozen lockfile; test images, scan/SBOM, push GHCR, immutable digests, manifest artifact |
| deploy.yml | workflow_dispatch release input / approved environment | validate manifest from successful release, SSH host key verify, preflight, lock, pull, backup, migration, service update, smoke, record/rollback |
| rollback.yml | authorized manual dispatch previous release | verify compatible schema, same lock, pull previous digests, restart, smoke, audit |
| ai-eval.yml | approved manual/schedule with limits | synthetic fixtures, real approved provider only, no Discord data, budget, aggregate result artifact |

Two images: `ghcr.io/<owner>/rabbit-app` (bot/api/worker/migrate entrypoints) and `.../rabbit-web` (Vite build + Caddy). Tags version + SHA, deploy by `@sha256:` digest. Build on CI (multi-stage build deps, runtime only); no `latest`. Manifest includes version, commitSHA, image digests, schema migration range, config/command version, build timestamp and checksums; verify provenance before deploy. Pin infra images independently and include digest in manifest. GHCR production credential read-only; pipeline package write via scoped GITHUB_TOKEN. Avoid long-lived write key on VPS. No secret build args/layers.

## Deploy sequence (script contracts to implement)

1. `preflight.sh`: check SSH, Docker/Compose, disk space for new images and backup, CPU/RAM/health, secrets present without printing, current release manifest, valid digest/architecture; verify target is authorized. Acquire `flock /opt/rabbit/shared/deploy.lock`; exit if lock unavailable.
2. Pull digests and validate image labels/schema version; stage manifest/compose in `/opt/rabbit/releases/<version>`. Capture previous known-good release. Use `docker compose config --quiet` with secret-safe logging. If pull fails leave current services.
3. Backup before migration (`pg_dump -Fc` using restricted credentials, encrypted offsite, checksum; ensure backup recoverable). Expand/contract migrations; advisory lock; one-off migrate container. For non-compatible change require maintenance plan/pause writes and owner approval; do not automatically restore stale backup. If migration fails stop deploy and inspect compatibility; old release may continue only when safe.
4. Drain old worker/bot gracefully, stop old bot before new gateway session; keep PostgreSQL/Redis volumes. Update app services with pinned manifest, `docker compose up -d --no-build` (implementation uses release env file), wait readiness timeout; avoid `down -v`, avoid deleting volumes. Register Discord command schema only if needed and authorized.
5. Smoke: public HTTPS/static route, `/api/v1/health/live` and limited readiness, internal DB/Redis checks, API version, worker heartbeat/job synthetic canary without real model or user data, Discord gateway connected, sample authorized deterministic test command in test environment. Check no OOM/restart loop and pending action reconciliation. Provider outage marked degraded, not core readiness failure by itself.
6. If pass atomically record current manifest and deployment audit, keep previous images/releases. If fail roll back previous compatible digests and smoke; if incompatible block automatic rollback, incident/manual forward fix/restore plan. Never automatic DB restore that loses new member writes. Alert owner. Release lock. No promise zero downtime: bot reconnect causes brief interruption.

## Rollback and backup

Expand/contract (add, backfill, dual-read/write as necessary, switch, remove only after rollback window). No destructive migration without approval and rehearsal. Rollback image digest from manifest, verify config/schema compatibility and command contracts. If data restore required, stop writes, snapshot current DB, restore to new DB/isolated volume first, compare integrity and deletion ledger; owner approves switchover and reconciliation of post-backup transactions. Document RPO/RTO actuals. Backup daily PG custom format + permitted assets, release manifest/config, secrets encrypted separately. Offsite S3-compatible/backup host, encryption key separate, checksum and restore test. Proposed retention 7 daily/4 weekly/3 monthly, subject deletion/necessity. RPO target 24h, RTO <1h, not measured. WAL/PITR later if needed. Redis AOF not primary backup for money/warn; replay DB outbox on recovery. Test monthly restore and after schema changes.

## Monitoring and alerts

Pino JSON structured logs with request/trace ID and reason codes, no raw messages/prompt/keys. Docker rotation. `/health/live`, `/health/ready`, internal heartbeat age, queue depth/wait, provider errors/circuit, token usage, DB connections, CPU/memory/disk, backup age/current version. Metrics safe host collector (not docker socket in app), aggregate usage SQL. External uptime monitor, opt-in staff webhook; no sensitive content. Proposed alert: RAM >85% 5min, disk >80%, gateway/worker stale >60s, backlog/dead letter, AI daily budget >80%, backup >26h, repeated 5xx/429. Tune after measured baseline. AI outage: disable nonessential routes, staff review semantic cases, core functions work; DB outage fail closed; Redis pressure stop noncritical cache/jobs, outbox preserved; disk low stop heavy tasks and backup to offsite, never delete DB volumes. Single VPS SPOF. Scaling: measure first; increase resources/worker, external object storage, then sharding and DB replication/HA if needed. No Kubernetes/Kafka/extra Grafana stack by default.
