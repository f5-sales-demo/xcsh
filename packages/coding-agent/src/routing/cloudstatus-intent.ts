import {
	externalProviders,
	outsideScope,
	regionalEdgeMapIntent,
	regionalEdgeSubject,
	regionQuery,
} from "./regional-edge-intent";

export const CLOUDSTATUS_TOOL_NAME = "xcsh_cloudstatus";

const f5 = /\b(?:f5(?:\s+(?:distributed cloud|xc))?|xc)\b/i;
const pathVerb = /\b(?:traceroute|tracepath|ping|mtr|path diagnostics|troubleshoot the (?:network )?path)\b/i;
const statusTerms =
	/\b(?:status|health|outages?|down|up|operational|incident|incidents|maintenance|uptime|degraded|affected|disruptions?)\b/i;
const activeQuestion = /\b(?:current|today|latest|active|right now|still|upcoming|recent|scheduled|any)\b/i;
const networkTarget =
	/(?:^|[\s(])((?:AS\d{1,10})|(?:[0-9a-f]{0,4}:){2,}[0-9a-f:.]+(?:\/\d{1,3})?|(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?|(?:[a-z0-9-]+\.)+[a-z]{2,63})(?=$|[\s,;!?)]|[.:](?![a-z0-9]))/gi;

export function cloudstatusPathRequested(question: string): boolean {
	return (
		pathVerb.test(question) &&
		!/\b(?:no|without|avoid|don['’]t|do not)\b[^,;.!?]*\b(?:traceroute|tracepath|ping|mtr|path diagnostics|troubleshoot the path)\b/i.test(
			question,
		)
	);
}

export interface CloudstatusIntent {
	operation: string;
	query?: string;
	provider?: "f5" | "configured";
}

export function cloudstatusIntent(
	question: string,
	override = Boolean(process.env.STATUSPAGE_URL),
): CloudstatusIntent | undefined {
	const input = question.trim();
	if (outsideScope(input)) return;
	const providers = new Set([...input.matchAll(externalProviders)].map(match => match[0].toLowerCase()));
	const f5Named = f5.test(input);
	if (regionalEdgeSubject(input) && providers.size === 0) {
		const query = regionQuery(input);
		if (regionalEdgeMapIntent(input)) return;
		if (/\buptime\b/i.test(input)) return { operation: "uptime", query, provider: "f5" };
		if (/\b(?:outages?|status|health|down|operational|degrad(?:ed|ation))\b/i.test(input))
			return { operation: "components", query, provider: "f5" };
		return { operation: "locations", query };
	}
	const explicitIncident =
		/\b(?:public service incidents|public cloud (?:outages|incidents|status)|cloud status)\b/i.test(input);
	if ((explicitIncident || f5Named || providers.size > 0) && statusTerms.test(input)) {
		if (providers.size > 1 || (providers.size && (!override || f5Named))) return;
		if (
			/^what (?:is|are)\b/i.test(input) &&
			!activeQuestion.test(input) &&
			!/\b(?:status|health|uptime)\b/i.test(input)
		)
			return;
		const provider = providers.size ? "configured" : "f5";
		const operation =
			/\b(?:history|last (?:month|week)|past|resolved|historical)\b/i.test(input) && !/\buptime\b/i.test(input)
				? "history"
				: /\buptime\b/i.test(input)
					? "uptime"
					: /\b(?:maintenance)\b/i.test(input) && !/\bincidents?\b/i.test(input)
						? "maintenance"
						: /\b(?:incidents?|outages?)\b/i.test(input) && !/\bmaintenance\b/i.test(input)
							? "incidents"
							: /\bcomponents?\b/i.test(input)
								? "components"
								: "briefing";
		return { operation, provider };
	}
	const targets = [...input.matchAll(networkTarget)].map(match => match[1]!);
	if (new Set(targets).size !== 1) return;
	const query = targets[0]!;
	if (cloudstatusPathRequested(input)) return { operation: "path", query };
	if (/\b(?:peering|facilities|ixps?|interconnection|transit.free)\b/i.test(input) && /^as\d+$/i.test(query))
		return { operation: "peering", query };
	if (/\b(?:prefixes|announc\w*|routing|route origins?|bgp|rpki|neighbou?rs)\b/i.test(input))
		return { operation: /\b(?:dns|registration|rdap)\b/i.test(input) ? "inspect" : "route", query };
	if (/\b(?:dns|rdap|registration|investigate)\b/i.test(input)) return { operation: "inspect", query };
}
