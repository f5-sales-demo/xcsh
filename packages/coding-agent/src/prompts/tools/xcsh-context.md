Inspect or select an F5 Distributed Cloud tenant context.

- `list`: saved selectors, storage sources, endpoints, and namespaces.
- `status`: active context and cached connectivity.
- `validate` with the exact `selector` and `source` from list: check connectivity in place.
- `activate` with `selector` and optional `source`: what `/context activate SELECTOR` does, followed by connectivity validation.

Use this tool for spoken or typed requests to apply, load, use, or switch contexts. Use the exact selector or unique scope in the request. If missing or ambiguous, list choices with sources and ask which. Never substitute a remembered context, search for credentials, or run slash commands in bash.

For a combined switch and resource request, activate and require a matching scope with `authStatus: connected`. Pass `activeContextName` as the `xcsh_api.contextName`. Stop if selection, approval, authentication, or validation fails. Follow-ups retain the selection.

Respect Ask and Plan Mode. The active context owns F5 values, including absent ones. Environment values apply only without a context. Report scope and connectivity without credentials. Resource questions authorize reads only.
