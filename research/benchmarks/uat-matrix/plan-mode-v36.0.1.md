# Plan Mode UAT baseline for xcsh v36.0.1

The release baseline is v36.0.1 at
`099e02cfc91ce431cf846691d9eac08af68622ce`. Ubuntu source checks used
`1b347c0dc026fd3b98222e3a8ac5cb1c28b38a34` with Bun 1.5.0 and the
campaign scripts in the task worktree. [xcsh release](https://github.com/f5-sales-demo/xcsh/releases/tag/v36.0.1)

## Source inventory

Two consecutive generations produced identical JSON from the pinned
sources. All URI references to embedded xcsh pages, API categories and
Console workflows in the maintained cases resolved to an inventory row.

| Surface | Inventory |
| --- | --- |
| xcsh, F5 and Terraform documents | 80 built-in pages, 779 F5 pages and 16,403 Terraform pages |
| API catalog and API specs | 1,827 operations and 8,569 schemas |
| Console | 100 resource definitions and 412 workflows, including 301 create/read/update workflows assigned to 101 fixture prompts |
| Slash registrations | 78 native, bundled and project entries |
| Marketplace | 25 plugins and 168 indexed capability and setup files |
| Maintained cases | 14 development and domain prompts and two reserved prompts |

The Console fixture prompt count includes a workflow group without a separate
resource definition. The ledger is reproducible from the
[baseline lock](corpora/plan-mode-baseline.json) and the
[inventory generator](../../../packages/coding-agent/scripts/plan-mode-inventory.ts).
It records dispositions for static coverage. TUI completion behavior and
browser execution need their own evidence.

## Herdr and runtime results

The official MacBook Homebrew executable matched the post-signing release
manifest at SHA-256
`a8cf2e864c4aab0608befdf65d70570b2e75a148aab5c96b3719211e50b6af5a`.
Strict code signature verification, Gatekeeper and staple validation passed.
The absolute launcher ran and reported xcsh 36.0.1. The Ubuntu portable
executable matched the immutable release and provenance at SHA-256
`35270d49f1cf1fe157e254390c5851dd3cbaee9cea2c4cffcae3c6b78302404b`.
Its provenance identified the same source commit and the executable reported
xcsh 36.0.1.

Five development fixture runs and two reserved runs passed on each of the
MacBook Homebrew release, the Ubuntu portable release, and Ubuntu source. The
visible fixture panes were 148 × 15 on the MacBook and 122 × 15 on Ubuntu.
The fixtures confirmed that the revised plan reached the first work request
without another user submission. The exact output file, current or child
journal identity, rejected premature write, cancellation, and explicit retry
after a blank provider reply each had an independent check. The targeted
Ubuntu source regression suite had 66 passes.

Both approval actions passed the live `local-discovery` case through the
installed binaries. The automatic work turn read the fixture, reported its
status and record ID, and left the contents unchanged.

| Host | Family | Plan model | Work model | Transport |
| --- | --- | --- | --- | --- |
| MacBook | LiteLLM OpenAI | gpt-6.2-sol | gpt-5.6-terra | OpenAI Responses |
| MacBook | LiteLLM Anthropic | claude-opus-5-6 | claude-sonnet-5-5 | Anthropic Messages |
| Ubuntu | Gemini Vertex | gemini-4-hydrogen | gemini-4-neon | Google Vertex |
| Ubuntu | ChatGPT | gpt-6.3-astra | gpt-6.1-terra | Codex Responses |
| Ubuntu | Abliteration | arlen-1 | abliterated-model-large-flash-v2 | OpenAI Completions |

## Open acceptance

The verified direct demo profile returned a 44-namespace inventory and five
DNS zones in system scope. The read-only preflight did not establish an
allocated hostname for this run or a verified lab-owned HTTPS origin. There
were no tenant mutations or Terraform applies in this baseline. The saved
support selector was unavailable in the tested MacBook profile. Chrome
reported a running browser with the dedicated automation profile as the
planned route. Live F5 Console authentication and browser CRUD are pending.
Artex was absent from the tested registry. Setup and retrieval of existing
live evidence are unverified.

The stateful Console fixtures, tenant and integration flows, and their
common-family replays remain tracked in [#7475](https://github.com/f5-sales-demo/xcsh/issues/7475).
The baseline precedes candidate signing and post-merge release acceptance.

## Evidence retention

The report retains version, digest, route and sanitized outcomes. Runner
workspaces, journals, shell fixtures and Herdr child panes are released at the
end of their case. No customer records, live endpoint identifiers or provider
credentials appear in the report.
