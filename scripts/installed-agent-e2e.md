# Installed-agent release acceptance

The release harness runs the supplied executable through a real PTY. General sessions
exercise production `xcsh_context`, `xcsh_api`, `bash`, and native `grep`. Tenant workspace
cases verify the restricted provider tool list and run `xcsh_api` against synthetic
tenant endpoints. The harness checks actual tool results, tenant requests, conversation
journals, saved connection bytes, and resource markers withheld from the prompt.

The supported hosts are Linux and macOS. The controller needs Python's standard library
and OpenSSL; it does not need Bun or external `rg`. xcsh ships its native search engine.
Operators who use the separate shell `rg` command manage that utility themselves.
Keep `installed_agent_acceptance/` beside the `installed_agent_e2e.py` entrypoint when
copying the controller. Its modules separate validation, fixture transport, profile setup,
terminal capture, credential handoff, and scenario execution without adding dependencies.

## Run the exact artifact

First verify release immutability, source ancestry, the source build run and attempt,
asset digests, checksums, and native provenance. Install that verified artifact into a
task-owned prefix. The harness records its resolved path, version, SHA-256, host,
architecture, backend, and scenario. `--artifact-origin` labels the supplied provenance;
it does not replace those independent release checks.

```bash
python3 scripts/installed_agent_e2e.py \
  --executable "$TASK_PREFIX/bin/xcsh" \
  --output "$EVIDENCE_ROOT/deterministic" \
  --backend deterministic --artifact-origin published

python3 scripts/installed_agent_e2e.py \
  --executable "$TASK_PREFIX/bin/xcsh" \
  --output "$EVIDENCE_ROOT/live" \
  --backend live --artifact-origin published \
  --credential-store "$HOME/.xcsh/agent/agent.db"
```

Outputs must be new directories. Failed runs remain preserved. Diagnose and change the
failed candidate or driver before another run. `--scenario` selects a diagnostic subset;
its receipt does not claim complete-matrix acceptance.

Use `--startup-matrix` with the deterministic backend to exercise the interactive
startup banner at 36, 76, and 120 columns. The matrix opens `/login`, reviews a
synthetic provider and model, applies a wizard profile, and relaunches the same
profile. It also checks resume, quiet startup, environment credential diagnostics,
and automatic versus explicit profile tables. Use `--startup-case` and `--columns`
to select a diagnostic subset. Startup receipts include synthetic viewports and
the exact executable fingerprint. Raw streams and fixtures remain private.

Deterministic mode uses scripted Anthropic SSE transport with synthetic credentials.
Live mode uses `openai-codex/gpt-6.1-sol` with high thinking and runs each supported case
twice consecutively in fresh profiles with new markers. The store is opened read-only;
exactly one valid enabled subscription credential is handed to the child through memory
and its environment. Disabled credentials are not enabled, and provider configuration
is not copied or changed. An existing `OPENAI_CODEX_OAUTH_TOKEN` environment handoff is
also supported, without `--credential-store`. Never put a credential in an argument,
transcript, issue, or public receipt.

## Scope and outcome checks

The matrix covers explicit and automatic context selection, guided/manual namespace
selection, cancellation, repetition, A-to-B transitions, cached shell values, runtime
controls, command overrides, environment authority, missing configuration, guarded
context requests, offline selection, HTTP/transport failures, empty lists, admitted
A work followed by B selection, plugin success/failure, and native search outcomes.
Provider failure, malformed response, and missing-tool controls are deterministic only.

Required saved-profile fields retain their existing validation contract. The missing
required-token case rejects invalid B activation and proves that A remains effective.
Optional values absent from valid B remain absent; environment-without-token coverage
checks local API rejection with no saved-context authority or credential fallback.

API requests retain unresolved `{namespace}` arguments with discovery expansion disabled.
Requests are matched to actual tool-result request IDs, URL, method, status, and retry
flags. A namespace selection preserves the scope of an admitted request and its retries.
A tenant workspace switch cancels the original turn and sends subsequent work through
the newly selected connection. The tests seed v4 connections and use /namespace to
select conversation scope. Reopening a tenant workspace restores its namespace and journal.
The controller detects shared-profile support through the installed context command.
It exercises project-linked selection on earlier v4 releases and shared-profile
selection and conversation restoration on newer builds.

## Preserve and review evidence

`receipts/` contains allowlisted outcomes and evidence digests. Raw PTY bytes, input
timing, synthetic backend requests, sessions, profiles, and failures are under `private/`.
The native search cases install a recording `rg` sentinel on PATH. Any execution fails.

Replay captured byte boundaries with the existing Unicode-11 xterm terminal and renderer:

```bash
bun packages/coding-agent/scripts/render-installed-agent-evidence.ts \
  "$EVIDENCE_ROOT/deterministic"
```

The renderer writes private PNGs and verifies actual terminal cells against the captured
selection assertions. Image inspection is recorded separately. Review all replay verdicts
before accepting the installation; source tests and local builds are separate evidence.

Homebrew CI invokes the deterministic matrix after fresh installation and again after
upgrade, under the existing standard account. Signing, native loading, uninstall, and
user-data checks remain required. CI encrypts raw captures with the public recipient
certificate and uploads only ciphertext and sanitized receipts, including failed runs.
The maintainer retains the private decryption key outside the worktree. Download and
decrypt those captures privately before replay and visual review; preserve their checksums.

Final acceptance requires a newly incremented immutable release, green merged-main CI,
every required release publication and verification job, complete Ubuntu deterministic
and live coverage, and Intel/ARM Homebrew fresh-install and upgrade coverage. Keep the
parent acceptance issue open until all of those gates pass.

## Tenant quota conversations

Use `--quota-matrix` with the deterministic backend to run the 60 quota conversations
and 125 turns with the installed CLI. The runner uses the same prompts and F5 responses
as the source tests. It submits slash reports, profile activations, and namespace
changes through the PTY. Each conversation starts in a fresh synthetic profile.
The runner checks the quota verdict, resolved arguments, request order, selected tenant,
and absence of tenant writes. Scripted replies use observed tool output, and the
five regression conversations challenge admission with incorrect fallback arguments.

```bash
python3 scripts/installed_agent_e2e.py \
  --executable /opt/homebrew/bin/xcsh \
  --output "$EVIDENCE_ROOT/quota" \
  --backend deterministic --artifact-origin published --quota-matrix
```

Keep the tenant-quota fixtures beside the repository's Python runner. Use
`--quota-case` to select a diagnostic conversation. On the managed Mac,
`--quota-model gpt-6.1-sol` or `--quota-model claude-haiku-5-5` replays the five
regressions through the configured LiteLLM provider with controlled F5 responses.
Pass `LITELLM_BASE_URL` and `LITELLM_API_KEY` through the environment. Set
`LITELLM_API_BASE_PATH` when the configured gateway uses a path other than `/v1`.
The runner reads the existing agent-qualified audit receipt for the selected
model and lets the installed CLI validate it against the current gateway.
A model run exercises the controlled-service cases. Record read-only live-tenant
checks separately. The quota runner removes temporary profiles, transcripts, and TLS
fixtures and retains sanitized case receipts.
