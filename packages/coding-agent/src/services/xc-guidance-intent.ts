import type { SessionEntry } from "../session/session-manager";

export const guidanceFamilies = ["listener", "origin", "health", "waf", "routing"] as const;
export type GuidanceFamily = (typeof guidanceFamilies)[number];

export const guidanceGoals = {
	listener: ["tls-policy", "tls13", "tls12", "hybrid", "hybrid-only", "certificate"],
	origin: ["tls-policy", "tls13", "tls12", "hybrid", "hybrid-only", "trust", "sni", "resumption"],
	health: ["http-health", "unattached-http-health", "tcp-health", "udp-health", "thresholds"],
	waf: ["attachment", "blocking", "monitoring", "staging", "exclusions"],
	routing: ["match", "fallback", "precedence", "rewrite"],
} as const;
export type GuidanceGoal = (typeof guidanceGoals)[GuidanceFamily][number];

export const guidanceKinds = ["listener", "pool", "health-check", "waf-policy"] as const;
export type GuidanceKind = (typeof guidanceKinds)[number];
export interface GuidanceTarget {
	kind: GuidanceKind;
	name: string;
	namespace?: string;
}

export interface GuidanceQuery {
	family: GuidanceFamily;
	goal: GuidanceGoal;
	target?: GuidanceTarget;
	path?: string;
	preview?: boolean;
	targetRequired?: boolean;
	clarification?: string;
}

export interface GuidanceContinuation {
	query: GuidanceQuery;
	scope?: string;
}

const resource = "[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?";
const configurationPath = /^(?:\/[a-zA-Z0-9_.-]+)*\/?$/;
const resourcePrefix = {
	listener: "load balancer|listener|http_loadbalancer",
	pool: "origin pool|pool|origin_pool",
	"health-check": "health check|healthcheck",
	"waf-policy": "waf policy|app firewall|app_firewall",
};
const grammar = new Set(
	"accept accepts allow allows also apply as at be before between by can checks configuration configured controls differs does ends for from has have health how http https in instead is it matches my names need now on or order origin policy precedence require requires security send settings should supports that the then through tls to too use uses waf when where which will wins with without".split(
		" ",
	),
);

export function guidanceName(value: unknown): value is string {
	return typeof value === "string" && new RegExp(`^${resource}$`).test(value) && !value.includes("..");
}

export function guidancePath(value: unknown): value is string {
	return typeof value === "string" && value.startsWith("/") && value.length <= 120 && configurationPath.test(value);
}

function namedTargets(question: string): GuidanceTarget[] {
	const namespace = new RegExp(`\\bin (?:the )?namespace [\`"']?(${resource})\\b`, "i").exec(question)?.[1];
	return guidanceKinds.flatMap(kind => {
		const pattern = new RegExp(
			`\\b(?:${resourcePrefix[kind]})\\s+(?:named\\s+)?([\`"']?)(?:(${resource})/)?(${resource})\\1(?![a-z0-9/-])`,
			"gi",
		);
		return [...question.matchAll(pattern)].flatMap(([, quote, explicitNamespace, name]) => {
			if (!guidanceName(name) || (!quote && grammar.has(name))) return [];
			if (explicitNamespace && namespace && namespace !== explicitNamespace) return [];
			return [{ kind, name, namespace: explicitNamespace ?? namespace }];
		});
	});
}

export function previousGuidance(
	branch: readonly SessionEntry[],
	boundary: "before-user" | "after-user" = "before-user",
): GuidanceContinuation | undefined {
	let index = branch.length - 1;
	if (boundary === "after-user") {
		index = branch.findLastIndex(entry => entry.type === "message" && entry.message.role === "user") - 1;
	}
	for (; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user") return;
		if (message.role === "toolResult" && message.toolName === "xc_configuration_guidance" && !message.isError) {
			const details = message.details as { schemaVersion?: number; continuation?: GuidanceContinuation } | undefined;
			if (details?.schemaVersion === 1 && details.continuation) return details.continuation;
		}
	}
}

function isExplicitOperation(text: string): boolean {
	return (
		/(?:^|[.!?]\s+|\b(?:and|then)\s+)(?:please\s+)?(?:use|call|invoke|run)\s+(?:the\s+)?(?:`?[\w]+_[\w]+|xcsh\b|curl\b|openssl\b|bash\b|python\b)/i.test(
			text,
		) ||
		/(?:^|[.!?]\s+|\b(?:and|then)\s+)(?:please\s+)?(?:apply|deploy|create|delete|remove|update|change|replace|set|enable|disable|configure)\s+(?!(?:nothing|no\b))/i.test(
			text,
		)
	);
}

const advice =
	/\b(?:how (?:do|can|should|would) (?:i|we|you)|how to|what (?:setting|configuration|fields?|should (?:i|we) change)|where (?:do|can|should) (?:i|we)|show (?:me )?(?:an? |the )?(?:preview|(?:api|json) example)|preview|instructions|can (?:i|we|xc) (?:require|enforce|configure|keep)|why (?:is|does) .+ healthy|which (?:origin )?pool wins|what happens when .+ match)\b/i;
const followUp =
	/^(?:and (?:what|how|if|for|on)|what (?:if|about|would)|(?:would|could|does|will) (?:this|that|the same)|same (?:for|on)|show (?:me )?(?:the |an? )?(?:preview|api example|json)|what should i verify|how (?:can|do) (?:i|we) verify (?:it|that|this))\b/i;

function chooseFamily(text: string, prior?: GuidanceFamily, goal?: GuidanceGoal): GuidanceFamily | undefined {
	if (/\b(?:waf|firewall|staging|monitoring to blocking)\b/i.test(text)) return "waf";
	if (/\b(?:health\s*-?\s*checks?|healthcheck|readiness|unhealthy|healthy)\b|\/ready\b/i.test(text)) return "health";
	if (
		/\b(?:tls|pqc|ml-?kem|hybrid|sni|certificate|resumption|client trust|server verification|plaintext)\b/i.test(text)
	) {
		const origin = /\b(?:origin|upstream|backend|pool)\b/i.test(text);
		const listener = /\b(?:listener|client-facing|downstream|ingress|load balancer|edge)\b/i.test(text);
		if (/\bclients? (?:and|or) (?:the )?(?:origin|upstream)\b/i.test(text)) return;
		if (
			/\b(?:xc|edge|load balancer)\s*(?:to|→)\s*(?:the )?origin\b/i.test(text) &&
			!/\b(?:both|and the listener)\b/i.test(text)
		)
			return "origin";
		if (origin && listener) return;
		if (origin) return "origin";
		if (listener) return "listener";
		return prior === "listener" || prior === "origin" ? prior : undefined;
	}
	if (prior === "waf" && /\b(?:block\w*|monitor\w*|exclu\w*|stag\w*)\b/i.test(text)) return "waf";
	if (prior === "origin" && goal === "sni" && /\brewrit\w+\b/i.test(text) && /\bhost\b/i.test(text)) return "origin";
	if (
		/\b(?:rout(?:e|es|ing)|rewrite|fallback|unmatched|pool wins|both rules match|default pool|http paths?)\b/i.test(
			text,
		)
	)
		return "routing";
	if (prior && /\b(?:origin|upstream)\b/i.test(text) && prior === "listener") return "origin";
	if (prior && /\b(?:listener|client-facing)\b/i.test(text) && prior === "origin") return "listener";
	return prior;
}

function chooseGoal(family: GuidanceFamily, text: string, prior?: GuidanceGoal): GuidanceGoal {
	switch (family) {
		case "listener":
		case "origin": {
			if (
				/\b(?:(?:require|enforce|force)\s+(?:(?:a|the|only)\s+)*(?:hybrid|pqc|post-quantum|ml-?kem)|(?:hybrid|pqc)[- ]only|(?:reject|disable)\s+classical)\b/i.test(
					text,
				)
			)
				return "hybrid-only";
			const compatibilityQuestion = /^(?:would|could|does|will) (?:this|that|the same)\b/i.test(text);
			if (
				/\b(?:tls\s*1[._]2|legacy clients?)\b/i.test(text) &&
				(compatibilityQuestion || !/\b(?:reject|disable|drop)\b/i.test(text))
			)
				return "tls12";
			if (/\b(?:require|enforce|force)\s+(?:only\s+)?tls\s*1[._]3\b/i.test(text)) return "tls13";
			if (/\b(?:hybrid|pqc|post-quantum|ml-?kem)\b/i.test(text)) return "hybrid";
			if (/\b(?:tls\s*1[._]3|(?:reject|disable|drop)\s+tls\s*1[._]2)\b/i.test(text)) return "tls13";
			if (family === "listener" && /\b(?:certificate|byoc|bring.your.own)\b/i.test(text)) return "certificate";
			if (family === "origin") {
				if (/\b(?:sni|host header)\b/i.test(text)) return "sni";
				if (/\b(?:resum\w+|session cache|fresh connections)\b/i.test(text)) return "resumption";
				if (/\b(?:trust|ca|certificate|verification)\b/i.test(text)) return "trust";
			}
			return prior ?? "tls-policy";
		}
		case "health":
			if (/\b(?:udp|icmp)\b/i.test(text)) return "udp-health";
			if (/\bunattached\s+https?\s+health[ -]?checks?\b/i.test(text)) return "unattached-http-health";
			if (
				/\b(?:interval|thresholds?|timing|jitter|timeout|recovery time)\b/i.test(text) ||
				(prior === "thresholds" && /\b503\b/.test(text))
			)
				return "thresholds";
			if (/\breadiness\b|\/ready\b/i.test(text)) return "http-health";
			if (/\btcp\b/i.test(text)) return "tcp-health";
			if (/\bhttps?\b/i.test(text)) return "http-health";
			return prior ?? "http-health";
		case "waf":
			if (/\b(?:exclu\w+|exception)\b/i.test(text)) return "exclusions";
			if (/\bstag\w+\b/i.test(text)) return "staging";
			if (/\b(?:blocking\s+to|mode\s+to)\s+monitoring\b/i.test(text)) return "monitoring";
			if (/\b(?:block\w*|enforc\w+)\b/i.test(text)) return "blocking";
			if (/\bmonitor\w*\b/i.test(text)) return "monitoring";
			return prior ?? "attachment";
		case "routing":
			if (/\b(?:rewrite|rewriting|rewritten)\b/i.test(text)) return "rewrite";
			if (/\b(?:precedence|overlap|wins|both|first match|rule order)\b/i.test(text)) return "precedence";
			if (/\b(?:default|fallback|unmatched|no match)\b/i.test(text)) return "fallback";
			if (/\b(?:method|header|match|regex|prefix|host)\b/i.test(text)) return "match";
			return prior ?? "match";
	}
}

export function acceptsGuidanceTarget(family: GuidanceFamily, kind: GuidanceKind): boolean {
	if (family === "health") return kind === "pool" || kind === "health-check";
	if (family === "origin") return kind === "pool";
	if (family === "waf") return kind === "listener" || kind === "waf-policy";
	return kind === "listener";
}

function targetQuestion(family: GuidanceFamily): string {
	switch (family) {
		case "listener":
		case "routing":
			return "Which HTTP load balancer and namespace should I use?";
		case "origin":
			return "Which origin pool and namespace should I use for XC-to-origin TLS?";
		case "health":
			return "Which origin pool or health check and namespace should I use?";
		case "waf":
			return "Which HTTP load balancer or app firewall policy and namespace should I use?";
	}
}

export function guidanceIntent(
	question: string,
	branch: readonly SessionEntry[],
	scope?: string,
	boundary?: "before-user" | "after-user",
): GuidanceQuery | undefined {
	const text = question.trim();
	if (!text || isExplicitOperation(text)) return;
	const prior = previousGuidance(branch, boundary);
	const answersTarget =
		!!prior?.query.targetRequired &&
		/^(?:use )?(?:the )?(?:client-facing )?(?:listener|origin pool|health check|app firewall|waf policy|load balancer)\s/i.test(
			text,
		);
	const continuing =
		!!prior && (followUp.test(text) || answersTarget || (advice.test(text) && /\b(?:this|that|same)\b/i.test(text)));
	const describesHybridGoal =
		/^(?:please )?make (?:this |the )?listener .{0,60}\b(?:require|enforce)\b.+\bhybrid\b/i.test(text);
	if (!advice.test(text) && !continuing && !describesHybridGoal) return;

	// Keep open-ended how-to questions about other platforms in their normal workflow.
	const xcVocabulary =
		/\b(?:f5|xc|distributed cloud|(?:http )?load balancers?|listeners?|origin pools?|origin tls|upstream tls|health\s*-?\s*checks?|waf|http rout(?:e|es|ing)|monitoring to blocking)\b/i;
	if (!continuing && !xcVocabulary.test(text)) return;
	if (
		/\b(?:kubernetes ingress|nginx|aws alb|azure application gateway)\b/i.test(text) &&
		!/\b(?:xc|distributed cloud)\b/i.test(text)
	)
		return;

	const family = chooseFamily(text, continuing ? prior?.query.family : undefined, prior?.query.goal);
	if (!family) {
		if (!/\b(?:tls|pqc|hybrid|certificate)\b/i.test(text)) return;
		return {
			family: "listener",
			goal: chooseGoal("listener", text),
			targetRequired: true,
			clarification: /\btls\s*1[._]3\b/i.test(text)
				? "Which connection should require TLS 1.3: client to the XC listener or XC to the origin?"
				: "Which connection do you want to configure: client to the XC listener or XC to the origin?",
		};
	}
	const priorGoal = prior?.query.goal;
	const goal = chooseGoal(
		family,
		text,
		continuing && priorGoal && (guidanceGoals[family] as readonly GuidanceGoal[]).includes(priorGoal)
			? priorGoal
			: undefined,
	);
	const preview = /\b(?:preview|json|api (?:example|payload))\b/i.test(text);
	const named = namedTargets(text);
	const candidates = named.filter(target => acceptsGuidanceTarget(family, target.kind));
	const unique = [...new Map(candidates.map(target => [JSON.stringify(target), target])).values()];
	const inherits = continuing && prior?.query.target;
	const ambiguous = unique.length > 1 || (inherits && !unique.length && prior.scope !== scope);
	const target =
		!ambiguous &&
		(unique[0] ?? (!named.length && inherits && acceptsGuidanceTarget(family, inherits.kind) ? inherits : undefined));
	const targetRequired = !!(
		ambiguous ||
		(!target &&
			(named.length ||
				(inherits && !acceptsGuidanceTarget(family, inherits.kind)) ||
				/\b(?:this|that|same) (?:listener|pool|origin|route|policy|load balancer|health check)\b/i.test(text)))
	);
	const explicitPath = /(?:^|[\s`"'])(\/[a-zA-Z0-9/_.-]*)(?=$|[\s`"'?,!])/i.exec(text)?.[1]?.replace(/\.$/, "");
	const path =
		family === "health" || family === "routing" || family === "waf"
			? guidancePath(explicitPath)
				? explicitPath
				: continuing && !ambiguous
					? prior?.query.path
					: undefined
			: undefined;
	return {
		family,
		goal,
		preview,
		target: target || undefined,
		path,
		targetRequired,
		clarification: targetRequired ? targetQuestion(family) : undefined,
	};
}
