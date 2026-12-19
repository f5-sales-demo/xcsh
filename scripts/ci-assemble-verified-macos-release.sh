#!/usr/bin/env bash
set -euo pipefail

controller=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
assets=$(cd "${1:?macOS artifact directory required}" && pwd)
tag=${2:?release tag required}
source_epoch=${3:?source commit timestamp required}
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && "$source_epoch" =~ ^[0-9]+$ ]]

work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/verify-macos.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
export TZ=UTC
cd "$controller"
package() {
  bun -e 'import { createArchives } from "./scripts/ci-release-homebrew.ts";
    await createArchives({ binariesDir: process.argv[1], sourceDateEpoch: process.argv[2] });' "$assets" "$source_epoch"
}
started=$(date +%s)
package
printf 'First deterministic ZIP pass: %s s\n' "$(($(date +%s) - started))"
shasum -a 256 "$assets"/*.zip >"$work/first.sha256"
started=$(date +%s)
package
printf 'Second deterministic ZIP pass: %s s\n' "$(($(date +%s) - started))"
shasum -a 256 -c "$work/first.sha256"

for arch in arm64 x64; do
  stem="xcsh-darwin-$arch"
  provenance="$assets/$stem.provenance.json"
  jq -e --arg arch "$arch" --arg version "${tag#v}" '.arch == $arch and .version == $version' "$provenance" >/dev/null
  unzip -q "$assets/$stem.zip" -d "$work/$stem-zip"
  cmp "$provenance" "$work/$stem-zip/provenance/manifest.json"
  bun scripts/macos-release-provenance.ts verify --manifest "$provenance" --root "$work/$stem-zip" --layout homebrew

  pkgutil --check-signature "$assets/$stem.pkg" >"$work/$stem-pkg-signature"
  grep -E 'Developer ID Installer: .*\(97ZYL78T5F\)' "$work/$stem-pkg-signature"
  xcrun stapler validate "$assets/$stem.pkg"
  spctl --assess --verbose=4 --type install "$assets/$stem.pkg"
  pkgutil --expand-full "$assets/$stem.pkg" "$work/$stem-pkg"
  cmp "$provenance" "$work/$stem-pkg/Payload/Library/Application Support/xcsh/natives/${tag#v}/provenance.json"
  bun scripts/macos-release-provenance.ts verify --manifest "$provenance" --root "$work/$stem-pkg/Payload" --layout pkg

  if [ "$(bun -e 'import { usesStapledHomebrew } from "./scripts/ci-release-homebrew.ts";
    console.log(usesStapledHomebrew(process.argv[1]));' "${tag#v}")" = true ]; then
    app_provenance="$assets/$stem.homebrew.provenance.json"
    jq -e --arg arch "$arch" --arg version "${tag#v}" '.arch == $arch and .version == $version' "$app_provenance" >/dev/null
    EXPECTED_HOMEBREW_PROVENANCE="$app_provenance" \
      bash scripts/ci-verify-homebrew-dmg.sh "$assets/$stem.dmg" "$arch" "$work/$stem-dmg"
  fi
done
