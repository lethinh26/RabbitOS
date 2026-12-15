#!/usr/bin/env bash
# Exercise pin parsing and rejection with ephemeral generated host keys.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export RUNNER_TEMP="$scratch" VPS_HOST=rabbit.example.test VPS_PORT=22 VPS_USER=rabbit VPS_WORKDIR=/opt/rabbit-stage
export VPS_SSH_KEY='synthetic fixture'
ssh-keygen -q -t ed25519 -N '' -C 'ephemeral test host' -f "$scratch/host"
ssh-keygen -q -t ed25519 -N '' -C 'different test host' -f "$scratch/other"
export MOCK_SCAN_FILE="$scratch/scan"
awk '{print "rabbit.example.test", $1, $2}' "$scratch/host.pub" "$scratch/other.pub" > "$MOCK_SCAN_FILE"
mkdir "$scratch/bin"
cat > "$scratch/bin/ssh-keyscan" <<'SCRIPT'
#!/usr/bin/env bash
cat "$MOCK_SCAN_FILE"
SCRIPT
chmod +x "$scratch/bin/ssh-keyscan"
export PATH="$scratch/bin:$PATH"
full=$(ssh-keygen -lf "$scratch/host.pub" -E sha256)
pin=$(awk '{print $2}' <<< "$full")
for input in "$pin" "$full" "  $full  " "$pin"$'\r\n'; do
  (
    export VPS_FINGERPRINT="$input"
    source "$root/infra/ci/connect.sh"
    [[ $(wc -l < "$ssh_dir/known_hosts") == 1 ]]
    [[ $(ssh-keygen -lf "$ssh_dir/known_hosts" -E sha256 | awk '{print $2}') == "$pin" ]]
  )
done
# Valid fingerprint with no match must fail, as must a malformed/ambiguous value.
wrong=SHA256:$(printf '%043d' 0)
for input in "$wrong" 'not-a-pin' "$pin"$'\n'"$pin"; do
  if (export VPS_FINGERPRINT="$input"; source "$root/infra/ci/connect.sh") > "$scratch/rejected" 2>&1; then
    echo 'Unsafe fingerprint accepted' >&2; exit 1
  fi
done
echo 'SSH pin tests: 4 accepted formats, 3 rejected inputs.'
