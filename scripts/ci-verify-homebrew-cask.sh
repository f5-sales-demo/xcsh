#!/usr/bin/env bash
set -euo pipefail

: "${EXPECTED_VERSION:?EXPECTED_VERSION is required}"
: "${RELEASE_ARCH:?RELEASE_ARCH is required}"

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
agent_verifier=${XCSH_UAT_AGENT_VERIFIER:-"$script_dir/installed_agent_e2e.py"}
test -r "$agent_verifier"

if id -Gn | tr ' ' '\n' | grep -x admin >/dev/null; then
  echo "::error::Homebrew cask UAT must run as a standard non-admin account"
  exit 1
fi
if sudo -n true >/dev/null 2>&1; then
  echo "::error::Homebrew cask UAT account unexpectedly has sudo access"
  exit 1
fi

expected="${EXPECTED_VERSION#v}"
tap="f5-sales-demo/tap"
cask="${tap}/xcsh"
brew_prefix=$(brew --prefix)
caskroom=$(brew --caskroom)
published_tap_commit=${PUBLISHED_TAP_COMMIT:-}
if [[ -n "$published_tap_commit" && ! "$published_tap_commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::Published tap commit must be an exact Git commit SHA"
  exit 1
fi
installed_link="${brew_prefix}/bin/xcsh"
installed_root="${caskroom}/xcsh/${expected}"
app_delivery=$(/usr/bin/python3 -c 'import re, sys; v=sys.argv[1]; assert re.fullmatch(r"\d+\.\d+\.\d+", v); print("true" if tuple(map(int,v.split("."))) >= (25,2,4) else "false")' "$expected")
homebrew_layout=homebrew
archive_extension=zip
cli_relative=bin/xcsh
native_relative=libexec
if [ "$app_delivery" = true ]; then
  homebrew_layout=app
  archive_extension=dmg
  cli_relative="xcsh.app/Contents/MacOS/xcsh-darwin-${RELEASE_ARCH}"
  native_relative=xcsh.app/Contents/libexec
fi
archive="${TMPDIR:-/tmp}/xcsh-darwin-${RELEASE_ARCH}.$archive_extension"
source_root="${TMPDIR:-/tmp}/xcsh-homebrew-source-${RELEASE_ARCH}"
data_marker="${HOME}/.xcsh/no-sudo-homebrew-uat"
uat_workspace="${HOME}/xcsh-homebrew-uat-workspace"
baseline_version=21.32.0
# GitHub release assets for the immutable v21.32.0 upgrade baseline.
case "$RELEASE_ARCH" in
arm64) baseline_sha=0777e2bf029ad8cf732c8c0b95abd9e506a974c6856eb058275b2aaa439d3497 ;;
x64) baseline_sha=e662478f3c7053905ab60ff92d09048327986555879bd2f2f263c6ff68fca7b0 ;;
*)
  echo "::error::Unsupported Homebrew release architecture: $RELEASE_ARCH" >&2; exit 64
  ;;
esac

sha256() {
  shasum -a 256 "$1" | awk '{print $1}'
}

verify_developer_id() {
  local file=$1
  local details

  codesign --verify --deep --strict --verbose=2 "$file"
  details=$(codesign --display --verbose=4 "$file" 2>&1)
  grep -F "Authority=Developer ID Application" <<<"$details"
  grep -F "TeamIdentifier=97ZYL78T5F" <<<"$details"
}

snapshot_installed() {
  find "$installed_root/$(dirname "$cli_relative")" "$installed_root/$native_relative" -type f -exec shasum -a 256 {} + | LC_ALL=C sort
}

verify_manifest() {
  local root=$1 layout=$2 manifest=$3
  /usr/bin/python3 - "$root" "$layout" "$manifest" <<'PY'
import hashlib, json, pathlib, sys
root, layout, manifest_path = pathlib.Path(sys.argv[1]), sys.argv[2], pathlib.Path(sys.argv[3])
manifest = json.loads(manifest_path.read_text())
assert manifest["schemaVersion"] == 1
assert manifest["teamIdentifier"] == "97ZYL78T5F"
expected = set()
expected_architecture = "arm64" if manifest["arch"] == "arm64" else "x86_64"
cli_entitlements = {"com.apple.security.cs.allow-jit", "com.apple.security.cs.allow-unsigned-executable-memory"}
for item in manifest["files"]:
    signature = item["signature"]
    assert signature["authority"] == "Developer ID Application", item
    assert signature["teamIdentifier"] == "97ZYL78T5F", item
    assert signature["hardenedRuntime"] is True, item
    assert signature["trustedTimestamp"] is True, item
    assert signature["notarized"] is True, item
    assert signature["architectures"] == [expected_architecture], item
    assert set(signature["entitlements"]) == (cli_entitlements if item["role"] == "cli" else set()), item
    relative = pathlib.Path(
        f"xcsh.app/Contents/MacOS/{item['name']}" if item["role"] == "cli" else f"xcsh.app/Contents/libexec/{item['name']}"
    ) if layout == "app" else pathlib.Path("bin/xcsh" if item["role"] == "cli" else f"libexec/{item['name']}")
    expected.add(relative.as_posix())
    target = root / relative
    assert target.is_file(), target
    assert target.stat().st_size == item["size"], target
    assert hashlib.sha256(target.read_bytes()).hexdigest() == item["sha256"], target
inventory_roots = [root / "xcsh.app/Contents/MacOS", root / "xcsh.app/Contents/libexec", root / "provenance"] if layout == "app" else [root]
actual = {p.relative_to(root).as_posix() for directory in inventory_roots for p in directory.rglob("*") if p.is_file()}
assert actual == expected | {"provenance/manifest.json"}, (actual, expected)
PY
}

validate_qmd_smoke_output() {
  local output=$1
  /usr/bin/python3 - "$output" <<'PY'
import json, pathlib, sys

lines = pathlib.Path(sys.argv[1]).read_text().splitlines()
assert lines.pop() == "XCSH_QMD_SMOKE_OK", "QMD smoke output has no success marker"
trace = [json.loads(line) for line in lines]
expected_events = [
    "api-catalog-rank",
    "documentation-search",
    "documentation-read",
    "documentation-marketing-search",
    "documentation-marketing-read",
    "documentation-search",
    "documentation-read",
    "documentation-follow-up-read",
    "documentation-missing",
    "documentation-tools-disabled",
    "documentation-svg-convert",
    "sqlite-open",
]
assert [entry["sequence"] for entry in trace] == list(range(1, 13)), trace
assert [entry["event"] for entry in trace] == expected_events, trace
assert trace[0].get("category") == "dns-dns-zone-clone-from-dns-domain", trace[0]
assert trace[0].get("outcome") == "rank-1", trace[0]
expected_resources = [
    "xcsh://docs/f5/?search=configure%20web%20application%20firewall&source=docs-cloud-f5-com&limit=1",
    "xcsh://docs/f5/docs-cloud-f5-com/web-app-and-api-protection/how-to/app-security/application-firewall/index.md",
    "xcsh://docs/f5/?search=what%20is%20client%20side%20defense&source=www-f5-com&limit=1",
    "xcsh://docs/f5/www-f5-com/products/distributed-cloud-services/client-side-defense/index.md",
    "xcsh://docs/f5/?search=set%20up%20DNS%20load%20balancer&source=docs-cloud-f5-com&limit=1",
    "xcsh://docs/f5/docs-cloud-f5-com/dns-management/how-to/configure-dns-load-balancer/index.md",
    "xcsh://docs/f5/docs-cloud-f5-com/dns-management/how-to/configure-dns-load-balancer/index.md",
    "xcsh://docs/f5/?search=zzzxxyyqqqv",
    "xcsh://docs/f5/docs-cloud-f5-com/administration/assets/9b018ba3f71b1f3a7068267cb30fefe9362cfa13e8fd90e1f14e6c67fbfe480c.svg",
]
actual_resources = [entry["resource"] for entry in trace if "resource" in entry]
legacy_resources = [uri.replace("xcsh://docs/f5/", "xcsh://documentation/", 1) for uri in expected_resources]
assert actual_resources in (expected_resources, legacy_resources), trace
for entry in trace[1:3]:
    assert entry.get("title") == "Create Web Application Firewall", entry
    assert entry.get("source") == "docs-cloud-f5-com", entry
for entry in trace[3:5]:
    assert entry.get("title") == "F5 Distributed Cloud Client-Side Defense", entry
    assert entry.get("source") == "www-f5-com", entry
for entry in trace[5:8]:
    assert entry.get("title") == "Set Up DNS Load Balancer", entry
    assert entry.get("source") == "docs-cloud-f5-com", entry
assert trace[8].get("outcome") == "no-match-no-fetch", trace[8]
assert trace[9].get("outcome") == "Pinned offline documentation is unavailable because this session has no read tool; the answer cannot be verified.", trace[9]
assert trace[10].get("source") == "docs-cloud-f5-com", trace[10]
assert trace[10].get("outcome") == "public-media-link", trace[10]
assert trace[11].get("outcome") == "ok", trace[11]
PY
}

stage_cask_for_separate_postflight() {
  local definition
  definition="$(brew --repo "$tap")/Casks/xcsh.rb" || return
  if ! grep -Fq "version \"$expected\"" "$definition" ||
    ! grep -Fq "\"$archive_digest\"" "$definition"; then
    echo "The tap has not received the verified cask for $expected yet." >&2
    return 1
  fi

  # The installed verifier runs both recycle commands directly. Only detach
  # the two known launches from Homebrew's sandboxed Ruby process.
  /usr/bin/python3 - "$definition" "$homebrew_layout" <<'PYTHON'
from pathlib import Path
import re
import sys

definition = Path(sys.argv[1])
executable = "executable_path" if sys.argv[2] == "app" else '"bin/xcsh"'
source = definition.read_text()
postflight = (
    "\n  postflight_steps do\n"
    f'    run {executable}, args: ["chrome", "recycle"], base: :staged_path,\n'
    '                    sudo: false, must_succeed: false\n'
    f'    run {executable}, args: ["office", "recycle"], base: :staged_path,\n'
    '                    sudo: false, must_succeed: false\n'
    "  end\n"
)
staged = source.replace(postflight, "", 1)
if re.search(r"(?m)^\s*(?:uninstall_)?(?:preflight|postflight)(?:_steps)?\b", staged):
    raise SystemExit("The xcsh cask contains an unexpected flight hook.")
if staged != source:
    definition.write_text(staged)
PYTHON
}

verify_current_install() {
  local phase=$1
  test -L "$installed_link"
  resolved_binary=$(realpath "$installed_link")
  test "$resolved_binary" = "$installed_root/$cli_relative"
  if [ "$app_delivery" = true ]; then
    codesign --verify --deep --strict --verbose=2 "$installed_root/xcsh.app"
    xcrun stapler validate "$installed_root/xcsh.app"
    spctl --assess --verbose=4 --type execute "$installed_root/xcsh.app"
    /usr/bin/python3 "$script_dir/verify_macos_app_payload.py" --root "$installed_root" --arch "$RELEASE_ARCH"
  fi
  verify_manifest "$installed_root" "$homebrew_layout" "$installed_root/provenance/manifest.json"
  test "$(sha256 "$source_root/$cli_relative")" = "$(sha256 "$resolved_binary")"
  verify_developer_id "$resolved_binary"

  for source_native in "${source_natives[@]}"; do
    installed_native="$installed_root/$native_relative/$(basename "$source_native")"
    test -f "$installed_native"
    test "$(sha256 "$source_native")" = "$(sha256 "$installed_native")"
    verify_developer_id "$installed_native"
  done

  before=$(snapshot_installed)
  "$installed_link" --version
  "$installed_link" --help >/dev/null
  qmd_home=$(mktemp -d "${TMPDIR:-/tmp}/xcsh-qmd-smoke.XXXXXX")
  qmd_stdout="${TMPDIR:-/tmp}/xcsh-qmd-smoke.stdout"
  qmd_stderr="${TMPDIR:-/tmp}/xcsh-qmd-smoke.stderr"
  HOME="$qmd_home" XCSH_SMOKE_TEST_QMD=1 "$installed_link" >"$qmd_stdout" 2>"$qmd_stderr"
  validate_qmd_smoke_output "$qmd_stdout"
  test ! -s "$qmd_stderr"
  rm -rf "$qmd_home" "$qmd_stdout" "$qmd_stderr"
  PI_DEV=1 "$installed_link" sandbox check 2>&1 | tee "${TMPDIR:-/tmp}/xcsh-cask-native-load.log"
  grep -F "Loaded native addon from ${installed_root}/${native_relative}/" "${TMPDIR:-/tmp}/xcsh-cask-native-load.log"
  "$installed_link" chrome recycle
  "$installed_link" office recycle
  echo "Checking installed xcsh agent ($phase, $RELEASE_ARCH)"
  local -a conversation_options=()
  if [[ "${XCSH_UAT_CONVERSATIONS:-0}" == 1 ]]; then
    conversation_options+=(--with-conversations)
  fi
  if ! /usr/bin/python3 "$agent_verifier" \
    --executable "$installed_link" \
    --output "$HOME/xcsh-installed-agent-evidence/$phase" \
    --backend deterministic --artifact-origin published ${conversation_options[@]+"${conversation_options[@]}"}; then
    echo "::error::Installed agent acceptance failed ($phase, $RELEASE_ARCH). See the case results and sanitized receipts."
    return 1
  fi
  if [[ "${XCSH_UAT_MODEL_SETUP:-0}" == 1 ]]; then
    /usr/bin/python3 "$agent_verifier" \
      --executable "$installed_link" \
      --output "$HOME/xcsh-installed-agent-evidence/$phase-model-setup" \
      --backend deterministic --artifact-origin published \
      --startup-matrix --startup-case startup-family-submit \
      --startup-case startup-family-focused-card \
      --startup-case startup-first-run \
      --startup-case startup-provider-empty \
      --startup-case startup-provider-unavailable
  fi
  after=$(snapshot_installed)
  test "$before" = "$after"
}

assert_no_legacy_package() {
  if pkgutil --pkg-info com.f5.xcsh >/dev/null 2>&1; then
    echo "::error::Historical com.f5.xcsh receipt is present"
    exit 1
  fi
  if [[ -e "/Library/Application Support/xcsh" ]]; then
    echo "::error::Historical package payload is present"
    exit 1
  fi
}

mkdir -p "${HOME}/.xcsh" "$source_root"
mkdir -p "$uat_workspace"
chmod 700 "$uat_workspace"
test -d "$uat_workspace"
test "$(stat -f '%Su' "$uat_workspace")" = "$(id -un)"
cd "$uat_workspace"
printf '%s\n' preserve >"$data_marker"

# A release runner starts clean. If it does not, stop: the historical package
# must be removed through MDM before this unprivileged cask is used.
brew uninstall --formula --force xcsh >/dev/null 2>&1 || true
brew uninstall --cask --force "$cask" >/dev/null 2>&1 || true
assert_no_legacy_package

curl --proto '=https' --tlsv1.2 -fsSLo "$archive" \
  "https://github.com/f5-sales-demo/xcsh/releases/download/${EXPECTED_VERSION}/xcsh-darwin-${RELEASE_ARCH}.$archive_extension"
archive_digest=$(sha256 "$archive")
rm -rf "$source_root"
mkdir -p "$source_root"
if [ "$app_delivery" = true ]; then
  bash "$script_dir/ci-verify-homebrew-dmg.sh" "$archive" "$RELEASE_ARCH" "${TMPDIR:-/tmp}/xcsh-homebrew-source-mount-${RELEASE_ARCH}" "$source_root"
else
  unzip -q "$archive" -d "$source_root"
fi
test -x "$source_root/$cli_relative"
test -f "$source_root/provenance/manifest.json"
verify_manifest "$source_root" "$homebrew_layout" "$source_root/provenance/manifest.json"
shopt -s nullglob
source_natives=("$source_root/$native_relative/pi_natives.darwin-${RELEASE_ARCH}"*.node)
if [[ ${#source_natives[@]} -eq 0 ]]; then
  echo "::error::Released archive contains no darwin-${RELEASE_ARCH} native addon"
  exit 1
fi

max_attempts=8
delay=10
for attempt in $(seq 1 "$max_attempts"); do
  echo "=== Homebrew cask install attempt ${attempt}/${max_attempts} ==="
  brew untap "$tap" >/dev/null 2>&1 || true
  brew tap "$tap"
  if [[ -n "$published_tap_commit" ]]; then
    tap_repo=$(brew --repo "$tap")
    if [[ "$(git -C "$tap_repo" rev-parse --is-shallow-repository)" == true ]]; then
      git -C "$tap_repo" fetch --unshallow origin main
    fi
    git -C "$tap_repo" merge-base --is-ancestor "$published_tap_commit" origin/main
    git -C "$tap_repo" checkout --detach "$published_tap_commit"
    cask_definition="$tap_repo/Casks/xcsh.rb"
    grep -Fq "version \"$expected\"" "$cask_definition"
    grep -Fq "\"$archive_digest\"" "$cask_definition"
  fi
  if { [[ "${XCSH_UAT_SEPARATE_POSTFLIGHT:-0}" != 1 ]] || stage_cask_for_separate_postflight; } &&
    brew install --cask "$cask"; then
    installed=$("$installed_link" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)
    if [[ "$installed" == "$expected" ]]; then
      break
    fi
  fi

  brew uninstall --cask --force "$cask" >/dev/null 2>&1 || true
  if [[ "$attempt" -eq "$max_attempts" ]]; then
    echo "::error::Homebrew cask installation failed after ${max_attempts} attempts"
    exit 1
  fi
  sleep "$delay"
  if [[ "$delay" -lt 60 ]]; then delay=$((delay * 2)); fi
done

verify_current_install fresh
if [[ "$homebrew_layout" == app && "${XCSH_RELEASE_HAS_PYTHON_SMOKE:-true}" != false ]]; then
  # The packaged Python smoke has its own workspace on the runner volume.
  python_smoke_parent="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
  python_smoke_dir=$(TMPDIR="$python_smoke_parent" mktemp -d "${python_smoke_parent%/}/xcsh-python-smoke.XXXXXXXX")
  (
    trap 'rm -rf "$python_smoke_dir"' EXIT
    cd "$python_smoke_dir"
    HOME="$python_smoke_dir" TMPDIR="$python_smoke_dir" PI_CODING_AGENT_DIR="$python_smoke_dir" \
      PATH="" "$installed_link" --xcsh-python-smoke
  )
fi

# Exercise a real immutable-baseline upgrade after the independent fresh-install gate.
brew uninstall --cask "$cask"
echo "Installing immutable upgrade baseline v${baseline_version} (${RELEASE_ARCH})"
BASELINE_VERSION="$baseline_version" \
  BASELINE_SHA256="$baseline_sha" \
  RELEASE_ARCH="$RELEASE_ARCH" \
  /bin/bash "$script_dir/ci-homebrew-upgrade-fixture.sh"
verify_current_install upgrade

assert_no_legacy_package
brew uninstall --cask "$cask"
test ! -e "$installed_link"
test ! -e "$installed_root"
test -f "$data_marker"
assert_no_legacy_package

echo "No-sudo Homebrew cask verification passed for ${RELEASE_ARCH}"
