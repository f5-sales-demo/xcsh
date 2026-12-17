#!/usr/bin/env bash
set -euo pipefail

arch=$1
app=$2
identity=$3
keychain=$4
payload="$app/Contents/Resources/xcsh-python"

test ! -e "$payload"
bun scripts/python-bundle.ts darwin "$arch" "$payload"
/usr/bin/find "$payload" -type d -exec /bin/chmod 755 {} +
cp packages/coding-agent/src/ipy/one-shot-worker.py "$payload/worker.py"
while IFS= read -r -d '' candidate; do
  if /usr/bin/file -b "$candidate" | /usr/bin/grep -q 'Mach-O'; then
    /usr/bin/codesign --force --sign "$identity" --keychain "$keychain" \
      --options runtime --timestamp "$candidate"
    /usr/bin/codesign --verify --strict "$candidate"
  fi
done < <(/usr/bin/find "$payload/python" -type f -print0)
