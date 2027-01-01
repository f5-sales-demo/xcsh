# Capability routing development prompts

`development.json` supplies direct and paraphrased requests for each routable
native tool and the routable embedded marketplace plugins. The routing tests cover
both groups and verify that negative marketplace requests retrieve no
candidates. ARTEX contributes only inert refusal prompts. The session and
marketplace tests cover registered capabilities, lifecycle state, and review
cancellation.

For live replay use an exact, clean, signed and notarized prototype with
`replay.py` on the managed MacBook. Supply the launcher path, full source SHA,
private fixture path, its recorded SHA-256 digest, and a new receipt path.
Pass `--holdout` to require 24 marketplace cases, 12 native cases and 24
controls, scored against labels written before inference. The runner exercises
each LiteLLM family and admits only read-only native tools in disposable
workspaces. Native labels can specify a known result from a fixture file or
calculation. Marketplace labels specify exact plugin ID and install scope,
supported-host recovery, an inert refusal, or the expected clarification
choices.

The receipt includes candidate identity, case and runner digests, and
per-stage result codes and canonical IDs. The runner scores the emitted
response and the observed tool lifecycle independently from the router
trace. It detects wrong install commands, wrong host guidance, unexpected
tool execution, and changes to installation registries. It retains no
answer text, tool arguments, fixture contents, or credentials. Keep the
first receipt and use a new path for every replay. Require at least 57/60
accepted decisions per family and zero scope, review, or execution errors
before promotion.

## Context regression

`context-regression.json` records expected tenant clause ordinals and an
ordered synthetic conversation. The source tests run the same conversation
through a shared SDK session and check the visible result, tool order,
effective scope, and network effects at each step. Fixture context state and
tool calls are independent of the classifier's model. These inputs remain
separate from runtime examples and the sealed holdout.


## Cloudstatus question matrix

[cloudstatus-conversations.json](cloudstatus-conversations.json) exercises active
outages and impairments, recoveries, maintenance windows, operational changes
and customer action, uptime, historical notices, and Regional Edge locations.
Cases pair topics in a shared read or request separate reads across services
and regions. They also pair a status check with documentation, a map, or a
calculation. Controls cover definitions, quoted requests, exclusions, and
unrelated provider, tenant, or application status.

Conversation transcripts cover changes of region, service, and topic. Each
follow-up uses the preceding synthetic user, tool call, and result messages.
Failed reads, compound results, and intervening unrelated turns break the
reference. Each expected Cloudstatus route records the operation, public
service or region query, and notice topics where applicable.

Run the matrix and shared classifier checks on Ubuntu from the source checkout.

~~~sh
bun test --cwd packages/coding-agent cloudstatus-routing capability-classification
~~~

The matrix replays deterministic clause analysis, candidate retrieval, evidence
validation, and argument preparation. Live provider replays separately check
the real classifier response and end-to-end tool execution.
