# LiteLLM OpenAI routing measurements

## Verified live path

The signed candidate selected the newest qualified Luna, Terra, and Sol routes in Herdr on the
managed MacBook. Two read-only configuration requests against the authorized live XC context
returned HTTP 200 in the selected namespace. Both visible answers matched their respective
response counts. The follow-up completed after switching from Terra to Sol. All observed model
rounds used High reasoning through OpenAI Responses.

| Tier | Exact model |
| --- | --- |
| Luna | `litellm/gpt-6-luna` |
| Terra | `litellm/gpt-6.1-terra` |
| Sol | `litellm/gpt-6.2-sol` |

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
