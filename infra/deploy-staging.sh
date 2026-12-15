#!/usr/bin/env bash
set -euo pipefail
# No xtrace, env dumps, secret values or container logs in workflow output.
umask 077
die(){ printf 'Staging refused: %s\n' "$1" >&2; exit 2; }
note(){ printf 'Staging: %s\n' "$1"; }
[[ "${RABBIT_STAGING_APPROVED:-}" == yes ]] || die 'explicit approval required'
[[ $# -eq 2 ]] || die 'usage: deploy-staging.sh ABSOLUTE_RELEASE_ENV ABSOLUTE_PRIVATE_WORKDIR'
manifest="$1"; work="$2"
[[ "$manifest" == /* && "$work" == /* && "$work" != / && "$work" =~ ^/[a-zA-Z0-9._/-]+$ ]] || die 'absolute safe paths required'
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=staging-manifest.sh
source "$script_dir/staging-manifest.sh"
rabbit_staging_manifest "$manifest" || die 'invalid immutable release manifest'
[[ "$(realpath -m -- "$work")" == "$work" ]] || die 'workdir contains symlink or noncanonical components'
# Forbid inherited Compose switches and remote Docker endpoints.
unset COMPOSE_FILE COMPOSE_PROFILES COMPOSE_PROJECT_NAME COMPOSE_ENV_FILES COMPOSE_PATH_SEPARATOR COMPOSE_PROJECT_DIRECTORY DOCKER_CONTEXT DOCKER_HOST
export COMPOSE_DISABLE_ENV_FILE=1
for cmd in docker flock openssl curl sha256sum stat realpath find grep cmp mktemp timeout ss; do
  command -v "$cmd" >/dev/null || die "missing prerequisite: $cmd"
done
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || die 'Linux amd64 host required'
[[ -S /var/run/docker.sock ]] || die 'local rootful Docker socket required'
docker_local(){ docker --host unix:///var/run/docker.sock "$@"; }
server_version="$(docker_local info --format '{{.ServerVersion}}' 2>/dev/null)" || die 'local Docker unavailable'
[[ "$server_version" =~ ^([0-9]+)\. ]] && (( BASH_REMATCH[1] >= 28 )) || die 'Docker 28+ required for loopback-only port isolation'
docker_local compose version >/dev/null 2>&1 || die 'Compose unavailable'
# Workdir must be existing owner-only or freshly created under a trusted parent.
parent="$(dirname -- "$work")"
[[ -d "$parent" && ! -L "$parent" && "$(realpath -- "$parent")" == "$parent" ]] || die 'trusted existing parent required'
parent_mode="$(stat -c %a "$parent")"
(( (8#$parent_mode & 0022) == 0 )) || die 'workdir parent writable by group/other'
parent_owner="$(stat -c %u "$parent")"
[[ "$parent_owner" == 0 || "$parent_owner" == "$(id -u)" ]] || die 'untrusted parent owner'
if [[ ! -e "$work" ]]; then mkdir -m 700 -- "$work"; fi
[[ -d "$work" && ! -L "$work" && "$(stat -c %u:%a "$work")" == "$(id -u):700" ]] || die 'workdir must be owned by caller with mode 0700'
# No symlink or arbitrary existing entry under the dedicated workdir.
for f in "$work"/* "$work"/.[!.]* "$work"/..?*; do
  [[ -e "$f" || -L "$f" ]] || continue
  [[ ! -L "$f" ]] || die 'symlink in workdir'
  case "${f##*/}" in
    .deploy.lock|release.env|compose.staging.yml|secrets|deploying|current.env|staging-ca.crt|deploy.log|smoke.html|smoke.json) ;;
    *) die 'workdir contains unrelated files' ;;
  esac
done
# Workdir-specific lock; Docker enforces exclusive ownership of the fixed port.
[[ ! -e "$work/.deploy.lock" || ( -f "$work/.deploy.lock" && "$(stat -c %u:%a:%h "$work/.deploy.lock")" == "$(id -u):600:1" ) ]] || die 'invalid lock file'
exec 9>>"$work/.deploy.lock"; flock -n 9 || die 'another deployment owns this workdir'
[[ ! -e "$work/deploying" ]] || die 'previous attempt incomplete; retain state for operator review'
project="rabbit-staging-$(printf '%s' "$work" | sha256sum | cut -c1-16)"
export RABBIT_STAGING_SECRETS="$work/secrets"
compose_file="$work/compose.staging.yml"
canonical_manifest(){ printf 'RABBIT_APP_IMAGE=%s\nRABBIT_WEB_IMAGE=%s\nRELEASE_VERSION=%s\n' "$RABBIT_APP_IMAGE" "$RABBIT_WEB_IMAGE" "$RELEASE_VERSION"; }
if [[ -e "$work/release.env" ]]; then
  [[ -f "$work/release.env" && "$(stat -c %u:%a:%h "$work/release.env")" == "$(id -u):600:1" ]] || die 'invalid stored manifest'
  cmp -s "$work/release.env" <(canonical_manifest) || die 'different release refused; separate reviewed backup/update procedure required'
  [[ -f "$work/current.env" ]] || die 'previous attempt incomplete; operator review required'
  [[ -f "$compose_file" && "$(stat -c %u:%a:%h "$compose_file")" == "$(id -u):600:1" ]] && cmp -s "$compose_file" "$script_dir/compose.staging.yml" || die 'stored compose configuration differs'
else
  [[ ! -e "$work/secrets" && ! -e "$work/current.env" && ! -e "$compose_file" ]] || die 'unmarked staging state exists'
fi
compose(){ docker_local compose --env-file "$work/release.env" --project-directory "$work" -p "$project" -f "$compose_file" "$@"; }
# Never adopt an existing project with a matching name on initial deploy.
project_objects(){
  docker_local ps -aq --filter "label=com.docker.compose.project=$project"
  docker_local volume ls -q --filter "label=com.docker.compose.project=$project"
  docker_local network ls -q --filter "label=com.docker.compose.project=$project"
}
if [[ ! -e "$work/release.env" ]]; then
  [[ -z "$(project_objects)" ]] || die 'existing project objects without manifest'
  for volume in pgdata redisdata caddydata caddyconfig; do
    if docker_local volume inspect "${project}_$volume" >/dev/null 2>&1; then die 'conflicting existing volume'; fi
  done
  for network in private loopback_ingress; do
    if docker_local network inspect "${project}_$network" >/dev/null 2>&1; then die 'conflicting existing network'; fi
  done
  [[ -z "$(ss -H -ltn 'sport = :18443')" ]] || die 'loopback port already occupied'
fi
# Check free space/headroom, without querying or altering other services.
[[ "$(df -Pk "$work" | awk 'NR==2 {print $4}')" -ge 3145728 ]] || die 'less than 3 GiB free staging workdir space'
docker_root="$(docker_local info --format '{{.DockerRootDir}}' 2>/dev/null)" || die 'Docker storage unavailable'
[[ "$docker_root" == /* && "$(df -Pk "$docker_root" | awk 'NR==2 {print $4}')" -ge 3145728 ]] || die 'less than 3 GiB free Docker storage space'
# Permit small dedicated host but refuse obviously undersized machine.
[[ "$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)" -ge 1900000 ]] || die 'host RAM below 1.8 GiB'
# Already deployed: smoke exact same immutable release, do not recreate data.
if [[ -e "$work/current.env" ]]; then
  cmp -s "$work/current.env" <(canonical_manifest) || die 'current release differs'
fi
for f in deploy.log staging-ca.crt smoke.html smoke.json current.env deploying; do
  [[ ! -e "$work/$f" || ( -f "$work/$f" && "$(stat -c %u:%a:%h "$work/$f")" == "$(id -u):600:1" ) ]] || die 'unsafe file in workdir'
done
# Manifest and initialization marker are created once, never overwritten.
if [[ ! -e "$work/release.env" ]]; then
  (set -o noclobber; cat "$script_dir/compose.staging.yml" > "$compose_file")
  (set -o noclobber; canonical_manifest > "$work/release.env")
fi
(set -o noclobber; printf '%s\n' "$RELEASE_VERSION" > "$work/deploying")
changed=false
if [[ ! -e "$work/current.env" ]]; then changed=true; fi
# Once the marker is created, any failure retains it, stops only staging app
# services if created, retains DB/Redis/volumes. No automatic restore/rollback.
success=false
cleanup(){
  local rc=$?
  if [[ "$success" != true ]]; then
    compose stop -t 20 web api bot worker >>"$work/deploy.log" 2>&1 || true
    note 'failed; staging app stopped if present; state retained for review'
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if [[ ! -e "$work/secrets" ]]; then
  [[ "$changed" == true && -z "$(project_objects)" ]] || die 'cannot regenerate missing secrets for existing data'
  mkdir -m 700 "$work/secrets"
  # File permissions permit the intended nonroot container UID to read its
  # individually mounted secret; the owner-only directory blocks host traversal.
  # Random hex passwords are safe in PostgreSQL, Redis config and URLs.
  bootstrap_pw="$(openssl rand -hex 32)"
  migrate_pw="$(openssl rand -hex 32)"
  app_pw="$(openssl rand -hex 32)"
  redis_pw="$(openssl rand -hex 32)"
  write_secret(){ (set -o noclobber; printf '%s\n' "$2" > "$work/secrets/$1"); chmod 444 "$work/secrets/$1"; }
  write_secret db_password "$bootstrap_pw"
  write_secret migrate_url "postgresql://rabbit_migrate:$migrate_pw@db:5432/rabbit"
  write_secret db_url "postgresql://rabbit_app:$app_pw@db:5432/rabbit"
  write_secret redis_password "$redis_pw"
  write_secret redis_url "redis://:$redis_pw@redis:6379/0"
  write_secret session_secret "$(openssl rand -hex 32)"
  write_secret bot_worker "$(openssl rand -hex 32)"
  write_secret evidence_master_key "$(openssl rand -hex 32)"
  write_secret redis_config "bind 0.0.0.0
protected-mode yes
requirepass $redis_pw
appendonly yes
appendfsync everysec
dir /data
maxmemory 96mb
maxmemory-policy noeviction"
  # Bootstrap role is used only for initialization/ACL verification; migration
  # owner and DML runtime credentials are distinct and cannot become superuser.
  write_secret 10-bootstrap.sql "CREATE ROLE rabbit_migrate LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '$migrate_pw';
CREATE ROLE rabbit_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '$app_pw';
REVOKE ALL ON DATABASE rabbit FROM PUBLIC;
GRANT CONNECT ON DATABASE rabbit TO rabbit_migrate, rabbit_app;
ALTER SCHEMA public OWNER TO rabbit_migrate;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO rabbit_app;
ALTER DEFAULT PRIVILEGES FOR ROLE rabbit_migrate IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rabbit_app;
ALTER DEFAULT PRIVILEGES FOR ROLE rabbit_migrate IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO rabbit_app;"
  unset bootstrap_pw migrate_pw app_pw redis_pw
fi
[[ -d "$work/secrets" && ! -L "$work/secrets" && "$(stat -c %u:%a "$work/secrets")" == "$(id -u):700" ]] || die 'secret directory ownership/mode invalid'
names=(db_password migrate_url db_url redis_password redis_url session_secret bot_worker evidence_master_key redis_config 10-bootstrap.sql)
[[ "$(find "$work/secrets" -mindepth 1 -maxdepth 1 | wc -l)" -eq "${#names[@]}" ]] || die 'unexpected/incomplete secret directory'
for name in "${names[@]}"; do
  path="$work/secrets/$name"
  [[ -f "$path" && ! -L "$path" && -s "$path" && "$(stat -c %u:%a:%h "$path")" == "$(id -u):444:1" ]] || die 'secret file ownership/mode invalid'
done
# Compose config is never printed. Existing host registry configuration is not
# written; use already pulled digests or ephemeral DOCKER_CONFIG from the caller.
compose config --quiet >/dev/null 2>>"$work/deploy.log" || die 'invalid staging Compose configuration'
if [[ "$changed" == true ]]; then
  note 'pulling immutable staging images'
  compose --profile migration pull >>"$work/deploy.log" 2>&1 || die 'image pull failed'
  compose up -d --no-build --pull never --wait --wait-timeout 120 db redis >>"$work/deploy.log" 2>&1 || die 'DB/Redis startup failed'
  note 'running migrations with dedicated schema-owner login'
  compose --profile migration run --rm --no-deps migrate >>"$work/deploy.log" 2>&1 || die 'migration failed'
  # Restrict migration ledger after default grants. Runtime must neither own
  # schema nor have CREATE/DDL/superuser privileges.
  compose exec -T db psql -X -v ON_ERROR_STOP=1 -U rabbit_bootstrap -d rabbit >>"$work/deploy.log" 2>&1 <<'SQL'
REVOKE INSERT, UPDATE, DELETE ON TABLE rabbit_schema_migrations FROM rabbit_app;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname IN ('rabbit_app','rabbit_migrate') AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
     OR has_schema_privilege('rabbit_app','public','CREATE')
     OR NOT has_schema_privilege('rabbit_migrate','public','CREATE')
     OR has_table_privilege('rabbit_app','rabbit_schema_migrations','INSERT,UPDATE,DELETE')
     OR NOT has_table_privilege('rabbit_app','guilds','SELECT')
     OR NOT has_table_privilege('rabbit_app','guilds','INSERT')
     OR NOT has_table_privilege('rabbit_app','guilds','UPDATE')
     OR NOT has_table_privilege('rabbit_app','guilds','DELETE')
     OR EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname IN ('rabbit_app','rabbit_migrate'))
  THEN RAISE EXCEPTION 'Unsafe staging database privileges'; END IF;
END $$;
SQL
  compose up -d --no-build --pull never --wait --wait-timeout 180 bot worker api web >>"$work/deploy.log" 2>&1 || die 'application readiness failed'
fi
# Validate image identity and no unexpected host port bindings on running services.
for svc in db redis bot worker api web; do
  cid="$(compose ps -q "$svc")"
  [[ -n "$cid" && "$(docker_local inspect --format '{{.State.Running}}' "$cid")" == true ]] || die 'required service not running'
  case "$svc" in
    api|bot|worker) expected="$RABBIT_APP_IMAGE" ;;
    web) expected="$RABBIT_WEB_IMAGE" ;;
    db) expected=postgres@sha256:526f86d93c6ea08fd3f1fe5605650cacc781b2c6013169a0ad8f42c7d3d84f32 ;;
    redis) expected=redis@sha256:8da19c7399dca900c6822a1cf30f9d2285585e2c4b457ff4095b0f4500054d3f ;;
  esac
  [[ "$(docker_local inspect --format '{{.Image}}' "$cid")" == "$(docker_local image inspect --format '{{.Id}}' "$expected")" ]] || die 'running service image differs from manifest'
  bindings="$(docker_local inspect --format '{{range $port,$list := .HostConfig.PortBindings}}{{range $list}}{{println $port .HostIp .HostPort}}{{end}}{{end}}' "$cid")"
  if [[ "$svc" == web ]]; then
    [[ "$bindings" == '443/tcp 127.0.0.1 18443' ]] || die 'unexpected web port binding'
  else
    [[ -z "$bindings" ]] || die 'unexpected service port binding'
  fi
done
# Existing Caddy image serves localhost with its internal CA. Copy public root
# from the validated running container; TLS verification is mandatory, no -k.
for _ in {1..20}; do
  if compose exec -T web test -s /data/caddy/pki/authorities/local/root.crt >/dev/null 2>&1; then break; fi
  sleep 1
done
compose exec -T web cat /data/caddy/pki/authorities/local/root.crt >"$work/staging-ca.crt" 2>>"$work/deploy.log" || die 'internal TLS CA unavailable'
openssl x509 -in "$work/staging-ca.crt" -noout >/dev/null 2>&1 || die 'invalid TLS CA'
request(){ curl --noproxy '*' --silent --show-error --max-time 10 --cacert "$work/staging-ca.crt" --resolve localhost:18443:127.0.0.1 "$@"; }
base=https://localhost:18443
ready=false
for _ in {1..20}; do
  if request --fail "$base/api/v1/health/ready" >"$work/smoke.json" 2>>"$work/deploy.log" &&
    grep -Eq '^\{"status":"ready"\}$' "$work/smoke.json"; then ready=true; break; fi
  sleep 2
done
[[ "$ready" == true ]] || die 'HTTPS readiness smoke failed'
request --fail "$base/api/v1/health/live" >"$work/smoke.json" 2>>"$work/deploy.log" || die 'live smoke failed'
grep -Fxq "{\"status\":\"live\",\"version\":\"$RELEASE_VERSION\"}" "$work/smoke.json" || die 'unexpected live release'
[[ "$(request -o "$work/smoke.json" -w '%{http_code}' "$base/api/v1/auth/me" 2>>"$work/deploy.log")" == 401 ]] || die 'unauthenticated API smoke failed'
[[ "$(request -o "$work/smoke.json" -w '%{http_code}' "$base/api/v1/auth/discord/start" 2>>"$work/deploy.log")" == 503 ]] || die 'Discord OAuth unexpectedly available'
request --fail "$base/" >"$work/smoke.html" 2>>"$work/deploy.log" || die 'static smoke failed'
grep -qi '<html' "$work/smoke.html" || die 'static HTML unavailable'
asset="$(grep -oE '/assets/[A-Za-z0-9_.-]+\.js' "$work/smoke.html" | head -n 1 || true)"
[[ -n "$asset" ]] || die 'built SPA asset not found'
request --fail "$base$asset" -o /dev/null 2>>"$work/deploy.log" || die 'SPA asset smoke failed'
if [[ ! -e "$work/current.env" ]]; then
  (set -o noclobber; canonical_manifest > "$work/current.env")
fi
rm -- "$work/deploying" "$work/smoke.html" "$work/smoke.json"
success=true
note "verified release $RELEASE_VERSION on https://localhost:18443 (loopback only)"
