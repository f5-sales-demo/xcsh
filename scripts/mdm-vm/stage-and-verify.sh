#!/bin/bash
set -euo pipefail
umask 077

: "${EXPECTED_VERSION:?}"
: "${PKG_PATH:?}"
: "${PROVENANCE_PATH:?}"
: "${RELEASE_ARCH:=arm64}"
case "$RELEASE_ARCH" in
arm64 | x64) ;;
*) exit 64 ;;
esac

[[ "$EXPECTED_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$(/usr/bin/id -un)" = xcsh-ci && "$(/usr/bin/uname -m)" = arm64 ]]

volume=/Volumes/XCSH-CI
expected_uuid=6D27805C-7A66-4303-8CE8-067D111CBE94
inbox_parent="$volume/xcsh-mdm-ci-inbox"
actual_uuid=$(/usr/sbin/diskutil info -plist "$volume" | /usr/bin/plutil -extract VolumeUUID raw -o - -)
test "$actual_uuid" = "$expected_uuid"
[[ -d "$inbox_parent" && ! -L "$inbox_parent" ]]
test "$(/usr/bin/stat -f '%Su:%Lp' "$inbox_parent")" = xcsh-ci:755

if [[ "${1:-}" != --locked ]]; then
  exec /usr/bin/lockf -t 7200 "$inbox_parent/ci-stage.lock" /bin/bash "$0" --locked
fi

inbox="$inbox_parent/current"
staging="$inbox_parent/.staging.$$.${RANDOM}"
cleanup() {
  /bin/rm -rf -- "$staging" "$inbox"
}
trap cleanup EXIT
[[ ! -e "$inbox" || -d "$inbox" || -L "$inbox" ]]
/bin/rm -rf -- "$inbox"
/bin/mkdir -p "$staging/scripts"

script_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
repo_root=$(cd -- "$script_dir/../.." && pwd -P)
/bin/cp -- "$PKG_PATH" "$staging/xcsh-darwin-$RELEASE_ARCH.pkg"
/bin/cp -- "$PROVENANCE_PATH" "$staging/xcsh-darwin-$RELEASE_ARCH.provenance.json"
/bin/cp -- "$(command -v bun)" "$staging/bun"
/bin/cp -- "$script_dir/verify-in-guest.sh" "$staging/verify-in-guest.sh"
for name in ci-verify-macos-pkg.sh ci-macos-uat-user.sh macos-release-provenance.ts qmd-smoke-output.ts validate-qmd-smoke-output.ts; do
  /bin/cp -- "$repo_root/scripts/$name" "$staging/scripts/$name"
done

bun_version=$(bun --version)
[[ "$bun_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
digest() { /usr/bin/shasum -a 256 "$1" | /usr/bin/awk '{print $1}'; }
{
  printf 'EXPECTED_VERSION=%s\n' "$EXPECTED_VERSION"
  printf 'BUN_VERSION=%s\n' "$bun_version"
  printf 'PKG_SHA256=%s\n' "$(digest "$staging/xcsh-darwin-$RELEASE_ARCH.pkg")"
  printf 'PROVENANCE_SHA256=%s\n' "$(digest "$staging/xcsh-darwin-$RELEASE_ARCH.provenance.json")"
  printf 'BUN_SHA256=%s\n' "$(digest "$staging/bun")"
  printf 'RELEASE_ARCH=%s\n' "$RELEASE_ARCH"
} >"$staging/release.env"
/bin/chmod 755 "$staging" "$staging/scripts"
/bin/chmod 644 "$staging/release.env" "$staging"/*.pkg "$staging"/*.json "$staging"/*.sh "$staging/scripts"/*
/bin/chmod 755 "$staging/bun"
/bin/mv -- "$staging" "$inbox"
broker_home=/Users/xcsh-ci/.ssh
test -f "$broker_home/xcsh-mdm-broker"
test -f "$broker_home/xcsh-mdm-broker-known-hosts"
/usr/bin/ssh -T -F /dev/null \
  -i "$broker_home/xcsh-mdm-broker" \
  -o BatchMode=yes \
  -o ConnectTimeout=5 \
  -o IdentitiesOnly=yes \
  -o StrictHostKeyChecking=yes \
  -o HostKeyAlgorithms=ssh-ed25519 \
  -o HostKeyAlias=xcsh-mdm-local \
  -o "UserKnownHostsFile=$broker_home/xcsh-mdm-broker-known-hosts" \
  robin@127.0.0.1 /usr/bin/true
