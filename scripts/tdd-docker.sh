#!/bin/bash
set -euo pipefail

test_platform="${XCSH_TEST_PLATFORM:-}"
expected_machine="${XCSH_EXPECTED_MACHINE:-}"

case "$test_platform" in
"") test_arch="native" ;;
linux/amd64)
  test_arch="amd64"
  test "${expected_machine:-x86_64}" = "x86_64" || {
    echo "ERROR: linux/amd64 must use XCSH_EXPECTED_MACHINE=x86_64." >&2
    exit 1
  }
  expected_machine="x86_64"
  ;;
linux/arm64)
  test_arch="arm64"
  test "${expected_machine:-aarch64}" = "aarch64" || {
    echo "ERROR: linux/arm64 must use XCSH_EXPECTED_MACHINE=aarch64." >&2
    exit 1
  }
  expected_machine="aarch64"
  ;;
*)
  echo "ERROR: Unsupported XCSH_TEST_PLATFORM: $test_platform" >&2
  exit 1
  ;;
esac

if [[ -z "$test_platform" && -n "$expected_machine" ]]; then
  echo "ERROR: XCSH_EXPECTED_MACHINE requires XCSH_TEST_PLATFORM." >&2
  exit 1
fi

image="xcsh-runtime-tdd-test:${XCSH_CONTAINER_TEST_ID:-${GITHUB_RUN_ID:-local}}-${test_arch}"
if [[ -n "${XCSH_TEST_IMAGE:-}" ]]; then
  if [[ -z "$test_platform" || ! "$XCSH_TEST_IMAGE" =~ ^ghcr\.io/[a-z0-9./_-]+@sha256:[0-9a-f]{64}$ ]]; then
    echo "ERROR: Release smoke requires a platform and a GHCR digest reference." >&2
    exit 1
  fi
  image="$XCSH_TEST_IMAGE"
fi
runtime_options=(
  --rm
  --read-only
  --tmpfs "/tmp:rw,nosuid,nodev,size=1g,mode=1777"
  --tmpfs "/home/xcsh:rw,exec,nosuid,nodev,size=512m,mode=0700,uid=1000,gid=1000"
  --cap-drop all
  --security-opt=no-new-privileges
)
if [[ -n "$test_platform" ]]; then
  runtime_options+=(--platform "$test_platform")
fi
cleanup() {
  docker image rm --force "$image" >/dev/null 2>&1 || true
}
trap cleanup EXIT

workflow_roots=(.github/workflows)
for candidate in .github/workflows-disabled .github/disabled-workflows; do
  if [[ -d "$candidate" ]]; then
    workflow_roots+=("$candidate")
  fi
done
mapfile -d '' workflow_files < <(
  find "${workflow_roots[@]}" -type f \( -name '*.yml' -o -name '*.yaml' \) -print0
)
test "${#workflow_files[@]}" -gt 0

for workflow_file in "${workflow_files[@]}"; do
  compact=$(tr -d '[:space:]' <"$workflow_file")
  for retired_route in '[self-hosted,Linux,X64,xcsh,ubuntu-24.04]' '["self-hosted","Linux","X64","xcsh","ubuntu-24.04"]' '[self-hosted,Linux,X64,xcsh,container-build]' '["self-hosted","Linux","X64","xcsh","container-build"]'; do
    if [[ "$compact" == *"$retired_route"* ]]; then
      echo "ERROR: $workflow_file contains retired runner route $retired_route" >&2
      exit 1
    fi
  done
done
grep -Fq 'runs-on: xcsh-socketless' "${workflow_files[@]}"
grep -Fq 'runs-on: xcsh-container-build' "${workflow_files[@]}"

job_block() {
  local workflow_file=$1
  local job_id=$2
  awk -v marker="  ${job_id}:" '
    $0 == marker { capture = 1; next }
    capture && /^  [A-Za-z0-9_-]+:/ { exit }
    capture { print }
  ' "$workflow_file"
}

assert_job_route() {
  local workflow_file=$1
  local job_id=$2
  local expected_route=$3
  if ! job_block "$workflow_file" "$job_id" | grep -Fxq "    runs-on: $expected_route"; then
    echo "ERROR: $workflow_file job $job_id must use $expected_route" >&2
    exit 1
  fi
}

for workflow_file in .github/workflows/ci.yml .github/workflows/container.yml .github/workflows/self-hosted-runner-cache-smoke.yml; do
  assert_job_route "$workflow_file" trust-gate xcsh-socketless
done
for job_id in container-build podman-uat-harness container-test publish-ghcr-amd64 publish-ghcr; do
  assert_job_route .github/workflows/container.yml "$job_id" xcsh-container-build
done
assert_job_route .github/workflows/container.yml container-build-arm64 xcsh-container-build-arm64
assert_job_route .github/workflows/container.yml publish-ghcr-arm64 xcsh-container-build-arm64
assert_job_route .github/workflows/ci.yml verify-npm-debian xcsh-container-build
assert_job_route .github/workflows/self-hosted-runner-cache-smoke.yml container-build-smoke xcsh-container-build
assert_job_route .github/workflows/arc-compatibility.yml compute xcsh-compute
assert_job_route .github/workflows/arc-compatibility.yml container xcsh-container-build
assert_job_route .github/workflows/auto-merge.yml require-token xcsh-socketless
assert_job_route .github/workflows/semgrep.yml semgrep xcsh-socketless
assert_job_route .github/workflows/super-linter.yml linked-issue \
  "\${{ github.repository == 'f5-sales-demo/xcsh' && 'ubuntu-latest' || 'managed-socketless' }}"
grep -Fq "socketless_runner_label: \${{ github.repository == 'f5-sales-demo/xcsh' && 'xcsh-socketless' || 'managed-socketless' }}" .github/workflows/super-linter.yml
grep -Fq "container_build_runner_label: \${{ github.repository == 'f5-sales-demo/xcsh' && 'xcsh-container-build' || 'managed-container-build' }}" .github/workflows/super-linter.yml
assert_job_route .github/workflows/translation-audit.yml audit xcsh-socketless
assert_job_route .github/workflows/workflow-security-audit.yml audit xcsh-socketless

cache_smoke=.github/workflows/self-hosted-runner-cache-smoke.yml
grep -Fq ': "${DOCKER_HOST:?ARC DinD must provide DOCKER_HOST}"' "$cache_smoke"
grep -Fq 'docker_socket=${DOCKER_HOST#unix://}' "$cache_smoke"
grep -Fq 'test "$docker_socket" != /run/docker.sock' "$cache_smoke"
grep -Fq 'test -S "$docker_socket"' "$cache_smoke"
if grep -Fq '${DOCKER_HOST:=' "$cache_smoke"; then
  echo "ERROR: cache smoke must not synthesize a Docker endpoint" >&2
  exit 1
fi
if grep -Eq 'docker/login-action|docker/build-push-action|npm publish|gh release|git tag|push:[[:space:]]*true' .github/workflows/arc-compatibility.yml; then
  echo "ERROR: ARC compatibility workflow must not mutate a release or registry" >&2
  exit 1
fi
docker info >/dev/null 2>&1 || {
  echo "ERROR: Docker is unavailable." >&2
  exit 1
}

if [[ -n "${XCSH_TEST_IMAGE:-}" ]]; then
  echo "[1/5] Pull the exact released platform manifest for smoke testing."
  docker pull --platform "$test_platform" "$image"
else
  echo "[1/5] Build the marketplace runtime without suppressing failures."
  build_options=(
    --load
    --target runtime
    --file "${XCSH_CONTAINERFILE:-Dockerfile.debian}"
    --tag "$image"
  )
  if [[ -n "${GH_TOKEN:-}" ]]; then
    build_options+=(--secret "id=github_token,env=GH_TOKEN")
  fi
  if [[ -n "$test_platform" ]]; then
    build_options+=(--platform "$test_platform")
  fi
  if [[ -n "${XCSH_TOOLCHAIN_SELECTION:-}" ]]; then
    build_options+=(--secret "id=toolchain_selection,src=$XCSH_TOOLCHAIN_SELECTION")
  fi
  docker buildx build "${build_options[@]}" .
fi

echo "[2/5] Verify xcsh, non-root identity, and bundled commands."
if [[ -n "$expected_machine" ]]; then
  test "$(docker run "${runtime_options[@]}" --entrypoint uname "$image" -m)" = "$expected_machine"
fi
version=$(docker run "${runtime_options[@]}" "$image" --version)
if [[ -n "${XCSH_EXPECTED_VERSION:-}" ]]; then
  test "$version" = "$XCSH_EXPECTED_VERSION"
fi
docker run "${runtime_options[@]}" "$image" --help >/dev/null
docker run "${runtime_options[@]}" --network none "$image" container-test
test "$(docker run "${runtime_options[@]}" --entrypoint id "$image" -u)" = "1000"
test "$(docker run "${runtime_options[@]}" --entrypoint id "$image" -g)" = "1000"
test "$(docker run "${runtime_options[@]}" --entrypoint whoami "$image")" = "xcsh"
docker run "${runtime_options[@]}" --entrypoint bash "$image" -c \
  'set -e
   gcloud --version >/dev/null
   az version >/dev/null
   aws --version >/dev/null
   gh --version >/dev/null
   sf --version >/dev/null
   bun --version >/dev/null
   glab --version >/dev/null
   rg --version >/dev/null
   terraform version >/dev/null
   chromium --version >/dev/null
   jq --version >/dev/null'

echo "[3/5] Verify the runtime excludes build and credential material."
docker run "${runtime_options[@]}" --entrypoint bash "$image" -c \
  'test ! -e /src && test ! -e /.git && test ! -e /workspace/package.json && test ! -e /root/.bun'

echo "[4/5] Verify Compose and publishing workflow contracts."
compose_config=$(docker compose -f docker-compose.dev.yml config)
grep -Fq 'no-new-privileges:true' <<<"$compose_config"
grep -Fq 'cap_drop:' <<<"$compose_config"
grep -Fq 'read_only: true' <<<"$compose_config"
grep -A1 -F 'target: /workspace' <<<"$compose_config" | grep -Fq 'read_only: true'
if grep -Fq '/var/run/docker.sock' <<<"$compose_config"; then
  echo "ERROR: Compose exposes the Docker socket." >&2
  exit 1
fi
grep -Fq 'container-test:' .github/workflows/container.yml
grep -Fq 'name: Trust Docker-capable job' .github/workflows/container.yml
if grep -Fq 'name: Verify same-repository trust boundary' .github/workflows/container.yml; then
  echo 'container workflow still uses the noncanonical Docker trust-gate name' >&2
  exit 1
fi
grep -Fq 'runs-on: xcsh-container-build' .github/workflows/container.yml
grep -Fq 'docker/build-push-action@' .github/workflows/container.yml
if grep -Fq 'docker/setup-qemu-action@' .github/workflows/container.yml; then
  echo 'ERROR: GHCR publication must use native runners without QEMU' >&2
  exit 1
fi
grep -Fq 'platforms: linux/amd64' .github/workflows/container.yml
grep -Fq 'platforms: linux/arm64' .github/workflows/container.yml
grep -Fq 'push-by-digest=true' .github/workflows/container.yml
grep -Fq 'needs: [container-test, publish-ghcr-amd64, publish-ghcr-arm64]' .github/workflows/container.yml
grep -Fq 'digest-receipt.json' .github/workflows/container.yml
grep -Fq 'docker buildx imagetools create' .github/workflows/container.yml
grep -Fq 'docker buildx imagetools create --dry-run' .github/workflows/container.yml
grep -Fq 'record-tested-image.sh' .github/workflows/container.yml
grep -Fq 'EXPECTED_MACHINE' scripts/container/record-tested-image.sh
if grep -Fq "<<'DOCKERFILE'" .github/workflows/container.yml; then
  echo "ERROR: Published image verification uses a YAML-ambiguous heredoc." >&2
  exit 1
fi
if grep -Eq 'docker run .*--platform linux/(amd64|arm64)' .github/workflows/container.yml; then
  echo "ERROR: Published multi-platform verification bypasses the isolated BuildKit emulator." >&2
  exit 1
fi
grep -Fq 'ARG TARGETARCH' Dockerfile.alpine
grep -Fq 'bun_arch=x64-baseline' Dockerfile.alpine
grep -Fq 'export TARGET_VARIANT=baseline' Dockerfile.alpine
grep -Fq 'target-cpu=generic' Dockerfile.alpine
grep -Fq 'packages/natives/native/*.node' .dockerignore

echo "[5/5] Run credential-free UAT inside the built image."
docker run "${runtime_options[@]}" --entrypoint bash \
  --volume "$PWD/scripts:/workspace/scripts:ro" --workdir /workspace \
  "$image" ./scripts/uat-all.sh

echo "PASS: Marketplace container test suite completed."
