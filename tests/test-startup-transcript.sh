#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != Linux ]]; then
  printf '%s\n' 'The required startup transcript replay uses a Linux native addon.'
  exit 0
fi

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
revision=$(git -C "$repo" rev-parse HEAD)
if [[ -n "${GITHUB_SHA:-}" && "$revision" != "$GITHUB_SHA" ]]; then
  printf 'Expected checkout %s, found %s\n' "$GITHUB_SHA" "$revision" >&2
  exit 1
fi

scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/xcsh-startup-transcript.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
phase_start=$SECONDS
replay_start=$SECONDS
record_phase() {
  printf 'startup replay timing: %s=%ss\n' "$1" "$((SECONDS - phase_start))"
  phase_start=$SECONDS
}

GIT_LFS_SKIP_SMUDGE=1 git clone --quiet --shared --no-checkout -- "$repo" "$scratch/source"
cd "$scratch/source"
GIT_LFS_SKIP_SMUDGE=1 git checkout --quiet --detach "$revision"
printf 'Testing startup transcript at %s\n' "$revision"
record_phase checkout

mkdir "$scratch/tmp"
export TMPDIR="$scratch/tmp"
export PATH="$HOME/.cargo/bin:$PATH"
python3 scripts/install_native_replay_toolchains.py "$scratch/tools"
RUSTUP_TOOLCHAIN=$(cat "$scratch/tools/rust-version")
export RUSTUP_TOOLCHAIN
rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal --no-self-update
while IFS= read -r tool_path; do
  export PATH="$tool_path:$PATH"
done <"$scratch/tools/bin-paths"
record_phase toolchains

# The loopback replay exercises startup and disclosure without consulting the documentation corpus.
XCSH_CI_INSTALL_DEPENDENCIES_ONLY=1 bash scripts/ci-bun-install.sh
record_phase dependencies
bun --cwd=packages/coding-agent run generate-documentation-index --reset
bun --cwd=packages/coding-agent run generate-terraform-documentation-index --reset
record_phase indexes
bun --cwd=packages/coding-agent run check:tui-inventory
record_phase tui_inventory
# The replay needs a source-matched host addon. Use the development build profile.
env -u CI bun scripts/ensure-dev-native.ts
record_phase native_addon
bun packages/coding-agent/scripts/context-namespace-uat.ts "$scratch/receipt" --startup-transcript
record_phase startup_scenarios
printf 'startup replay timing: total=%ss\n' "$((SECONDS - replay_start))"
