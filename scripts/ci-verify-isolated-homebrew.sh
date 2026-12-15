#!/usr/bin/env bash
set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_ENV:?GITHUB_ENV is required}"
test "$(uname -m)" = arm64
test "$(id -un)" = xcsh-ci

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
system_brew=/opt/homebrew
test "$("$system_brew/bin/brew" --repository)" = "$system_brew"
brew_commit=$(git -c safe.directory="$system_brew" -C "$system_brew" rev-parse 'HEAD^{commit}')

umask 077
# Homebrew refuses a prefix on the runner's external /Volumes work disk or
# inside its /private/tmp build area. Use the internal /private/var/tmp volume;
# the private mode and cleanup trap keep each installation task-owned.
root=$(mktemp -d /private/var/tmp/xcsh-homebrew.XXXXXXXX)
export HOME="$root/home" TMPDIR="$root/tmp" HOMEBREW_CACHE="$root/cache"
private_evidence="$HOME/xcsh-installed-agent-evidence"

preserve_evidence() {
  bash "$script_dir/ci-package-installed-agent-evidence.sh" \
    "$private_evidence" "$script_dir/installed-agent-evidence-recipient.pem" || return
  local public_root="$RUNNER_TEMP/installed-agent-public"
  local phase source target
  for phase in fresh upgrade; do
    source="$private_evidence/$phase"
    if [[ ! -d "$source/receipts" || ! -f "$source/private-evidence.cms" ]]; then continue; fi
    target="$public_root/$phase"
    mkdir -p "$target" || return
    cp -R "$source/receipts" "$source/private-evidence.cms" "$target/" || return
    printf 'XCSH_UAT_HAS_EVIDENCE=1\n' >>"$GITHUB_ENV" || return
  done
}

cleanup() {
  local status=$?
  trap - EXIT
  if [[ -d "$private_evidence" ]] && ! preserve_evidence; then
    status=1
  fi
  if ! python3 -c 'import shutil, sys; shutil.rmtree(sys.argv[1])' "$root"; then
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT

mkdir -p "$HOME" "$TMPDIR"
git init --quiet "$root/brew"
git -C "$root/brew" fetch --quiet --depth 1 https://github.com/Homebrew/brew.git "$brew_commit"
git -C "$root/brew" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$root/brew" rev-parse HEAD)" = "$brew_commit"
export PATH="$root/brew/bin:$PATH" HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ANALYTICS=1
test "$(brew --prefix)" = "$root/brew"
bash "$script_dir/ci-verify-homebrew-cask.sh"
