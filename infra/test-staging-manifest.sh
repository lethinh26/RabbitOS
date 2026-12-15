#!/usr/bin/env bash
# Local negative tests only: no Docker, network, credentials or service changes.
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
source staging-manifest.sh
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
a="$(printf '%064d' 1)"
b="$(printf '%064d' 2)"
sha="$(printf '%040d' 3)"
app="ghcr.io/example/rabbitos-app@sha256:$a"
web="ghcr.io/example/rabbitos-web@sha256:$b"
valid(){ printf 'RABBIT_APP_IMAGE=%s\nRABBIT_WEB_IMAGE=%s\nRELEASE_VERSION=%s\n' "$app" "$web" "$sha"; }
valid >"$tmp/valid"
rabbit_staging_manifest "$tmp/valid"
[[ "$RABBIT_APP_IMAGE" == "$app" && "$RABBIT_WEB_IMAGE" == "$web" && "$RELEASE_VERSION" == "$sha" ]]
reject(){ if rabbit_staging_manifest "$1"; then printf 'Unexpected acceptance of %s\n' "${1##*/}" >&2; exit 1; fi; }
sed 's/@sha256:.*$/:latest/' "$tmp/valid" >"$tmp/tag"; reject "$tmp/tag"
sed 's/example\/rabbitos-web/other\/rabbitos-web/' "$tmp/valid" >"$tmp/repo"; reject "$tmp/repo"
sed 's/^RELEASE_VERSION=.*/RELEASE_VERSION=main/' "$tmp/valid" >"$tmp/sha"; reject "$tmp/sha"
{ valid; printf 'RABBIT_APP_IMAGE=%s\n' "$app"; } >"$tmp/duplicate"; reject "$tmp/duplicate"
{ valid; printf 'COMPOSE_FILE=/tmp/untrusted.yml\n'; } >"$tmp/extra"; reject "$tmp/extra"
{ printf 'RABBIT_APP_IMAGE=$(touch %s)\n' "$tmp/executed"; printf 'RABBIT_WEB_IMAGE=%s\nRELEASE_VERSION=%s\n' "$web" "$sha"; } >"$tmp/injection"
reject "$tmp/injection"; [[ ! -e "$tmp/executed" ]]
{ printf 'RABBIT_APP_IMAGE=%s\n' "$app"; printf 'RELEASE_VERSION=%s\n' "$sha"; } >"$tmp/missing"; reject "$tmp/missing"
# No owner approval means exit before any local Docker or host changes.
if RABBIT_STAGING_APPROVED=no bash deploy-staging.sh "$tmp/valid" "$tmp/unused" >/dev/null 2>&1; then exit 1; else [[ $? == 2 ]]; fi
[[ ! -e "$tmp/unused" ]]
printf 'PASS: valid manifest, 7 malformed manifests, missing approval; no side effects.\n'
