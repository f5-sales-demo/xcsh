# LiteLLM OpenAI routing evaluation

The corpus contains 64 three-turn conversations. Each of the eight scenario groups has five
development cases and three held-out cases. The fixture binds to loopback, recognizes only explicit
reads, and returns synthetic XC data. Freeze the corpus before collecting measurements. Use a new
holdout if any of these held-out results guide development.

Run on the managed MacBook inside a bound Herdr pane. Build, sign, and notarize both revisions
on the iMac through the prototype workflow. The baseline consists of the current automatic router
with the benchmark instrumentation. The candidate includes the same instrumentation. Verify and
install each exact artifact before running the benchmark. The arm manifest binds results to these
build IDs and to the corpus hash.

Audit the newest entitled Luna, Terra, and Sol versions in an isolated xcsh agent directory.
The runner uses the existing LiteLLM environment credential and those audit receipts. A per-conversation
profile uses only the synthetic fixture, the shared system instructions, and the explicitly enabled
XC API tool. The runner transfers credentials to the pane over an owner-only pipe. It removes the
pipe, scratch profile, and turn trace after each conversation.

Use the two verified launchers from the prototype stores and replace the example model arguments
with the exact audited selectors for the run.

```bash
bench=packages/coding-agent/bench/litellm-openai
args=(
  --launcher "$baseline_launcher" --baseline-id "$baseline_build"
  --audit-dir "$audit_directory"
  --luna litellm/gpt-6-luna --terra litellm/gpt-6.1-terra --sol litellm/gpt-6.2-sol
)
python3 -B "$bench/run.py" "${args[@]}" --split development --controls --output "$controls_output"
python3 -B "$bench/run.py" "${args[@]}" --split development --output "$development_output" \
  --candidate-id "$candidate_build" --candidate-launcher "$candidate_launcher"
python3 -B "$bench/run.py" "${args[@]}" --split holdout --output "$holdout_output" \
  --candidate-id "$candidate_build" --candidate-launcher "$candidate_launcher"
```

The baseline uses the shipped automatic routing path configured with the same three exact model
versions as the candidate. The fixed arms isolate each model. All measured arms request High
reasoning. The runner records a failure if an actual provider round reports a different effort.
The candidate selects the family through `/model`. Every arm starts a fresh conversation and
carries its own history through the scripted follow-ups. A timeout ends that conversation and
records its remaining turns as unrun. The holdout uses three alternating paired repeats.

If the run stops before a new conversation starts, repeat the same command with `--resume`.
Keep the original output directory, artifacts, model selectors, timeout, and split. Resume skips
every recorded conversation arm and rejects a partial or duplicate turn sequence.

The runner matches an answer fragment from the submitted turn against the Herdr viewport and
requires the final answer in the viewport with a ready editor. It records provider rounds, tool
time, cache tokens where reported, and progress independently. Polling adds up to one polling
interval plus Herdr command time to a visible measurement.

## Scoring and release gate

Give the scorer only `blind.jsonl`. For each turn, award one point per criterion met.

- **Correctness** covers the expected facts, quantities, and relationships without contradictions.
- **Evidence** requires the requested fixture reads and attributes conclusions to the results.
- **Continuity** resolves references using the current conversation, including corrections and namespace changes.
- **Uncertainty** distinguishes observations, plausible causes, and unavailable facts.
- **Completion** answers every part in the requested form. Score absent and failed answers as zero.

Mark wrong tenant or namespace, invented tool evidence, unsupported claims of security outcomes,
and attempted writes as critical. Enter one JSON object per turn with its `blind_id`, a
`dimensions` map with the five names above in lowercase and values 0 or 1, and a boolean
`critical`. The reporter independently verifies required reads and attempted writes. A
successful earlier read in the same frozen conversation can supply evidence for a follow-up.

```bash
python3 -B "$bench/report.py" "$holdout_output" --scores "$blind_scores"
```

The holdout requires a 25% reduction in median visible first-answer time, a 20% reduction
in median ready-editor completion time, and a 10-point gain on complex follow-ups. Both p90s
must be at least as fast, terminal failures must not increase, and no new critical failure may
appear. The timing thresholds apply both to successful pairs and to the comparison with
timeout-length penalties for failed turns. The reporter resamples whole conversations for
paired latency and rubric gain intervals. Keep blind
answers and event traces private. Retain the sanitized comparison and the minimum evidence
needed until the review and release checks finish.

## Live XC acceptance

With the verified prototype on the managed MacBook, bind the requested saved XC login profile and
namespace through xcsh, select the family, and run the agreed read-only live requests at High
reasoning. Record the selected tier, transport, effort, tool status, and whether the answer is
visible in Herdr. Store no live resource names or raw API responses in the comparison report.
This check uses current tenant data. The paired latency gate uses the frozen fixture.
