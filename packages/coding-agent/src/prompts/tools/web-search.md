Searches the web for up-to-date information using the current session model's provider.

<instruction>
- You **SHOULD** prefer primary sources (papers, official docs) and corroborate key claims with multiple sources
- Location fields are optional: omit unknown fields or use null. Empty or whitespace-only fields are ignored; usable fields are retained.
- OpenAI Responses treats `recency` as best-effort date guidance. Explicit dates in the query take precedence.
- For OpenAI Responses, omit `num_search_results` and `blocked_domains`, and omit `temperature` on reasoning models. Use `limit` to cap displayed sources. In strict tool calls, use null to omit optional fields.
- You **MUST** include links for cited sources in the final response
</instruction>

<caution>
Automatic search follows the current model. Unsupported modes or constraints fail explicitly; they do not select another provider. Respect disabled search and preserve literal query dates.
Searches are performed automatically within a single API call—no pagination or follow-up requests needed.
</caution>
