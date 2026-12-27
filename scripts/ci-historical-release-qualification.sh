#!/usr/bin/env bash
# Bind a qualification from protected main to one exact original tag push.
set -euo pipefail

repository=f5-sales-demo/xcsh
controller_workflow=.github/workflows/ci.yml
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
mode=${1:?expected source, conversation-verifier, or verify}
tag=${2:?stable tag required}
# The v28.0.0 release was qualified against the source-matched repairs in
# #6655 and #6657. Only the conversation verifier changes for this tag.
conversation_verifier() {
  local tag=$1 sha=$2
  if [[ "$tag" == v28.0.0 ]]; then
    if [[ "$sha" != c7f5cc2214108f1935550ae8a6080e22f7282475 ]]; then
      printf '%s\n' 'Historical v28.0.0 source SHA mismatch' >&2
      return 1
    fi
    printf '%s\n' e09af7a1f00e7d6bbbc3f1bf1788be522cdc07e7
  else
    printf '%s\n' "$sha"
  fi
}

if [[ "$mode" == conversation-verifier ]]; then
  sha=${3:?exact source SHA required}
  [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && "$sha" =~ ^[a-f0-9]{40}$ ]]
  verifier=$(conversation_verifier "$tag" "$sha")
  if [[ "$verifier" != "$sha" ]]; then
    gh api "repos/$repository/compare/$verifier...main" --jq .merge_base_commit.sha | grep -Fxq "$verifier"
  fi
  printf '%s\n' "$verifier"
  exit 0
fi

source_run=${3:?original source run required}

[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && "$source_run" =~ ^[1-9][0-9]*$ ]]
sha=$(gh api "repos/$repository/commits/refs%2Ftags%2F$tag" --jq .sha)
[[ "$sha" =~ ^[a-f0-9]{40}$ ]]
gh api "repos/$repository/compare/$sha...main" --jq .merge_base_commit.sha | grep -Fxq "$sha"

# Original artifacts were uploaded without attempt suffixes. Only accept runs
# whose artifacts can be attributed to the first attempt unambiguously.
gh api "repos/$repository/actions/runs/$source_run" | jq -e \
  --arg id "$source_run" --arg repo "$repository" --arg tag "$tag" --arg sha "$sha" '
  (.id | tostring) == $id and .head_repository.full_name == $repo and
  .path == ".github/workflows/ci.yml" and .event == "push" and .status == "completed" and
  .run_attempt == 1 and .head_branch == $tag and .head_sha == $sha' >/dev/null
bash "$script_dir/ci-qualify-release-source.sh" "$repository" "$source_run" 1 >&2

if [[ "$mode" == source ]]; then
  printf '%s\n' "$sha"
  exit 0
fi

[[ "$mode" == verify ]]
verifier=$(conversation_verifier "$tag" "$sha")
run_id=${4:?qualification run required}
[[ "$run_id" =~ ^[1-9][0-9]*$ ]]
run=$(gh api "repos/$repository/actions/runs/$run_id")
jq -e --arg id "$run_id" --arg repo "$repository" --arg path "$controller_workflow" '
  (.id | tostring) == $id and .head_repository.full_name == $repo and
  .path == $path and .event == "workflow_dispatch" and .head_branch == "main" and
  .status == "completed" and .conclusion == "success" and
  (.head_sha | test("^[a-f0-9]{40}$")) and
  (.run_attempt | type == "number" and . >= 1 and . == floor)' <<<"$run" >/dev/null
controller=$(jq -er .head_sha <<<"$run")
attempt=$(jq -er .run_attempt <<<"$run")
gh api "repos/$repository/compare/$controller...main" --jq .merge_base_commit.sha | grep -Fxq "$controller"

gh api "repos/$repository/actions/runs/$run_id/attempts/$attempt/jobs?per_page=100" --paginate --slurp |
  jq -e --arg run "$run_id" --arg attempt "$attempt" '
    [.[].jobs[] | select(.name == "Qualify historical Linux and Windows binaries")] |
    length == 1 and
    (.[0] | (.run_id | tostring) == $run and (.run_attempt | tostring) == $attempt and
      .conclusion == "success" and ([.steps[] | select(.conclusion == "success") | .name] |
        contains(["Qualify compiled Linux conversations", "Qualify compiled model setup and Enter", "Upload qualified binaries", "Upload qualification binding"])))
  ' >/dev/null

artifacts=$(gh api "repos/$repository/actions/runs/$run_id/artifacts?per_page=100" --paginate --slurp)
select_artifact() {
  jq -ce --arg name "$1" '
    [.[].artifacts[] | select(.name == $name and .expired == false)] |
    if length == 1 then .[0] else error("Expected one live artifact: " + $name) end |
    select((.id | type) == "number" and (.digest | test("^sha256:[a-f0-9]{64}$")))
  ' <<<"$artifacts"
}

payload=$(select_artifact "release-binaries-linux-win-qualified-$attempt")
binding=$(select_artifact "historical-release-qualification-$attempt")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
binding_id=$(jq -r .id <<<"$binding")
gh api "repos/$repository/actions/artifacts/$binding_id/zip" >"$tmp/binding.zip"
digest="sha256:$(sha256sum "$tmp/binding.zip" | cut -d ' ' -f 1)"
test "$digest" = "$(jq -r .digest <<<"$binding")"
test "$(unzip -Z1 "$tmp/binding.zip")" = qualification.json

artifact=$(jq -er .id <<<"$payload")
artifact_digest=$(jq -er .digest <<<"$payload")
unzip -p "$tmp/binding.zip" qualification.json |
  jq -e --arg tag "$tag" --arg sha "$sha" --arg source "$source_run" \
    --arg controller "$controller" --arg run "$run_id" --arg attempt "$attempt" \
    --arg artifact "$artifact" --arg digest "$artifact_digest" --arg verifier "$verifier" '
      {schema: 1, tag: $tag, source_sha: $sha, source_run: $source, controller_sha: $controller,
        qualification_run: $run, attempt: $attempt, artifact_id: $artifact, artifact_digest: $digest} as $legacy |
      . == ($legacy + {schema: 2, conversation_verifier_sha: $verifier}) or
      ($verifier == $sha and . == $legacy)
    ' >/dev/null
printf '%s\n' "$artifact"
