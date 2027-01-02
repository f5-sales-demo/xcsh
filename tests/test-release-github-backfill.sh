#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
ci_workflow="$repo_root/.github/workflows/ci.yml"
script="$repo_root/scripts/ci-release-github-backfill.sh"
job_validator="$repo_root/scripts/ci-release-source-jobs.jq"
uploader_bash=${RELEASE_TEST_BASH:-bash}

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

test -f "$ci_workflow" || fail "CI workflow is missing"
test -x "$script" || fail "backfill script is not executable"
test -f "$job_validator" || fail "source-run job validator is missing"

signer="$repo_root/.github/workflows/macos-release-signing.yml"
if grep -Fq '<<' "$signer"; then
  fail "release signing must keep Bash here-documents and here-strings off the system disk"
fi
if grep -Fq '<<' "$script"; then
  fail "release backfill must stream inputs without here-documents or here-strings"
fi
if grep -Eq 'mktemp( -d)?\)' "$script" "$0"; then
  fail "release backfill must pass explicit temporary paths to mktemp"
fi

verifier="$repo_root/.github/workflows/macos-release-verification.yml"
assembler="$repo_root/scripts/ci-assemble-verified-macos-release.sh"
handoff="$repo_root/scripts/ci-macos-release-handoff.py"
test -x "$handoff" || fail "macOS release handoff verifier is missing"
grep -Eq 'uses: f5-sales-demo/xcsh/\.github/workflows/macos-release-verification\.yml@[a-f0-9]{40}$' "$ci_workflow" ||
  fail "the isolated verifier must be pinned by full commit SHA"
grep -Fq 'artifact-ids: ${{ needs.verify-macos-release.outputs.artifact_id }}' "$ci_workflow" ||
  fail "verified macOS files must be downloaded by exact same-run artifact ID"
grep -Fq 'name: Confirm immutable publication independently' "$ci_workflow" ||
  fail "the publisher must independently confirm immutable publication"
grep -Fq 'python3 scripts/ci-macos-release-handoff.py verify-release' "$ci_workflow" ||
  fail "immutable publication must match the verified Mac payload"
for job in create-release update-homebrew; do
  sed -n "/^  $job:/,/^  [a-z][a-z-]*:/p" "$ci_workflow" | grep -F 'runs-on: xcsh-socketless' >/dev/null ||
    fail "$job must publish from the socketless route"
done
grep -Fq 'python3 scripts/ci-macos-release-handoff.py verify-homebrew' "$ci_workflow" ||
  fail "Homebrew must independently hash the downloaded release archives"
grep -Fq 'RELEASE_TEST_BASH: /bin/bash' "$ci_workflow" || fail "macOS system Bash regression is missing"
grep -Fq 'group: xcsh-imac-release' "$verifier" || fail "verification must use the restricted iMac"
if grep -Eq 'secrets:|environment:|secrets\.' "$verifier"; then
  fail "static verification must not receive publication or signing credentials"
fi
grep -Fq '.event == "push" and .head_branch == $tag and .head_sha == $sha' "$verifier" ||
  fail "tag and source-run identity validation is missing"
grep -Fq 'ci-qualify-release-source.sh "$GITHUB_REPOSITORY" "$SOURCE_RUN_ID" 1' "$verifier" ||
  fail "backfill must qualify the original release attempt"
grep -Fq 'release-recovery-binding.ts verify ' "$verifier" || fail "recovery bytes are not bound to their receipt"
grep -Fq 'shasum -a 256 -c "$work/first.sha256"' "$assembler" || fail "both deterministic archive passes are required"
grep -Fq 'xcrun stapler validate' "$assembler" || fail "package notarization verification is missing"
qualifier="$repo_root/scripts/ci-qualify-release-source.sh"
test -x "$qualifier" || fail "source prerequisite qualifier is not executable"
grep -Fq 'jq -e -f "$script_dir/ci-release-source-jobs.jq"' "$qualifier" ||
  fail "source prerequisite qualifier bypasses the required job policy"

(
  scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/xcsh-release.XXXXXXXX")
  trap 'rm -rf -- "$scratch"' EXIT
  arm64="$scratch/downloads/release-binaries-macos-arm64-signed"
  intel="$scratch/downloads/release-binaries-macos-x64-signed"
  stage="$repo_root/scripts/ci-stage-macos-rehearsal-assets.sh"
  mkdir -p "$arm64" "$intel"
  printf 'arm64' >"$arm64/xcsh-darwin-arm64.pkg"
  printf 'x64' >"$intel/xcsh-darwin-x64.pkg"
  "$uploader_bash" "$stage" "$scratch/downloads" "$scratch/valid"
  test "$(cat "$scratch/valid/xcsh-darwin-arm64.pkg")" = arm64
  test "$(cat "$scratch/valid/xcsh-darwin-x64.pkg")" = x64

  printf 'arm64' >"$arm64/xcsh-darwin-arm64.pkg"
  printf 'x64' >"$intel/xcsh-darwin-x64.pkg"
  if "$uploader_bash" "$stage" "$scratch/downloads" "$scratch/valid" >/dev/null 2>&1; then
    fail "staging accepted a collision with an existing asset"
  fi
  mv "$arm64/xcsh-darwin-arm64.pkg" "$intel/"
  mv "$intel/xcsh-darwin-x64.pkg" "$arm64/"
  if "$uploader_bash" "$stage" "$scratch/downloads" "$scratch/swapped" >/dev/null 2>&1; then
    fail "staging accepted swapped signer artifacts"
  fi
  rm "$arm64/xcsh-darwin-x64.pkg"
  if "$uploader_bash" "$stage" "$scratch/downloads" "$scratch/missing" >/dev/null 2>&1; then
    fail "staging accepted a missing signer artifact"
  fi
)

expected_count=$(sed -n '/^expected_assets=(/,/^)/p' "$script" | grep -Ec '^  [A-Za-z0-9_.-]+$')
test "$expected_count" -eq 28 || fail "expected release asset set must contain 28 names"
grep -Fq 'xcsh-darwin-arm64.provenance.json' "$script" || fail "arm64 provenance sidecar is required"
grep -Fq 'xcsh-darwin-x64.provenance.json' "$script" || fail "x64 provenance sidecar is required"
if grep -Fq 'xcsh-linux-arm64.tar.gz' "$script" || grep -Fq 'xcsh-linux-x64.tar.gz' "$script"; then
  fail "backfill must not require Linux tarballs that source artifacts do not contain"
fi
grep -Fq '.state == "uploaded" and .size == $size and .digest == $digest' "$script" || fail "resumed assets are not hash verified"
grep -Fq 'for attempt in 1 2 3 4 5' "$script" || fail "upload retries are not bounded"
grep -Fq 'release upload "$tag" "$asset" --repo "$repository" --clobber' "$script" || fail "resumable upload command is missing"
grep -Fq 'XCSH_RELEASE_UPLOAD_CONCURRENCY' "$script" || fail "upload concurrency control is missing"
grep -Fq '^[1-4]$' "$script" || fail "upload concurrency must be bounded from one through four"
grep -Fq 'upload_asset "$name" &' "$script" || fail "independent uploads must use background workers"
grep -Fq 'if [ "${#pids[@]}" -ge "$upload_concurrency" ]; then' "$script" || fail "upload worker pool is not bounded"
grep -Fq 'wait_for_uploads' "$script" || fail "upload workers are not joined before publication"
grep -Fq 'Release upload failed; preserving draft release $tag' "$script" || fail "worker failures must preserve the draft release"
grep -Fq 'Release upload complete: uploaded=' "$script" || fail "upload timing report is missing"
grep -Fq 'diff -u "$work/expected-assets" "$work/actual-assets"' "$script" || fail "exact asset verification is missing"
grep -Fq 'release edit "$tag" --repo "$repository" --draft=false' "$script" || fail "final publication is missing"
publish_selection=$(sed -n '/^newest_stable=/,/^gh release edit /p' "$script" | sed '$d')
test_latest_selection() {
  local tag=$1 expected=$2 current_releases=$3 latest newest_stable
  eval "$publish_selection"
  [[ "$latest" == "$expected" ]] || fail "Latest selection failed for $tag"
}
test_latest_selection v35.5.0 true '[{"tag_name":"v35.4.0","draft":false,"prerelease":false}]'
test_latest_selection v35.3.9 false '[{"tag_name":"v35.4.0","draft":false,"prerelease":false}]'
test_latest_selection v35.5.0 true '[{"tag_name":"v35.6.0","draft":true,"prerelease":false},{"tag_name":"v36.0.0","draft":false,"prerelease":true}]'
test_latest_selection v35.10.0 true '[{"tag_name":"v35.9.0","draft":false,"prerelease":false}]'
grep -Fq '.immutable == true and (.assets | length) == $count' "$script" || fail "immutable final-state verification is missing"
grep -Fq 'file_size()' "$script" || fail "uploader needs portable file-size lookup"
grep -Fq 'stat -f %z' "$script" || fail "uploader must support macOS file-size lookup"
grep -Fq 'file_sha256()' "$script" || fail "uploader needs portable SHA-256 lookup"
grep -Fq 'shasum -a 256' "$script" || fail "uploader must support macOS SHA-256 lookup"
grep -Fq 'cache_bust=$(date +%s)' "$script" || fail "draft resume lookup must bypass stale release-list responses"
grep -Fq 'release=$(gh api --method POST "repos/${repository}/releases"' "$script" || fail "draft creation must retain the API response"
grep -Fq -- '-F draft=true' "$script" || fail "draft creation must remain draft-only before asset upload"

if grep -Fq 'gh release create "$tag" "$assets_dir"/*' "$script"; then
  fail "bulk all-or-nothing release upload returned"
fi
if grep -Fq 'gh release create "$tag"' "$script"; then
  fail "draft creation must not depend on a follow-up release-list read"
fi

invalid_concurrency_assets=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/xcsh-release.XXXXXXXX")
if XCSH_RELEASE_UPLOAD_CONCURRENCY=5 "$uploader_bash" "$script" f5-sales-demo/xcsh v1.2.3 "$invalid_concurrency_assets" >/dev/null 2>&1; then
  fail "out-of-range upload concurrency was accepted"
fi
if XCSH_RELEASE_UPLOAD_CONCURRENCY=parallel "$uploader_bash" "$script" f5-sales-demo/xcsh v1.2.3 "$invalid_concurrency_assets" >/dev/null 2>&1; then
  fail "non-numeric upload concurrency was accepted"
fi

behavior_root=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/xcsh-release.XXXXXXXX")
fake_bin="$behavior_root/bin"
behavior_assets="$behavior_root/assets"
valid_jobs=
extra_jobs=
failed_jobs=
failed_split_jobs=
cleanup() {
  rm -rf "$behavior_root" "$invalid_concurrency_assets"
  for file in "$valid_jobs" "$extra_jobs" "$failed_jobs" "$failed_split_jobs"; do
    if [ -n "$file" ]; then
      rm -f "$file"
    fi
  done
}
trap cleanup EXIT
mkdir -p "$fake_bin" "$behavior_assets"
sed -n '/^expected_assets=(/,/^)/p' "$script" |
  sed -n 's/^  \([A-Za-z0-9_.-][A-Za-z0-9_.-]*\)$/\1/p' |
  while IFS= read -r name; do
    printf 'fixture payload for %s\n' "$name" >"$behavior_assets/$name"
  done

cat >"$fake_bin/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$fake_bin/sleep"

cat >"$fake_bin/upload-state" <<'EOF'
#!/usr/bin/env python3
import fcntl
import os
from pathlib import Path
import sys

directory = Path(os.environ["FAKE_GH_STATE"])
operation, *arguments = sys.argv[1:]
with (directory / "lock").open("a", encoding="utf-8") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    active_file = directory / "active"
    peak_file = directory / "maximum"
    active = int(active_file.read_text(encoding="utf-8"))
    peak = int(peak_file.read_text(encoding="utf-8"))
    if operation == "peak":
        print(peak)
    elif operation == "begin":
        (name,) = arguments
        attempts_file = directory / f"attempts-{name}"
        attempt = int(attempts_file.read_text(encoding="utf-8")) + 1 if attempts_file.exists() else 1
        attempts_file.write_text(f"{attempt}\n", encoding="utf-8")
        active_file.write_text(f"{active + 1}\n", encoding="utf-8")
        peak_file.write_text(f"{max(peak, active + 1)}\n", encoding="utf-8")
        with (directory / "events").open("a", encoding="utf-8") as events:
            events.write(f"upload-start\t{name}\t{attempt}\n")
        print(attempt)
    elif operation == "finish":
        name, result = arguments
        active_file.write_text(f"{active - 1}\n", encoding="utf-8")
        if result == "success":
            (directory / "completed" / name).touch()
    else:
        raise SystemExit(f"Unknown fixture operation: {operation}")
EOF
chmod +x "$fake_bin/upload-state"

cat >"$fake_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

state=${FAKE_GH_STATE:?}
assets_dir=${FAKE_ASSETS_DIR:?}
scenario=${FAKE_GH_SCENARIO:-success}
tag=${FAKE_GH_TAG:-v1.2.3}

file_size() {
  if stat -f %z "$1" >/dev/null 2>&1; then
    stat -f %z "$1"
  else
    stat -c %s "$1"
  fi
}

file_sha256() {
  shasum -a 256 "$1" | awk '{print $1}'
}

asset_json() {
  local file=$1
  local name=${file##*/}
  local digest="sha256:$(file_sha256 "$file")"
  if [ "$scenario" = "final-mismatch" ] && [ "$name" = "pi_natives.darwin-arm64.node" ]; then
    digest="sha256:$(printf '0%.0s' {1..64})"
  fi
  jq -cn \
    --arg name "$name" \
    --argjson size "$(file_size "$file")" \
    --arg digest "$digest" \
    '{name: $name, state: "uploaded", size: $size, digest: $digest}'
}

release_json() {
  local published=false
  local immutable
  local release_assets
  if [ -f "$state/published" ]; then
    published=true
  fi
  immutable=$published
  if [ "$scenario" = published-mutable ]; then
    immutable=false
  fi
  release_assets=$(
    for file in "$assets_dir"/*; do
      asset_json "$file"
    done | jq -s '.'
  )
  jq -cn \
    --arg tag "$tag" \
    --argjson published "$published" \
    --argjson immutable "$immutable" \
    --argjson assets "$release_assets" \
    '{id: 101, tag_name: $tag, draft: ($published | not), prerelease: false, immutable: $immutable, assets: $assets}'
}

initial_release_list() {
  case "$scenario" in
    full-resume)
      release_json | jq '[.]'
      ;;
    resume | resume-digest-mismatch | resume-size-mismatch | resume-state-mismatch)
      local file="$assets_dir/pi_natives.darwin-arm64.node"
      local digest="sha256:$(file_sha256 "$file")"
      local size
      local state=uploaded
      size=$(file_size "$file")
      if [ "$scenario" = "resume-digest-mismatch" ]; then
        digest="sha256:$(printf 'f%.0s' {1..64})"
      fi
      if [ "$scenario" = "resume-size-mismatch" ]; then
        size=$((size + 1))
      fi
      if [ "$scenario" = "resume-state-mismatch" ]; then
        state=new
      fi
      jq -cn \
        --arg tag "$tag" \
        --argjson size "$size" \
        --arg digest "$digest" \
        --arg state "$state" \
        '[{id: 101, tag_name: $tag, draft: true, prerelease: false, immutable: false, assets: [{name: "pi_natives.darwin-arm64.node", state: $state, size: $size, digest: $digest}]}]'
      ;;
    *)
      printf '[]\n'
      ;;
  esac
}

if [ "$1" = "api" ]; then
  if [ "${2:-}" = "--method" ]; then
    printf 'create-draft\n' >>"$state/events"
    jq -cn --arg tag "$tag" \
      '{id: 101, tag_name: $tag, draft: true, prerelease: false, immutable: false, assets: []}'
  elif [[ "${2:-}" == */immutable-releases ]]; then
    printf '{"enabled":true}\n'
  elif [[ "${2:-}" == *'/releases?'* ]]; then
    initial_release_list
  elif [[ "${2:-}" == */releases/101 ]]; then
    printf 'inventory-read\n' >>"$state/events"
    release_json
  else
    echo "unexpected gh api invocation: $*" >&2
    exit 64
  fi
elif [ "$1" = "release" ] && [ "${2:-}" = "upload" ]; then
  name=${4##*/}
  attempt=$(upload-state begin "$name")
  if [ "${FAKE_EXPECTED_CONCURRENCY:-0}" -gt 0 ]; then
    # Wait for the fixture's uploads to overlap. Read the peak under the same
    # lock as its writers so a concurrent truncation cannot masquerade as zero.
    deadline=$((SECONDS + 30))
    while :; do
      peak=$(upload-state peak)
      if [ "$peak" -ge "$FAKE_EXPECTED_CONCURRENCY" ]; then
        break
      fi
      if [ "$SECONDS" -ge "$deadline" ]; then
        echo "Timed out waiting for $FAKE_EXPECTED_CONCURRENCY concurrent uploads; observed $peak" >&2
        upload-state finish "$name" timeout
        exit 1
      fi
      /bin/sleep 0.01
    done
  fi
  /bin/sleep 0.01
  if [ "$scenario" = "permanent" ] && [ "$name" = "pi_natives.darwin-arm64.node" ]; then
    upload-state finish "$name" failure
    exit 1
  fi
  if [ "$scenario" = "transient" ] && [ "$name" = "pi_natives.darwin-arm64.node" ] && [ "$attempt" -eq 1 ]; then
    upload-state finish "$name" failure
    exit 1
  fi
  upload-state finish "$name" success
elif [ "$1" = "release" ] && [ "${2:-}" = "edit" ]; then
  if [ "$scenario" = success ]; then
    for asset in "$assets_dir"/*; do
      if [ ! -f "$state/completed/${asset##*/}" ]; then
        echo "Publication attempted before upload of ${asset##*/} completed" >&2
        exit 1
      fi
    done
  fi
  printf 'publish\n' >>"$state/events"
  : >"$state/published"
else
  echo "unexpected gh invocation: $*" >&2
  exit 64
fi
EOF
chmod +x "$fake_bin/gh"

cat >"$fake_bin/bun" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
source_root=${XCSH_RELEASE_SOURCE_ROOT:?}
[[ "$1" == "$source_root/packages/coding-agent/scripts/check-corpus-freshness.ts" ]] || exit 64
if [ -f "$source_root/packages/coding-agent/scripts/release-corpus-snapshot.ts" ]; then
  [[ $# -eq 2 && "$2" == "--release-tag=v1.2.3" ]] || exit 64
  printf 'snapshot-check\n' >>"${FAKE_GH_STATE:?}/events"
  test -f "$source_root/tools/release-corpus-snapshot.json"
else
  test "$#" -eq 1
  printf 'freshness-check\n' >>"${FAKE_GH_STATE:?}/events"
  if [ "${FAKE_GH_SCENARIO:-}" = freshness-advanced ]; then exit 1; fi
fi
EOF
chmod +x "$fake_bin/bun"

legacy_source="$behavior_root/legacy-source"
snapshot_source="$behavior_root/snapshot-source"
for source in "$legacy_source" "$snapshot_source"; do
  mkdir -p "$source/packages/coding-agent/scripts" "$source/tools"
  touch "$source/packages/coding-agent/scripts/check-corpus-freshness.ts"
done
touch "$snapshot_source/packages/coding-agent/scripts/release-corpus-snapshot.ts"
touch "$snapshot_source/tools/release-corpus-snapshot.json"

run_uploader_case() {
  local case_name=$1
  local scenario=$2
  local concurrency=$3
  local expected_concurrency=$4
  local source_root=${5:-$legacy_source}
  local state="$behavior_root/$case_name"
  mkdir -p "$state/completed"
  printf '0\n' >"$state/active"
  printf '0\n' >"$state/maximum"
  : >"$state/events"

  if [ "$concurrency" = default ]; then
    env -u XCSH_RELEASE_UPLOAD_CONCURRENCY \
      PATH="$fake_bin:$PATH" \
      XCSH_RELEASE_SOURCE_ROOT="$source_root" \
      FAKE_GH_STATE="$state" \
      FAKE_ASSETS_DIR="$behavior_assets" \
      FAKE_GH_SCENARIO="$scenario" \
      FAKE_EXPECTED_CONCURRENCY="$expected_concurrency" \
      "$uploader_bash" "$script" f5-sales-demo/xcsh v1.2.3 "$behavior_assets" >"$state/output" 2>&1
  else
    PATH="$fake_bin:$PATH" \
      XCSH_RELEASE_SOURCE_ROOT="$source_root" \
      FAKE_GH_STATE="$state" \
      FAKE_ASSETS_DIR="$behavior_assets" \
      FAKE_GH_SCENARIO="$scenario" \
      FAKE_EXPECTED_CONCURRENCY="$expected_concurrency" \
      XCSH_RELEASE_UPLOAD_CONCURRENCY="$concurrency" \
      "$uploader_bash" "$script" f5-sales-demo/xcsh v1.2.3 "$behavior_assets" >"$state/output" 2>&1
  fi
}

run_uploader_case default-concurrency success default 4 || {
  cat "$behavior_root/default-concurrency/output" >&2
  fail "default-concurrency upload failed"
}
test "$(cat "$behavior_root/default-concurrency/maximum")" -eq 4 || fail "default upload concurrency was not four"
test -f "$behavior_root/default-concurrency/published" || fail "verified default upload was not published"
inventory_line=$(grep -n '^inventory-read$' "$behavior_root/default-concurrency/events" | head -1 | cut -d: -f1)
publish_line=$(grep -n '^publish$' "$behavior_root/default-concurrency/events" | cut -d: -f1)
test "$inventory_line" -lt "$publish_line" || fail "release was published before final inventory verification"

freshness_line=$(grep -n '^freshness-check$' "$behavior_root/default-concurrency/events" | cut -d: -f1)
test "$inventory_line" -lt "$freshness_line" && test "$freshness_line" -lt "$publish_line" || fail "freshness must be checked immediately before publication"
if run_uploader_case freshness-advanced freshness-advanced 4 0; then
  fail "advanced corpus source unexpectedly published"
fi
test ! -f "$behavior_root/freshness-advanced/published" || fail "freshness failure did not preserve the draft"

run_uploader_case explicit-concurrency success 2 2 || {
  cat "$behavior_root/explicit-concurrency/output" >&2
  fail "explicit-concurrency upload failed"
}
test "$(cat "$behavior_root/explicit-concurrency/maximum")" -eq 2 || fail "explicit upload concurrency was not honored"

run_uploader_case partial-final-batch success 3 3 || {
  cat "$behavior_root/partial-final-batch/output" >&2
  fail "partial final upload batch failed"
}
test -f "$behavior_root/partial-final-batch/published" || fail "partial final batch was not published"

run_uploader_case transient-retry transient 4 0 || fail "transient upload failure did not recover"
test "$(<"$behavior_root/transient-retry/attempts-pi_natives.darwin-arm64.node")" -eq 2 ||
  fail "transient upload was not retried exactly once"
test -f "$behavior_root/transient-retry/published" || fail "release was not published after transient recovery"

if run_uploader_case permanent-failure permanent 4 0; then
  fail "permanent worker failure unexpectedly published"
fi
test "$(<"$behavior_root/permanent-failure/attempts-pi_natives.darwin-arm64.node")" -eq 5 ||
  fail "permanent upload failure did not exhaust five attempts"
test ! -f "$behavior_root/permanent-failure/published" || fail "permanent worker failure did not preserve the draft"
grep -Fq 'Release upload failed; preserving draft release v1.2.3' "$behavior_root/permanent-failure/output" ||
  fail "permanent worker failure did not report draft preservation"

run_uploader_case verified-resume resume 4 0 || fail "verified existing-asset resume failed"
test ! -e "$behavior_root/verified-resume/attempts-pi_natives.darwin-arm64.node" ||
  fail "verified existing asset was uploaded again"
grep -Fq 'Already verified: pi_natives.darwin-arm64.node' "$behavior_root/verified-resume/output" ||
  fail "verified existing asset was not reported as resumed"

run_uploader_case complete-resume full-resume 4 0 || fail "complete uploaded draft resume failed"
test -f "$behavior_root/complete-resume/published" || fail "complete uploaded draft was not published"
if grep -q '^upload-start' "$behavior_root/complete-resume/events"; then
  fail "complete uploaded draft unnecessarily uploaded existing assets"
fi
test "$(grep -c '^Already verified:' "$behavior_root/complete-resume/output")" -eq 28 ||
  fail "complete draft resume did not verify all 28 existing assets"

run_uploader_case recorded-snapshot full-resume 4 0 "$snapshot_source" || fail "recorded source did not publish"
grep -Fxq 'snapshot-check' "$behavior_root/recorded-snapshot/events" || fail "recorded source was not verified"
rm "$snapshot_source/tools/release-corpus-snapshot.json"
if run_uploader_case missing-snapshot full-resume 4 0 "$snapshot_source"; then
  fail "release published without its corpus receipt"
fi
test ! -f "$behavior_root/missing-snapshot/published" || fail "missing receipt did not preserve the draft"

for mismatch in digest size state; do
  run_uploader_case "resume-$mismatch-mismatch" "resume-$mismatch-mismatch" 4 0 ||
    fail "$mismatch-mismatched existing-asset replacement failed"
  test "$(<"$behavior_root/resume-$mismatch-mismatch/attempts-pi_natives.darwin-arm64.node")" -eq 1 ||
    fail "$mismatch-mismatched existing asset was incorrectly resumed"
done

if run_uploader_case digest-mismatch final-mismatch 4 0; then
  fail "release published despite a final digest mismatch"
fi
test ! -f "$behavior_root/digest-mismatch/published" || fail "digest mismatch did not preserve the draft"
grep -Fq 'inventory-read' "$behavior_root/digest-mismatch/events" || {
  cat "$behavior_root/digest-mismatch/output" >&2
  fail "final inventory was not queried"
}

if run_uploader_case mutable-publication published-mutable 4 0; then
  fail "mutable publication unexpectedly reported success"
fi
test -f "$behavior_root/mutable-publication/published" || fail "mutable final-state regression never reached publication"

valid_jobs=$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/xcsh-release.XXXXXXXX")
extra_jobs=$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/xcsh-release.XXXXXXXX")
failed_jobs=$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/xcsh-release.XXXXXXXX")
failed_split_jobs=$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/xcsh-release.XXXXXXXX")

jq -n '{jobs: [
  {name: "check", conclusion: "success"},
  {name: "test", conclusion: "success"},
  {name: "Test installation methods", conclusion: "success"},
  {name: "Native build (linux, x64, baseline)", conclusion: "success"},
  {name: "Native build (linux, x64, modern)", conclusion: "success"},
  {name: "Native build (ubuntu-24.04, arm64)", conclusion: "success"},
  {name: "Native build (macos-26-intel, x64)", conclusion: "success"},
  {name: "Native build (macos-26-intel, x64)", conclusion: "success"},
  {name: "Native build (macos-latest, arm64)", conclusion: "success"},
  {name: "Native build (windows-latest, x64)", conclusion: "success"},
  {name: "Native build (windows-latest, x64)", conclusion: "success"}
]}' >"$valid_jobs"
jq -e -f "$job_validator" "$valid_jobs" >/dev/null || fail "valid seven-job native matrix was rejected"

jq '.jobs += [{name: "Native build (unexpected, x64)", conclusion: "success"}]' \
  "$valid_jobs" >"$extra_jobs"
if jq -e -f "$job_validator" "$extra_jobs" >/dev/null; then
  fail "unexpected native job was accepted"
fi

jq '(.jobs[] | select(.name == "Native build (ubuntu-24.04, arm64)") | .conclusion) = "failure"' \
  "$valid_jobs" >"$failed_jobs"
if jq -e -f "$job_validator" "$failed_jobs" >/dev/null; then
  fail "failed required native job was accepted"
fi

jq '(.jobs[] | select(.name == "Native build (linux, x64, modern)") | .conclusion) = "failure"' \
  "$valid_jobs" >"$failed_split_jobs"
if jq -e -f "$job_validator" "$failed_split_jobs" >/dev/null; then
  fail "failed split Linux native job was accepted"
fi

echo "release GitHub backfill contract passed"
