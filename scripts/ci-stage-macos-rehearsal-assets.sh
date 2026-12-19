#!/usr/bin/env bash
set -euo pipefail

downloads=${1:?download directory required}
assets=${2:?staging directory required}
mkdir -p -- "$assets"
shopt -s nullglob dotglob
for arch in arm64 x64; do
  files=("$downloads/release-binaries-macos-$arch-signed"/*)
  if [ "${#files[@]}" -eq 0 ]; then
    echo "Missing signed $arch artifact files" >&2
    exit 1
  fi
  for file in "${files[@]}"; do
    name=${file##*/}
    stem="xcsh-darwin-$arch"
    case "$arch:$name" in
    arm64:pi_natives.darwin-arm64.node | x64:pi_natives.darwin-x64-baseline.node | x64:pi_natives.darwin-x64-modern.node) ;;
    "$arch:$stem" | "$arch:$stem.pkg" | "$arch:$stem.dmg" | "$arch:$stem.provenance.json" | "$arch:$stem.homebrew.provenance.json") ;;
    *)
      echo "Unexpected signed $arch asset: $name" >&2; exit 1
      ;;
    esac
    if [[ ! -f "$file" || -L "$file" || -e "$assets/$name" || -L "$assets/$name" ]]; then
      echo "Invalid or colliding signed asset: $name" >&2
      exit 1
    fi
    mv -- "$file" "$assets/$name"
  done
done
