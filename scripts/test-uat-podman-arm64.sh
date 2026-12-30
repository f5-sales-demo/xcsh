#!/bin/bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
harness="$repo_root/scripts/uat-podman-arm64.sh"
test_root=$(mktemp -d "${TMPDIR:-/tmp}/xcsh-podman-uat-test.XXXXXX")
trap 'rm -rf -- "$test_root"' EXIT
fake_bin="$test_root/bin"
mkdir -p "$fake_bin"

cat >"$fake_bin/uname" <<'FAKE_UNAME'
#!/bin/bash
case "$1" in
-s) echo Darwin ;;
-m) echo arm64 ;;
esac
FAKE_UNAME

cat >"$fake_bin/podman" <<'FAKE_PODMAN'
#!/bin/bash
set -euo pipefail
printf '%s\n' "$*" >>"$FAKE_PODMAN_LOG"

case "$1 ${2:-}" in
"info --format")
  echo "${FAKE_ROOTLESS:-true}"
  ;;
"volume exists")
  [ "$3" = "smoke-fixture" ]
  ;;
"manifest inspect")
  echo '{"manifests":[{"platform":{"architecture":"arm64","os":"linux"}}]}'
  ;;
"pull --platform=linux/arm64")
  echo sha256:arm64child
  ;;
"image inspect")
  case "$4" in
  *Architecture*) echo "${FAKE_IMAGE_ARCH:-arm64}" ;;
  *RepoDigests*) printf '["%s"]\n' "$TEST_IMAGE" ;;
  *Id*) echo sha256:arm64child ;;
  *) exit 2 ;;
  esac
  ;;
"run "*)
  entrypoint=""
  family=""
  previous=""
  for argument in "$@"; do
    case "$previous" in
    --entrypoint) entrypoint="$argument" ;;
    --model-family) family="$argument" ;;
    esac
    previous="$argument"
  done

  case "$entrypoint" in
  uname) echo "${FAKE_RUNTIME_ARCH:-aarch64}"; exit 0 ;;
  xcsh) echo "${FAKE_XCSH_VERSION:-xcsh/34.1.0}"; exit 0 ;;
  esac

  case "$family" in
  litellm/openai) api=openai-responses; provider=litellm ;;
  litellm/anthropic) api=anthropic-messages; provider=anthropic ;;
  *) exit 2 ;;
  esac

  if [ -n "${FAKE_UNAVAILABLE_FAMILY:-}" ] && [ "$family" = "$FAKE_UNAVAILABLE_FAMILY" ]; then
    echo "unavailable family with secret $LITELLM_API_KEY" >&2
    exit 1
  fi
  case "${FAKE_RESULT:-pass}" in
  timeout) exit 137 ;;
  nonzero) exit 125 ;;
  malformed) echo 'not-json'; exit 0 ;;
  no_session) ;;
  *) printf '{"type":"session","provider":"%s","model":"initial-route"}\n' "$provider" ;;
  esac
  if [ "${FAKE_RESULT:-}" != no_reply ]; then
    printf '{"type":"message_end","message":{"role":"assistant","provider":"%s","model":"qualified-reply-route","api":"%s","stopReason":"%s","content":[{"type":"text","text":"%s"}],"private":"%s"}}\n' \
      "${FAKE_PROVIDER:-$provider}" "${FAKE_API:-$api}" "${FAKE_STOP:-stop}" "${FAKE_RESPONSE:-PONG}" "$LITELLM_API_KEY"
  fi
  ;;
*)
  exit 2
  ;;
esac
FAKE_PODMAN
chmod +x "$fake_bin/uname" "$fake_bin/podman"

export PATH="$fake_bin:$PATH"
export FAKE_PODMAN_LOG="$test_root/podman.log"
export TEST_IMAGE="ghcr.io/f5-sales-demo/xcsh@sha256:d3e35ebe9fb889fbbf8f9216ac2e62987f72704b0e3387234b0b677fa8a56c95"
export LITELLM_BASE_URL="https://litellm.invalid"
export LITELLM_API_KEY="test-secret-never-log"

common=(--image "$TEST_IMAGE" --expected-version 34.1.0 --runs 1 --warmups 0)
state=(--state smoke-fixture)
openai=(--model-family "OpenAI=litellm/openai")
anthropic=(--model-family "Anthropic=litellm/anthropic")

expect_failure() {
  if bash "$harness" "${common[@]}" "$@" >"$test_root/failure.log" 2>&1; then
    echo "Expected harness failure." >&2
    exit 1
  fi
  if grep -Fq -- "$LITELLM_API_KEY" "$test_root/failure.log"; then
    echo "Credential leaked into failure output." >&2
    exit 1
  fi
}

echo "Verify both families are forwarded on every warmup and measured invocation."
bash "$harness" "${common[@]}" "${state[@]}" --runs 2 --warmups 1 \
  "${openai[@]}" "${anthropic[@]}" --report "$test_root/happy.json"
jq -e '
  keys == ["passed", "samples", "schemaVersion"] and
  .schemaVersion == 3 and .passed and
  ([.samples[].phase] | sort) == ["measured","measured","measured","measured","warmup","warmup"] and
  all(.samples[];
    keys == ["category", "family", "label", "passed", "phase", "resolved"] and
    .passed and .category == "none" and .resolved.model == "qualified-reply-route" and
    (if .family == "litellm/openai" then
      .resolved.provider == "litellm" and .resolved.api == "openai-responses"
    else
      .family == "litellm/anthropic" and
      .resolved.provider == "anthropic" and .resolved.api == "anthropic-messages"
    end))
' "$test_root/happy.json" >/dev/null
for family in litellm/openai litellm/anthropic; do
  test "$(grep -Fc -- "--model-family $family" "$FAKE_PODMAN_LOG")" = 3
done
test "$(grep -Fc -- '--volume smoke-fixture:/home/xcsh:z,U' "$FAKE_PODMAN_LOG")" = 6
test "$(grep -Fc -- 'sha256:arm64child --mode json' "$FAKE_PODMAN_LOG")" = 6
if grep -Fq -- '--list-models' "$FAKE_PODMAN_LOG"; then exit 1; fi

echo "Verify required state, family syntax, rootless execution, version, and image identity."
expect_failure "${openai[@]}"
expect_failure "${state[@]}"
expect_failure --state nonexistent "${openai[@]}"
expect_failure --state ./state "${openai[@]}"
expect_failure "${state[@]}" --model "OpenAI=litellm/openai"
expect_failure "${state[@]}" --model-family "Unsupported=openai-codex/openai"
FAKE_IMAGE_ARCH=amd64 expect_failure "${state[@]}" "${openai[@]}"
FAKE_RUNTIME_ARCH=x86_64 expect_failure "${state[@]}" "${openai[@]}"
FAKE_ROOTLESS=false expect_failure "${state[@]}" "${openai[@]}"
FAKE_XCSH_VERSION=xcsh/34.0.2 expect_failure "${state[@]}" "${openai[@]}"
expect_failure "${state[@]}" "${openai[@]}" --image ghcr.io/f5-sales-demo/xcsh:latest
env -u LITELLM_API_KEY bash "$harness" "${common[@]}" "${state[@]}" "${openai[@]}" \
  >"$test_root/missing-key.log" 2>&1 && exit 1
grep -Fq 'LITELLM_API_KEY is required' "$test_root/missing-key.log"

echo "Verify failed, unavailable, malformed, and incomplete invocations."
failure_report="$test_root/failure.json"
check_category() {
  jq -e --arg category "$1" '.passed == false and any(.samples[]; .category == $category)' \
    "$failure_report" >/dev/null
}
FAKE_UNAVAILABLE_FAMILY=litellm/anthropic expect_failure "${state[@]}" \
  "${openai[@]}" "${anthropic[@]}" --report "$failure_report"
jq -e '
  [.samples[] | [.family, .category, .passed]] ==
    [["litellm/openai","none",true],["litellm/anthropic","access_or_deployment_unavailable",false]]
' "$failure_report" >/dev/null
for result in timeout nonzero malformed no_session no_reply; do
  FAKE_RESULT=$result expect_failure "${state[@]}" "${openai[@]}" --report "$failure_report"
  case "$result" in
  timeout) check_category timeout_or_process_failure ;;
  nonzero) check_category access_or_deployment_unavailable ;;
  *) check_category invalid_event_stream ;;
  esac
done
FAKE_PROVIDER=wrong expect_failure "${state[@]}" "${openai[@]}" --report "$failure_report"
check_category provider_mismatch
FAKE_API=wrong expect_failure "${state[@]}" "${openai[@]}" --report "$failure_report"
check_category api_mismatch
FAKE_STOP=length expect_failure "${state[@]}" "${openai[@]}" --report "$failure_report"
check_category incomplete_reply
FAKE_RESPONSE=NOPE expect_failure "${state[@]}" "${openai[@]}" --report "$failure_report"
check_category response_mismatch
if grep -Fq -- "$LITELLM_API_KEY" "$FAKE_PODMAN_LOG" "$test_root/"*.json; then exit 1; fi

echo "PASS: ARM64 Podman UAT harness contract tests completed."
