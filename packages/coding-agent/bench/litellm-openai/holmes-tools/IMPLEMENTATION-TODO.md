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
3. [ ] Run the source regressions and the same scenarios on the exact signed MacBook candidate with audited OpenAI and
   Anthropic routes. Run `holmes_continuity.py` against the baseline and the corrected candidate. Compare actual calls,
   provider-bound evidence, and the visible answer. Retain a sanitized receipt.
4. [ ] Extend the recipe layer with one bounded dependent read. Start with an explicit request for an origin pool's
   linked health check configuration. Follow one same-namespace reference from a verified pool receipt. Test a valid
   reference, missing or malformed fields, duplicate references, a cross-scope reference, and a context change between
   reads. Assert both GETs in order and identify configured health-check settings separately from observed health.
5. [ ] Rerun the ordinary and augmented development comparisons and the routing-policy comparison on cases that reach
   a router. Freeze their contracts before measuring. Run the sealed holdout when the development gates pass.
6. [ ] Expand activation, permissions, cancellation, and failure coverage for each supported tool. Record the live or
   disposable integration gates as they are verified. Attack-oriented cases use inert fixtures.
7. [ ] Keep [#6238](https://github.com/f5-sales-demo/xcsh/issues/6238) open through the remaining acceptance gates.
   Verify the official Homebrew release containing the change before retiring the selected candidate.
