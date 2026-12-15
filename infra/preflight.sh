#!/usr/bin/env bash
set -euo pipefail
: "${RABBIT_APP_IMAGE:?immutable application image required}"
: "${RABBIT_WEB_IMAGE:?immutable web image required}"
: "${RELEASE_VERSION:?release commit required}"
: "${RABBIT_DOMAIN:?approved domain required}"
: "${RABBIT_SECRETS_DIR:?secret directory required}"
: "${RABBIT_RUNTIME_ENV:?runtime env file required}"
for image in "$RABBIT_APP_IMAGE" "$RABBIT_WEB_IMAGE"; do
  [[ "$image" =~ ^ghcr\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]] || exit 2
done
[[ "$RELEASE_VERSION" =~ ^[0-9a-f]{40}$ ]] || exit 2
[[ "$RABBIT_DOMAIN" =~ ^[A-Za-z0-9.-]+$ && "$RABBIT_DOMAIN" == *.* ]] || exit 2
test -r "$RABBIT_RUNTIME_ENV"
for name in db_password db_url migrate_url redis_url redis_config session_secret role_broker bot_worker discord_bot_token discord_client_secret ai_master_key evidence_master_key; do
  test -r "$RABBIT_SECRETS_DIR/$name" || { printf 'Missing readable secret file: %s\n' "$name" >&2; exit 2; }
done
test -s "$RABBIT_SECRETS_DIR/migrate_url"
test -s "$RABBIT_SECRETS_DIR/db_url"
if cmp -s "$RABBIT_SECRETS_DIR/migrate_url" "$RABBIT_SECRETS_DIR/db_url"; then
  printf 'Separate migration and application credentials required\n' >&2; exit 2
fi
command -v docker >/dev/null
command -v flock >/dev/null
command -v curl >/dev/null
docker compose version >/dev/null
docker compose -f docker-compose.prod.yml config --quiet
