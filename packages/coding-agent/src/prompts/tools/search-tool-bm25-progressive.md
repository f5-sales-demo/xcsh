Search only deferred tool metadata with BM25 and activate matches. Use repository search for code and files.

{{#if discoverableToolCount}}Total discoverable tools loaded: {{discoverableToolCount}}.{{/if}}
Pass `query` (keywords, natural language, or exact tool name) and optional `limit` (default 8).

Match relevant names, labels, or descriptions. Input `schema_keys` refine ranking. Activated tools are available before the next model call and stay active for the session. Refine `query` if no tools match.

Returns JSON with `query`, `activated_tools`, `match_count` (ranked deferred matches), `total_tools`, `outcome`, `matches` (name, match kind, activation status), and `already_active_tools`. Use matching active tools.
