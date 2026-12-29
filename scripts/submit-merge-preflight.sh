#!/usr/bin/env bash
# Submit only the exact pair that passed merge-preflight.ts.
set -euo pipefail

if [[ $# != 3 || ! $1 =~ ^[1-9][0-9]*$ || ! $2 =~ ^[a-f0-9]{40}$ || ! $3 =~ ^[a-f0-9]{40}$ ]]; then
  echo "Usage: $0 <PR number> <verified base SHA> <verified head SHA>" >&2
  exit 2
fi

pr=$1
base=$2
head=$3
repo=f5-sales-demo/xcsh

# Required PR checks can be queried separately because the next read binds the
# result and submission to the verified PR head. The queue checks the new base
# again if it changes after this final read.
gh pr checks "$pr" --repo "$repo" --required
snapshot=$(gh api graphql -F number="$pr" -f query='
  query($number: Int!) {
    repository(owner: "f5-sales-demo", name: "xcsh") {
      defaultBranchRef { name target { oid } }
      pullRequest(number: $number) {
        state
        isDraft
        isCrossRepository
        baseRefName
        headRefName
        headRefOid
        mergeQueueEntry { id }
      }
    }
  }
')
current=$(jq -er '.data.repository.defaultBranchRef | select(.name == "main") | .target.oid' <<<"$snapshot")
current_head=$(jq -er '.data.repository.pullRequest.headRefOid' <<<"$snapshot")
if [[ $current != "$base" || $current_head != "$head" ]]; then
  echo "PR #$pr pair changed: verified base=$base head=$head; current base=$current head=$current_head. Run merge-preflight.ts on the current pair." >&2
  exit 75
fi

if jq -e '.data.repository.pullRequest | .state == "MERGED" or .mergeQueueEntry != null' <<<"$snapshot" >/dev/null; then
  echo "PR #$pr at $head is already merged or queued."
  exit 0
fi
jq -e '
  .data.repository.pullRequest |
  .state == "OPEN" and (.isDraft | not) and .baseRefName == "main" and
  (.headRefName | startswith("release/v") | not)
' <<<"$snapshot" >/dev/null || {
  echo "PR #$pr is not an open non-draft xcsh candidate for main. The release producer owns release/v branches." >&2
  exit 1
}

gh pr merge --repo "$repo" "$pr" --match-head-commit "$head"
