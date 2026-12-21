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
   - [x] Freeze the separate evidence-backed ordinary control. The initial reference passed 15/16 focused turns.
     Its OpenAI Console answer omitted the API behavior. The revised reference explicitly asks for that behavior
     on the Console topic and keeps the same questions, tools, effects, and answer checks.
   - [x] Verify the Markdown call contract on signed build `20261221T010352Z-3cbc4ea6c144`. The default profile
     returned the same complete bytes from the exact fixture for omitted `sel` and `sel: raw`. The chunk profile
     with omitted `sel` returned different bytes. The revised control checks the actual result before accepting
     the ordinary `raw` selector. All four focused Markdown readbacks passed.
   - [x] Run the focused Console repeats and the two-repeat development comparison. The second reference passed
     12/12 Console turns and 63/64 development turns. An ordinary OpenAI answer omitted the certificate lab example.
     The final reference specifies coverage for all three orientation topics. It passed 12/12 focused certificate
     turns and all 64 development turns, including eight verified Markdown readbacks.
   - [x] Verify both router policies on the same signed candidate. All eight intent turns passed the exact call,
     effect, answer, and classifier identity checks.
   - [x] Score the independently authored holdout with its original digest on signed build
     `20261221T030457Z-1dd92d92e9d2`. Live preflight accepted all ten cases and the scorer observed 80 turns.
     OpenAI passed 15/20 in each arm. Anthropic passed 12/20 augmented and 11/20 ordinary. The run recorded zero
     prohibited effects and withheld timing. Sixteen local-read turns failed the evaluator's trailing-newline
     handling. The original receipt preserves the first score. Ten turns independently missed answer checks.
   - [x] Improve answer grounding for configured versus observed listener state, unknown fields after failed or
     cancelled reads, and the purpose of each returned Ansible link. Verify the changes on development prompts
     and an independently frozen cohort before promoting timing or releasing the feature.
     - [x] Freeze four new development cases and independently freeze eight fresh holdout cases. The old signed
       candidate passed 14/16 development turns. Three diagnostic GETs verified the same concrete path with
       cache bypass. The evaluator accepts that form only after observing the required GET and permitted effects.
     - [x] Reproduce five source failures for configuration evidence, cancelled requests, and verification of
       both Ansible links. Project configuration and unavailable-result guidance through the existing tool
       channel. Verify and label both Ansible URLs before presenting prepared evidence.
     - [x] Verify both fixes on signed build `20261221T084049Z-e14c89a0cc06`. The initial signed development
       run passed 31/32. The missed terminal case passed three exact diagnostic runs and the complete rerun
       passed all 32 turns.
     - [x] Score the fresh independent holdout with its original digest. OpenAI passed all 32 turns. Anthropic
       passed 26/32. Four Anthropic answers missed the Ansible repository role and two turns lacked a terminal
       answer. Calls and effects otherwise passed. Preserve the first score and track terminal diagnostics
       separately in later runs.
     - [x] Reproduce and fix the planner's rejection of the F5 XC product name in classified Ansible guide
       requests. The prepared read still requires the verified first-party extension.
     - [x] Project the two verified guide links with their labels on the ordinary and prepared paths. Check the
       extension pin and exact public URLs before projection. Keep failed and historical tool results in their
       original form.
     - [x] Reconcile the tenant-denial test with the protected-state rule on main. The fixture now points at
       disposable protected state and checks that the denial reaches the provider without the protected text.
     - [x] Verify the revised signed build `20261221T094618Z-9b5a3395a96f`. All 16 development turns and 16
       continuity checks passed. Three guide turns had verified prepared reads across both families. One
       classifier abort reached an ordinary fallback that passed the same checks.
     - [x] Score the revised six-case holdout. All 48 turns passed calls, effects, and publication. The 46
       valid answer grades passed. Two structurally invalid judge responses prevented qualification.
     - [x] Retry an invalid judge response once using the exact original packet. Preserve valid grades, including
       failures, and record invalid attempts without publishing answer text.
     - [x] Rerun the unchanged revised holdout on the same signed build with the ordered verdict contract.
       All 48 turns passed with 12/12 in each arm and family. Every judge response was valid on the first
       attempt. The prior 46/48 result stays in the qualification receipt.
6. [ ] Expand activation, permissions, cancellation, and failure coverage for each supported tool. Record the live or
   disposable integration gates as they are verified. Attack-oriented cases use inert fixtures.
   - [x] Observe the workspace denial through a synthetic tenant SDK session. The guard rejected one read, the
     denial reached the reply context, the protected fixture was absent from that context, and the tenant binding
     and file contents stayed intact.
   - [x] Cancel a real loopback GET after dispatch. The native tool test returned the cancellation error and the
     signed RPC run observed one scoped GET and zero retries in both arms and both families. RPC abort ends the
     turn after the tool error, with no final assistant answer.
   - [x] Exercise an unavailable-guide extension fixture on the signed candidate. Both families observed one failed
     invocation, one failure answer, and zero prepared receipts. The fixture returns an error deterministically.
   - [x] Resolve explicit XC fixture placeholders and verify the concrete loopback path. Both signed scoped-read
     trials received one verified result from the bound namespace. Invalid or incomplete bindings fail preflight.
   - [x] Connect denial and request-scoped cancellation to the signed CLI. Eight development turns on build
     `20261221T023521Z-c1dd2db47d52` passed both arm and family checks. Cancellation published one answer after the
     single observed GET. Denial published one answer with no fixture traffic after tenant setup.
   - [x] Bind the authored effect clauses to observed tool results, request counts, and filesystem checks. Validate
     the revised preflight against the original holdout digest. The first 32 expanded turns exposed evaluator
     assumptions about line-range footers, the raw selector, and GET cache bypass. Each needs independent readback.
   - [x] Reproduce and fix two scope regressions. The whole-file recipe prepared a read for an explicit line range.
     A single WAF collection GET also triggered namespace-wide discovery. Source tests passed on Bun 1.5.0 after
     explicit file selectors were left to the ordinary tool and discovery expansion required `expandDiscovery: true`.
   - [x] Verify the two scope fixes on exact signed build `20261221T030457Z-1dd92d92e9d2` in both arms and
     families. The expanded development run passed 39/40 turns. The ordinary OpenAI missing-file turn failed the
     call and effect criteria. A separate trace confirmed that `timeout: 0` on the exact local path returned the
     actual missing-file error. The evaluator accepts this option only when the requested path is absent and its
     error is observed.
   - [x] Recheck the missing-file case on the signed candidate in both arms and families. All eight turns passed.
     The receipt preserves the original 39/40 development result.
   - [x] Correct the readback evaluator after the holdout showed that it discarded the final LF from text and
     undercounted the last line. The regression test checks exact text, rejects a dropped LF, and verifies the
     CLI's range footer against the actual line count. A signed diagnostic passed all eight call, effect, readback,
     and publication checks on the two affected cases. The original holdout score remains the qualification result.
7. [ ] Keep [#6238](https://github.com/f5-sales-demo/xcsh/issues/6238) open through the remaining acceptance gates.
   Verify the official Homebrew release containing the change before retiring the selected candidate.
