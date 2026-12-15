#!/usr/bin/env bash
set -euo pipefail
: "${RABBIT_DEPLOY_APPROVED:?explicit release authorization required}"
test "$RABBIT_DEPLOY_APPROVED" = yes
command -v age >/dev/null
command -v sha256sum >/dev/null
: "${RABBIT_BACKUP_RECIPIENT:?backup recipient required before deployment}"
: "${RABBIT_BACKUP_DIR:?backup directory required before deployment}"
bash infra/preflight.sh
for image in "${RABBIT_APP_IMAGE:?}" "${RABBIT_WEB_IMAGE:?}"; do
  [[ "$image" =~ ^ghcr\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]] || exit 2
done
exec 9>/var/lock/rabbit-ai-deploy.lock
flock -n 9
docker compose -f docker-compose.prod.yml config --quiet
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d --wait db redis
docker compose -f docker-compose.prod.yml stop api bot worker web
bash infra/backup.sh
docker compose -f docker-compose.prod.yml --profile migration run --rm migrate
docker compose -f docker-compose.prod.yml up -d --wait api bot worker web
curl --fail --silent --show-error --max-time 15 "https://${RABBIT_DOMAIN:?}/api/v1/health/ready"
