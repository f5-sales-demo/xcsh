# Plan Mode qualification on v36.0.5 source

The campaign uses the verified [v36.0.4 release](https://github.com/f5-sales-demo/xcsh/releases/tag/v36.0.4)
at `10f207bf2fe6bd528088fb7f329cc7d0dbfa110a` for the corpus and
the [pinned Marketplace revision](https://github.com/f5-sales-demo/marketplace/commit/be24320baaa97d0243541828c5db9a27442657b5).
Ubuntu development started on `e1ce3562aa6efef289a3adfc9e66ef90f9b0813e` with Bun 1.5.0.

## Coverage

The ledger contains 301 distinct Console create, read, and update contracts.
It maps them to 101 resource prompts, including the workflow-only API token
entry. Fifty-five operation rows need an independent readback contract before
stateful fixture execution. It also inventories 17,263 documentation entries,
10,396 API operation and schema entries, 78 native and project slash entries,
59 built-in and hidden tools, and 25 Marketplace plugins. Two independent generations produced the same
SHA-256, `f12b3a2d02f5240e2e70748c15ac324a6c6b4d14b1ffcb778e752e423215497d`. The authored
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
  on both nameservers. The run stopped short of allocation.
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
  tool results and persisted journal intact.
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

- The initial Console create and read prompts also reached the replay deadline.
  The create trace contained object lookups in the default namespace that
  returned 404. The planner must bind a discovered object's name to its
  returned namespace before requesting a detail read.

## Gates tracked in issue #7475

The live research matrix, delegated and plugin completion comparison,
stateful Console replay, and reserved live variants remain gated on their
individual acceptance evidence. Browser execution requires an authenticated
dedicated Console profile. Prototype artifact verification, managed launch,
and installed release replay apply to the eventual candidate as separate
checks. The prior disposable Terraform pilot and teardown are recorded in
the issue. [Acceptance issue](https://github.com/f5-sales-demo/xcsh/issues/7475)
