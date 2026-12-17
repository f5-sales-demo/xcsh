Inspect or select an F5 XC tenant context.

- `list`: saved selectors, sources, endpoints, and Delegated Access support.
- `status`: active scope and cached connectivity.
- `validate` with the exact selector and source: check connectivity in place.
- `activate` with selector and optional source: select and validate connectivity.

For requests to switch contexts, use the exact selector or unique scope. If ambiguous, list choices and ask which. Never substitute a remembered target, search for credentials, or send slash commands to bash.

For combined requests, require the selected context to report `authStatus: connected` before using its `activeContextName` as `xcsh_api.contextName`. Stop on failure, cancellation, or declined approval. Follow-ups retain the selection.

Respect Ask and Plan Mode. The applied context owns F5 values, including absent ones. Report scope without credentials. Resource questions authorize reads only.

Use `/namespace` for session scope and `/context edit SELECTOR` to rotate a key.
