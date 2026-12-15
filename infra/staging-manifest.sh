#!/usr/bin/env bash
# Source only this reviewed helper, never source an input manifest.
# Validates strict three-key manifest and exports trusted scalar values.
rabbit_staging_manifest() {
  local manifest="$1" line key value app='' web='' version='' count=0
  [[ -f "$manifest" && ! -L "$manifest" && -r "$manifest" ]] || return 2
  [[ "$(wc -c < "$manifest")" -le 2048 ]] || return 2
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" == *=* ]] || return 2
    key=${line%%=*}
    value=${line#*=}
    case "$key" in
      RABBIT_APP_IMAGE) [[ -z "$app" ]] || return 2; app="$value" ;;
      RABBIT_WEB_IMAGE) [[ -z "$web" ]] || return 2; web="$value" ;;
      RELEASE_VERSION) [[ -z "$version" ]] || return 2; version="$value" ;;
      *) return 2 ;;
    esac
    count=$((count+1))
  done < "$manifest"
  [[ "$count" -eq 3 && "$version" =~ ^[0-9a-f]{40}$ ]] || return 2
  [[ "$app" =~ ^(ghcr\.io/[a-z0-9]+([._-][a-z0-9]+)*/[a-z0-9]+([._-][a-z0-9]+)*)-app@sha256:[0-9a-f]{64}$ ]] || return 2
  local prefix="${BASH_REMATCH[1]}"
  [[ "$web" =~ ^ghcr\.io/[a-z0-9._/-]+-web@sha256:[0-9a-f]{64}$ && "${web%@*}" == "$prefix-web" ]] || return 2
  export RABBIT_APP_IMAGE="$app" RABBIT_WEB_IMAGE="$web" RELEASE_VERSION="$version"
}
