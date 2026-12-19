Search deferred tool metadata with BM25 and activate matching capabilities. This is not repository search, file search, or code search.

{{#if discoverableToolCount}}Total discoverable tools loaded: {{discoverableToolCount}}.{{/if}}
Use `query` (capability keywords, natural language, or exact tool name) and optional `limit` (default 8).

Matches require relevant tool names, labels, or descriptions. `schema_keys` can refine ranking. Activations take effect before the next model call and last for the session. Refine the query if nothing matches.

The JSON result includes `query`, `activated_tools`, `match_count` (ranked deferred matches), `total_tools`, `outcome`, `matches` (name, match kind, activation status), and `already_active_tools`. Use activated or already active matches.
