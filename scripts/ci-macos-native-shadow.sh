#!/usr/bin/env bash
set -euo pipefail

case "${1:?shadow operation required}" in
configure)
  workspace=$(cd "$GITHUB_WORKSPACE" && pwd -P)
  work_root=$(cd "$(dirname "$RUNNER_TEMP")" && pwd -P)
  cargo_home=${CARGO_HOME:-$HOME/.cargo}
  remapped_rust_flags="-C target-cpu=native --remap-path-prefix=$work_root=/xcsh-runner --remap-path-prefix=$workspace=/xcsh-source --remap-path-prefix=$cargo_home=/xcsh-cargo"
  remapped_c_flags="-ffile-prefix-map=$work_root=/xcsh-runner -ffile-prefix-map=$workspace=/xcsh-source -ffile-prefix-map=$cargo_home=/xcsh-cargo"
  printf '%s\n' "RUSTFLAGS=$remapped_rust_flags" "CFLAGS=$remapped_c_flags" "CXXFLAGS=$remapped_c_flags" \
    "CARGO_TARGET_DIR=$RUNNER_TEMP/xcsh-native-shadow/target" >>"$GITHUB_ENV"
  ;;
record)
  addon=packages/natives/native/pi_natives.darwin-arm64.node
  read -r digest _ < <(shasum -a 256 "$addon")
  size=$(stat -f %z "$addon")
  mkdir -p "$RUNNER_TEMP/xcsh-native-shadow"
  jq -n \
    --arg sha "$(git rev-parse HEAD)" --arg run "$GITHUB_RUN_ID" --arg attempt "$GITHUB_RUN_ATTEMPT" \
    --arg slot "$RUNNER_NAME" --arg sample "$SHADOW_SAMPLE" --arg digest "$digest" --argjson size "$size" \
    --arg bun "$(bun --version)" --arg node "$(node --version)" --arg rust "$(rustc -vV)" \
    --arg zig "$(zig version)" --arg clang "$(xcrun clang --version)" \
    --arg sdk "$(xcrun --sdk macosx --show-sdk-version)" --arg sdk_build "$(xcrun --sdk macosx --show-sdk-build-version)" \
    --arg deployment "$MACOSX_DEPLOYMENT_TARGET" --arg jobs "$CARGO_BUILD_JOBS" \
    --arg rustflags "$RUSTFLAGS" --arg cflags "$CFLAGS" --arg cxxflags "$CXXFLAGS" \
    '{source_sha: $sha, run: $run, attempt: $attempt, slot: $slot, sample: $sample,
        sha256: $digest, bytes: $size, native_verification: "passed", seatbelt: "passed",
        toolchain: {$bun, $node, $rust, $zig, $clang, $sdk, $sdk_build, $deployment, $jobs},
        flags: {$rustflags, $cflags, $cxxflags}}' >"$RUNNER_TEMP/xcsh-native-shadow/$SHADOW_SAMPLE.json"
  ;;
*)
  echo "Expected configure or record" >&2
  exit 1
  ;;
esac
