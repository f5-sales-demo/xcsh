#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "usage: $0 OWNER/REPO vX.Y.Z ASSETS_DIR" >&2
  exit 2
fi

repository=$1
tag=$2
assets_dir=$3
[[ "$repository" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || exit 2
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 2
test -d "$assets_dir"
upload_concurrency=${XCSH_RELEASE_UPLOAD_CONCURRENCY:-4}
if ! [[ "$upload_concurrency" =~ ^[1-4]$ ]]; then
  echo "XCSH_RELEASE_UPLOAD_CONCURRENCY must be an integer from 1 through 4" >&2
  exit 2
fi

file_size() {
  if stat -f %z "$1" >/dev/null 2>&1; then
    stat -f %z "$1"
  else
    stat -c %s "$1"
  fi
}

file_sha256() {
  shasum -a 256 "$1" | awk '{print $1}'
}

expected_assets=(
  pi_natives.darwin-arm64.node
  pi_natives.darwin-x64-baseline.node
  pi_natives.darwin-x64-modern.node
  pi_natives.linux-arm64.node
  pi_natives.linux-x64-baseline.node
  pi_natives.linux-x64-modern.node
  pi_natives.win32-x64-baseline.node
  pi_natives.win32-x64-modern.node
  xcsh-darwin-arm64
  xcsh-darwin-arm64.pkg
  xcsh-darwin-arm64.provenance.json
  xcsh-darwin-arm64.zip
  xcsh-darwin-x64
  xcsh-darwin-x64.pkg
  xcsh-darwin-x64.provenance.json
  xcsh-darwin-x64.zip
  xcsh-linux-arm64
  xcsh-linux-x64
  pi_natives.linux-arm64.node.sha256
  pi_natives.linux-x64-baseline.node.sha256
  pi_natives.linux-x64-modern.node.sha256
  xcsh-linux-arm64.sha256
  xcsh-linux-arm64.provenance.json
  xcsh-linux-arm64.provenance.json.sha256
  xcsh-linux-x64.sha256
  xcsh-linux-x64.provenance.json
  xcsh-linux-x64.provenance.json.sha256
  xcsh-windows-x64.exe
)

# System Bash can place here-strings on the system volume even with SSD scratch.
release_version=${tag#v}
release_series=${release_version%.*}
release_major=${release_series%%.*}
release_minor=${release_series#*.}
release_patch=${release_version##*.}
if ((release_major > 25 || (release_major == 25 && (release_minor > 2 || (release_minor == 2 && release_patch >= 4))))); then
  expected_assets+=(
    xcsh-darwin-arm64.dmg
    xcsh-darwin-arm64.homebrew.provenance.json
    xcsh-darwin-x64.dmg
    xcsh-darwin-x64.homebrew.provenance.json
  )
fi

work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/xcsh-release.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
printf '%s\n' "${expected_assets[@]}" | LC_ALL=C sort >"$work/expected-names"
find "$assets_dir" -maxdepth 1 -type f -exec basename {} \; | LC_ALL=C sort >"$work/local-names"
diff -u "$work/expected-names" "$work/local-names"

gh api "repos/${repository}/immutable-releases" | jq -e '.enabled == true' >/dev/null
# Draft releases are intentionally unavailable from the tag endpoint. Use a
# cache-busted listing for resume discovery, then retain the create response
# directly rather than re-listing and risking a stale CDN response.
release_list_url="repos/${repository}/releases?per_page=100&cache_bust=$(date +%s)"
releases=$(gh api "$release_list_url")
release=$(printf '%s\n' "$releases" | jq -c --arg tag "$tag" '[.[] | select(.tag_name == $tag)] | if length == 0 then null elif length == 1 then .[0] else error("duplicate release tag") end')
if [ "$release" = "null" ]; then
  release=$(gh api --method POST "repos/${repository}/releases" \
    -f tag_name="$tag" \
    -F draft=true \
    -F prerelease=false \
    -F generate_release_notes=true)
fi
printf '%s\n' "$release" | jq -e --arg tag "$tag" '.tag_name == $tag and .draft == true and .prerelease == false and .immutable == false' >/dev/null
release_id=$(printf '%s\n' "$release" | jq -r '.id')

upload_asset() {
  local name=$1
  local asset="$assets_dir/$name"
  local size
  local digest
  local existing
  local delay
  local uploaded
  local attempt
  size=$(file_size "$asset")
  digest="sha256:$(file_sha256 "$asset")"
  existing=$(printf '%s\n' "$release" | jq -c --arg name "$name" '[.assets[] | select(.name == $name)] | if length == 0 then null elif length == 1 then .[0] else error("duplicate asset name") end')
  if [ "$existing" != "null" ] && printf '%s\n' "$existing" | jq -e --argjson size "$size" --arg digest "$digest" '.state == "uploaded" and .size == $size and .digest == $digest' >/dev/null; then
    echo "Already verified: $name"
    printf 'resumed\n' >"$work/$name.result"
    return
  fi

  delay=20
  uploaded=0
  for attempt in 1 2 3 4 5; do
    if gh release upload "$tag" "$asset" --repo "$repository" --clobber; then
      uploaded=1
      break
    fi
    if [ "$attempt" -lt 5 ]; then
      echo "Upload attempt ${attempt}/5 failed for ${name}; retrying in ${delay}s"
      sleep "$delay"
      delay=$((delay * 2))
    fi
  done
  if [ "$uploaded" -ne 1 ]; then
    echo "Failed to upload $name after 5 attempts" >&2
    return 1
  fi
  printf 'uploaded\n' >"$work/$name.result"
}

echo "Release upload: assets=${#expected_assets[@]} concurrency=$upload_concurrency"
upload_started=$SECONDS
pids=()
upload_failed=0
wait_for_uploads() {
  local pid
  # Bash 3.2 treats an empty array as unset under nounset.
  if [ "${#pids[@]}" -eq 0 ]; then
    return 0
  fi
  for pid in "${pids[@]}"; do
    if ! wait "$pid"; then
      upload_failed=1
    fi
  done
  pids=()
}

for name in "${expected_assets[@]}"; do
  upload_asset "$name" &
  pids+=("$!")
  if [ "${#pids[@]}" -ge "$upload_concurrency" ]; then
    wait_for_uploads
  fi
done
wait_for_uploads
if [ "$upload_failed" -ne 0 ]; then
  echo "Release upload failed; preserving draft release $tag" >&2
  exit 1
fi

uploaded_count=$({ grep -l '^uploaded$' "$work"/*.result 2>/dev/null || true; } | wc -l | tr -d ' ')
resumed_count=$({ grep -l '^resumed$' "$work"/*.result 2>/dev/null || true; } | wc -l | tr -d ' ')
echo "Release upload complete: uploaded=$uploaded_count resumed=$resumed_count elapsed=$((SECONDS - upload_started))s"

release=$(gh api "repos/${repository}/releases/${release_id}")
printf '%s\n' "$release" | jq -r '.assets[] | [.name, (.size | tostring), (.digest // "")] | @tsv' | LC_ALL=C sort >"$work/actual-assets"
: >"$work/expected-assets"
for name in "${expected_assets[@]}"; do
  asset="$assets_dir/$name"
  size=$(file_size "$asset")
  digest="sha256:$(file_sha256 "$asset")"
  printf '%s\t%s\t%s\n' "$name" "$size" "$digest" >>"$work/expected-assets"
done
LC_ALL=C sort -o "$work/expected-assets" "$work/expected-assets"
diff -u "$work/expected-assets" "$work/actual-assets"

source_root=${XCSH_RELEASE_SOURCE_ROOT:-.}
if [ -f "$source_root/packages/coding-agent/scripts/release-corpus-snapshot.ts" ]; then
  bun "$source_root/packages/coding-agent/scripts/check-corpus-freshness.ts" "--release-tag=$tag"
elif [ "$source_root" != "." ] && [ -f "$source_root/packages/coding-agent/scripts/check-corpus-freshness.ts" ]; then
  bun "$source_root/packages/coding-agent/scripts/check-corpus-freshness.ts"
else
  bun packages/coding-agent/scripts/check-corpus-freshness.ts
fi
# Refresh the head of the published stable series before finalizing. An
# older recovery remains discoverable by tag without replacing Latest.
current_releases=$(gh api "$release_list_url")
newest_stable=$(printf '%s\n' "$current_releases" | jq -r '
  [.[] | select(.draft == false and .prerelease == false) | .tag_name]
  | map(select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+$")))
  | map({tag: ., version: (ltrimstr("v") | split(".") | map(tonumber))})
  | max_by(.version) | .tag // empty
')
latest=false
if [ -z "$newest_stable" ] || [ "$(printf '%s\n%s\n' "$tag" "$newest_stable" | LC_ALL=C sort -V | tail -n 1)" = "$tag" ]; then
  latest=true
fi
gh release edit "$tag" --repo "$repository" --draft=false --latest="$latest"
gh api "repos/${repository}/releases/${release_id}" |
  jq -e --arg tag "$tag" --argjson count "${#expected_assets[@]}" '.tag_name == $tag and .draft == false and .prerelease == false and .immutable == true and (.assets | length) == $count' \
    >/dev/null
