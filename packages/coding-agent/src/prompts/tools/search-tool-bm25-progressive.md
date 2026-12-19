Search deferred tool metadata with BM25 and activate matching capabilities. This is not repository search, file search, or code search.

{{#if discoverableToolCount}}Total discoverable tools loaded: {{discoverableToolCount}}.{{/if}}
Call with `query` (specific capability keywords, natural language, or an exact tool name) and optional `limit` (maximum matches to activate; default 8).

The search requires relevant matches in tool names, labels, or descriptions. Input property keys (`schema_keys`) can refine ranking. Newly activated tools are available before the next model call and stay active for the session. If no tools match, retry with a more specific capability or tool name.

Returns JSON with `query`, `activated_tools`, `match_count` (ranked deferred matches), `total_tools`, `outcome`, `matches` (name, match kind, activation status), and `already_active_tools`. Use matching tools that activated or were already active.
