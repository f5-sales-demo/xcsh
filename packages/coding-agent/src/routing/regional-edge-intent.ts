export const MAP_TOOL_NAME = "xcsh_map";

const regional = /\b(?:(?:f5\s+)?regional edges?|f5\s+pops?|regional\s+pops?)\b/i;
export const externalProviders =
	/\b(?:aws|amazon web services|azure|gcp|google cloud|cloudflare|fastly|akamai|digitalocean)\b/gi;
const ce = /\b(?:customer edge|secure mesh site|tenant sites?|ce sites?)\b/i;
const whatKind = /^(?:please\s+)?(?:explain|define|why\b|how (?:do|does|can|should|would|to)\b|what (?:does|do)\b)/i;
const negative = /^(?:please\s+)?(?:don['’]t|do not|never|skip|avoid|without|no\b)/i;
const siteCode = /\b(?:[bcd]-)?(?:[a-z]{2,3}\d{1,2})(?:-[a-z]{2,3})?\b/gi;

export function regionQuery(question: string): string {
	const codes = [...question.matchAll(siteCode)].map(match => match[0]).filter(code => !/^as\d+$/i.test(code));
	if (codes.length) return codes.join(" ");
	const trimmed = (question.split(/[?.!]\s+/, 1)[0] ?? question)
		.replace(/[?.!]+$/, "")
		.replace(
			/[, ]*(?:but\s+)?\b(?:without|no|omit|skip|don['’]t|do not)\b[^,;.!?]*\b(?:maps?|image|plot|visuali[sz](?:e|ation))\b/i,
			"",
		)
		.trim();
	const trailing = /\b(?:for|in|near|around|at|across)\s+(.+?)(?:\s+(?:right now|today))?$/i.exec(trimmed)?.[1];
	if (trailing && !/^(?:all (?:locations|regions)|the world|production|service)$/i.test(trailing)) return trailing;
	const before =
		/\b(?:where (?:is|are)|map(?: of)?|plot|list|locate|show(?: me)?(?: (?:a|the) map of)?)\s+(?:the\s+)?(.+?)\s+(?:(?:f5\s+)?regional edges?|(?:f5\s+)?pops?)\b/i.exec(
			trimmed,
		)?.[1];
	return before && !/^(?:all|current|live|public|f5|me|the)$/i.test(before) ? before : "";
}

export function outsideScope(input: string): boolean {
	return (
		!input ||
		input.length > 480 ||
		whatKind.test(input) ||
		negative.test(input) ||
		ce.test(input) ||
		/\b(?:exploit|intrusion|scan ports|attack|bypass)\b/i.test(input) ||
		/[;\n]/.test(input)
	);
}

export function regionalEdgeSubject(input: string): boolean {
	return (
		regional.test(input) ||
		(/^(?:where|locate|map|plot|show)\b/i.test(input) &&
			[...input.matchAll(siteCode)].some(match =>
				/^(?:(?:[bcd]-)?(?:dc|fr|ny|tn|sv|mb|sp|pa|dal)\d{1,2}|(?:ams|sg|sin|sel|qro|ty|os)\d{1,2})(?:-[a-z]{2,3})?$/i.test(
					match[0],
				),
			))
	);
}

export function regionalEdgeMapIntent(question: string): { operation: "regional_edges"; query?: string } | undefined {
	const input = question.trim();
	if (outsideScope(input) || !regionalEdgeSubject(input) || [...input.matchAll(externalProviders)].length) return;
	if (!/\b(?:map|plot|visualize|visualise)\b/i.test(input) || mapExcluded(input)) return;
	const query = regionQuery(input).replace(
		/^(?:(?:a|the)\s+)?(?:(?:world(?:wide)?|global)\s+)?map\s+(?:of|showing)\s+(?:the\s+)?/i,
		"",
	);
	if (!query || /^(?:the|all(?: the)?|(?:the )?world|worldwide|global)$/i.test(query))
		return { operation: "regional_edges" };
	return { operation: "regional_edges", query };
}

export function mapExcluded(question: string): boolean {
	return /\b(?:no|without|avoid|skip|never|omit|don['’]t|do not)\b[^,;.!?]*\b(?:maps?|plot(?:s|ting)?|visuali[sz](?:e|ation)s?)\b/i.test(
		question,
	);
}
