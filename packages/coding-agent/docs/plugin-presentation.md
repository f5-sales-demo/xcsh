# Plugin presentation

Tools can provide an optional data-only `presentation` descriptor. xcsh renders it with the active
theme and terminal width. Plugins need no runtime imports from xcsh or its renderer packages.

```typescript
import type { PluginPresentation } from "@f5-sales-demo/xcsh";

const presentation: PluginPresentation<unknown, { total: number }> = {
  result: result => ({
    summary: `total = ${result.total}`,
    sections: [{ kind: "fields", values: { total: result.total } }],
  }),
};
```

Attach the descriptor to the object passed to `registerTool`. Its optional `call(args, options)`
and `result(result, options, args)` callbacks return a `PluginView`. Options include `expanded`
and `isPartial`, plus the available inner `width` and current `spinnerFrame` at render time.
A view contains a summary, warnings, and sections:

- `fields`: a labeled `values` record.
- `table`: `columns` with a key, optional label, alignment, `minWidth` and `maxWidth`, plus `rows`
  of records. A table reflows into labeled fields when readable column widths cannot fit.
  Optional `previewRows` selects the complete collapsed rows; the default is three.
- `markdown`: Markdown text, rendered by xcsh.
- `code`: literal text and an optional language.

A titled section can set `titleStyle: "divider"` to join the borders of the tool result frame.
The divider begins a group that includes following sections up to the next divider.

In the interactive transcript, each tool call shows its summary and a disclosure control. Supply
identity, scope, and consequential findings in the summary and warnings. The configured shortcut
opens the selected call or the latest call. Users can also click the control and use the arrow
keys, Enter, Page Up, Page Down, and Escape to navigate the transcript.

The terminal renders plugin tool cards from this data contract. An absent, empty, or failed
adapter retains readable evidence through the fallback. Callbacks receive copied data.
Expanded views retain the safe evidence, including every retained table row, field, and line.
Tables wrap cells or reflow into labeled fields as the terminal narrows. Keep full evidence
available when the adapter receives `expanded: true`.

## Reusable helpers

Every extension receives the same frozen `pi.presentation` API. It returns data descriptors,
never renderer components, and requires no runtime imports in plugins:

```typescript
const tool = pi.presentation.withPresentation(definition, {
  command: "example-cli",
  scopeKeys: ["project", "region", "limit"],
  collections: ["instances", "items"],
  labels: { id: "Instance ID", status: "Status" },
  scopeNote: "Counts cover returned records in the selected scope.",
});
pi.registerTool(tool);
```

Profiles reuse the runtime's nested data conversion, returned collection counts, scope display,
labels, completeness warnings, and safe fallback. Supply a callback descriptor for domain-specific
aggregates, schema filtering, or currency separation. A missing, failed, or empty callback retains
execution evidence. Summary-only callbacks retain default data sections.

`fields(values, title)`, `table(rows, columns, title)`, and `data(value, title)` handle structured
values. Ordered table columns accept labels, alignment, and optional `Intl.NumberFormatOptions`
in `numberFormat`; formatting changes display copies only. Monetary units must remain explicit.
`command(argv, title)` retains a copied argv declaration alongside its quoted text. The shared
renderer inserts Bash/Zsh continuations at the actual width, including within long quoted
arguments, without changing empty arguments, literal shell syntax, control characters or Unicode.
Plain `code` sections remain literal evidence. The helper never executes a command. Lifecycle setup
reviews use this same helper and retain timeouts and verification commands.

Custom messages may provide a UI-only `presentation` view built with these helpers. It survives
session reconstruction and remains separate from model-facing `content`. Unavailable integration
state is evidence of unavailability, not a verified zero. Streaming and explicitly partial data
retain warnings in collapsed and expanded views. Content-only plugins and advisory messages use
the same themed Markdown and lifecycle primitives without needing a tool adapter.

Registered tools animate while executing or streaming partial results. The shared frame and
descriptor callbacks receive the current spinner frame and resolve the active theme on each
render. Completion retires the timer; abort, context replacement and UI teardown stop animation
without discarding streamed evidence. `stopAnimation()` permanently retires that component,
including late argument updates. These source guarantees require separate installed native and
service qualification before an adapter migration is accepted.


### Adapter completeness and expanded evidence

Field sections accept `previewFields: number | "all"`. The default preview keeps six
fields plus consequential counts, scope and completion fields in preview surfaces.
`"all"` displays the whole section. Expanded views show every field.

A valid nonempty result view may declare `expandedEvidence: "provided"` when its
sections already include complete safe result and metadata evidence. The runtime
then skips appended result/details, while retaining the shared Arguments section.
The default is `"append"`.

`completeness: "provided"` delegates streaming and pagination explanations to the
domain adapter. Explicit adapter warnings remain visible. The default is
`"automatic"`. Missing, empty, malformed, or throwing result callbacks retain
fallback evidence and automatic warnings.
