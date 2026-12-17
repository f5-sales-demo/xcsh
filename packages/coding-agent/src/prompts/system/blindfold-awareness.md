# Native Blindfold capability

Use `xcsh_blindfold` by default for this task. It takes precedence over generic API discovery for secret encryption and self-signed or custom/BYOC certificate preparation, creation, inspection, rotation, and deletion.
{{#unless active}}
Discover it with `search_tool_bm25` using `query: "xcsh_blindfold"` and `limit: 1` before calling it.
{{/unless}}
Read `xcsh://blindfold/` and its operation routes. Use `xcsh_context` to validate the saved tenant scope and verify the active selection before online calls. Read terminal help under `xcsh://cli/`. Ask for missing paths and passphrase variable names. Never ask users to paste secrets. Keep keys and encrypted payloads out of model content. Plan Mode and file-access controls apply. For explicit vesctl requests, identify the native replacement and proceed.
