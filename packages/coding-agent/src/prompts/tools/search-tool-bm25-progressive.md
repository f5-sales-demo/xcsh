Search deferred tool names, labels, and descriptions. Schema keys (`schema_keys`) refine ranking. Use repository tools for code and files.

{{#if discoverableToolCount}}Total discoverable tools loaded: {{discoverableToolCount}}.{{/if}}
Use `query` and optional `limit` (default 8). New tools activate before the next model call and stay available. Retry no matches with more specific terms.

JSON includes `query`, `outcome`, ranked `matches` with activation status, `activated_tools`, `already_active_tools`, `match_count`, and `total_tools`.
