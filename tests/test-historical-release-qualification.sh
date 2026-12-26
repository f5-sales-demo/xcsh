#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
export QUALIFICATION_FIXTURE="$temp"
export PATH="$temp:$PATH"

cat >"$temp/gh" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "$2" in
  */commits/refs%2Ftags%2F"$TEST_TAG") printf '%s\n' "$TEST_SOURCE_SHA" ;;
  */compare/*...main) name=${2##*/}; printf '%s\n' "${name%...main}" ;;
  */actions/runs/10) cat "$QUALIFICATION_FIXTURE/source.json" ;;
  */actions/runs/10/attempts/1/jobs*) cat "$QUALIFICATION_FIXTURE/source-jobs.json" ;;
  */actions/runs/20) cat "$QUALIFICATION_FIXTURE/run.json" ;;
  */actions/runs/20/attempts/2/jobs*) cat "$QUALIFICATION_FIXTURE/jobs.json" ;;
  */actions/runs/20/artifacts*) cat "$QUALIFICATION_FIXTURE/artifacts.json" ;;
  */actions/artifacts/40/zip) cat "$QUALIFICATION_FIXTURE/receipt.zip" ;;
  *) exit 2 ;;
esac
MOCK
chmod +x "$temp/gh"
export TEST_TAG=v28.0.0
export TEST_SOURCE_SHA=c7f5cc2214108f1935550ae8a6080e22f7282475
verifier=e09af7a1f00e7d6bbbc3f1bf1788be522cdc07e7
controller=2222222222222222222222222222222222222222
payload_digest=sha256:3333333333333333333333333333333333333333333333333333333333333333

write_source() {
  jq -n --arg sha "$TEST_SOURCE_SHA" --arg tag "$TEST_TAG" '
    {id:10, event:"push", head_branch:$tag, head_sha:$sha, path:".github/workflows/ci.yml",
      status:"completed", run_attempt:1, head_repository:{full_name:"f5-sales-demo/xcsh"}}' >"$temp/source.json"
}
write_source
jq -n '[{jobs: [
  "check", "TypeScript tests (native-independent)", "TypeScript tests (native-dependent)", "Test installation methods",
  "Native build (linux, x64, baseline)", "Native build (linux, x64, modern)", "Native build (ubuntu-24.04, arm64)",
  "Native build (xcode-27, arm64)", "Native build (windows-latest, x64)", "Native build (windows-latest, x64)",
  "Native build (xcsh-imac-x64, x64, baseline + modern)"
] | map({name: ., conclusion: "success"})}]' >"$temp/source-jobs.json"
jq -n --arg sha "$controller" '
  {id:20, event:"workflow_dispatch", head_branch:"main", head_sha:$sha, path:".github/workflows/ci.yml",
    status:"completed", conclusion:"success", run_attempt:2, head_repository:{full_name:"f5-sales-demo/xcsh"}}' >"$temp/run.json"
jq -n '[{jobs:[{
  name:"Qualify historical Linux and Windows binaries",
  run_id:20, run_attempt:2, conclusion:"success",
  steps: (["Qualify compiled Linux conversations","Qualify compiled model setup and Enter",
    "Upload qualified binaries","Upload qualification binding"] | map({name:.,conclusion:"success"}))
}]}]' >"$temp/jobs.json"

write_receipt() {
  jq -n --arg sha "$TEST_SOURCE_SHA" --arg tag "$TEST_TAG" --arg controller "$controller" \
    --arg digest "$payload_digest" --arg source "$1" --arg verifier "$2" '
    {schema:1, tag:$tag, source_sha:$sha, source_run:$source, controller_sha:$controller,
      qualification_run:"20", attempt:"2", artifact_id:"30", artifact_digest:$digest} |
    if $verifier == "" then . else . + {schema:2, conversation_verifier_sha:$verifier} end
  ' >"$temp/qualification.json"
  python3 - "$temp" <<'PYTHON'
import sys
from pathlib import Path
from zipfile import ZipFile

root = Path(sys.argv[1])
with ZipFile(root / "receipt.zip", "w") as archive:
    archive.write(root / "qualification.json", "qualification.json")
PYTHON
  local receipt_digest
  receipt_digest="sha256:$(sha256sum "$temp/receipt.zip" | cut -d ' ' -f 1)"
  jq -n --arg payload "$payload_digest" --arg receipt "$receipt_digest" '
    [{artifacts: [
      {id:30,name:"release-binaries-linux-win-qualified-2",expired:false,digest:$payload},
      {id:40,name:"historical-release-qualification-2",expired:false,digest:$receipt}
    ]}]' >"$temp/artifacts.json"
}

verify() {
  bash "$root/scripts/ci-historical-release-qualification.sh" verify "$TEST_TAG" 10 20
}

reject() {
  if verify >/dev/null 2>&1; then
    printf '%s\n' "Accepted invalid qualification: $1" >&2
    exit 1
  fi
}

test "$(bash "$root/scripts/ci-historical-release-qualification.sh" conversation-verifier "$TEST_TAG" "$TEST_SOURCE_SHA")" = "$verifier"
write_receipt 10 "$verifier"
test "$(verify)" = 30
write_receipt 10 "$TEST_SOURCE_SHA"
reject "obsolete v28.0.0 verifier"
write_receipt 10 ""
reject "v28.0.0 receipt without a verifier"
write_receipt 10 "$verifier"
cp "$temp/run.json" "$temp/valid-run.json"
jq '.head_branch = "other"' "$temp/valid-run.json" >"$temp/run.json"
reject "non-main controller"
cp "$temp/valid-run.json" "$temp/run.json"
cp "$temp/jobs.json" "$temp/valid-jobs.json"
jq '.[0].jobs[0].steps[0].conclusion = "failure"' "$temp/valid-jobs.json" >"$temp/jobs.json"
reject "failed conversation step"
cp "$temp/valid-jobs.json" "$temp/jobs.json"
write_receipt 11 "$verifier"
reject "wrong original run"
write_receipt 10 "$verifier"
printf 'corrupt\n' >>"$temp/receipt.zip"
reject "receipt archive digest mismatch"

export TEST_TAG=v27.2.0 TEST_SOURCE_SHA=1111111111111111111111111111111111111111
write_source
test "$(bash "$root/scripts/ci-historical-release-qualification.sh" conversation-verifier "$TEST_TAG" "$TEST_SOURCE_SHA")" = "$TEST_SOURCE_SHA"
write_receipt 10 ""
test "$(verify)" = 30
write_receipt 10 "$TEST_SOURCE_SHA"
test "$(verify)" = 30
printf '%s\n' 'Historical release qualification fixtures passed.'
