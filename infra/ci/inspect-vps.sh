#!/usr/bin/env bash
# Read-only deployment target checks. No secrets, unrelated container names or host IPs are printed.
set -euo pipefail
workdir=$1
printf 'Architecture: %s\n' "$(uname -m)"
printf 'OS: %s\n' "$(uname -s)"
awk '/^MemTotal:/ {printf "Total RAM: %d MiB\n",$2/1024} /^MemAvailable:/ {printf "Available RAM: %d MiB\n",$2/1024}' /proc/meminfo
printf 'Logical CPUs: %s\n' "$(getconf _NPROCESSORS_ONLN)"
if [[ $(id -u) == 0 ]]; then echo 'SSH account: root'; else echo 'SSH account: non-root'; fi
parent=$workdir
while [[ ! -e "$parent" && "$parent" != / ]]; do parent=$(dirname "$parent"); done
df -Pk "$parent" | awk 'NR==2 {printf "Available storage: %d MiB\n",$4/1024}'
if [[ -d "$workdir" ]]; then echo 'Workdir exists: yes'; else echo 'Workdir exists: no'; fi
if [[ -w "$parent" && -x "$parent" ]]; then echo 'Workdir/parent writable: yes'; else echo 'Workdir/parent writable: no'; fi
for cmd in docker curl openssl flock age sha256sum ss; do
  if command -v "$cmd" >/dev/null 2>&1; then printf '%s: available\n' "$cmd"; else printf '%s: missing\n' "$cmd"; fi
done
if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
  echo 'Docker daemon access: yes'
  docker version --format 'Docker server: {{.Server.Version}}'
  docker compose version --short
  for project in rabbit-ai rabbit-ai-preview; do
    count=$(docker ps -aq --filter "label=com.docker.compose.project=$project" | wc -l)
    printf 'Project %s containers: %s\n' "$project" "$count"
  done
else
  echo 'Docker daemon access: no'
fi
if command -v ss >/dev/null; then
  for port in 80 443 8443 18443; do
    if ss -H -ltn "sport = :$port" | grep -q .; then printf 'TCP %s: occupied\n' "$port"; else printf 'TCP %s: free\n' "$port"; fi
  done
fi
for file in .env runtime.env release.env shared/runtime.env shared/deploy.env; do
  if [[ -f "$workdir/$file" ]]; then printf 'Existing %s: yes\n' "$file"; fi
done
echo 'VPS inspection completed without changes.'
