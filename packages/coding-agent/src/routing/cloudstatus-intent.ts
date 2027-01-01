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
	/\b(?:status|health(?![\s-]+checks?\b)|outages?|down|up|operational|incident|incidents|maintenance|uptime|degraded|affected|impaired|unavailable|disruptions?)\b/i;
const activeQuestion = /\b(?:current|today|latest|active|right now|still|upcoming|recent|scheduled|any)\b/i;
const explicitHistory =
	/\b(?:history|last (?:month|week)|past (?:month|week)|historical|(?:last|past) (?!72 hours\b|(?:3|three) days\b)\d+ (?:hours?|days?|weeks?|months?))\b/i;
const recovery =
	/\b(?:recover(?:ed|ies|y)|(?:recent(?:ly)?|last 72 hours|past (?:72 hours|three days|3 days))\b[^?.!]*\b(?:resolv(?:ed|ution)|restored|fixed)|(?:resolv(?:ed|ution)|restored|fixed)\b[^?.!]*\b(?:recent(?:ly)?|(?:last|past) (?:72 hours|three days|3 days)))\b/i;
const change =
	/\b(?:operational changes?|capacity expansions?|decommission(?:ing)?|maintenance pause|IP (?:address |subnet )?changes?)\b|\b(?:upcoming|planned|scheduled)\s+(?:\w+\s+){0,2}(?:changes?|migrations?|retirements?|deprecations?)\b|\b(?:changes?|migrations?|retirements?|deprecations?)\s+(?:is|are)\s+(?:upcoming|planned|scheduled)\b/i;
const privateStatus =
	/\b(?:support (?:cases?|tickets?)|(?:my|our|active|selected) (?:F5 (?:XC|Distributed Cloud) )?(?:tenant|namespace|load balancers?|origin pools?|deployments?))\b/i;
const explicitDocumentation = /\b(?:docs?|documentation|guide|walkthrough|reference)\b/i;
const disruptions = /\b(?:outages?|incidents?|down|unavailable|impaired|degrad(?:ed|ation)|disruptions?)\b/i;
const f5Service = /\b(?:DNS|CDN|WAF|DDoS)\b/gi;
const scopeFollowup =
	/^(?:and|(?:and )?(?:what|how) about|same (?:check|question))\s+(?:in|near|around|at|across)\s+([\p{L}\d][\p{L}\d ,.'’()-]{0,79})[?!.]*$/iu;
const serviceConjunction = /\s+and\s+(?=(?:F5(?: XC| Distributed Cloud)?\s+)?(?:DNS|CDN|WAF|DDoS)\b)/gi;
const serviceFollowup = /^(?:and|(?:and )?(?:what|how) about)\s+(?:for\s+)?(DNS|CDN|WAF|DDoS)[?!.]*$/i;
const topicFollowup =
	/^(?:and\s+|(?:what|how) about\s+|any\s+|(?:what|which) (?:has |was |got )?(?:recovered|resolved|fixed|restored)\b)|\b(?:there|same (?:location|region|service))\b/i;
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

function publicServiceScope(question: string): string | undefined {
	const services = new Set([...question.matchAll(f5Service)].map(match => match[0].toUpperCase()));
	return services.size === 1 ? services.values().next().value : undefined;
}

function noticeTopics(question: string): CloudstatusTopic[] {
	const recovered = recovery.test(question);
	const topics: CloudstatusTopic[] = [];
	if (
		(disruptions.test(question) &&
			(!recovered || /\b(?:current|active|ongoing|still|right now)\b/i.test(question))) ||
		/\bhealth\b/i.test(question)
	)
		topics.push("disruption");
	if (recovered) topics.push("recovery");
	if (/\bmaintenance\b/i.test(question.replace(/\bmaintenance pause\b/gi, ""))) topics.push("maintenance");
	if (change.test(question)) topics.push("change");
	return topics;
}

export function cloudstatusIntent(
	question: string,
	override = Boolean(process.env.STATUSPAGE_URL),
): CloudstatusIntent | undefined {
	const input = question.trim();
	if (outsideScope(input) || explicitDocumentation.test(input) || privateStatus.test(input)) return;
	const providers = new Set([...input.matchAll(externalProviders)].map(match => match[0].toLowerCase()));
	const f5Named = f5.test(input);
	if (regionalEdgeSubject(input) && providers.size === 0) {
		const scopedSubject =
			/\b(?:regional edges?|(?:f5|regional) pops?)\s+(?=(?:in|near|around|at|across|for)\s)/i.exec(input);
		const region = regionQuery(
			input
				.slice(scopedSubject?.index ?? 0)
				.replace(/\b(?:in |over )?the (?:next|past|last) (?:72 hours|(?:30|three|3) days)\b/gi, ""),
		);
		const query = /^(?:f5(?:\s+(?:distributed cloud|xc))?|xc)$/i.test(region) ? "" : region;
		if (regionalEdgeMapIntent(input)) return;
		if (/\buptime\b/i.test(input)) return { operation: "uptime", query, provider: "f5" };
		if (explicitHistory.test(input)) return { operation: "history", query, provider: "f5" };
		if (recovery.test(input) || change.test(input) || /\bmaintenance\b/i.test(input) || disruptions.test(input))
			return { operation: "components", query, provider: "f5" };
		if (/\b(?:outages?|status|health|down|operational|degrad(?:ed|ation))\b/i.test(input))
			return { operation: "components", query, provider: "f5" };
		if (/^what(?:['’]s| is)\s+an?\s/i.test(input) || (!query && /^what(?:['’]s| (?:is|are))\b/i.test(input))) return;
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
		else if (provider === "f5" && (recovery.test(input) || change.test(input) || noticeTopics(input).length > 1))
			operation = "briefing";
		else if (/\bmaintenance\b/i.test(input) && !/\bincidents?\b/i.test(input)) operation = "maintenance";
		else if (/\b(?:incidents?|outages?)\b/i.test(input) && !/\bmaintenance\b/i.test(input)) operation = "incidents";
		else if (/\bcomponents?\b/i.test(input)) operation = "components";
		const query = provider === "f5" ? publicServiceScope(input) : undefined;
		return { operation, provider, ...(query && { query }) };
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
	const topics = noticeTopics(question);
	return topics.length ? topics : cloudstatusTopics;
}

export interface CloudstatusRequest {
	intent: CloudstatusIntent;
	question: string;
	topics?: readonly CloudstatusTopic[];
}

export function resolveCloudstatusRequest(
	question: string,
	previous?: CloudstatusRequest,
): CloudstatusRequest | undefined {
	const text = question.trim().replace(/^(?:please\s+)?also\s+/i, "");
	const direct = cloudstatusIntent(text);
	if (direct) return { intent: direct, question: text, topics: cloudstatusSummaryTopics(text, direct) };
	if (
		previous?.intent.provider !== "f5" ||
		outsideScope(text) ||
		explicitDocumentation.test(text) ||
		[...text.matchAll(externalProviders)].length ||
		/\b(?:my|our|tenant|namespace|github|gitlab|jira|terraform)\b/i.test(text)
	)
		return;
	const regional = regionalEdgeSubject(previous.question);
	const scopeOnly = regional
		? scopeFollowup
				.exec(text)?.[1]
				?.trim()
				.replace(/[.!?]+$/, "")
		: serviceFollowup.exec(text)?.[1]?.toUpperCase();
	if (scopeOnly) {
		const priorQuery = previous.intent.query;
		const question = priorQuery
			? previous.question.replace(new RegExp(RegExp.escape(priorQuery), "i"), () => scopeOnly)
			: previous.question.replace(/[.!?]+$/, "") + (regional ? " in " : " for ") + scopeOnly;
		return { ...previous, intent: { ...previous.intent, query: scopeOnly }, question };
	}
	const service = regional ? undefined : publicServiceScope(text);
	if (
		(!topicFollowup.test(text) && !service) ||
		!(statusTerms.test(text) || change.test(text) || recovery.test(text)) ||
		regionalEdgeMapIntent("Show F5 Regional Edges " + text) ||
		/\b(?:why|explain|what (?:is|are) (?:an?|the)|how (?:do|does|to)|(?:other|another|different) (?:region|service|location))\b/i.test(
			text,
		)
	)
		return;
	const newLocation =
		regional &&
		/\b(?:in|near|around|at|across)\s+(?!the (?:last|next|past)\b)([\p{L}][\p{L}\d ,.'’()-]{0,79})[?!.]*$/iu
			.exec(text)?.[1]
			?.trim()
			.replace(/[.!?]+$/, "");
	const scope = newLocation || service || previous.intent.query;
	const subject = regional ? "F5 Regional Edges" : "F5 XC";
	const effective = [subject, newLocation || service ? undefined : scope, text].filter(Boolean).join(" ");
	const intent = cloudstatusIntent(effective, false);
	if (!intent) return;
	if (scope && intent.query && intent.query.toLowerCase() !== scope.toLowerCase()) return;
	return {
		intent: { ...intent, ...(scope && { query: scope }) },
		question: effective,
		topics: cloudstatusSummaryTopics(effective, intent),
	};
}

/** Split explicit service/topic pairs inside a Cloudstatus coordination. */
export function cloudstatusServiceJoins(text: string): RegExpMatchArray[] {
	if (text.length > 480 || !f5.test(text)) return [];
	const joins = [...text.matchAll(serviceConjunction)];
	const accepted: RegExpMatchArray[] = [];
	let offset = 0;
	let prior: CloudstatusRequest | undefined;
	for (const [index, join] of joins.entries()) {
		const start = join.index!;
		const left = resolveCloudstatusRequest(text.slice(offset, start), prior);
		const end = start + join[0].length;
		const right = left && resolveCloudstatusRequest(text.slice(end, joins[index + 1]?.index ?? text.length), left);
		if (
			left?.intent.provider !== "f5" ||
			!left.intent.query ||
			right?.intent.provider !== "f5" ||
			!right.intent.query ||
			left.intent.query === right.intent.query
		)
			continue;
		accepted.push(join);
		offset = end;
		prior = left;
	}
	return accepted;
}
