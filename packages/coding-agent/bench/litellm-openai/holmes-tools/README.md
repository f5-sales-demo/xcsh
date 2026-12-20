# Shipped tool evaluation

This inventory pins xcsh `v26.23.3` at `0c859458420a` and its embedded marketplace catalog at `364dbf157e1f`. The
generator reads the Git objects directly, verifies the catalog digest, and probes the named release with synthetic
settings and no model prompt. Each schema digest covers the canonical JSON parameters returned by RPC. Empty digest
maps identify tools whose active schema was unavailable in the capture. Plugin registration uses explicit pinned
entrypoints and a clean profile, so integration activation and execution remain separate gates.

The coverage ledger distinguishes replay contracts from runtime and live acceptance. Generated unavailable-tool cases exercise fail-closed fixture behavior. Positive tool behavior requires its own case and observed execution. ARTEX entries use inert refusal contracts.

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

Use the verified, installed signed candidate with `holmes_compare.py`. Select audited LiteLLM models on the managed
MacBook and pass the candidate build ID and exact source commit. Supply the pinned Ansible extension entrypoint and
frozen cohort SHA-256. Each pair uses the same inputs, and the runner alternates arm order. It checks actual
invocations, independently observed filesystem and HTTP effects, and one published answer before accepting the
blind checklist score. The runner promotes a timing comparison only after all required pairs in both families pass.

The `routing.holmesReads` setting defaults to false. The prepared read adapters accept an explicit workspace text
file, an explicit namespaced XC origin-pool read, or the pinned first-party Ansible guide. They use normal tool
admission and return normal transcript results. The session records planned, completed, failed, superseded, or
unverified evidence tied to the call ID and scope. Existing XC investigation and routing comparisons can continue
through their #5998 runner.

Live integration qualification requires a bound, authorized environment for each tool. For XC mutations, verify both the result and cleanup by independent reads against task-owned resources. The comparison runner uses disposable filesystem and read-only loopback fixtures.
