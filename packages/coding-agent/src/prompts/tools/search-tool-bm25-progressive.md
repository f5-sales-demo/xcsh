Search deferred tool metadata with BM25 and activate matching capabilities. This is not repository search, file search, or code search.

{{#if discoverableToolCount}}Total discoverable tools loaded: {{discoverableToolCount}}.{{/if}}
Call with `query` (keywords or natural language) and optional `limit` (maximum matches to activate; default 8). For a broad search, use a limit of 5–10.

The search matches tool names, labels, descriptions, and input schema property keys (`schema_keys`). It activates top matches for the rest of the session; repeated searches add to the selection. Newly activated tools are available before the next model call.

Returns JSON: `query`, `activated_tools` (newly activated tools), `match_count` (ranked matches), and `total_tools`.
