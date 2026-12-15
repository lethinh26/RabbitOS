#!/usr/bin/env bash
# Runs on the fingerprint-verified VPS using a short-lived package read token.
set -euo pipefail
umask 077
bundle=$1
workdir=$2
actor=$3
export DOCKER_CONFIG="$bundle/docker-config"
mkdir -m 700 "$DOCKER_CONFIG"
test -s "$bundle/registry-token"
docker login ghcr.io --username "$actor" --password-stdin < "$bundle/registry-token" >/dev/null
rm -f "$bundle/registry-token"
RABBIT_STAGING_APPROVED=yes bash "$bundle/infra/deploy-staging.sh" "$bundle/release.env" "$workdir"
