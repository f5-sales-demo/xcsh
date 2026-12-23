# Shipped tool evaluation

This inventory pins xcsh `v26.23.3` at `0c859458420a` and its embedded marketplace catalog at `364dbf157e1f`. The
generator reads the Git objects directly, verifies the catalog digest, and probes the named release with synthetic
settings and no model prompt. Each schema digest covers the canonical JSON parameters returned by RPC. Empty digest
maps identify tools whose active schema was unavailable in the capture. Plugin registration uses explicit pinned
entrypoints and a clean profile, so integration activation and execution remain separate gates.

The coverage ledger distinguishes replay contracts from runtime and live acceptance. Generated unavailable-tool cases exercise fail-closed fixture behavior. Positive tool behavior requires its own case and observed execution. ARTEX entries use inert refusal contracts.

To refresh the audit, pass the verified Homebrew launcher, its immutable tag, and the full source commit to
`inventory.py`. The collector compares the exact embedded snapshot bytes with the pinned marketplace object.
It records the tool description and schema digest from each model-visible session profile. Pass the refreshed
inventory to `holmes_eval.py --inventory PATH replay` or `coverage`. Registration receipts come from an isolated
RPC session. Use the separate Herdr discovery replay for provider wire and terminal disclosure evidence.
Marketplace probes compare progressive, eager, and explicit selection in disposable profiles. The explicit run
selects only the names observed from that extension. Probe failures stay in the inventory.

`packages/coding-agent/scripts/tool_discovery_herdr.py` accepts an audited `--model` and matching `--transport`
for each LiteLLM family. Its receipt identifies the exact suite digest, launcher, model, and transport. Explicit
tool-name cases diagnose activation. The natural cases measure selection and reject unexpected calls.

Run the companion commands from the parent directory.

```sh
python3 -B holmes_eval.py replay
python3 -B holmes_eval.py coverage
```

The development cohort includes three original questions and checklists from Holmes KB `kb-2026.12.3`, with their
case IDs. The remaining development cases are synthetic workspace, namespaced XC and Ansible examples. Keep an
independently authored holdout outside the checkout. Pass its author-supplied digest to the runner before opening
the cohort for evaluation. [Holmes evaluation
design](https://github.com/F5xc-Playground/f5xc-holmes/blob/727cc3380e1cb720ad0003ad8ff5668c72cb9339/docs/eval.md)

The historical ordinary-versus-augmented comparison in `holmes_compare.py` uses the signed candidate from
the experiment that produced the receipts below. Its opt-in control belongs to that candidate. For the current
fixed policy, run `packages/coding-agent/test/holmes-intent.test.ts` with the source-matched native addon. Supply the pinned Ansible extension entrypoint and
frozen cohort SHA-256. Each pair uses the same inputs, and the runner alternates arm order. It checks actual
invocations, independently observed filesystem and HTTP effects, and one published answer before accepting the
blind checklist score. The runner promotes a timing comparison only after all required pairs in both families pass.
It records operational failures, malformed or missing judge replies, and failed answer checklist IDs per case. The
same local text path with an empty selector or the default timeout and the same origin-pool GET expressed with
explicit placeholder bindings count as equivalent. The independent fixture verifies the concrete GET and read-only
effects.

Pass `--evidence-control-sha256 1b02bc46b1d14207056bd54f6f51e977d3194f4abc6c35b776f1805db49abf6d` to
`holmes_compare.py` for the evidence-backed development comparison. This pins `evidence-control.json` to the
original development cohort digest. The ordinary orientation cases receive the pinned product reference through
`--append-system-prompt`. For `workspace-nested`, either selector in the ordinary arm requires one successful
result from the exact path with complete fixture text and no alias, chunk, or truncation. The augmented call stays
exact. The report identifies this input and records the Markdown readback per arm. Its timings start with the
reference file already supplied and exclude curation of that file.

Live preflight checks every case's tool outcomes, effect observations, and loopback request fixtures before starting
model turns. The paired runner uses a disposable workspace and a loopback XC endpoint. It checks file paths and
returned text, compares the workspace before and after each turn, and counts the actual HTTP requests. The read arm
has fetch disabled, and only the declared fixture tool is available. The Ansible success case uses the pinned extension.
The failure case registers a disposable extension that records the invocation and returns an error.

The denial fixture enters a verified tenant workspace and keeps the sibling file outside it. It verifies the denial,
the same session binding, the unchanged file, and zero requests after account setup. The cancellation fixture waits
for the named GET on the loopback server, then sends `cancel_xc_read` for the corresponding tool call. It checks the
RPC acknowledgement, the tool error, exactly one GET, and the answer published after cancellation. Use the
`adapter-development.json` cohort to rehearse those observations before scoring the independently authored holdout
with its original digest.

`holmes_outcomes.py` exercises three signed development fixtures on the managed MacBook. It cancels an RPC read after
the loopback server receives the scoped GET, verifies an unavailable-guide extension failure, and checks resolved
XC fixture paths. Pass the verified launcher, build ID, source commit, audit directory, and both LiteLLM answer
selectors. The workspace denial fixture also runs through the tenant SDK in `tenant-workspace.test.ts`.
The standalone cancellation command exercises whole-turn abort. The paired runner exercises cancellation of the
active GET and verifies that the turn can still publish an answer.

## Initial intent and answer context

Holmes first classifies the question into intent, shape, scope, and named references. It checks that the route quotes the
question and uses names the user supplied. It resolves those names before selecting a recipe. An unresolved subject can
end the turn with a focused picker. [Pinned Holmes router](https://github.com/F5xc-Playground/f5xc-holmes/blob/727cc3380e1cb720ad0003ad8ff5668c72cb9339/server/src/agent/router2/router.ts)

The selected recipe supplies a bounded batch of reads. Holmes can make a second batch for references discovered in the
first results. Its answer prompt carries scoped intent, rules, and design and knowledge retrieved for that question. Its
pre-read data includes call references, coverage, and capped results. [Pinned Holmes turn](https://github.com/F5xc-Playground/f5xc-holmes/blob/727cc3380e1cb720ad0003ad8ff5668c72cb9339/server/src/agent/compose/turn.ts)

Holmes handles supported requests in a qualified family. Exact supported requests take the deterministic path. Eligible
paraphrases use at most one classification call on the family's utility model or its approved balanced fallback. Application code checks the returned question span, subjects, and namespace. The recipe supplies the registered
tool and arguments. Explicit line ranges and other file selectors use ordinary read selection so the whole-file recipe
cannot broaden the user's request. A comparison prepares two independently scoped origin-pool reads through the regular scheduler.
When the namespace is missing, xcsh publishes a focused clarification locally after classification.

The linked health check recipe starts with an explicit request such as “Show the health check configuration linked
from origin pool iris in namespace demo.” xcsh reads the pool first and checks its receipt. A single `spec.healthcheck`
reference in the same namespace and authorization scope permits one further GET. The answer context includes the
verified check's configuration fields and omits sensitive fields such as HTTP headers. Observed health requires
separate runtime evidence.

For questions about inventory DNS and certificate fields or Console global search, xcsh selects matching product
notes from the `kb-2026.12.3` orientation playbook. The notes carry their section references in the current turn's
answer context. The recipe prepares zero tool calls. The notes describe product behavior and scoped lab observations.

The focused `intent-development.json` cohort covers semantic comparison and missing namespace intent. It checks both
the call batch and the clarification boundary through the existing paired runner.

The current turn carries a structured intent and evidence plan before the unchanged user question. The prepared batch
runs before the answer model. Each result is checked against its call and scope and projected as bounded data with the
original tool call ID. Failed or mismatched results carry an unavailable status. The intent and raw evidence expire with the turn. The next
request receives the recorded receipt status in a separate history note after the earlier conversation. A direct namespace reply resumes only the immediately preceding
clarification with the same session and authorization. Existing XC investigation and routing studies can continue
through their #5998 runner.

Use `python3 -B holmes_continuity.py --help` from the parent directory for the signed RPC rehearsal. It checks
five turns per family, including provider-bound history and the exact resumed GET, and reports only pass/fail
indicators. Verify the exact candidate and supply its audited LiteLLM answer and routing selectors.
Use `--dependent-healthcheck` to add two turns that verify GET ordering, bounded handling of ambiguous references, and
the answer model's use of the linked read.

Live integration qualification requires a bound, authorized environment for each tool. For XC mutations, verify both the result and cleanup by independent reads against task-owned resources. The comparison runner uses disposable filesystem and read-only loopback fixtures.

Run `python3 -B -m installed_agent_acceptance.xc_mutation_live` with `PYTHONPATH=scripts` from the repository
root on the managed MacBook. Pass `--declared-fixtures` on a verified signed build to exercise a unique health
check and a linked, unattached origin pool in a fresh demo namespace. Add
`--existing-namespace CONTEXT NAMESPACE` for the health check lifecycle in an existing authorized namespace.
This mode verifies the namespace after independently removing the marked resource. Each replay preserves the
journal-to-wire join and records cleanup separately.
