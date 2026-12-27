#!/usr/bin/env bash
set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_ENV:?GITHUB_ENV is required}"
test "$(uname -m)" = arm64
test "$(id -un)" = xcsh-ci
case "${RELEASE_ARCH:?RELEASE_ARCH is required}" in
arm64) ;;
x64)
  test "$(/usr/bin/arch -x86_64 /usr/sbin/sysctl -in sysctl.proc_translated)" = 1
  ;;
*) exit 64 ;;
esac

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# Homebrew runs cask postflight commands as children of its portable Ruby.
# A prefix on the runner's USB storage gives those children a removable-volume
# access check attributed to that disposable Ruby path. Keep this test on the
# internal volume and hand the encrypted receipts back to the runner separately.
umask 077
scratch=$(mktemp -d /private/var/tmp/xcsh-homebrew.XXXXXXXX)
private_evidence="$scratch/home/xcsh-installed-agent-evidence"

preserve_evidence() {
  bash "$script_dir/ci-package-installed-agent-evidence.sh" \
    "$private_evidence" "$script_dir/installed-agent-evidence-recipient.pem" || return
  local public_root="$RUNNER_TEMP/installed-agent-public"
  local phase source target
  for phase in fresh upgrade fresh-model-setup upgrade-model-setup; do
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
  if [[ "$(/sbin/mount)" == *" on $scratch/"* ]]; then
    printf '::error::A disk image is still mounted beneath %s\n' "$scratch" >&2
    status=1
  elif ! /bin/rm -rf -- "$scratch" || [[ -e "$scratch" ]]; then
    printf '::error::Could not remove temporary Homebrew directory %s\n' "$scratch" >&2
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT

export HOME="$scratch/home" TMPDIR="$scratch/tmp" HOMEBREW_CACHE="$scratch/cache"
export HOMEBREW_TEMP="$scratch/brew-tmp" SQLITE_TMPDIR="$TMPDIR"
export XCSH_UAT_SEPARATE_POSTFLIGHT=1
printf 'Isolated Homebrew directory: %s\n' "$scratch"
mkdir -p "$HOME" "$TMPDIR" "$HOMEBREW_TEMP"
cd "$scratch"

system_brew=/opt/homebrew
test "$("$system_brew/bin/brew" --repository)" = "$system_brew"
brew_commit=$(git -c safe.directory="$system_brew" -C "$system_brew" rev-parse 'HEAD^{commit}')

git init --quiet "$scratch/brew"
git -C "$scratch/brew" fetch --quiet --depth 1 https://github.com/Homebrew/brew.git "$brew_commit"
git -C "$scratch/brew" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$scratch/brew" rev-parse HEAD)" = "$brew_commit"
export PATH="$scratch/brew/bin:$PATH" HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ANALYTICS=1
if [[ "$RELEASE_ARCH" == x64 ]]; then
  # Run Homebrew under Rosetta and keep the package verifier and Apple tools native.
  export XCSH_UAT_BREW="$scratch/brew/bin/brew"
  mkdir "$scratch/shims"
  cat >"$scratch/shims/brew" <<'SHIM'
#!/bin/bash
exec /usr/bin/arch -x86_64 "$XCSH_UAT_BREW" "$@"
SHIM
  chmod 700 "$scratch/shims/brew"
  export PATH="$scratch/shims:$PATH"
  brew config | grep -Fx 'Rosetta 2: true'
fi
test "$(brew --prefix)" = "$scratch/brew"
bash "$script_dir/ci-verify-homebrew-cask.sh"
