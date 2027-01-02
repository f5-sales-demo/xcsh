# Plan Mode UAT

The Plan Mode matrix uses the interactive composer and review controls. The
existing print-mode corpora still cover their own Console, API, HCL and
internationalization cases.

## Prompt library and inventory

Maintain the human wording in [plan-mode.json](corpora/plan-mode.json). The
case records fixture prerequisites, scope, clarification answers, review
actions, independent checks and cleanup. The [baseline lock](corpora/plan-mode-baseline.json)
pins the official xcsh release and the separate Marketplace revision. Keep
[reserved cases](corpora/plan-mode-holdout.json) out of development replay.
Run them once the development cases pass.

On a bootstrapped Ubuntu worktree, generate the coverage ledger into a
task-owned directory. Fetch the locked release tag and Marketplace commit
before running the command.

~~~sh
bun packages/coding-agent/scripts/plan-mode-inventory.ts \
  /path/to/marketplace-checkout /path/to/task-scratch/inventory.json
~~~

The generator opens both pinned documentation databases, checks their
decompressed digests and reads each document to record its URI and digest.
It walks API operations and schemas, Console steps and required fields, native
and project slash registrations, and Marketplace manifests and capability
files. It derives one fixture prompt per Console resource with the available
create, read and update operations in order. Each workflow has its own step
and independent readback expectation. Use the generated rows as the catalog
fixture backlog. An inventory row or assigned case records planned coverage.

After rebasing the campaign to a new release, update the lock after verifying
the tag, regenerate the inventory, and review additions and removals before
reusing earlier case results. Keep the generated ledger with the current run
only as long as it is needed.

## Replays

Run from a managed Herdr pane with the exact verified xcsh executable. The
drivers open a sibling pane, wait for the visible review, use real logical
keys to choose the action, inspect the resulting workspace or journal, and
close the pane and fixture even when a check fails.

~~~sh
python3 -B packages/coding-agent/scripts/plan_mode_herdr.py /path/to/xcsh
python3 -B packages/coding-agent/scripts/plan_mode_herdr.py /path/to/xcsh --holdout
~~~

The loopback suite covers Stay in Plan mode, revised approval in the current
or a fresh thread, cancelled review, the project-file write guard, and retry
after a blank execution response. The existing prose-to-picker test remains
available in the same worktree.

~~~sh
python3 -B packages/coding-agent/scripts/plan_question_herdr.py /path/to/xcsh
~~~

For the configured-provider replay, run both `--approval implement` and
`--approval fresh`. On the MacBook use `litellm/openai` and
`litellm/anthropic`. Use the direct Ubuntu SSH route and the exact verified
Ubuntu executable for `google-vertex/gemini`, `openai-codex/openai` and
`abliteration/abliteration`.

~~~sh
python3 -B packages/coding-agent/scripts/plan_mode_live_herdr.py \
  /opt/homebrew/bin/xcsh --family litellm/openai --approval fresh

python3 -B packages/coding-agent/scripts/plan_mode_live_herdr.py \
  /path/to/verified/ubuntu/xcsh --ssh r.mordasiewicz@f5.com \
  --family google-vertex/gemini --approval implement
~~~

The provider replay limits the model to the read tool and checks the automatic
work turn against the file and persisted journal. Retain the JSON result
with build provenance, host and viewport. Keep terminal captures and journals
private. Before repeating a failed submission, inspect the current session
and resulting state for evidence that the request already ran.

For plugin, tenant, Terraform and browser cases, read the fixture and choose
the bound profile and namespace before any execution. Compare changes
independently with the approved target. For Terraform, retain the validated
saved plan through apply, check the exact changes in its JSON, and verify
the approved teardown and resource absence. In the browser case, capture
both visible browser writes and the independent 15-to-30-second API
readback. For the load balancer run, write `docs/as-built.md` in the run
workspace with the listener and origin health, policy readback, benign
request correlation, existing evidence retrieval, fixture blocking event
and teardown results.

See [the baseline record](plan-mode-v36.0.1.md) for executed and pending work.
