#!/bin/sh
set -eu
tool=$(basename "$0")
RUSTUP_TOOLCHAIN=$(jq -er .rust /opt/toolchain-selection.json)
export RUSTUP_TOOLCHAIN
exec /root/.cargo/bin/rustup run "$RUSTUP_TOOLCHAIN" "$tool" "$@"
