#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
export QUALIFICATION_FIXTURE="$temp"
export PATH="$temp:$PATH"

cat > "$temp/gh" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "$2" in
  */commits/refs%2Ftags%2Fv28.0.0) printf '%s\n' "$TEST_SOURCE_SHA" ;;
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
export TEST_SOURCE_SHA=1111111111111111111111111111111111111111
controller=2222222222222222222222222222222222222222
payload_digest=sha256:3333333333333333333333333333333333333333333333333333333333333333

jq -n --arg sha "$TEST_SOURCE_SHA" '
  {id:10, event:"push", head_branch:"v28.0.0", head_sha:$sha, path:".github/workflows/ci.yml",
    status:"completed", run_attempt:1, head_repository:{full_name:"f5-sales-demo/xcsh"}}' > "$temp/source.json"
jq -n '[{jobs: [
  "check", "TypeScript tests (native-independent)", "TypeScript tests (native-dependent)", "Test installation methods",
  "Native build (linux, x64, baseline)", "Native build (linux, x64, modern)", "Native build (ubuntu-24.04, arm64)",
  "Native build (xcode-27, arm64)", "Native build (windows-latest, x64)", "Native build (windows-latest, x64)",
  "Native build (xcsh-imac-x64, x64, baseline + modern)"
] | map({name: ., conclusion: "success"})}]' > "$temp/source-jobs.json"
jq -n --arg sha "$controller" '
  {id:20, event:"workflow_dispatch", head_branch:"main", head_sha:$sha, path:".github/workflows/ci.yml",
    status:"completed", conclusion:"success", run_attempt:2, head_repository:{full_name:"f5-sales-demo/xcsh"}}' > "$temp/run.json"
jq -n '[{jobs:[{
  name:"Historical release qualification / Qualify historical Linux and Windows binaries",
  run_id:20, run_attempt:2, conclusion:"success",
  steps: (["Qualify compiled Linux conversations","Qualify compiled model setup and Enter",
    "Upload qualified binaries","Upload qualification binding"] | map({name:.,conclusion:"success"}))
}]}]' > "$temp/jobs.json"

write_receipt() {
  jq -n --arg sha "$TEST_SOURCE_SHA" --arg controller "$controller" --arg digest "$payload_digest" --arg source "$1" '
    {schema:1, tag:"v28.0.0", source_sha:$sha, source_run:$source, controller_sha:$controller,
      qualification_run:"20", attempt:"2", artifact_id:"30", artifact_digest:$digest}' > "$temp/qualification.json"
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
    ]}]' > "$temp/artifacts.json"
}

verify() {
  bash "$root/scripts/ci-historical-release-qualification.sh" verify v28.0.0 10 20
}

reject() {
  if verify >/dev/null 2>&1; then
    printf '%s\n' "Accepted invalid qualification: $1" >&2
    exit 1
  fi
}

write_receipt 10
test "$(verify)" = 30
cp "$temp/run.json" "$temp/valid-run.json"
jq '.head_branch = "other"' "$temp/valid-run.json" > "$temp/run.json"
reject "non-main controller"
cp "$temp/valid-run.json" "$temp/run.json"
cp "$temp/jobs.json" "$temp/valid-jobs.json"
jq '.[0].jobs[0].steps[0].conclusion = "failure"' "$temp/valid-jobs.json" > "$temp/jobs.json"
reject "failed conversation step"
cp "$temp/valid-jobs.json" "$temp/jobs.json"
write_receipt 11
reject "wrong original run"
write_receipt 10
printf 'corrupt\n' >> "$temp/receipt.zip"
reject "receipt archive digest mismatch"
printf '%s\n' 'Historical release qualification fixtures passed.'
