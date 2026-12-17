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

| Adapter                                      | Modes                       |
| -------------------------------------------- | --------------------------- |
| OpenAI Responses with API-key authentication | `cached`, `live`            |
| Codex Responses with subscription OAuth      | `cached`, `indexed`, `live` |
| Anthropic                                    | `live`                      |
| Explicit third-party adapters                | `live`                      |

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

Supported constraints map to native API fields. OpenAI Responses and Anthropic
Messages accept either an allowlist or a blocklist in a request, approximate
location and a tool-call budget. OpenAI blocklists use
`filters.blocked_domains`, as documented in the web-search guide. The generated
OpenAI SDK type omits this field, so gateway support is verified through wire
fixtures and live responses. Unsupported combinations produce an explicit error. OpenAI Responses accepts up
to 100 distinct domains per list. The harness deduplicates domain names and
preserves literal `site:` clauses without expanding an explicit allowlist.
`limit` trims displayed text sources; it does not alter image results or a
backend budget. Query text, including historical dates, is preserved.

### OpenAI Responses controls

| Option                       | Values                   | Notes                                                                         |
| ---------------------------- | ------------------------ | ----------------------------------------------------------------------------- |
| `search_context_size`        | `low`, `medium`, `high`  | Controls result context, not a guaranteed source count.                       |
| `return_token_budget`        | `default`, `unlimited`   | Requires a reasoning search model; `unlimited` can increase latency and cost. |
| `search_content_types`       | `text`, `image`, or both | Text remains the default.                                                     |
| `image_settings.max_results` | Positive integer         | Requires `image` in the content types.                                        |
| `image_settings.caption`     | Boolean                  | Requests short descriptions when available.                                   |
| `no_location_default`        | Boolean                  | Sends `{type: "approximate"}` to suppress the API's default US location.      |

Image calls request `web_search_call.results` as well as action sources. xcsh
preserves each returned image URL, source page, optional thumbnail, caption and
independent dimensions. xcsh displays at most `image_settings.max_results` images,
even when the gateway returns more or the search is partial. This image count
does not limit provider search or page-open actions; `max_uses` is a separate cap. Zero structured
images leaves image support unverified, even when the request succeeds. For
a text-only agent call, inactive `image_settings` are ignored with a visible
note; the CLI still rejects that combination. The expanded result renders safe
clickable URLs and never fetches image assets. Citations remain separate from text sources and
images. Optional CLI synthesis receives all three collections.

When a model calls `web_search` through OpenAI Responses, `recency` adds
best-effort date guidance to the search instructions. Explicit dates in the query
take precedence. The tool result and expanded TUI disclose the guidance.
OpenAI Responses still reports an unsupported filter for `xcsh q --recency`.

OpenAI maps `max_uses` to `max_tool_calls`, which counts searches, page opens and
find-in-page calls together. If completed calls reach that cap and later tool
attempts remain uncompleted, xcsh reports a partial budget error. It retains
completed evidence and does not count ignored attempts as searches or sources.
Agent-supplied action and output caps are omitted with a visible note when the
current user request does not call for a provider budget. Answer length and source
or image counts do not imply a provider budget. Explicit user-requested caps and
CLI caps remain exact, including partial-budget errors. Explicit zero and
fractional caps are rejected. A single provider search action can submit
multiple query strings. The qualified LiteLLM Sol route uses an effective
minimum output cap of 16 tokens. Explicit smaller requests are rejected before
dispatch so the provider cannot raise the budget.

### Anthropic Messages controls

Hosted Anthropic requests omit the action cap by default. For `20250305`,
approximate location city and region accept up to 255 characters. Use a
two-letter country code and an IANA timezone when supplying those fields.
`web_search.anthropic.tool_version` defaults to `20250305`. Set it to
`20260209` or `20260318` to select newer tools. Newer versions explicitly send
`allowed_callers: ["direct"]` by default. Set
`web_search.anthropic.dynamic_filtering: true` to use
`["code_execution_20260120"]` instead. Dynamic filtering uses code execution
and is not Zero Data Retention eligible by default; direct calling restores
the documented ZDR-eligible route. Check the data policy for the configured
provider and gateway before enabling it.

`web_search.anthropic.response_inclusion` accepts `full` or `excluded` only on
`20260318`. The API default is `full`. `excluded` can omit nested search result
blocks consumed by completed code execution; usage and answer text can still
show a completed search. xcsh sends the same tool choices on a paused turn,
resends assistant blocks unchanged (including encrypted content), carries the
container ID when supplied and allows at most three continuations within the
original two-minute deadline. Completed sources survive a later error. A
`site:` operator stays literal on the registered Anthropic route, including
when a native allowlist or blocklist is present. Anthropic `page_age` is labeled _last updated_.

A successful hosted result requires actual search activity and a completed
response. A request for images also requires structured image results. Results preserve sources, citations, usage, selected model and request
identity. `max_uses_exceeded` remains an error with any partial results retained;
xcsh never raises the requested budget or changes providers automatically.

The TUI shows provider and mode briefly. Expand a result for model, request,
usage, source, citation and image details.

## CLI

```sh
xcsh q --no-synthesize "Find the latest stable Bun release and cite official sources"
xcsh q --mode cached "When was Bun 1.0 released in 2023?"
xcsh q --provider anthropic --search-model anthropic/claude-opus-5-5 "Find the latest Bun release"
xcsh q --no-synthesize --search-content-type image --image-max-results 3 --image-caption "Bridge photos"
xcsh q --provider anthropic --anthropic-tool-version 20260318 --anthropic-dynamic-filtering --anthropic-response-inclusion excluded "Compare recent research"
xcsh web-search --allow-domain docs.example.com --location-country CA --max-uses 3 "Product documentation"
```

`--search-model` selects the search model. `--model` selects the optional synthesis
model; synthesis otherwise uses the active model configuration.

Both command names also accept repeatable `--allow-domain` and `--block-domain`,
`--max-uses`, `--max-output-tokens`, `--temperature`, `--search-context-size`, `--return-token-budget`, repeatable
`--search-content-type`, `--image-max-results`, `--image-caption` or
`--no-image-caption`, `--location-city`, `--location-region`,
`--location-country`, `--location-timezone`, `--no-location-default`,
`--anthropic-tool-version`, `--anthropic-dynamic-filtering` and
`--anthropic-response-inclusion`. Provider-specific options fail on an
incompatible active route; xcsh does not switch providers or raise budgets.

## Verification matrix

Use a fresh Ubuntu worktree bootstrapped with `bash scripts/ci-bun-install.sh`.
Run focused fixtures with `bun test --cwd packages/coding-agent
test/tools/web-search-*.test.ts test/web-search-cli.test.ts --max-concurrency=2`
and the repository checks with `bun run check:ts`. The fixtures use synthetic
responses and assert exact request fields, response normalization and error
boundaries without live credentials. Record live route and model identifiers,
request IDs, source/artifact hashes and sanitized verdicts in the private
acceptance receipt; do not commit gateway credentials or raw private responses.

| Route and model class                          | Feature                                                                                       | Fixture  | Managed MacBook LiteLLM                                             |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------- |
| OpenAI Responses, selected reasoning model     | Live and cached text, routing, recency, domains, location, context and returned-token budget  | Verified | Unverified                                                          |
| OpenAI Responses, selected image-capable model | Image-only and mixed results, captions, dimensions, citations and limits                      | Verified | Unverified; require actual structured images                        |
| Anthropic Messages, selected Claude model      | 20250305 direct baseline, domains, location, citations and budget                             | Verified | Unverified                                                          |
| Anthropic Messages, selected Claude model      | 20260209 and 20260318 direct/dynamic callers, inclusion                                       | Verified | Unverified                                                          |
| Anthropic Messages, selected Claude model      | Pause continuation, encrypted blocks, container reuse and nested errors                       | Verified | Unverified; use fixtures when live reproduction is nondeterministic |
| Both hosted routes                             | Invalid options, failed HTTP/200 tools, malformed output, partial evidence, timeout and abort | Verified | Unverified                                                          |

For each live row use **verified**, **explicitly unsupported**, or
**unverified**. An accepted option with no response metadata proves dispatch and
completion, while its semantics are established by the wire fixture. A
feature-specific rejection is explicitly unsupported when xcsh surfaces its
status/code clearly. Zero images, missing fields, timeouts and generic failures
remain unverified. Both baseline text routes must pass before merge.
