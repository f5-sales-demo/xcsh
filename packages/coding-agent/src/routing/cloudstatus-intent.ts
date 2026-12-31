import { type CloudstatusTopic, cloudstatusTopics } from "../services/cloudstatus/anomalies";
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
const explicitHistory =
	/\b(?:history|last (?:month|week)|past (?:month|week)|historical|(?:last|past) (?!72 hours\b|(?:3|three) days\b)\d+ (?:hours?|days?|weeks?|months?))\b/i;
const recovery =
	/\b(?:recover(?:ed|ies|y)|(?:recent(?:ly)?|last 72 hours|past (?:72 hours|three days|3 days))\b[^?.!]*\b(?:resolv(?:ed|ution)|restored)|(?:resolv(?:ed|ution)|restored)\b[^?.!]*\b(?:recent(?:ly)?|(?:last|past) (?:72 hours|three days|3 days)))\b/i;
const change =
	/\b(?:operational changes?|capacity expansions?|decommission(?:ing)?|maintenance pause|IP (?:address |subnet )?changes?)\b|\b(?:upcoming|planned|scheduled)\s+(?:\w+\s+){0,2}(?:changes?|migrations?|retirements?)\b|\b(?:changes?|migrations?|retirements?)\s+(?:is|are)\s+(?:upcoming|planned|scheduled)\b/i;
const explicitDocumentation = /\b(?:docs?|documentation|guide|walkthrough|reference)\b/i;
const disruptions = /\b(?:outages?|incidents?|down|degrad(?:ed|ation)|disruptions?)\b/i;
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
	if (outsideScope(input) || explicitDocumentation.test(input)) return;
	const providers = new Set([...input.matchAll(externalProviders)].map(match => match[0].toLowerCase()));
	const f5Named = f5.test(input);
	if (regionalEdgeSubject(input) && providers.size === 0) {
		const query = regionQuery(
			input.replace(/\b(?:in |over )?the (?:next|past|last) (?:72 hours|(?:30|three|3) days)\b/gi, ""),
		);
		if (regionalEdgeMapIntent(input)) return;
		if (/\buptime\b/i.test(input)) return { operation: "uptime", query, provider: "f5" };
		if (explicitHistory.test(input)) return { operation: "history", query, provider: "f5" };
		if (recovery.test(input) || change.test(input) || /\bmaintenance\b/i.test(input) || disruptions.test(input))
			return { operation: "components", query, provider: "f5" };
		if (/\b(?:outages?|status|health|down|operational|degrad(?:ed|ation))\b/i.test(input))
			return { operation: "components", query, provider: "f5" };
		return { operation: "locations", query };
	}
	const explicitIncident =
		/\b(?:public service incidents|public cloud (?:outages|incidents|status)|cloud status)\b/i.test(input);
	if (
		(explicitIncident || f5Named || providers.size > 0) &&
		(statusTerms.test(input) || recovery.test(input) || change.test(input))
	) {
		if (providers.size > 1 || (providers.size && (!override || f5Named))) return;
		if (
			/^what (?:is|are)\b/i.test(input) &&
			!activeQuestion.test(input) &&
			!recovery.test(input) &&
			!change.test(input) &&
			!/\b(?:status|health|uptime)\b/i.test(input)
		)
			return;
		const provider = providers.size ? "configured" : "f5";
		let operation = "briefing";
		if (/\buptime\b/i.test(input)) operation = "uptime";
		else if (explicitHistory.test(input) || (/\b(?:past|resolved)\b/i.test(input) && !recovery.test(input)))
			operation = "history";
		else if (provider === "f5" && (recovery.test(input) || change.test(input))) operation = "briefing";
		else if (/\bmaintenance\b/i.test(input) && !/\bincidents?\b/i.test(input)) operation = "maintenance";
		else if (/\b(?:incidents?|outages?)\b/i.test(input) && !/\bmaintenance\b/i.test(input)) operation = "incidents";
		else if (/\bcomponents?\b/i.test(input)) operation = "components";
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

/** Only a prepared F5 health or notice read can produce an anomaly follow-up. */
export function cloudstatusSummaryTopics(
	question: string,
	intent = cloudstatusIntent(question),
): readonly CloudstatusTopic[] | undefined {
	if (intent?.provider !== "f5" || !["briefing", "components", "incidents", "maintenance"].includes(intent.operation))
		return;
	const topics: CloudstatusTopic[] = [];
	if (recovery.test(question)) topics.push("recovery");
	if (change.test(question)) topics.push("change");
	if (/\bmaintenance\b/i.test(question) && !/\bmaintenance pause\b/i.test(question)) topics.push("maintenance");
	if (
		disruptions.test(question) &&
		(!topics.includes("recovery") ||
			/\b(?:current|active|ongoing) (?:incidents?|outages?|disruptions?)\b/i.test(question))
	)
		topics.push("disruption");
	return topics.length ? topics : cloudstatusTopics;
}
