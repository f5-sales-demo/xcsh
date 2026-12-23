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
system_brew=/opt/homebrew
test "$("$system_brew/bin/brew" --repository)" = "$system_brew"
brew_commit=$(git -c safe.directory="$system_brew" -C "$system_brew" rev-parse 'HEAD^{commit}')

umask 077
temp_parent=$(cd "$RUNNER_TEMP" && pwd -P)
if [[ "$temp_parent" != /Volumes/* ]]; then
  temp_parent=/private/var/tmp
fi
scratch=$(mktemp -d "$temp_parent/xcsh-homebrew.XXXXXXXX")
root="$scratch"
brew_volume=
brew_sandbox_temp=
private_evidence=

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
  local mounts
  mounts=$(/sbin/mount)
  if [[ -n "$brew_volume" && "$mounts" == *" on $brew_volume ("* ]]; then
    /usr/sbin/diskutil eject "$brew_volume" >/dev/null || status=1
    mounts=$(/sbin/mount)
  fi
  local directory
  for directory in "$scratch" "$brew_sandbox_temp"; do
    [[ -n "$directory" ]] || continue
    if [[ "$mounts" == *" on $directory/"* ]]; then
      printf '::error::A disk image is still mounted beneath %s\n' "$directory" >&2
      status=1
    elif ! /bin/rm -rf -- "$directory" || [[ -e "$directory" ]]; then
      printf '::error::Could not remove temporary Homebrew directory %s\n' "$directory" >&2
      status=1
    fi
  done
  exit "$status"
}
trap cleanup EXIT

if [[ "$scratch" == /Volumes/* ]]; then
  # Homebrew's sandbox needs a readable prefix. The sparse image keeps it on
  # the SSD. Homebrew mounts its DMGs from a separate internal temporary path.
  brew_volume="$scratch/volume"
  mkdir "$brew_volume"
  /usr/bin/hdiutil create -quiet -size 8g -type SPARSE -fs APFS -volname xcsh-homebrew "$scratch/brew"
  /usr/bin/hdiutil attach -quiet -nobrowse -mountpoint "$brew_volume" "$scratch/brew.sparseimage"
  root="$brew_volume"
  brew_sandbox_temp=$(mktemp -d /private/tmp/xcsh-homebrew-sandbox.XXXXXXXX)
  export HOMEBREW_TEMP="$brew_sandbox_temp"
fi

export HOME="$root/home" TMPDIR="$scratch/tmp" HOMEBREW_CACHE="$root/cache"
private_evidence="$HOME/xcsh-installed-agent-evidence"
mkdir -p "$HOME" "$TMPDIR"
git init --quiet "$root/brew"
git -C "$root/brew" fetch --quiet --depth 1 https://github.com/Homebrew/brew.git "$brew_commit"
git -C "$root/brew" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$root/brew" rev-parse HEAD)" = "$brew_commit"
export PATH="$root/brew/bin:$PATH" HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ANALYTICS=1
if [[ "$RELEASE_ARCH" == x64 ]]; then
  # Run Homebrew under Rosetta and keep the package verifier and Apple tools native.
  export XCSH_UAT_BREW="$root/brew/bin/brew"
  mkdir "$root/shims"
  cat >"$root/shims/brew" <<'SHIM'
#!/bin/bash
exec /usr/bin/arch -x86_64 "$XCSH_UAT_BREW" "$@"
SHIM
  chmod 700 "$root/shims/brew"
  export PATH="$root/shims:$PATH"
  brew config | grep -Fx 'Rosetta 2: true'
fi
test "$(brew --prefix)" = "$root/brew"
bash "$script_dir/ci-verify-homebrew-cask.sh"
