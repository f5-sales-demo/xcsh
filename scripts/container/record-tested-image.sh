#!/usr/bin/env bash
set -euo pipefail

image=$1
index_digest=$2
architecture=$3
receipt=$4
case "$architecture" in
amd64) machine=x86_64 ;;
arm64) machine=aarch64 ;;
*) exit 2 ;;
esac
test "$(uname -m)" = "$machine"
[[ "$index_digest" =~ ^sha256:[0-9a-f]{64}$ ]]
binding=$(docker buildx imagetools inspect --raw "$image@$index_digest" |
  jq -ce -f scripts/container/release-index-descriptors.jq |
  jq -ce --arg architecture "$architecture" 'select(length == 1) | .[0] | select(.architecture == $architecture)')
platform_digest=$(jq -er .digest <<<"$binding")

mapfile -t attestations < <(jq -r '.attestations[]' <<<"$binding")
for attestation in "${attestations[@]}"; do
  docker buildx imagetools inspect --raw "$image@$attestation" |
    jq -er '.layers[].annotations["in-toto.io/predicate-type"]'
done | jq -Rse '
  split("\n") |
  index("https://spdx.dev/Document") != null and any(.[]; startswith("https://slsa.dev/provenance/v"))
' >/dev/null

XCSH_TEST_IMAGE="$image@$platform_digest" \
  XCSH_TEST_PLATFORM="linux/$architecture" \
  XCSH_EXPECTED_MACHINE="$machine" \
  XCSH_EXPECTED_VERSION="xcsh/${GITHUB_REF_NAME#v}" \
  bash scripts/tdd-docker.sh

mkdir -p "$(dirname "$receipt")"
jq -n \
  --arg index_digest "$index_digest" \
  --arg source_sha "$GITHUB_SHA" \
  --arg version "$GITHUB_REF_NAME" \
  --argjson image "$binding" \
  '{schema_version: 2, index_digest: $index_digest, source_sha: $source_sha, version: $version, image: $image}' |
  tee "$receipt"
