#!/usr/bin/env bash
# Source only in a trusted GitHub Actions job. Never echo credentials.
set -euo pipefail
: "${VPS_HOST:?missing VPS_HOST}" "${VPS_PORT:?missing VPS_PORT}" "${VPS_USER:?missing VPS_USER}" "${VPS_SSH_KEY:?missing VPS_SSH_KEY}" "${VPS_WORKDIR:?missing VPS_WORKDIR}" "${VPS_FINGERPRINT:?missing VPS_FINGERPRINT}"
[[ "$VPS_HOST" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]] || { echo 'Invalid VPS host format' >&2; exit 2; }
[[ "$VPS_PORT" =~ ^[0-9]{1,5}$ ]] && (( 10#$VPS_PORT >= 1 && 10#$VPS_PORT <= 65535 )) || { echo 'Invalid SSH port' >&2; exit 2; }
[[ "$VPS_USER" =~ ^[A-Za-z_][A-Za-z0-9_-]*$ ]] || { echo 'Invalid SSH user' >&2; exit 2; }
[[ "$VPS_WORKDIR" =~ ^/[A-Za-z0-9._/-]+$ && "$VPS_WORKDIR/" != */../* && "$VPS_WORKDIR/" != */./* && "$VPS_WORKDIR" != / ]] || { echo 'Require a dedicated absolute workdir without traversal' >&2; exit 2; }
# Accept the exact fingerprint or the standard ssh-keygen -lf ED25519 output.
# Whitespace from a pasted command result is harmless; ambiguous/multiple keys are not.
fingerprint=$(printf '%s' "$VPS_FINGERPRINT" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
if [[ "$fingerprint" =~ ^256[[:space:]]+(SHA256:[A-Za-z0-9+/]{43})[[:space:]]+[^[:cntrl:]]+[[:space:]]+\(ED25519\)$ ]]; then
  fingerprint=${BASH_REMATCH[1]}
fi
[[ "$fingerprint" =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || { echo 'Require an ED25519 SHA256 host fingerprint (one SHA256 value or ssh-keygen ED25519 output)' >&2; exit 2; }
umask 077
ssh_dir=$(mktemp -d "${RUNNER_TEMP:?}/rabbit-ssh.XXXXXXXX")
trap 'rm -rf -- "$ssh_dir"' EXIT
printf '%s\n' "$VPS_SSH_KEY" | tr -d '\r' > "$ssh_dir/key"
unset VPS_SSH_KEY
ssh-keyscan -T 10 -p "$VPS_PORT" -t ed25519 "$VPS_HOST" > "$ssh_dir/candidate" 2>/dev/null || { echo 'SSH host key scan failed' >&2; exit 3; }
: > "$ssh_dir/known_hosts"
while IFS= read -r line; do
  [[ "$line" != \#* && -n "$line" ]] || continue
  printf '%s\n' "$line" > "$ssh_dir/one"
  actual=$(ssh-keygen -lf "$ssh_dir/one" -E sha256 2>/dev/null | awk '{print $2}')
  if [[ "$actual" == "$fingerprint" ]]; then
    printf '%s\n' "$line" >> "$ssh_dir/known_hosts"
  fi
done < "$ssh_dir/candidate"
[[ -s "$ssh_dir/known_hosts" ]] || { echo 'SSH host fingerprint mismatch; refusing authentication' >&2; exit 3; }
ssh_options=(-F /dev/null -i "$ssh_dir/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o UserKnownHostsFile="$ssh_dir/known_hosts" -o GlobalKnownHostsFile=/dev/null -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ForwardAgent=no -o LogLevel=ERROR)
ssh_target="$VPS_USER@$VPS_HOST"
rabbit_ssh() { ssh "${ssh_options[@]}" -p "$VPS_PORT" "$ssh_target" "$@"; }
printf '%s\n' 'Pinned SSH host key verified.'
