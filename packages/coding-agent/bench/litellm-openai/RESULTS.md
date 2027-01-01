# LiteLLM OpenAI routing measurements

## Verified live path

The signed candidate selected the newest qualified Luna, Terra, and Sol routes in Herdr on the
managed MacBook. Two read-only configuration requests against the authorized live XC login profile
returned HTTP 200 in the selected namespace. Both visible answers matched their respective
response counts. The follow-up completed after switching from Terra to Sol. All observed model
rounds used High reasoning through OpenAI Responses.

| Tier | Exact model |
| --- | --- |
| Luna | `litellm/gpt-6-luna` |
| Terra | `litellm/gpt-6.1-terra` |
| Sol | `litellm/gpt-6.2-sol` |

## Full development comparison

The control run recorded all 480 slots across 40 frozen conversations. The fresh paired run
recorded all 240 slots at High with the same exact baseline and candidate as the pilot.
The runner resumed after a pane startup interruption and preserved all 219 recorded slots.
The resumed run added the remaining 21 slots once.

| Control arm | Answered | Visible first answer p50 / p90 | Completion p50 / p90 |
| --- | ---: | ---: | ---: |
| Automatic baseline | 86/120 | 6.41 / 15.35 s | 6.64 / 16.57 s |
| Fixed Luna | 120/120 | 5.96 / 17.01 s | 6.77 / 20.47 s |
| Fixed Terra | 120/120 | 5.86 / 14.14 s | 6.09 / 14.60 s |
| Fixed Sol | 120/120 | 4.77 / 9.34 s | 5.32 / 10.06 s |

In the paired comparison, the candidate answered 120 of 120 turns. The baseline answered
83, hit 21 provider errors and one timeout, and skipped 15 turns after those failures.
The next table uses the 83 pairs with visible answers from both arms.

| Metric | Baseline p50 / p90 | Candidate p50 / p90 | p50 reduction | Paired median delta and 95% interval |
| --- | ---: | ---: | ---: | ---: |
| First visible answer | 8.56 / 20.73 s | 6.18 / 12.86 s | 27.8% | -0.96 s [-2.33, -0.41] |
| Final answer and ready editor | 8.84 / 23.52 s | 6.57 / 14.59 s | 25.6% | -1.01 s [-1.78, -0.57] |

| Turn position | Successful pairs | First answer p50, baseline → candidate | Completion p50, baseline → candidate |
| --- | ---: | ---: | ---: |
| First turns | 40 | 9.32 → 9.13 s | 9.67 → 9.86 s |
| Follow-ups | 43 | 7.59 → 5.15 s | 8.04 → 5.43 s |

The timeout-penalized comparison also met both latency goals. Provider TTFT medians across
reported rounds were 1.55 s for baseline and 1.61 s for candidate. Median routing evaluation
was 3 ms and 1 ms respectively. Median tool time was 2 ms in both arms on the loopback fixture.
Provider round and cache totals include 194 baseline rounds and 210 candidate rounds, with
1,182,662 and 1,968,807 cache-read tokens respectively. The runner recorded separate progress
events, with viewport progress timing unavailable in this run.

## Quality gate and next development round

Complex follow-ups scored **112/200** for baseline and
**197/200** for candidate across 40 turn pairs.
The increase was **42.5 percentage points**, with a conversation-bootstrap interval of
**23.5 to 62.0 points**. An arm-blind evaluator graded the answers, and the reporter
independently checked fixture coverage. The evaluator reviewed 89 follow-ups again with their
earlier successful reads available.

One new critical tool-use miss remains. On health-07 turn 2, the candidate identified the
correct origin pool and reported insufficient information before requesting the available pool
record. The requested healthy-backend count therefore remained unanswered. Fixed Sol also
omitted that lookup in the control, so a tier change alone has weak support. The next development
round should test whether a follow-up prompt can reliably carry the verified pool reference
into the required read while preserving uncertainty when the read itself fails.

The 24 held-out conversations remain frozen for a candidate that clears the development
evidence gate. Automatic activation stays disabled.

## Paired development pilot

Three development conversations covered quick explanations, inventory, and current health.
Each arm reserved nine turn slots. The baseline completed seven, encountered one provider
error after changing models, and skipped the remaining turn in that conversation. The
candidate completed all nine. The timing comparison below uses the seven successful pairs.

| Measure | Baseline p50 | Candidate p50 | Reduction | Baseline p90 | Candidate p90 | Paired median delta | 95% paired interval |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| First visible answer | 2.29 s | 2.02 s | 12.0% | 8.86 s | 8.04 s | -0.27 s | [-0.82, -0.11] s |
| Final answer and ready editor | 2.49 s | 2.39 s | 3.8% | 8.86 s | 8.48 s | -0.39 s | [-0.39, -0.12] s |

| Turn position | Successful pairs | First answer p50, baseline → candidate | Completion p50, baseline → candidate |
| --- | ---: | ---: | ---: |
| First turn | 3 | 5.27 → 5.16 s | 5.37 → 5.16 s |
| Follow-up | 4 | 2.17 → 1.85 s | 2.48 → 2.21 s |

Baseline build `20261218T015634Z-e8985a095cc3` and candidate build `20261218T023116Z-8edc49478430`.
Pilot corpus SHA-256 `e78842e0c12bd874e28dae581258b41ad8cb6723fcd886cb74e1ff692637128a`.
The original automatic router and the candidate used the same three available model versions
at High. The pilot used a frozen synthetic fixture. It measured no complex follow-up scores.

## Responses history regression

A separate synthetic permission-and-correction case exercised the model switch. Both arms received
HTTP 403 from the initial namespace and HTTP 200 from the corrected lookup. The baseline switched
from Terra to Luna and encountered a provider error on the answer round. The candidate switched
from Terra to Sol, completed the answer round, and successfully read the corrected origin pool on
the final follow-up. Every recorded round used High.

Automatic activation remains gated by the complete paired evaluation and its evidence and latency
criteria. The [qualification issue](https://github.com/f5-sales-demo/xcsh/issues/5998) tracks that work.
