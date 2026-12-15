#!/bin/bash
set -euo pipefail
umask 077

if [[ "$(/usr/bin/uname -m)" != arm64 ||
  "$(/usr/sbin/sysctl -n hw.model)" != VirtualMac* ]]; then
  printf 'This verifier must run inside an ARM64 Apple virtual machine.\n' >&2
  exit 1
fi
if [[ "$(/usr/bin/id -u)" == 0 || "$(/usr/bin/sudo -n /usr/bin/id -u)" != 0 ]]; then
  printf 'Run as the guest administrator with working sudo.\n' >&2
  exit 1
fi

cd -- "$(dirname -- "$0")"
ROOT=$PWD
[[ -f release.env && ! -L release.env ]]
# The host broker validates the exact keys and values before this file enters the VM.
# shellcheck source=/dev/null
source release.env
RELEASE_ARCH=${RELEASE_ARCH:-arm64}
case "$RELEASE_ARCH" in
arm64) ;;
x64)
  if ! /usr/bin/arch -x86_64 /usr/bin/uname -m >/dev/null 2>&1; then
    /usr/bin/sudo -n /usr/sbin/softwareupdate --install-rosetta --agree-to-license
  fi
  test "$(/usr/bin/arch -x86_64 /usr/sbin/sysctl -in sysctl.proc_translated)" = 1
  ;;
*) exit 64 ;;
esac
[[ "$EXPECTED_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$BUN_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
test ! -e /usr/local/bin/xcsh
test ! -e "/Library/Application Support/xcsh/natives/${EXPECTED_VERSION#v}"
if /usr/bin/dscl . -read /Users/xcsh-mdm-uat >/dev/null 2>&1; then
  printf 'The clean room already contains the test account.\n' >&2
  exit 1
fi
test "$(/usr/sbin/spctl --status)" = 'assessments enabled'
if ! /usr/bin/xcrun --find stapler 2>/dev/null; then
  export XCSH_APPLE_STAPLER="$ROOT/apple-developer/usr/bin/stapler"
  /usr/bin/codesign --verify --strict -R='anchor apple and identifier "com.apple.stapler"' "$XCSH_APPLE_STAPLER"
  printf '%s\n' "bd5c8be8ca488e7a47e7562a16b5a2c6f2bfea5b4bdba62c87a23c76549c2bdc  $XCSH_APPLE_STAPLER" |
    /usr/bin/shasum -a 256 -c -
  # Resolve the Apple-signed tool without installing a full SDK in the guest.
  xcrun() {
    if [[ "${1:-}" == stapler ]]; then
      shift
      "$XCSH_APPLE_STAPLER" "$@"
    else
      /usr/bin/xcrun "$@"
    fi
  }
  export -f xcrun
fi

/usr/bin/printf '%s  %s\n' \
  "$PKG_SHA256" "xcsh-darwin-$RELEASE_ARCH.pkg" \
  "$PROVENANCE_SHA256" "xcsh-darwin-$RELEASE_ARCH.provenance.json" \
  "$BUN_SHA256" bun | /usr/bin/shasum -a 256 -c -

RUNNER_TEMP=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/xcsh-mdm-verify.XXXXXXXX")
trap '/bin/rm -rf -- "$RUNNER_TEMP"' EXIT
(
  cd "$ROOT/apple-developer"
  /usr/bin/shasum -a 256 -c macho-tools.sha256
  /usr/bin/codesign --verify --strict -R='anchor apple' usr/bin/lipo
  /usr/bin/codesign --verify --strict -R='anchor apple' usr/lib/libLTO.dylib
)
export PATH="$ROOT:$ROOT/apple-developer/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin"
test "$(bun --version)" = "$BUN_VERSION"

export EXPECTED_VERSION RELEASE_ARCH RUNNER_TEMP
export PKG_PATH="$ROOT/xcsh-darwin-$RELEASE_ARCH.pkg"
export PROVENANCE_PATH="$ROOT/xcsh-darwin-$RELEASE_ARCH.provenance.json"
/bin/bash scripts/ci-verify-macos-pkg.sh
