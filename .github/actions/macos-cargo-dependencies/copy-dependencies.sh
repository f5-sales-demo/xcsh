#!/usr/bin/env bash
set -euo pipefail

source_home=${1:?source Cargo home required}
destination_home=${2:?destination Cargo home required}
for directory in registry/index registry/cache git/db; do
  if [ -d "$source_home/$directory" ]; then
    mkdir -p -- "$destination_home/$directory"
    cp -pR -- "$source_home/$directory/." "$destination_home/$directory/"
  fi
done
