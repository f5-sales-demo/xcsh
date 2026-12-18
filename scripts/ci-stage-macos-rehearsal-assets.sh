#!/usr/bin/env bash
set -euo pipefail

downloads=${1:?download directory required}
assets=${2:?staging directory required}
mkdir -- "$assets"
shopt -s nullglob dotglob
for arch in arm64 x64; do
  files=("$downloads/release-binaries-macos-$arch-signed"/*)
  if [ "${#files[@]}" -eq 0 ]; then
    echo "Missing signed $arch rehearsal artifact files" >&2
    exit 1
  fi
  for file in "${files[@]}"; do
    name=${file##*/}
    if [[ ! -f "$file" || -L "$file" || -e "$assets/$name" || -L "$assets/$name" ]]; then
      echo "Invalid or colliding signed rehearsal asset: $name" >&2
      exit 1
    fi
    mv -- "$file" "$assets/$name"
  done
done
