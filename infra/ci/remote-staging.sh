#!/usr/bin/env bash
# Runs on the fingerprint-verified VPS using a short-lived package read token.
set -euo pipefail
umask 077
bundle=$1
workdir=$2
actor=$3
unset DOCKER_HOST DOCKER_CONTEXT
test -S /var/run/docker.sock
export DOCKER_CONFIG="$bundle/docker-config"
mkdir -m 700 "$DOCKER_CONFIG"
docker --host unix:///var/run/docker.sock compose version >/dev/null
test -s "$bundle/registry-token"
docker --host unix:///var/run/docker.sock login ghcr.io --username "$actor" --password-stdin < "$bundle/registry-token" >/dev/null
rm -f "$bundle/registry-token"
RABBIT_STAGING_APPROVED=yes bash "$bundle/infra/deploy-staging.sh" "$bundle/release.env" "$workdir"
