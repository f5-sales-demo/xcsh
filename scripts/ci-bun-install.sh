#!/usr/bin/env bash
set -euo pipefail

workspace=$(cd "${1:-.}" && pwd)
scripts_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
bun "$scripts_root/scripts/managed-mac-development.ts"
expected_bun=$(python3 "$scripts_root/scripts/resolve_toolchains.py" \
  --project-bun-version --package-json "$workspace/package.json")
for selected_bun in "${XCSH_EXPECTED_BUN_VERSION:-}" "${BUN_VERSION:-}"; do
  if [[ -n "$selected_bun" && "$selected_bun" != "$expected_bun" ]]; then
    echo "Selected Bun $selected_bun differs from package.json ($expected_bun)" >&2
    exit 1
  fi
done
[[ "$(bun --version)" == "$expected_bun" ]] || {
  echo "Bun $expected_bun is required; found $(bun --version)" >&2
  exit 1
}
if ! command -v bunx >/dev/null 2>&1 && [[ -n "${RUNNER_TEMP:-}" && -n "${GITHUB_PATH:-}" ]]; then
  bun_bin_dir="$RUNNER_TEMP/bun-bin"
  mkdir -p "$bun_bin_dir"
  ln -sfn "$(command -v bun)" "$bun_bin_dir/bunx"
  printf '%s\n' "$bun_bin_dir" >>"$GITHUB_PATH"
fi
workspace=$(cd "$workspace" && pwd)
for lock in package.json bun.lock; do
  test -f "$workspace/$lock"
done
before_package=$(git -C "$workspace" hash-object package.json)
before_lock=$(git -C "$workspace" hash-object bun.lock)
BUN_INSTALL_CACHE_DIR=${BUN_INSTALL_CACHE_DIR:-$HOME/.bun/install/cache} \
  bun install --cwd "$workspace" --frozen-lockfile --concurrent-scripts 16

# Bun marks package `bin` launchers executable during installation. The launcher
# is tracked as a non-executable TypeScript source file, so restore only that
# known mode-only side effect before enforcing the clean-checkout contract.
launcher="packages/coding-agent/bin/xcsh.ts"
launcher_summary=$(git -C "$workspace" diff --summary -- "$launcher")
launcher_numstat=$(git -C "$workspace" diff --numstat -- "$launcher")
if [[ "$launcher_summary" == " mode change 100644 => 100755 $launcher" &&
  "$launcher_numstat" == $'0\t0\tpackages/coding-agent/bin/xcsh.ts' ]]; then
  chmod 0644 "$workspace/$launcher"
fi

[[ "$(git -C "$workspace" hash-object package.json)" == "$before_package" &&
  "$(git -C "$workspace" hash-object bun.lock)" == "$before_lock" ]] || {
    echo "bun install modified package.json or bun.lock" >&2
    exit 1
  }
if [[ "${XCSH_CI_INSTALL_DEPENDENCIES_ONLY:-0}" != 1 ]]; then
  # Resolve genuine ignored corpus assets before source imports.
  (cd "$workspace" && bun scripts/ensure-dev-documentation.ts)
fi
git -C "$workspace" diff --exit-code
