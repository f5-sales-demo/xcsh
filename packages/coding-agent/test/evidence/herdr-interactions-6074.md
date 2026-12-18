# Herdr interaction audit

[Tracking issue #6074](https://github.com/f5-sales-demo/xcsh/issues/6074)

## Baseline and findings

The managed MacBook used Homebrew xcsh v26.18.1, release revision
`861bda6342152ebda878904d16912dc6c5ae90bb`, and Herdr 0.21.0, protocol 28.
The executable SHA-256 was
`6c6bc0c212e65974371380063d4dc85efb7d76cde5d938b99c43d182087e4cd6`.
All fixture endpoints were loopback-only and used synthetic profile identities.

| Surface | Severity | Expected and observed on v26.18.1 | Repair |
| --- | --- | --- | --- |
| Namespace search | Medium | The text and results update with each key. A caret should show the insertion point, including after Left and Backspace. The query rendered without a caret for all seven edits. Selecting `west` applied that namespace and returned focus. | Render the focused shared input in the sticky search row. |
| Managed tenant and profile search | Medium | The text updated and tenant discovery received the typed search. Both pickers lacked a rendered caret during all seven edits in each field. | Render the focused shared input. |
| Provider and model search | Pass | The inverse-video caret followed all seven edits in each picker. | Existing renderer retained. |
| Exact context actions with completion open | Medium | Enter on `/context activate` completed the editor text and left the picker closed. The same behavior reproduced for `/context create` on the source replay. | Submit the exact command on Enter and retain explicit completion with Tab. The same rule applies to `/context status`. |

To reproduce the search failures, apply the disposable loopback profile, open
`/namespace`, and type `w`, `e`, Left, `x`, Backspace, Right, and paste `st`.
Expected caret offsets are `1,2,1,2,1,2,4` while the terminal displays
`w,we,we,wxe,we,we,west`. Repeat with `alpha` in `/tenant`, `127` in
`/context`, `openai` in `/login`, and `west` in `/model`. The driver
checks the terminal's inverse-video cell, exact query, journal scope, and
fixture request counters. To reproduce command admission, type
`/context activate` until its argument suggestion appears, then press Enter
once. The release left the typed command in the editor.

## Session startup and handoff

The release's bare startup could restore a tenant journal because startup used
the same default as an in-session profile or tenant switch. The replay first
writes a sentinel namespace in the original managed journal. A bare launch
now restores the selected tenant scope and opens a fresh journal with
`default`. Writing a second sentinel proves that the two IDs differ and the
original journal retains its scope. The explicit `xcsh resume` picker and
exact-file syntax reopen their respective journal IDs and namespaces. A switch
away and back from the running TUI restores the most recent destination
journal. The existing explicit auto-resume setting still opts into startup
resume when using the default session store.

CLI resume re-verifies the saved profile, API origin and immutable tenant ID
before loading history. The selected journal must reside in the verified
workspace. The file identity and session ID are checked again before use.

## Fixture coverage

- The iMac PTY suite completed 22 cases. It exercised cold readiness, fresh
  profile apply and reapply, cancellation, managed route ID pinning, same-scope
  selection, failed handoff, tenant paging and retry, namespace inventory errors
  and completion, reviewed CRUD, delayed and ambiguous readback, selected
  deletion fallback, profile wizard and edits, restart and journal resume.
- The search regression tests inspect the cursor marker, inverse-video cell,
  written text and width. All three fail against the baseline and pass with the
  new renderer.
- The search runner can use the caller's Herdr server with
  `--herdr --search-only` and an installed executable. Run it with
  `--narrow` for a split pane. The normal run uses a disposable tab at the
  caller's terminal size. The PTY mode accepts the standard
  `--size`, `--theme`, and `--symbols` variants.
- The context and namespace fixture mode runs without `--search-only`.
  Request evidence records the destination, route, verb, and credential label.
  Review and readback checkpoints check write counts and the journal's bound
  profile, tenant ID, and namespace.

## Acceptance gates

The tracking issue records signed-candidate replays, live provider and XC
acceptance, and the official Homebrew follow-up. Browser and device OAuth
approval require the account owner's participation. Loopback results cover
synthetic requests and fixture state.
