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
startup banner at 36, 76, and 120 columns. The matrix checks first-run provider
setup and cancellation, then opens `/model` again. It loads a synthetic connection,
applies a model family, and checks the saved selection after relaunch.
It also checks resume, quiet startup, environment credential diagnostics, the
optional F5 XC shortcut, and explicit profile summaries. Use `--startup-case` and `--columns`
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

For the managed MacBook live XC gate, verify and install a signed prototype from
the exact PR revision, then run the ordered catalog from a managed Herdr pane.
The designated profile, namespace, and configured LiteLLM model are defaults.

```sh
python3 scripts/installed_agent_e2e.py --xc-api-live \
  --executable /absolute/path/to/xcsh-prototype \
  --commit "$verified_pr_head" \
  --receipt /absolute/path/to/acceptance-live.json
```

`--preflight` checks identity, namespace access, and data prerequisites without
opening a model conversation. `--case` selects a diagnostic subset. `--start`
and `--end` pin the independent queries and prompts to an explicit UTC window.
Each conversation uses a fresh private journal. The installed tool permits
namespace-scoped reads and the declared telemetry routes, and records actual
dispatches for comparison with the journal. The receipt reports individual
turn outcomes. Unavailable live cases remain blocked even when the corresponding
controlled catalog cases pass. Keep the receipt through acceptance review.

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

Each PTY launch, including relaunches, has a single 90-second startup deadline.
The runner waits for both the terminal input handler and the case's first expected
screen before sending input. In-session waits retain their existing budgets.
On a failed PTY wait, the receipt and CI log record the launch phase, last completed
checkpoint, failed checkpoint, elapsed time, timeout, and child exit code. Review the
encrypted PTY capture when a live child reaches the timeout without the expected screen.
The `plugin status` fixture still has its own 90-second timeout and keeps partial
output in the private evidence.

Final acceptance requires a newly incremented immutable release, green merged-main CI,
every required release publication and verification job, complete Ubuntu deterministic
and live coverage, and Intel/ARM Homebrew fresh-install and upgrade coverage. Keep the
parent acceptance issue open until all of those gates pass.

## Tenant quota conversations

Use `--quota-matrix` with the deterministic backend to run the 60 original quota
conversations and 125 turns together with the report card and compound capacity
regressions, for 66 conversations and 136 turns. The runner uses the same prompts
and F5 responses as the source tests. It submits `/quotas` reports, profile
activations, and namespace changes through the PTY. Each conversation starts in
a fresh synthetic profile.
The runner checks the `xcsh_quotas` tool ID, quota verdict, resolved arguments,
request order, selected tenant, and absence of tenant writes. The report-card
case checks autocomplete and reopens the captured observation with
`/quotas --last` for a JSON export. Scripted replies use observed tool output, and the
five regression conversations challenge admission with incorrect fallback arguments.
Each report card case requires one quota read and one tools-disabled provider
request with the captured evidence. It also checks that a later interpretation
uses one provider request and no tenant reads. Use `--quota-case quota-assessment-empty`
or `--quota-case quota-assessment-provider-failure` for the extra edge cases.

The deterministic matrix also covers multi-counter capacity and combinations of
capacity, configured-limit comparison, and namespace inventory. Select
`compound-capacity` or `compound-capacity-verified-inventory` with `--quota-case`
to check the shared usage read, per-counter verdicts, and inventory page boundary.


```bash
python3 scripts/installed_agent_e2e.py \
  --executable /opt/homebrew/bin/xcsh \
  --output "$EVIDENCE_ROOT/quota" \
  --backend deterministic --artifact-origin published --quota-matrix
```

Keep the tenant-quota fixtures beside the repository's Python runner. Use
`--quota-case` to select a diagnostic conversation. On the managed Mac,
`--quota-model gpt-6.2-sol`, `gpt-6.1-sol`, or `claude-haiku-5-5` replays the five
original regression conversations and the three report card cases through the configured
LiteLLM provider with controlled F5 responses.
Pass `LITELLM_BASE_URL` and `LITELLM_API_KEY` through the environment. Set
`LITELLM_API_BASE_PATH` when the configured gateway uses a path other than `/v1`.
The runner reads the existing agent-qualified audit receipt for the selected
model and lets the installed CLI validate it against the current gateway.
A model run exercises the controlled-service cases. Record read-only live-tenant
checks separately. The quota runner removes temporary profiles, transcripts, and TLS
fixtures and retains sanitized case receipts.

## Conversation acceptance

Run the conversation matrix against an exact executable on a supported host.
The cases cover discovery, XC inspection and configuration, session controls,
coding, shell, plugins, and clarification through execution. The health-check
case exercises embedded catalog and schema reads, a scoped create, returned
settings, a delete, and an independent absence check. The origin pool case
also guards against interpreting an origin's port as a quota count.

```bash
python3 scripts/installed_agent_e2e.py \
  --executable "$TASK_PREFIX/bin/xcsh" \
  --output "$EVIDENCE_ROOT/conversations" \
  --backend deterministic --artifact-origin local-build --conversation-matrix
```

Repeat `--conversation-case` to select individual cases.
`--conversation-representatives` selects one per family. Add
`--conversation-case origin-pool-update` to include the other fixed regression
in that run. A selected run reports its cases without claiming a full matrix.
The compiled Linux release job runs the complete deterministic suite before
uploading binaries. Homebrew release CI runs it in both the fresh-install and
upgrade phases through `--with-conversations`.

Scripted transport drives the installed model and tool interfaces. It reads the
tool responses to report withheld fixture values. The controller independently
checks the journal, tool arguments and outcomes, request order and credentials,
workspace changes, and mutation cards. Its separate teardown request confirms
absence once each mutable case has finished. A case that deliberately leaves
an object present must demonstrate the mismatch before fixture recovery.

Export the XC API prompt catalog with `--xc-api-prompts`. Each case gives the
expected request sequence, scope, card outcome, evidence to inspect on
expansion, and teardown assertion. To bind a prompt to a controlled run:

```sh
python3 scripts/installed_agent_e2e.py --xc-api-prompts --case trace \
  --bind ns=xc-fixture --bind request-id=observed-request-id \
  --bind start=2026-12-19T12:00:00Z --bind end=2026-12-19T12:10:00Z
```

Run the catalog cases against the installed executable with
`--xc-api-matrix`. Add `--conversation-case xc-api-resume-replacement` to select
one case, or omit the selection to run every catalog case with a fixture.
The controller checks requests, collapsed and expanded terminal evidence,
and named absence for objects written by the fixture. The recovery fixture
uses the replacement ID observed in the preceding result and checks the
new UID, HTTPS listener and ready service state before teardown.
Installed protocol cases supply the requested tool arguments when the method,
scope, or payload is part of the fixture. Pagination and audit-scroll prompts
ask for the continuation from the preceding result.


Use `--conversation-case xc-api-mutation-one-call` with `--xc-api-matrix` for
the natural-language mutation sequence. It exercises create, duplicate create
with changed settings, update, explicit inspection, delete, and repeat delete.
The verifier checks model tool calls separately from HTTP requests. Each
mutation turn requires one model-issued mutation and zero verification GETs.

The `xc-api-auto-cert-provisioning` and `xc-api-auto-cert-quota` cases cover
automatic HTTPS creation, named certificate reads, and guarded cleanup. The
fixture keeps issuance outside the create request and changes the named GET
evidence across the conversation.

On the managed MacBook, run the same acceptance against an approved primary
zone in the demo tenant with a verified signed or Homebrew executable.

```sh
python3 -m scripts.installed_agent_acceptance.xc_auto_cert_live \
  --executable "$XCSH_EXECUTABLE" --commit "$VERIFIED_SOURCE_COMMIT" \
  --model "$QUALIFIED_LITELLM_MODEL" --zone "$APPROVED_QA_ZONE" \
  --receipt "$SANITIZED_RECEIPT"
```

On the managed MacBook, run the live replay in the current Herdr session with a
verified signed candidate or official Homebrew executable:

```sh
python3 -m scripts.installed_agent_acceptance.xc_mutation_live \
  --executable "$XCSH_EXECUTABLE" --commit "$VERIFIED_SOURCE_COMMIT" \
  --model "$QUALIFIED_LITELLM_MODEL" --receipt "$SANITIZED_RECEIPT"
```

For Homebrew, pass `--release-version` with the installed version. The runner
creates a disposable namespace in `f5-sales-demo`, scopes the model session to
one named health check, verifies the result independently after every turn,
and confirms namespace and resource absence during cleanup.

The production-catalog matrix includes the SCIM read-only rejection. To
check a supported PATCH with named readback, use the fixture build. From
an Ubuntu development worktree with the compiled-build inputs prepared:

```sh
bun packages/natives/scripts/embed-native.ts
bun scripts/installed_agent_acceptance/build_patch_fixture.ts /tmp/task/xcsh-patch
bun packages/natives/scripts/embed-native.ts --reset
python3 scripts/installed_agent_e2e.py --executable /tmp/task/xcsh-patch \
  --artifact-origin local-build --backend deterministic --output /tmp/task/patch-result \
  --xc-api-matrix --conversation-case xc-api-patch-fixture
```

The fixture overlay adds only the named health-check PATCH contract at
compile time. Release builds use the shipped catalog.

For model interpretation, run the complete conversation matrix with
`--backend live --credential-store "$HOME/.xcsh/agent/agent.db"` on Ubuntu.
On the managed Mac, use Herdr with the exact verified executable and pass
`--backend litellm --conversation-model gpt-6.1-sol` or
`--conversation-model claude-haiku-5-5`. The runner reuses a matching agent audit receipt or audits the selected model
in a temporary profile. The LiteLLM route reads the same
environment variables as the quota runner. The model runs use progressive tool
discovery and connect to loopback services for all fixture traffic.

Review `receipts/conversation-summary.json` and the individual case receipts for
the executable fingerprint, model, completed turns, and teardown. A failed model
turn numbers fixture routes and correlates tool results with HTTP requests by
request ID. The receipt contains the matching request positions and statuses.
A model can make one extra existence check before a guarded operation if it reads
the exact named resource with the expected context and HTTP status. The fixture
still requires the guarded tool call, its built-in checks, and independent
teardown. A repeat delete of an absent resource must send zero DELETE requests.
One same-context namespace lookup may precede the guarded write when it belongs
to context resolution and has no corresponding explicit XC API call.
Retain deterministic terminal evidence privately for replay. Model runs dispose
of profiles and raw captures after checking for credential persistence.

Replay the representatives and fixed regressions on the verified signed
prototype and again after installing the official Homebrew release. For the
separate live XC replay, use an approved test namespace, record the returned
settings, and independently verify the named object is absent after cleanup.
Keep model, host, artifact, and installation-phase results with the case
receipts.

The v26.18.1 hosted ARM and Intel Homebrew fresh-install jobs failed the
`guided`, `guided-manual`, `cancelled`, and `no-context` cases before reaching
upgrade. Both reported the failures in the legacy matrix. Keep that baseline
when comparing the legacy and conversation receipts for later releases.
[ARM job](https://github.com/f5-sales-demo/xcsh/actions/runs/50347926182/job/155382941608)
and [Intel job](https://github.com/f5-sales-demo/xcsh/actions/runs/50347926182/job/155382941492).
