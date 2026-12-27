#!/usr/bin/env bash
# Run from a bootstrapped development worktree or the source-bound native CI job.
set -euo pipefail

cd -- "$(dirname -- "$0")/.."
revision=$(git rev-parse HEAD)
expected=$revision
terminal_args=(--console-routing)
if [[ ${1-} == --herdr ]]; then
  if [[ ${HERDR_ENV-} != 1 ]]; then
    echo 'Run the Herdr review inside a Herdr pane.' >&2
    exit 2
  fi
  terminal_args+=(--herdr)
  shift
fi
if (($# > 1)); then
  echo 'Usage: bash scripts/review-console-routing.sh [--herdr] [COMMIT | --worktree]' >&2
  exit 2
fi
if (($#)); then expected=$1; fi

snapshot() {
  {
    git diff --binary --no-ext-diff HEAD
    git ls-files --others --exclude-standard -z |
      while IFS= read -r -d '' path; do
        printf '%s\\0' "$path"
        if [[ -L $path ]]; then
          readlink -- "$path"
        else
          git hash-object --no-filters -- "$path"
        fi
      done
  } | git hash-object --stdin
}

if [[ $expected == --worktree ]]; then
  before=$(snapshot)
  git diff --check HEAD
elif [[ $revision != "$expected" || -n $(git status --porcelain --untracked-files=no) ]]; then
  echo "Console review requires unmodified tracked files at $expected (actual HEAD $revision)." >&2
  git status --short --untracked-files=no >&2
  exit 1
fi

# The source loader can prepare native dependencies. Apply the existing host guard first.
bun scripts/managed-mac-development.ts
git diff --check origin/main..."$revision"
bun packages/coding-agent/scripts/generate-console-links.ts --check
bun scripts/ensure-dev-native.ts

(
  cd packages/coding-agent
  bun test --max-concurrency 2 \
    test/internal-urls/console-local-routing.test.ts \
    test/internal-urls/console-links.test.ts \
    test/internal-urls/console-resolve.test.ts \
    test/console-inventory.test.ts \
    test/http-load-balancer-inventory.test.ts \
    test/xc-context-classification.test.ts \
    test/input-controller-llm-gate.test.ts \
    test/local-identity.test.ts \
    test/xcsh-support.test.ts \
    test/xcsh-support-analysis.test.ts \
    test/holmes-intent.test.ts \
    test/agent-session-api-catalog-preflight.test.ts \
    test/agent-session-creator-inventory.test.ts \
    test/tls-audit-{inventory-intent,evidence-intent,review}.test.ts
)
bun packages/coding-agent/bench/console-links.ts

scratch=$(mktemp -d)
trap 'find "$scratch" -mindepth 1 -depth -delete; rmdir "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
bun packages/coding-agent/scripts/context-namespace-uat.ts "$scratch/routing" "${terminal_args[@]}"
terminal_args[0]=--console-search
bun packages/coding-agent/scripts/context-namespace-uat.ts "$scratch/search" "${terminal_args[@]}"
test "$(git rev-parse HEAD)" = "$revision"
if [[ $expected == --worktree ]]; then
  test "$(snapshot)" = "$before"
  echo "Console routing review and terminal replay passed on worktree $before at $revision."
else
  test -z "$(git status --porcelain --untracked-files=no)"
  echo "Console routing review and terminal replay passed on $revision."
fi
