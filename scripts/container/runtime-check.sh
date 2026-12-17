#!/usr/bin/env bash
set -euo pipefail
[[ "$(id -u)" != 0 ]]
for command in bash curl git jq rg gh glab aws az gcloud sf terraform ssh scp bun node python3 chromium; do
  command -v "$command" >/dev/null || {
    echo "Missing executable: $command" >&2
    exit 1
  }
done
aws --version | rg '^aws-cli/2\.' >/dev/null
az extension show --name resource-graph --output none
python3 -c 'import sys; assert sys.version_info >= (3, 11)'
"/opt/xcsh/python-jupyter/python/bin/python3.14" -I -B -c 'import ipykernel, kernel_gateway'
xcsh --xcsh-python-smoke
chromium --headless --no-sandbox --disable-dev-shm-usage --dump-dom 'data:text/html,<title>CONTAINER_BROWSER_OK</title>' 2>/dev/null | rg 'CONTAINER_BROWSER_OK' >/dev/null
seed=/opt/xcsh/seed
marketplace=$(jq -er '.marketplaces | map(select(.builtIn)) | select(length == 1) | .[0].name' "$seed/marketplaces.json")
catalog="$seed/plugins/cache/marketplaces/$marketplace/marketplace.json"
registry="$HOME/.xcsh/plugins/installed_plugins.json"
xcsh plugin list --json | jq -e --slurpfile catalog "$catalog" --slurpfile registry "$registry" -f /opt/xcsh/verify-plugin-inventory.jq >/dev/null
jq -r '.plugins[][] | .installPath' "$registry" | while IFS= read -r path; do test -d "$path"; done
xcsh --version
printf '%s\n' 'PASS: container runtime, native browser, Python dependencies, and pinned marketplace plugin inventory'
