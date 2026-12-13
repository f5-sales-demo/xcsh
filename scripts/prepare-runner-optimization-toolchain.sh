#!/usr/bin/env bash
set -euo pipefail

: "${BUN_VERSION:?Shared Bun selection is required}"
: "${ZIG_VERSION:?Shared Zig selection is required}"
: "${RUSTUP_TOOLCHAIN:?Shared Rust selection is required}"
: "${CARGO_NEXTEST_VERSION:?Shared nextest selection is required}"
readonly RUST_TOOLCHAIN=$RUSTUP_TOOLCHAIN
readonly LLVM_DEB_VERSION=18.1.3-1ubuntu1
readonly LLVM_DEB_SHA256=139cb82e16e75fcdd4a56562804ff9bfb482b65d0929580d621d28088075a27e
readonly UBUNTU_SNAPSHOT=20260810T000000Z

usage() {
  echo "usage: $0 <experiment> <cold|warm> <pair-id> <output-dir> <verifier> <all|native|rust|typescript> <source-sha>" >&2
  exit 2
}

download() {
  local url=$1 destination=$2
  curl --fail --location --proto '=https' --tlsv1.2 \
    --retry 3 --retry-all-errors --connect-timeout 15 --max-time 300 \
    --output "$destination" "$url"
}

write_manifest() {
  local destination=$1
  cat >"$destination" <<EOF
bun=$BUN_VERSION
zig=$ZIG_VERSION
rust=$RUST_TOOLCHAIN
rust-component=clippy
rust-component=rust-analyzer
rust-component=rustfmt
rust-target=aarch64-unknown-linux-gnu
rust-target=x86_64-pc-windows-msvc
rust-target=x86_64-unknown-linux-gnu
cargo-nextest=$CARGO_NEXTEST_VERSION
llvm-nm=present
native-libraries=present
EOF
}

verify_source_pins() {
  local source_toolchain
  source_toolchain=$(sed -nE 's/^channel[[:space:]]*=[[:space:]]*"([^"]+)".*/\1/p' rust-toolchain.toml)
  [[ "$source_toolchain" == stable || "$source_toolchain" == "$RUST_TOOLCHAIN" ]]
  test "$(bun --version)" = "$BUN_VERSION"
}

install_legacy_toolchain() {
  local verifier=$1 manifest=$2 tool_root=$3
  local download_dir="$tool_root/downloads"
  local bin_dir="$tool_root/bin"
  mkdir -p "$download_dir" "$bin_dir"
  for tool in bun zig nextest; do
    executable=$(python3 "$XCSH_TOOLCHAIN_SCRIPTS_ROOT/scripts/install_selected_toolchain.py" "$tool" --selection "$XCSH_TOOLCHAIN_SELECTION" --root "$tool_root/installations")
    command_name=$tool
    [[ "$tool" != nextest ]] || command_name=cargo-nextest
    ln -sfn "$executable" "$bin_dir/$command_name"
  done
  rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal --no-self-update \
    --component rustfmt --component clippy --component rust-analyzer \
    --target x86_64-unknown-linux-gnu \
    --target x86_64-pc-windows-msvc \
    --target aarch64-unknown-linux-gnu

  download \
    "https://snapshot.ubuntu.com/ubuntu/${UBUNTU_SNAPSHOT}/pool/universe/l/llvm-toolchain-18/llvm-18_${LLVM_DEB_VERSION}_amd64.deb" \
    "$download_dir/llvm-18.deb"
  printf '%s  %s\n' "$LLVM_DEB_SHA256" "$download_dir/llvm-18.deb" |
    sha256sum --check --strict
  dpkg-deb --extract "$download_dir/llvm-18.deb" "$tool_root/llvm"
  ln -s "$tool_root/llvm/usr/lib/llvm-18/bin/llvm-nm" "$bin_dir/llvm-nm"
  if ! command -v fd >/dev/null 2>&1 && command -v fdfind >/dev/null 2>&1; then
    ln -s "$(command -v fdfind)" "$bin_dir/fd"
  fi
  if ! command -v magick >/dev/null 2>&1 && command -v convert >/dev/null 2>&1; then
    ln -s "$(command -v convert)" "$bin_dir/magick"
  fi

  export PATH="$bin_dir:$PATH"
  export XCSH_EXPECTED_TOOL_ROOT=$tool_root
  bash "$verifier" full
  write_manifest "$manifest"

  printf '%s\n' "$bin_dir" >>"${GITHUB_PATH:?GITHUB_PATH is required}"
  printf 'XCSH_EXPECTED_TOOL_ROOT=%s\n' "$tool_root" >>"${GITHUB_ENV:?GITHUB_ENV is required}"
}

verify_baked_toolchain() {
  local verifier=$1 manifest=$2
  bash "$verifier" full
  write_manifest "$manifest"
}

if [[ ${1:-} == __run ]]; then
  [[ $# -eq 5 ]] || usage
  mode=$2
  verifier=$3
  manifest=$4
  tool_root=$5
  verify_source_pins
  case "$mode" in
  legacy) install_legacy_toolchain "$verifier" "$manifest" "$tool_root" ;;
  baked) verify_baked_toolchain "$verifier" "$manifest" ;;
  *) usage ;;
  esac
  exit 0
fi

[[ $# -eq 7 ]] || usage
experiment=$1
cache_state=$2
pair_id=$3
output_dir=$4
verifier=$5
phase_set=$6
expected_source_sha=$7
case "$experiment" in
image-control | image-candidate | d16-serial | d16-parallel | f32-parallel | d16-hardware | f32-hardware | d16-burst | f32-burst | dag-control | dag-candidate) ;;
*) usage ;;
esac
case "$cache_state" in cold | warm) ;; *) usage ;; esac
case "$phase_set" in all | native | rust | typescript) ;; *) usage ;; esac
[[ "$pair_id" =~ ^[1-5](-slot-[1-4])?$ ]] || usage
[[ "$expected_source_sha" =~ ^[0-9a-f]{40}$ ]] || usage
test -f "$verifier"

source_commit=$(git rev-parse HEAD)
if [[ "$source_commit" != "$expected_source_sha" ]]; then
  echo "checked-out source SHA $source_commit does not match expected source SHA $expected_source_sha" >&2
  exit 1
fi
mkdir -p "$output_dir/manifests" "$output_dir/profiles"
output_dir=$(cd "$output_dir" && pwd)
verifier=$(cd "$(dirname "$verifier")" && pwd)/$(basename "$verifier")
script_path=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
manifest="$output_dir/manifests/setup.sha256"
profile_phase=setup
if [[ "$experiment" == dag-candidate && "$phase_set" != native ]]; then
  profile_phase="setup-$phase_set"
fi
profile="$output_dir/profiles/${profile_phase}.json"
tool_root="${RUNNER_TEMP:?RUNNER_TEMP is required}/xcsh-legacy-toolchain"

mode=baked
if [[ "$experiment" == image-control ]]; then
  mode=legacy
fi

GITHUB_SHA="$source_commit" runner-profile \
  --name "$profile_phase" \
  --output "$profile" \
  --cache-state "$cache_state" \
  --variant "$experiment" \
  --pair-id "$pair_id" \
  -- bash "$script_path" __run "$mode" "$verifier" "$manifest" "$tool_root"

temporary="${profile}.tmp"
jq --arg digest "sha256:$(sha256sum "$manifest" | cut -d ' ' -f1)" \
  '.output_digest = $digest' "$profile" >"$temporary"
mv "$temporary" "$profile"
