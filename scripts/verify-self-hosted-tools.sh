#!/usr/bin/env bash
set -euo pipefail
[[ $# -eq 1 && ("$1" == bun || "$1" == full) ]] || {
  echo "usage: $0 <bun|full>" >&2
  exit 2
}
fail() {
  printf 'xcsh runner prerequisite failed: %s\n' "$1" >&2
  exit 1
}
require_equal() {
  [[ "$3" == "$2" ]] || fail "$1 expected '$2', observed '$3'"
}
require_equal "worker UID" 1001 "$(id -u)"
: "${BUN_VERSION:?Shared Bun selection is required}"
require_equal "Bun version" "$BUN_VERSION" "$(bun --version)"
[[ "$1" == full ]] || exit 0
: "${ZIG_VERSION:?Shared Zig selection is required}"
: "${RUSTUP_TOOLCHAIN:?Shared Rust selection is required}"
require_equal "Zig version" "$ZIG_VERSION" "$(zig version)"
require_equal "Rust version" "$RUSTUP_TOOLCHAIN" "$(rustc --version | awk '{print $2}')"
installed_components=$(rustup component list --installed --toolchain "$RUSTUP_TOOLCHAIN")
for component in rustfmt clippy rust-analyzer; do
  grep -Eq "^$component(-[^ ]+)?( |$)" <<<"$installed_components" || fail "Rust component missing: $component"
done
if [[ -n "${RUST_TARGET:-}" ]]; then
  rustup target list --installed --toolchain "$RUSTUP_TOOLCHAIN" | grep -Fxq "$RUST_TARGET" ||
    fail "Rust target missing: $RUST_TARGET"
fi
: "${CARGO_NEXTEST_VERSION:?Shared nextest selection is required}"
require_equal "cargo-nextest version" "$CARGO_NEXTEST_VERSION" "$(cargo nextest --version | awk 'NR == 1 {print $2}')"
llvm-nm --version >/dev/null
command -v fd
command -v rg
command -v magick
command -v aarch64-linux-gnu-gcc
dpkg-query -W libcairo2-dev libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev >/dev/null
