#!/usr/bin/env bash
set -euo pipefail
: "${RABBIT_ROLLBACK_APPROVED:?explicit rollback authorization required}"
test "$RABBIT_ROLLBACK_APPROVED" = yes
: "${RABBIT_SCHEMA_COMPATIBLE:?review schema compatibility against previous release first}"
test "$RABBIT_SCHEMA_COMPATIBLE" = yes
bash infra/preflight.sh
for image in "${RABBIT_APP_IMAGE:?}" "${RABBIT_WEB_IMAGE:?}"; do
  [[ "$image" =~ ^ghcr\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]] || exit 2
done
exec 9>/var/lock/rabbit-ai-deploy.lock
flock -n 9
docker compose -f docker-compose.prod.yml config --quiet
docker compose -f docker-compose.prod.yml pull
# Conservative rollback: exact previously applied schema hashes must match the
# target image. No automatic destructive down migration or data restore.
docker compose -f docker-compose.prod.yml --profile migration run --rm migrate node dist/scripts/db-check.js
docker compose -f docker-compose.prod.yml up -d --wait api bot worker web
curl --fail --silent --show-error --max-time 15 "https://${RABBIT_DOMAIN:?}/api/v1/health/ready"
