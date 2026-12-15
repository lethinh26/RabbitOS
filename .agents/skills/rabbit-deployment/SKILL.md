---
name: rabbit-deployment
description: Build, test and review Rabbit AI Docker Compose, GitHub Actions, GHCR immutable release, VPS deploy, backups, monitoring and rollback on 2 vCPU / 4 GB.
---

# Deployment workflow

Read `docs/16-deployment-operations.md` and `docs/20-configuration.md`, security and testing skills. This is not permission to deploy production.

- Use Node26 multi-stage runtime image shared by bot/api/worker/migrate; Caddy/static Vite image. Pin dependencies and image digests. Only 80/443 public, SSH restricted; PG/Redis private persistent volumes; no builds on VPS, no privileged containers, no live secrets in CI PRs.
- CI PR/main: frozen lockfile, lint/type/unit/integration/migrations/mock AI/build/E2E/security scan. Release tag must point to tested main commit; publish GHCR image version/SHA/digest + manifest. Pin actions by SHA/minimal permissions. Production deployment explicit authorized workflow and environment lock.
- Preflight SSH host-key/disk/RAM/health/digest/secret presence without printing; lock, pull, backup offsite, compatible migrate with advisory lock, drain old worker/bot, start new, health/smoke, record manifest. Stop old gateway before new. No `down -v`; don't delete volumes. No automatic stale DB restore; rollback compatible previous digest or manual recovery plan.
- Resource targets: OS650, PG650, Redis300, bot350, API300, worker600, web80 MiB; reserve1166. Redis noeviction AOF, render1, AI4, measure actual RAM/CPU, log rotation. AI outage degrades AI only. Daily encrypted offsite backup; restore exercise and deletion ledger.
- Run isolated fresh deploy, failure rollback, reboot reconcile, backup restore and synthetic load tests before approval. Capture actual logs/digests/health and measured RPO/RTO; never assert live deploy happened without evidence.
