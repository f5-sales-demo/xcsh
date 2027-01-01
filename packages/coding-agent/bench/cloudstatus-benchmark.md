# Cloudstatus summary qualification

Use Bun 1.5.0 and run source replays on Ubuntu. Use the verified, signed executable on the managed
MacBook for `litellm/anthropic` and `litellm/openai`. The same benchmark request runs through both
executables. Store fixtures and raw captures in a task-owned directory with mode 0700.

## Screen and confirm

The screening runner uses eight development cases, one warm-up, and two measured repeats. It resolves
each family's current Utility, Balanced, Frontier and Plan assignments. It rotates case and configuration
order, measures every supported work effort and uses the configured effort for the Plan reference.

```sh
bun packages/coding-agent/bench/cloudstatus-benchmark.ts screen \
  --family google-vertex/gemini --out "$run/screen.ndjson"
bun packages/coding-agent/bench/cloudstatus-benchmark.ts screen-report \
  --screen "$run/screen.ndjson"
bun packages/coding-agent/bench/cloudstatus-benchmark.ts confirm \
  --screen "$run/screen.ndjson" --out "$run/development.ndjson"
```

Use `--binary /absolute/path/to/verified/xcsh-prototype` on the authorized host when executing the runner
there. The compiled entry point also accepts the same replay input JSON on stdin with
`XCSH_CLOUDSTATUS_BENCHMARK=1` and `--cloudstatus-benchmark`. Use a single family for each run.

Freeze the prompt revision and record the digest of the sealed holdout before development confirmation.
Use a separate JSON file with 24 cases conforming to `CloudstatusCase` for the holdout. Use three repeats
for each frozen candidate on each corpus. The holdout runner requires the corresponding development
capture and verifies the holdout digest before replay.

```sh
bun packages/coding-agent/bench/cloudstatus-benchmark.ts confirm \
  --screen "$run/screen.ndjson" --development "$run/development.ndjson" \
  --holdout "$run/holdout.json" --holdout-sha "$holdout_sha" \
  --out "$run/confirmation.ndjson"
```

## Review and select

Use the `blind` action with `--development`, `--holdout`, `--holdout-sha` and `--out` to generate the
review packet. It contains the requested scope, expected facts and displayed text. Review each output for
false outages and recoveries, incorrect scope or dates, omitted active outages, and unsupported actions.
Provide a JSON object mapping each packet ID to its pass or fail result through `--review`.

Run `report` with the same arguments plus `--screen` and `--review`. The report compares the two fastest
passing candidates and the development quality leader. It uses a one-sided 95% paired bootstrap bound for
recall and precision, with all repeats clustered by fixture. Qualification requires at least 95% on both
measures, zero critical errors, both lower bounds at or above −0.05 on each corpus, and a passing blind
review. Within each family, rank qualifying configurations by p95 displayed latency pooled across both corpora and then median.
Record the selector, API, effective effort and seed revision in the qualification table.

The report includes timing from fixture reads to the rendered summary, provider first text, read time,
token usage, failures, and the model and effort the provider reports when available. Keep the sanitized
report and remove the private captures after review.


## Notice relevance replay

Use the hidden benchmark entry point with stage `relevance` and one exact
configuration per family. Supply the frozen `relevanceCases` from
`cloudstatus-fixtures.ts` as the fixtures array. This makes one pass through
the cases using `cloudstatus-relevance-v5` when a notice has selectable
passages. Check required facts, exclusions, exact provider attribution, and
zero model requests for the quiet case. The original ordering benchmark remains
available with its original seed and stages.
