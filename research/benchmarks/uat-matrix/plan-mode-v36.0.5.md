# Plan Mode qualification on v36.0.5 source

The campaign uses the verified [v36.0.4 release](https://github.com/f5-sales-demo/xcsh/releases/tag/v36.0.4)
at `10f207bf2fe6bd528088fb7f329cc7d0dbfa110a` for the corpus and
the [pinned Marketplace revision](https://github.com/f5-sales-demo/marketplace/commit/be24320baaa97d0243541828c5db9a27442657b5).
Ubuntu development started on `e1ce3562aa6efef289a3adfc9e66ef90f9b0813e` with Bun 1.5.0.

## Coverage

The [Console coverage ledger](corpora/plan-console-coverage.json) contains 301 distinct Console create, read, and update contracts.
It maps them to 101 resource prompts, including the workflow-only API token
entry. Fifty-five operation rows need an independent readback contract before
stateful fixture execution. It also inventories 17,263 documentation entries,
10,396 API operation and schema entries, 78 native and project slash entries,
59 built-in and hidden tools, and 25 Marketplace plugins. Two independent generations produced the same
SHA-256, `fb1cd244d148a91364440dc2340ce4acb26567f51a459081c37dfe0966b1da82`. The authored
research corpus adds 58 prompts and four reserved variants.

The Ubuntu contract test resolved all 301 operation routes. The same test
suite checks workflow dispatch rejection during planning for create, read,
and update, and checks that ordinary embedded workflow loading still works.
The documentation test covers both forms of the `xcsh://docs` root.
Stateful browser execution requires separate fixture evidence.

## Live findings

- The Ubuntu source build opened `/model`, refreshed Vertex access, and
  saved `google-vertex/gemini`. A fresh session without an override
  returned the synthetic marker through `gemini-4-neon`. An existing
  provider setting supplies the verified project for the legacy credential.
  Cloud-auth's standalone OAuth check requires the project on the credential
  row itself and returned `vertex_project_unverified`.
- The direct profile returned 44 namespaces. The active journal recorded
  operating scope on the demo tenant and the default namespace. An
  independent inventory found one exact zone match in `system`, zero
  listener collisions, and authoritative absence for the proposed hostname
  on both nameservers. The same independent checks returned the same result
  after the compound runs. No allocation was made.
- The first compound Gemini turn used `gemini-4-hydrogen` in Plan Mode.
  It made 87 tool calls, with seven error results and no picker or persisted
  proposal before the deadline. The trace showed an incorrect DNS collection
  path, quota permission errors, and repeated research. Gemini's public search
  call reported that Vertex had no active hosted search adapter. The runtime
  reference now identifies the DNS collection path, and planning guidance
  calls for the picker when a material decision blocks the next useful read.
  The next turn used the correct DNS collection path. It made 105 tool calls
  and returned five errors, including quota permission and hosted search
  errors, without presenting a review. The candidate now sends a decision
  reminder after three research rounds. The reminder leaves the underlying
  tool results and persisted journal intact. The next compound turn made
  89 calls and still reached the deadline without opening the picker. A
  DNS path error recurred. The independent zone read remained successful.
- The managed MacBook's verified Homebrew v36.0.4 passed all five development
  fixture replays, including Stay in Plan mode, both approval actions,
  cancellation, the workspace write guard, and recovery from a blank work
  response. Both approval actions also passed the live read-only
  replay on LiteLLM OpenAI and Anthropic. The first attempt at a three-row pane could not render the
  review and was retried in a 15-row pane.

- The docs-entry case successfully reached `xcsh://docs` and the health
  check workflow contract. It guessed two bundled document URLs that returned
  missing-file errors and reached the replay deadline without review. The
  resolver now points missing-file callers back to the exact search result URI.
  OpenAI subsequently persisted a proposal and cited the exact docs root,
  F5 and Terraform directories, and Console read and create workflows.
  Its journal recorded 21 calls and three read errors. The Gemini replay
  exposed clarification options for scope, resource type, and probe type.
  Fixture answers now select an explicit option pattern. Assistant checkpoint
  rows are kept in private evidence and excluded from call counts.

- The initial Console create and read prompts also reached the replay deadline.
  The create trace contained object lookups in the default namespace that
  returned 404. The planner must bind a discovered object's name to its
  returned namespace before requesting a detail read.

- The published runtime commit
  `9a338ff1510b7b308b178d23b5c6a154381ba625` passed the fresh-thread live
  read-only smoke on Ubuntu with OpenAI Codex and Abliteration. The approval
  driver waits for the persisted execution reply so an older visible marker
  cannot satisfy the check. Gemini also passed the fresh-thread fixture,
  with `gemini-4-hydrogen` planning and `gemini-4-neon` doing the approved
  file read. The broader Gemini docs replay returned 41 successful tool
  calls before its deadline without a persisted review.

- OpenAI produced a Cloudstatus planning review with the pinned plugin
  selector, official Marketplace guide, and readiness steps. The plan
  was dismissed without adding a registry entry. The interruption replay
  requested the original run record and independent attribution evidence.
  Those decisions are included in the fixture and the live recovery gate
  remains open.

## Compound replay continuation

The retained Gemini transcript kept requesting tools after the original
decision reminder. The session now narrows the next provider request to the
existing question picker after five research rounds. The model may return
a proposal or explain a specific evidence gap. A successful picker answer
or a new user turn restores the regular planning tools.

A regression failed on the original session because the sixth provider
request still offered the read tool. It passed with the request projection,
including the subsequent restoration of research and a persisted proposal.
In the first bounded live replay, Gemini tried six unavailable research
calls after the decision point. The session rejected those calls before
execution. Gemini then opened the picker with the domain, HTTPS origin,
and recorded Artex evidence decisions. The fixture now matches those choices
and keeps the exact disposable origin and recorded event as execution
prerequisites.

A second bounded run opened the picker with delivery, origin, and recorded
evidence choices. The replay driver accepts the visible free-answer row for
a known fixture response when the provider's option labels differ. Both
observed question sets match the fixture. The eligibility check still requires
the question to match an authorized fixture decision.

The Vertex adapter uses optional validated function calling at the decision
point, so the model can ask through the current picker or answer in text.
A live replay reached a persisted review without a failed read or XC API
call. It first attempted six empty picker calls. The waiting-tool schema now
requires a question and a choice. The first live replay with the schema
had zero tool errors before opening the picker, but the driver rejected its
placeholder question. The decision instruction now goes in the system
prompt and asks for a complete, specific question grounded in the evidence.

The first persisted review omitted saved Terraform plan review,
`docs/as-built.md`, and teardown. The compound case now checks the persisted
plan for these requirements. It includes a correction through Stay in Plan
mode and requires a separately persisted revision.

With the updated tool constraints, Gemini accepted specific picker answers.
The only tool error in that replay was the missing automatic Vertex web
search adapter. It reached the deadline after five more research rounds.
After a picker answer, the candidate now allows two targeted follow-up
rounds before presenting the next decision point. A new user turn starts
a fresh research sequence.

An observed Vertex reply repeated the same placeholder as the header,
question, and only option. The waiting tool returns a specific correction
before opening a picker for that shape. The two observed placeholders
have regression coverage.

## Observe and replay tool outcomes

Watch the collapsed and expanded tool cards in Herdr during the replay. Join
unexpected status text to the tool call, result flags, and underlying HTTP
statuses in the same journal. An XC API batch can return usable evidence with
individual failed paths, so review the per-path statuses even when the tool
result has no error flag. Check member totals against the per-path counts and
check whether a clipped preview has a saved response.

Keep the smallest private excerpt that reproduces each unexpected result.
Add a focused regression for the dispatch or presentation issue, apply the
fix, and repeat the same request in a fresh session. Verify the new rendered
status, the individual requests, and the original Plan Mode review outcome.
Record any failures still present in the replay. The driver captures visible
inventory statuses as they appear and reports tool warnings and failed batch
paths alongside tool errors.

## Gates tracked in issue #7475

The live research matrix, delegated and plugin completion comparison,
stateful Console replay, and reserved live variants remain gated on their
individual acceptance evidence. Browser execution requires an authenticated
dedicated Console profile. Prototype artifact verification, managed launch,
and installed release replay apply to the eventual candidate as separate
checks. The prior disposable Terraform pilot and teardown are recorded in
the issue. [Acceptance issue](https://github.com/f5-sales-demo/xcsh/issues/7475)
