#!/usr/bin/env bash
# Run from a bootstrapped development worktree or the source-bound native CI job.
set -euo pipefail

cd -- "$(dirname -- "$0")/.."
revision=$(git rev-parse HEAD)
expected=$revision
if (($#)); then expected=$1; fi
if [[ $revision != "$expected" || -n $(git status --porcelain --untracked-files=no) ]]; then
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
bun packages/coding-agent/scripts/context-namespace-uat.ts "$scratch" --console-routing
test "$(git rev-parse HEAD)" = "$revision"
test -z "$(git status --porcelain --untracked-files=no)"
echo "Console routing review and terminal replay passed on $revision."
