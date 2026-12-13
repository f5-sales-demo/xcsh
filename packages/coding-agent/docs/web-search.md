# Web search

The built-in `web_search` tool follows the active model by default. Each invocation
uses that session's current model, endpoint, headers, authentication and reasoning
settings. Changing models changes the next search. An unrelated credential or a
search parameter never selects another provider.

## Configuration

```yaml
providers:
  webSearch: auto
web_search:
  enabled: true
  mode: live
```

Set `providers.webSearch` to `auto` to adopt session routing in an existing
configuration. Explicit provider overrides remain intentional.

Either `enabled: false` or `mode: disabled` disables built-in search. The access
modes depend on the selected adapter:

| Adapter | Modes |
| --- | --- |
| OpenAI Responses with API-key authentication | `cached`, `live` |
| Codex Responses with subscription OAuth | `cached`, `indexed`, `live` |
| Anthropic | `live` |
| Explicit third-party adapters | `live` |

`cached` sends `external_web_access: false`. Codex `indexed` additionally sends
`indexed_web_access: true`. An unsupported mode fails before search dispatch.

To keep chat on OpenAI while searching with an Anthropic model, register that
model's endpoint and credentials in the normal model registry, then configure:

```yaml
providers:
  webSearch: anthropic
web_search:
  model: anthropic/claude-opus-5-5
```

The model reference must identify a registered `provider/model`. Hosted overrides
must match that model's API adapter. OpenAI API-key and Codex OAuth transports
remain distinct. A third-party override, such as `brave`, uses that adapter's
existing credential configuration and does not accept `web_search.model`.

## Parameters and results

Supported constraints map to native API fields. OpenAI accepts allowed domains,
approximate location and a search-call budget. Anthropic accepts allowed or
blocked domains, approximate location and `max_uses`. Unsupported constraints
produce an explicit error. `limit` trims displayed sources; it does not increase
a backend budget. Query text, including historical dates, is preserved.

When a model calls `web_search` through OpenAI Responses, `recency` adds
best-effort date guidance to the search instructions. Explicit dates in the query
take precedence. The tool result and expanded TUI disclose the guidance.
OpenAI Responses still reports an unsupported filter for `xcsh q --recency`.

OpenAI maps `max_uses` to `max_tool_calls`, which counts searches, page opens and
find-in-page calls together. If completed calls reach that cap and later tool
attempts remain uncompleted, xcsh reports a partial budget error. It retains
completed evidence and does not count ignored attempts as searches or sources.

A successful hosted result requires actual search activity and a completed
response. Results preserve sources, citations, usage, selected model and request
identity. `max_uses_exceeded` remains an error with any partial results retained;
xcsh never raises the requested budget or changes providers automatically.

The TUI shows provider and mode briefly. Expand a result for model, request,
usage and source details.

## CLI

```sh
xcsh q --no-synthesize "Find the latest stable Bun release and cite official sources"
xcsh q --mode cached "When was Bun 1.0 released in 2023?"
xcsh q --provider anthropic --search-model anthropic/claude-opus-5-5 "Find the latest Bun release"
```

`--search-model` selects the search model. `--model` selects the optional synthesis
model; synthesis otherwise uses the active model configuration.
