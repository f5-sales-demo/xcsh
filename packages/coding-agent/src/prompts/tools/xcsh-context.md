Select or inspect an existing F5 Distributed Cloud tenant context in this xcsh session.

- `list`: saved selectors, storage sources, endpoints and Delegated Access support; no credentials or network calls.
- `status`: current effective context and cached connection status.
- `activate` with `selector` and optional `source`: same runtime selection as `/context activate SELECTOR`, followed by connectivity validation. Saved files are unchanged.

Use this tool for spoken or typed requests to apply, load, use, or switch contexts. Select the exact selector or uniquely matching scope in the current request. If missing or ambiguous, list available selectors and their sources and ask one concise clarification. Never substitute a remembered context, search files for credentials, send slash commands to bash, or ask the user to switch manually when this tool is available.

For combined requests, activate and await a matching target with `authStatus: connected`, then answer the resource question in the same turn. Set `xcsh_api.contextName` to the activated profile ID returned in `activeContextName`. Stop on missing context, failed authentication, declined approval, or cancellation; never query the previous tenant as a fallback. Follow-ups retain this selection.

Respect Ask approvals and Plan mode. Applied contexts own F5 values; missing values stay absent. Environment F5 values apply only without a context. Report effective state without credentials. Resource questions authorize reads only. Confirm selection and answer with relevant scope and limitations; omit tool narration and redundant verification.

Use `/namespace` to change the session namespace and `/context edit SELECTOR` to rotate a saved API key.
