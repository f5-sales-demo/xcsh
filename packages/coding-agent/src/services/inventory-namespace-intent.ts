export type InventoryNamespaceScope = "selected" | "explicit" | "all";

export const allInventoryNamespaces =
	/\b(?:across|in|for|from|within|under|throughout)\s+(?:all|every|each)\s+namespaces?\b/i;
export const selectedInventoryNamespace =
	/\b(?:(?:in|from|within|under|for)\s+(?:the\s+)?(?:current|active|selected|this|my)\s+namespace\b|in\s+the\s+namespace(?=\s*[?.!]*\s*$))/i;
export const namedInventoryNamespace =
	/(?:\s+(?:in|for|under|within|from)\s+(?:the\s+)?namespace\s*(?:[:=]\s*|\s+(?:named\s+)?)|\s+--namespace\s+)["'`]?([a-z][a-z0-9-]*)["'`]?(?=\s|[.!?,]|$)/i;

export function requestsAllInventoryNamespaces(question: string): boolean {
	return (
		allInventoryNamespaces.test(question) ||
		(!namedInventoryNamespace.test(question) &&
			!selectedInventoryNamespace.test(question) &&
			/^\s*(?:please\s+)?(?:list|show|display|inventory|give me (?:a list of)|what are)(?:\s+me)?\s+(?:the\s+)?(?:all|every)\b/i.test(
				question,
			))
	);
}
