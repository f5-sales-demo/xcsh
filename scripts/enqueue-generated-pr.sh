#!/usr/bin/env bash
# Wait for a generated PR's checks, then validate and submit its exact tree.
set -euo pipefail

if [[ $# != 2 || ! $1 =~ ^[1-9][0-9]*$ || -z $2 ]]; then
  echo "Usage: $0 <generated PR number> <expected branch>" >&2
  exit 2
fi

pr=$1
branch=$2
repo=f5-sales-demo/xcsh
deadline=$((SECONDS + 1800))

candidate() {
  gh pr view "$pr" --repo "$repo" --json state,headRefOid,headRefName,baseRefName,isCrossRepository
}
pull=$(candidate)
head=$(jq -er --arg branch "$branch" '
  select(.baseRefName == "main" and .headRefName == $branch and (.isCrossRepository | not)) | .headRefOid
' <<<"$pull")
[[ "$head" =~ ^[a-f0-9]{40}$ ]]
while ((SECONDS < deadline)); do
  pull=$(candidate)
  current=$(jq -er .headRefOid <<<"$pull")
  if [[ "$current" != "$head" ]]; then
    echo "Generated PR #$pr changed from $head to $current." >&2
    exit 1
  fi
  state=$(jq -er .state <<<"$pull")
  case "$state" in
  MERGED) exit 0 ;;
  OPEN) ;;
  *)
    echo "Generated PR #$pr at $head is $state." >&2; exit 1
    ;;
  esac
  checks=$(gh pr checks "$pr" --repo "$repo" --required --json name,bucket) || true
  if jq -e 'any(.[]; .bucket == "fail" or .bucket == "cancel")' <<<"$checks" >/dev/null; then
    echo "Required checks failed for generated PR #$pr at $head." >&2
    exit 1
  fi
  if ! jq -e '
    ([.[] | select(.name == "Check linked issues" or .name == "lint / Lint Code Base" or
      .name == "lint / Shell Unit Tests")] | length == 3) and
    all(.[]; .bucket == "pass" or .bucket == "skipping")
  ' <<<"$checks" >/dev/null || [[ -z "$checks" ]]; then
    sleep 15
    continue
  fi
  base=$(gh api "repos/$repo/branches/main" --jq .commit.sha)
  git fetch --no-tags origin refs/heads/main "refs/pull/$pr/head"
  bun scripts/merge-preflight.ts --head "$head" --base "$base"
  result=0
  bash scripts/submit-merge-preflight.sh "$pr" "$base" "$head" || result=$?
  if [[ "$result" != 75 ]]; then exit "$result"; fi
done

echo "Generated PR #$pr at $head reached the 30-minute submission deadline." >&2
exit 1
