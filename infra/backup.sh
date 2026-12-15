#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${RABBIT_BACKUP_RECIPIENT:?age public recipient required}"
: "${RABBIT_BACKUP_DIR:?backup directory required}"
mkdir -p "$RABBIT_BACKUP_DIR"
name="rabbit-$(date -u +%Y%m%dT%H%M%SZ).dump.age"
dest="$RABBIT_BACKUP_DIR/$name"
test ! -e "$dest"
trap 'rm -f "$dest.tmp"' EXIT
docker compose -f docker-compose.prod.yml exec -T db pg_dump -U rabbit -d rabbit -Fc --no-owner --no-acl | age -r "$RABBIT_BACKUP_RECIPIENT" -o "$dest.tmp"
test -s "$dest.tmp"
mv "$dest.tmp" "$dest"
(cd "$RABBIT_BACKUP_DIR" && sha256sum "$name" > "$name.sha256")
printf '%s\n' "$dest"
