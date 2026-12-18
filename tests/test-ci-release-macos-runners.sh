#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
validator="$repo_root/scripts/ci-release-source-jobs.jq"
test_root=$(mktemp -d)
trap 'rm -rf "$test_root"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

jq -n '{jobs: [
  {name: "check", conclusion: "success"},
  {name: "test", conclusion: "success"},
  {name: "Test installation methods", conclusion: "success"},
  {name: "Native build (linux, x64, baseline)", conclusion: "success"},
  {name: "Native build (linux, x64, modern)", conclusion: "success"},
  {name: "Native build (ubuntu-24.04, arm64)", conclusion: "success"},
  {name: "Native build (macos-15-intel, x64)", conclusion: "success"},
  {name: "Native build (macos-15-intel, x64)", conclusion: "success"},
  {name: "Native build (macos-14, arm64)", conclusion: "success"},
  {name: "Native build (windows-latest, x64)", conclusion: "success"},
  {name: "Native build (windows-latest, x64)", conclusion: "success"}
]}' >"$test_root/legacy.json"
jq -e -f "$validator" "$test_root/legacy.json" >/dev/null || fail "archived source run was rejected"

jq '(.jobs[].name) |=
  if . == "Native build (macos-14, arm64)" then "Native build (macos-latest, arm64)"
  elif . == "Native build (macos-15-intel, x64)" then "Native build (macos-26-intel, x64)"
  else . end' "$test_root/legacy.json" >"$test_root/current.json"
jq -e -f "$validator" "$test_root/current.json" >/dev/null || fail "latest macOS source run was rejected"

jq '(.jobs[] | select(.name == "Native build (macos-latest, arm64)") | .conclusion) = "failure"' \
  "$test_root/current.json" >"$test_root/failed.json"
if jq -e -f "$validator" "$test_root/failed.json" >/dev/null; then
  fail "failed latest macOS lane was accepted"
fi
jq '.jobs += [{name: "Native build (macos-15-intel, x64)", conclusion: "success"}]' \
  "$test_root/current.json" >"$test_root/extra.json"
if jq -e -f "$validator" "$test_root/extra.json" >/dev/null; then
  fail "duplicate archived/current lane was accepted"
fi

jq '(.jobs[].name) |=
  if . == "Native build (macos-latest, arm64)" then "Native build (macos-15, arm64)"
  else . end' "$test_root/current.json" >"$test_root/pinned.json"
jq -e -f "$validator" "$test_root/pinned.json" >/dev/null || fail "pinned macOS 15 ARM64 source run was rejected"
for conclusion in failure cancelled; do
  jq --arg conclusion "$conclusion" '(.jobs[] | select(.name == "Native build (macos-15, arm64)") | .conclusion) = $conclusion' \
    "$test_root/pinned.json" >"$test_root/pinned-failed.json"
  if jq -e -f "$validator" "$test_root/pinned-failed.json" >/dev/null; then
    fail "unsuccessful pinned macOS lane was accepted"
  fi
done
jq '.jobs |= map(select(.name != "Native build (macos-15, arm64)"))' \
  "$test_root/pinned.json" >"$test_root/pinned-missing.json"
if jq -e -f "$validator" "$test_root/pinned-missing.json" >/dev/null; then
  fail "missing pinned macOS lane was accepted"
fi
jq '.jobs += [{name: "Native build (macos-latest, arm64)", conclusion: "success"}]' \
  "$test_root/pinned.json" >"$test_root/pinned-duplicate.json"
if jq -e -f "$validator" "$test_root/pinned-duplicate.json" >/dev/null; then
  fail "duplicate pinned/latest ARM64 lane was accepted"
fi

jq '(.jobs[].name) |=
  if . == "Native build (macos-15, arm64)" then "Native build (macos-26, arm64)"
  else . end' "$test_root/pinned.json" >"$test_root/macos26.json"
jq -e -f "$validator" "$test_root/macos26.json" >/dev/null || fail "macOS 26 ARM64 source run was rejected"
for conclusion in failure cancelled skipped; do
  jq --arg conclusion "$conclusion" '(.jobs[] | select(.name == "Native build (macos-26, arm64)") | .conclusion) = $conclusion' \
    "$test_root/macos26.json" >"$test_root/macos26-failed.json"
  if jq -e -f "$validator" "$test_root/macos26-failed.json" >/dev/null; then
    fail "unsuccessful macOS 26 ARM64 lane was accepted"
  fi
done
jq '.jobs |= map(select(.name != "Native build (macos-26, arm64)"))' \
  "$test_root/macos26.json" >"$test_root/macos26-missing.json"
if jq -e -f "$validator" "$test_root/macos26-missing.json" >/dev/null; then
  fail "missing macOS 26 ARM64 lane was accepted"
fi
for name in "Native build (macos-26, arm64)" "Native build (macos-15, arm64)" "Native build (foreign, arm64)"; do
  jq --arg name "$name" '.jobs += [{name: $name, conclusion: "success"}]' \
    "$test_root/macos26.json" >"$test_root/macos26-extra.json"
  if jq -e -f "$validator" "$test_root/macos26-extra.json" >/dev/null; then
    fail "duplicate or foreign native ARM64 lane was accepted"
  fi
done

jq '(.jobs[].name) |=
  if . == "Native build (macos-26, arm64)" then "Native build (xcode-27, arm64)"
  else . end' "$test_root/macos26.json" >"$test_root/xcode27.json"
jq -e -f "$validator" "$test_root/xcode27.json" >/dev/null || fail "Xcode 27 ARM64 source run was rejected"
for conclusion in failure cancelled skipped; do
  jq --arg conclusion "$conclusion" '(.jobs[] | select(.name == "Native build (xcode-27, arm64)") | .conclusion) = $conclusion' \
    "$test_root/xcode27.json" >"$test_root/xcode27-failed.json"
  if jq -e -f "$validator" "$test_root/xcode27-failed.json" >/dev/null; then
    fail "unsuccessful Xcode 27 ARM64 lane was accepted"
  fi
done

combined='Native build (xcsh-imac-x64, x64, baseline + modern)'
split='Native build (macos-26-intel, x64)'
jq --arg combined "$combined" --arg split "$split" '
  .jobs |= map(select(.name != $split)) +
    [{name: ($combined + " / Build and stage native addons"), conclusion: "success"}]
' "$test_root/xcode27.json" >"$test_root/combined.json"
jq -e -f "$validator" "$test_root/combined.json" >/dev/null || fail "combined Intel build was rejected"

mutations=(
  '.jobs |= map(select(.name | startswith($combined) | not))'
  '.jobs += [.jobs[] | select(.name | startswith($combined))]'
  '.jobs += [{name: $split, conclusion: "success"}]'
  '(.jobs[] | select(.name | startswith($combined)) | .conclusion) = "failure"'
)
for mutation in "${mutations[@]}"; do
  jq --arg combined "$combined" --arg split "$split" "$mutation" "$test_root/combined.json" >"$test_root/combined-invalid.json"
  if jq -e -f "$validator" "$test_root/combined-invalid.json" >/dev/null; then
    fail "invalid combined Intel job set was accepted: $mutation"
  fi
done

archiver="$repo_root/.github/actions/macos-cargo-dependencies/copy-dependencies.sh"
primer_home="$test_root/primer/home/.cargo"
build_home="$test_root/builder/home/custom-cargo"
staging="$test_root/staging"
mkdir -p "$primer_home"/{registry/index,registry/cache,git/db}
printf 'index' >"$primer_home/registry/index/index"
printf 'crate' >"$primer_home/registry/cache/crate"
printf 'git' >"$primer_home/git/db/dependency"
printf 'synthetic config' >"$primer_home/config.toml"
printf 'synthetic secret' >"$primer_home/credentials.toml"
bash "$archiver" "$primer_home" "$staging"
bash "$archiver" "$staging" "$build_home"
for directory in registry/index registry/cache git/db; do
  diff -r "$primer_home/$directory" "$build_home/$directory"
done
test ! -e "$staging/config.toml" || fail "archived Cargo home configuration"
test ! -e "$staging/credentials.toml" || fail "archived Cargo home credentials"

echo "release macOS runner contract passed"
