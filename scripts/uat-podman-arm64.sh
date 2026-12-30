#!/bin/bash
set -euo pipefail

readonly DEFAULT_IMAGE=""
readonly PROMPT='Reply with exactly `PONG` and nothing else.'

image="$DEFAULT_IMAGE"
expected_version=""
runs=3
warmups=1
timeout_seconds=120
report_path=""
ca_cert=""
state=""
family_labels=()
families=()

usage() {
  cat <<'USAGE'
Usage: scripts/uat-podman-arm64.sh [options]

Run native ARM64 acceptance tests against the published xcsh container.

Options:
  --image REF             Immutable candidate image reference (required)
  --expected-version V    Exact candidate xcsh version (required)
  --runs N                Measured runs per family (default: 3)
  --warmups N             Warmup runs per family (default: 1)
  --timeout-seconds N     Maximum seconds for each family invocation (default: 120)
  --report FILE           Secret-free JSON report path (default: $TMPDIR)
  --ca-cert FILE         Trust an additional PEM CA for registry access in the Podman VM
  --state VOLUME          Existing dedicated Podman volume configured through /model (required)
  --model-family LABEL=FAMILY
                         Select litellm/openai or litellm/anthropic; repeatable and required
  -h, --help              Show this help

Required environment:
  LITELLM_BASE_URL
  LITELLM_API_KEY
USAGE
}

die() {
  echo "ERROR: $*" >&2
  exit 1
}

require_nonnegative_integer() {
  local value=$1
  local name=$2
  [[ "$value" =~ ^[0-9]+$ ]] || die "$name must be a non-negative integer."
}

require_positive_integer() {
  local value=$1
  local name=$2
  [[ "$value" =~ ^[1-9][0-9]*$ ]] || die "$name must be a positive integer."
}

add_family() {
  local value=$1 label family
  [[ "$value" == *=* ]] || die "--model-family must use LABEL=FAMILY."
  label=${value%%=*}
  family=${value#*=}
  [ -n "$label" ] || die "--model-family label cannot be empty."
  case "$family" in
  litellm/openai | litellm/anthropic) ;;
  *) die "--model-family requires litellm/openai or litellm/anthropic." ;;
  esac
  family_labels[${#family_labels[@]}]="$label"
  families[${#families[@]}]="$family"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
  --image)
    [ "$#" -ge 2 ] || die "--image requires a value."
    image=$2
    shift 2
    ;;
  --expected-version)
    [ "$#" -ge 2 ] || die "--expected-version requires a value."
    expected_version=$2
    shift 2
    ;;
  --runs)
    [ "$#" -ge 2 ] || die "--runs requires a value."
    runs=$2
    shift 2
    ;;
  --warmups)
    [ "$#" -ge 2 ] || die "--warmups requires a value."
    warmups=$2
    shift 2
    ;;
  --timeout-seconds)
    [ "$#" -ge 2 ] || die "--timeout-seconds requires a value."
    timeout_seconds=$2
    shift 2
    ;;
  --ca-cert)
    [ "$#" -ge 2 ] || die "--ca-cert requires a value."
    ca_cert=$2
    shift 2
    ;;
  --report)
    [ "$#" -ge 2 ] || die "--report requires a value."
    report_path=$2
    shift 2
    ;;
  --state)
    [ "$#" -ge 2 ] || die "--state requires a value."
    state=$2
    shift 2
    ;;
  --model-family)
    [ "$#" -ge 2 ] || die "--model-family requires a value."
    add_family "$2"
    shift 2
    ;;
  -h | --help)
    usage
    exit 0
    ;;
  *)
    die "Unknown argument: $1"
    ;;
  esac
done

[[ "$image" =~ @sha256:[0-9a-f]{64}$ ]] || die "--image must select an immutable sha256 digest."
[[ "$expected_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-][a-zA-Z0-9.-]+)?$ ]] || die "--expected-version must specify the candidate version."

require_positive_integer "$runs" "--runs"
require_nonnegative_integer "$warmups" "--warmups"
require_positive_integer "$timeout_seconds" "--timeout-seconds"

[ "${#families[@]}" -gt 0 ] || die "At least one --model-family LABEL=FAMILY target is required."
[[ "$state" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "--state requires an existing dedicated Podman volume name."

[ "$(uname -s)" = "Darwin" ] || die "This UAT must run on macOS."
[ "$(uname -m)" = "arm64" ] || die "This UAT must run on an ARM64 Mac."
command -v podman >/dev/null 2>&1 || die "Podman is unavailable."
command -v jq >/dev/null 2>&1 || die "jq is unavailable."
[ -n "${LITELLM_BASE_URL:-}" ] || die "LITELLM_BASE_URL is required."
[ -n "${LITELLM_API_KEY:-}" ] || die "LITELLM_API_KEY is required."

rootless=$(podman info --format '{{.Host.Security.Rootless}}' 2>/dev/null) ||
  die "Podman machine is not running. Start it with: podman machine start"
[ "$rootless" = true ] || die "Select a rootless Podman connection."
podman volume exists "$state" || die "--state volume must already exist."
if [ -n "$ca_cert" ]; then
  [ -r "$ca_cert" ] || die "CA certificate is not readable: $ca_cert"
  podman machine ssh --username root podman-machine-default \
    'install -d -m 0755 /etc/pki/ca-trust/source/anchors && cat > /etc/pki/ca-trust/source/anchors/xcsh-uat.pem && update-ca-trust' \
    <"$ca_cert" || die "Unable to install the additional CA in the Podman VM."
fi

timestamp=$(date -u +%Y%m%dT%H%M%SZ)
if [ -z "$report_path" ]; then
  report_path="${TMPDIR:-/tmp}/xcsh-podman-arm64-uat-${timestamp}.json"
fi
report_dir=$(dirname "$report_path")
[ -d "$report_dir" ] || die "Report directory does not exist: $report_dir"

run_dir=$(mktemp -d "${TMPDIR:-/tmp}/xcsh-podman-arm64-uat.XXXXXX")
samples_file="$run_dir/samples.jsonl"
: >"$samples_file"
cleanup() {
  case "$run_dir" in
  "${TMPDIR:-/tmp}"/xcsh-podman-arm64-uat.*) rm -rf -- "$run_dir" ;;
  *) echo "Refusing to remove unexpected temporary path: $run_dir" >&2 ;;
  esac
}
trap cleanup EXIT

echo "Inspecting immutable OCI index..."
manifest_json=$(podman manifest inspect "$image") || die "Unable to inspect OCI index: $image"
printf '%s' "$manifest_json" | jq -e \
  '.manifests[]? | select(.platform.os == "linux" and .platform.architecture == "arm64")' \
  >/dev/null || die "OCI index does not contain linux/arm64."

echo "Pulling native linux/arm64 image..."
podman pull --platform=linux/arm64 "$image"

image_architecture=$(podman image inspect --format '{{.Architecture}}' "$image")
[ "$image_architecture" = "arm64" ] ||
  die "Resolved image architecture is $image_architecture, expected arm64."
image_id=$(podman image inspect --format '{{.Id}}' "$image")
repo_digests=$(podman image inspect --format '{{json .RepoDigests}}' "$image")
printf '%s' "$repo_digests" | jq -e --arg digest "${image##*@}" 'type == "array" and any(.[]; endswith("@" + $digest))' >/dev/null || die "Pulled image does not match the selected digest."

base_run_options=(
  run
  --rm
  --pull=never
  --platform linux/arm64
  --read-only
  --cap-drop all
  --security-opt=no-new-privileges
  --tmpfs "/tmp:rw,exec,nosuid,nodev,size=1g,mode=1777"
  "--userns=keep-id:uid=1000,gid=1000"
  --user=1000:1000
)

runtime_machine=$(podman "${base_run_options[@]}" --entrypoint uname "$image_id" -m)
[ "$runtime_machine" = "aarch64" ] ||
  die "Container runtime reports $runtime_machine, expected aarch64."
xcsh_version=$(podman "${base_run_options[@]}" \
  --tmpfs "/home/xcsh/.xcsh:rw,exec,nosuid,nodev,size=256m,mode=1777" \
  --entrypoint xcsh "$image_id" --version)
[ "$xcsh_version" = "xcsh/$expected_version" ] ||
  die "Container reports $xcsh_version, expected xcsh/$expected_version."

failure_count=0

inspect_reply() {
  jq -c -s --arg family "$1" '
    def nonempty: type == "string" and test("\\S");
    def project($category; $route): {category: $category, resolved: $route};
    if any(.[]; type != "object") then project("invalid_event_stream"; null)
    else
      (first(.[] | select(.type == "session")) // {}) as $startup |
      (last(.[] | select(.type == "message_end" and (.message | type == "object") and
        .message.role == "assistant") | .message) // {}) as $reply |
      if ([$startup.provider, $startup.model, $reply.provider, $reply.model, $reply.api] |
          all(.[]; nonempty)) then
        ($reply | {provider, model, api}) as $route |
        if $startup.provider != $reply.provider or
          ($family == "litellm/openai" and $reply.provider != "litellm") or
          ($family == "litellm/anthropic" and
            ($reply.provider | IN("anthropic", "litellm") | not)) then
          project("provider_mismatch"; $route)
        elif ($family == "litellm/openai" and $reply.api != "openai-responses") or
          ($family == "litellm/anthropic" and $reply.api != "anthropic-messages") then
          project("api_mismatch"; $route)
        elif $reply.stopReason != "stop" then project("incomplete_reply"; $route)
        elif ($reply.content | type != "array") then project("invalid_event_stream"; $route)
        elif ([$reply.content[] | select(.type == "text") | .text] | join("")) != "PONG" then
          project("response_mismatch"; $route)
        else project("none"; $route)
        end
      else project("invalid_event_stream"; null)
      end
    end
  ' "$2"
}

run_sample() {
  local label=$1 family=$2 phase=$3 round=$4
  local stdout_file="$run_dir/stdout.jsonl"
  local evidence category invocation_status

  echo "[$phase $round] $label ($family)"
  if podman "${base_run_options[@]}" \
    --timeout "$timeout_seconds" \
    --volume "$state:/home/xcsh:z,U" \
    --env LITELLM_BASE_URL \
    --env LITELLM_API_KEY \
    "$image_id" \
    --mode json \
    --no-session \
    --no-memories \
    --no-tools \
    --no-lsp \
    --no-extensions \
    --no-skills \
    --no-rules \
    --no-title \
    --thinking high \
    --model-family "$family" \
    "$PROMPT" >"$stdout_file" 2>/dev/null; then
    evidence=$(inspect_reply "$family" "$stdout_file" 2>/dev/null) ||
      evidence='{"category":"invalid_event_stream","resolved":null}'
  else
    invocation_status=$?
    case "$invocation_status" in
    124 | 137) category="timeout_or_process_failure" ;;
    *) category="access_or_deployment_unavailable" ;;
    esac
    evidence=$(jq -nc --arg category "$category" '{category: $category, resolved: null}')
  fi

  category=$(jq -r '.category' <<<"$evidence")
  if [ "$category" = none ]; then
    echo "  PASS"
  else
    failure_count=$((failure_count + 1))
    echo "  FAIL: $category (provider stderr withheld to protect credentials)." >&2
  fi
  jq -c --arg label "$label" --arg family "$family" --arg phase "$phase" '
    . + {label: $label, family: $family, phase: $phase, passed: (.category == "none")}
  ' <<<"$evidence" >>"$samples_file"
}

if [ "$warmups" -gt 0 ]; then
  warmup_round=1
  while [ "$warmup_round" -le "$warmups" ]; do
    family_index=0
    while [ "$family_index" -lt "${#families[@]}" ]; do
      run_sample "${family_labels[$family_index]}" "${families[$family_index]}" \
        "warmup" "$warmup_round"
      family_index=$((family_index + 1))
    done
    warmup_round=$((warmup_round + 1))
  done
fi

measured_round=1
while [ "$measured_round" -le "$runs" ]; do
  family_index=0
  while [ "$family_index" -lt "${#families[@]}" ]; do
    run_sample "${family_labels[$family_index]}" "${families[$family_index]}" \
      "measured" "$measured_round"
    family_index=$((family_index + 1))
  done
  measured_round=$((measured_round + 1))
done

if [ "$failure_count" -eq 0 ]; then
  passed=true
else
  passed=false
fi

jq -s \
  --argjson passed "$passed" \
  '{
    schemaVersion: 3,
    passed: $passed,
    samples: .
  }' "$samples_file" >"$report_path"

echo "Report: $report_path"
if [ "$passed" = true ]; then
  echo "PASS: Native ARM64 Podman and LiteLLM matrix UAT completed."
else
  echo "FAIL: $failure_count matrix invocation(s) did not meet acceptance criteria." >&2
  exit 1
fi
