# Holmes initial-intent implementation checklist

## Verified baseline

- [x] Classify supported first questions and bind a recipe to the named targets.
- [x] Run prepared reads through normal tool admission. Project the intent and verified results into the answer request.
- [x] Publish the missing-namespace clarification locally after classification.
- [x] Reproduce the current gaps on both LiteLLM transports. The next turn rewrites an earlier verified read as
  unavailable, and a namespace reply uses ordinary tool selection. [Draft PR #6241](https://github.com/f5-sales-demo/xcsh/pull/6241)

## Implementation order

1. [x] Preserve historical receipt meaning. Verify that the same tool call ID stays successful after its intent expires.
   The next provider request must exclude the earlier raw result. A genuine failure or mismatch must stay unavailable.
   Source tests cover saved-session restoration and results without a verification record.
2. [x] Resume a pending namespace clarification. Verify that `Use namespace demo.` admits only the saved targets and
   makes the exact planned GET calls without another classifier request. Verify that a new question, abort, or change of
   tenant, profile, or authorization invalidates the pending clarification. Source tests cover the exact resumed GET,
   an intervening question, abort, and profile and credential changes.
3. [x] Run the source regressions and the same scenarios on the exact signed MacBook candidate with audited OpenAI and
   Anthropic routes. Build `20261220T232631Z-ed14fb7ec048` from `1da09d8fea` passed all six continuity checks in both
   families. The sanitized receipt retains the earlier failures and the corrected call, provider context, and answer
   checks.
4. [x] Extend the recipe layer with one bounded dependent read. Source tests at `5781d4494d` cover ordered GETs for a
   single same-namespace reference and stopping after a missing, malformed, duplicate, cross-scope, or superseded
   reference. Signed build `20261220T233646Z-f544d9cb6423` passed the linked and ambiguous cases and all six continuity
   checks in both LiteLLM families with `holmes_continuity.py --dependent-healthcheck`.
5. [ ] Compare ordinary and augmented runs on the frozen `development.json` cohort. On the two frozen
   `intent-development.json` cases, compare the configured utility router with the active answer model used as the
   router. Hold the answer models and blind judge fixed, record the actual classifier identity, and require the
   expected calls, effects, and answer checks in both families before ranking timing or opening the sealed holdout.
   - [x] Reproduce the argument mismatches and trace their tool behavior. Match the concrete origin-pool URI after
     safe placeholder substitution and the local text read after applying empty selector and default timeout.
     Retain independent HTTP and filesystem checks and report per-case failures.
   - [x] Verify the inventory DNS, certificate state, and Console search notes on signed build
     `20261221T002326Z-01abeacca86a` from `4480d2213f`. Both families received just the relevant note on each request.
     The next unrelated request and the disabled control omitted the notes. The eight continuity checks also passed
     in each family.
   - [x] Rerun the same 32 frozen turns. OpenAI passed 7/8 augmented and 4/8 ordinary. Anthropic passed 8/8 augmented
     and 5/8 ordinary. The receipt records each failed checklist point or call separately.
   - [x] Make the Console search answer carry the API behavior from its selected note. On signed build
     `20261221T010352Z-3cbc4ea6c144` from `3351479ca1`, all three augmented repeats per family passed. All six ordinary
     repeats missed the API behavior criterion. Both families also passed the eight continuity checks.
   - [x] Rerun the 32 frozen turns after the Console guidance correction. OpenAI passed 8/8 augmented and 4/8 ordinary.
     Anthropic passed 8/8 augmented and 5/8 ordinary. The ordinary misses covered the three orientation answers in
     both families and the OpenAI Markdown read call.
   - [x] Diagnose ordinary orientation. The frozen control exposes zero tools. API catalog preflight selected zero
     of the three questions even with `read` enabled. With product references supplied through
     `--append-system-prompt`, the same signed candidate and questions passed all six ordinary diagnostic turns with
     zero tool calls and zero Holmes intent events.
   - [ ] Specify and freeze a separate evidence-backed ordinary control, and resolve the Markdown call contract.
     Keep the original paired results and require a passing paired qualification before timing or opening the holdout.
6. [ ] Expand activation, permissions, cancellation, and failure coverage for each supported tool. Record the live or
   disposable integration gates as they are verified. Attack-oriented cases use inert fixtures.
7. [ ] Keep [#6238](https://github.com/f5-sales-demo/xcsh/issues/6238) open through the remaining acceptance gates.
   Verify the official Homebrew release containing the change before retiring the selected candidate.
