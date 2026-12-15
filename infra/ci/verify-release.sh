#!/usr/bin/env bash
# Build a deployment bundle only from a successful tagged release of tested main.
set -euo pipefail
: "${RELEASE_RUN_ID:?}" "${GITHUB_REPOSITORY:?}" "${RUNNER_TEMP:?}"
[[ "$RELEASE_RUN_ID" =~ ^[1-9][0-9]{0,19}$ ]] || { echo 'Invalid release run ID' >&2; exit 2; }
workflow_id=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/release.yml" --jq .id)
run=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$RELEASE_RUN_ID")
jq -e --arg repo "$GITHUB_REPOSITORY" --argjson workflow "$workflow_id" '
  .workflow_id == $workflow and .head_repository.full_name == $repo and
  .status == "completed" and .conclusion == "success" and .event == "workflow_dispatch"
' <<< "$run" >/dev/null || { echo 'Release workflow is not a successful trusted run' >&2; exit 2; }
sha=$(jq -r .head_sha <<< "$run")
tag=$(jq -r .head_branch <<< "$run")
[[ "$sha" =~ ^[0-9a-f]{40}$ && "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$ ]] || { echo 'Invalid release identity' >&2; exit 2; }
[[ "$(git rev-parse "refs/tags/$tag^{commit}")" == "$sha" ]]
git merge-base --is-ancestor "$sha" origin/main
gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?head_sha=$sha&branch=main&status=success" --jq '.workflow_runs | map(select(.head_branch=="main" and .conclusion=="success")) | length' | grep -Eq '^[1-9][0-9]*$'
artifact=$(mktemp -d "$RUNNER_TEMP/rabbit-artifact.XXXXXXXX")
trap 'rm -rf -- "$artifact"' EXIT
gh run download "$RELEASE_RUN_ID" --repo "$GITHUB_REPOSITORY" --name release-manifest --dir "$artifact"
mapfile -t manifest < "$artifact/release.env"
[[ ${#manifest[@]} == 3 ]]
prefix="ghcr.io/${GITHUB_REPOSITORY,,}"
for i in 0 1; do
  if [[ "$i" == 0 ]]; then kind=app; else kind=web; fi
  expected="RABBIT_${kind^^}_IMAGE=$prefix-$kind@sha256:"
  [[ "${manifest[i]}" == "$expected"* ]]
  digest=${manifest[i]#"$expected"}
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]]
done
[[ "${manifest[2]}" == "RELEASE_VERSION=$sha" ]]
bundle="$RUNNER_TEMP/rabbit-deploy-bundle"
mkdir -m 700 "$bundle"
git archive "$sha" infra docker-compose.prod.yml | tar -xf - -C "$bundle"
test -f "$bundle/infra/deploy-staging.sh"
test -f "$bundle/infra/ci/remote-staging.sh"
install -m 600 "$artifact/release.env" "$bundle/release.env"
printf 'Verified release %s at %s\n' "$tag" "$sha"
printf 'RELEASE_SHA=%s\n' "$sha" >> "$GITHUB_ENV"
