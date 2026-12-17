import { classifyApiCatalogPreflight } from "../internal-urls/api-catalog-preflight";

export type AIAssistantFamily = "guidance" | "explanation" | "filter" | "posture";

export type AIAssistantAdmission =
	| { kind: "other" }
	| { kind: "clarify"; message: string }
	| { kind: "live"; question: string }
	| {
			kind: "ask";
			question: string;
			family: AIAssistantFamily | "follow-up";
			referenceFamily?: AIAssistantFamily;
			synthesis?: string;
	  };

const DELEGATION =
	/^(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:ask\s+(?:the\s+)?(?:f5\s+(?:xc|distributed cloud)\s+)?ai\s+assistant(?:\s+(?:to|about)\b)?|use\s+xcsh_ai_assistant\s+to\s+answer(?:\s+this\s+(?:f5\s+xc\s+)?question)?)\b\s*[:,-]?\s*/i;
const INLINE_DELEGATION =
	/\b(?:and(?:\s+then)?|then)\s+(?:please\s+)?ask\s+(?:the\s+)?(?:f5\s+(?:xc|distributed cloud)\s+)?ai\s+assistant\b/i;
const DISCOVERY =
	/^(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:find|look up|inspect|show|list|identify|which)\b/i;
const QUOTED_TEXT =
	/`+[^`]*`*|"(?:\\.|[^"\\])*(?:"|$)|“[^”]*(?:”|$)|(?<![\p{L}\p{N}])'(?:\\.|[^'\\])*(?:'|$)|‘[^’]*(?:’|$)/gu;
const TRANSCRIPT_LINE =
	/(?:^|[\r\n\u2028\u2029])[ \t]*(?:>|(?:user|human|assistant|system|developer|tool|agent|chatgpt|codex)(?: said)?[ \t]*:)/i;
const NEGATED_DELEGATION =
	/\b(?:do\s+not|don['’]t|never|without|not\s+to|rather\s+than)\s+(?:(?:please|also|actually)\s+)?(?:ask(?:ing)?|consult(?:ing)?|contact(?:ing)?|us(?:e|ing)|send(?:ing)?|call(?:ing)?|query(?:ing)?|submit(?:ting)?)\s+(?:(?:the|this|any|a)\s+)?(?:(?:f5\s+(?:xc|distributed cloud)\s+)?ai\s+assistant|xcsh_ai_assistant|(?:it|this)(?=[.!?,;]|$)|question|query|request to\s+(?:the\s+)?ai\s+assistant)\b/i;
const CODING =
	/\b(?:implement|refactor|parser|unit tests?|source code|(?:write|generate|produce)\b[^.!?;\n]{0,80}\b(?:code|script|function|command|program|module|typescript|python|curl)|(?:api|json) schema|openapi|endpoint|manifest|resource inventory)\b/i;
const CHANGE =
	/\b(?:create|delete|update|modify|deploy|disable|enable|remove|restart|configure|apply|block|allow|change|set|patch|add|edit|turn off|turn on|purge|replace)\s+(?:(?:me|us|the|a|an|this|that|my|our|new|up)\s+)*(?:load balancers?|polic(?:y|ies)|sites?|waap|waf|origin pools?|certificates?|rate limit|rules?|namespaces?|tenants?|requests?|it\b|them\b|configuration|filters?)\b/i;
const FILTER = /\b(?:show|list|find|filter|summarize|search|count|display)\b/i;
const TRAFFIC = /\b(?:requests?|traffic|security events?|incidents?|attacks?|http logs?)\b/i;
const POSTURE = /\b(?:mcn|multi[- ]cloud networking|site (?:posture|health)|health of (?:the )?site)\b/i;
const GUIDANCE =
	/^(?:how (?:do|can|should|would) (?:i|we)\b|(?:what|which)\s+(?:is|are)\b|(?:explain|describe|tell me about)\b)/i;
const XC_TOPIC =
	/\b(?:f5 xc|distributed cloud|xc|waap|waf|mcn|multi[- ]cloud networking|(?:http )?request logs?|load balancers?|security events?)\b/i;
const EXPLANATION =
	/\b(?:explain|investigate|analy[sz]e|describe|what happened (?:to|in)|why (?:was|did|it (?:was|did)))\b/i;
const ID_LABEL = /\b(?:request|(?:security )?event|incident)\b/i;
const RESOURCE_ID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const REFERENCE =
	/\b(?:that|those|these|same|previous|earlier)\s+(?:(?:http|security|mcn|waap)\s+)?(request|event|incident|site|load balancer|filter|answer|result|guidance)\b/i;
const FOLLOW_UP_FAMILIES = new Map<string, AIAssistantFamily>([
	["request", "explanation"],
	["event", "explanation"],
	["incident", "explanation"],
	["site", "posture"],
	["load balancer", "filter"],
	["filter", "filter"],
	["guidance", "guidance"],
]);
const IMPLICIT_REFERENCE =
	/^(?:explain\s+)?(?:why (?:(?:was|is|did) (?:it|that|they)|(?:it|that|they) (?:was|were|is|did))\b|what (?:does (?:it|that) mean|happened to it)\b)/i;
const NAME = /^["'`]?([a-z0-9][a-z0-9_.-]*[a-z0-9]|[a-z0-9])["'`]?(?=[\s,?.!;:]|$)/i;
const NON_NAMES = new Set([
	"the",
	"a",
	"an",
	"my",
	"our",
	"this",
	"that",
	"those",
	"these",
	"in",
	"for",
	"with",
	"id",
	"was",
	"is",
	"of",
	"and",
	"or",
	"health",
	"posture",
]);
const WINDOW =
	/\b(?:(?:last|past|previous)\s+(?:[1-9]\d*\s*(?:seconds?|minutes?|hours?|days?|weeks?|months?|[smhdw])\b|hour\b|day\b|week\b|month\b)|(?:today|yesterday)\b|\d{4}-\d{2}-\d{2}(?:T[\d:.+-]+Z?)?\s+(?:to|through|and|until)\s+\d{4}-\d{2}-\d{2}(?:T[\d:.+-]+Z?)?\b)/gi;
const COMPARISON = /(?:[,;]\s*|\s+)and\s+(?:then\s+)?(compare\b[\s\S]*)$/i;
const LIVE_RESOURCE =
	/\b(?:load balancers?|waf(?: policy| policies)?|(?:app|application) firewalls?|mcn|sites?|security events?)\b/i;
const LIVE_READ =
	/\b(?:find|show|list|look up|inspect|describe|display|which|inventory|configuration|posture|health|actually|instead|configured|applied|attached|uses?)\b/i;
const LIVE_CONFIG = /\b(?:load balancers?|waf polic(?:y|ies)|(?:app|application) firewalls?|mcn|(?:xc|edge) sites?)\b/i;
const LIVE_EVENT = /\b(?:block(?:ed|ing|s)?|denied|security events?)\b/i;
const CREATOR_FILTER =
	/\b(?:(?:i|we)\s+(?:create|created|own)|(?:created|owned)\s+by|creator(?:_id)?|my\s+(?:load balancers?|(?:application|app) firewalls?|waf polic(?:y|ies)|(?:mcn )?sites?))\b/i;

function clarify(message: string): AIAssistantAdmission {
	return { kind: "clarify", message };
}

function namedArguments(question: string, label: RegExp): string[] {
	return [...question.matchAll(label)].flatMap(({ 0: match, index }) => {
		const tail = question.slice(index + match.length).replace(/^\s*(?:[:=]\s*)?(?:named\s+)?/i, "");
		const first = tail.match(NAME);
		const second = first && tail.slice(first[0].length).match(/^\s+or\s+(?:the\s+)?(.+)/i)?.[1];
		const alternative = second?.match(NAME)?.[1];
		return [first?.[1], alternative].filter((name): name is string => !!name && !NON_NAMES.has(name.toLowerCase()));
	});
}

export function conflictingAIAssistantScope(question: string, tenant: string, namespace: string): string | undefined {
	for (const [label, active] of [
		["tenant", tenant],
		["namespace", namespace],
	] as const) {
		const names = namedArguments(
			question,
			new RegExp(
				`\\b(?:(?:in|for|within|under|from|using|against)\\s+(?:the\\s+)?${label}\\b|${label}\\b(?=\\s*[:=]))`,
				"gi",
			),
		);
		if (names.some(name => name !== active)) {
			return `Use the active ${label} or switch contexts before asking the AI Assistant.`;
		}
		if (new RegExp(`\\b${label}\\s*[:=]\\s*(?:$|[^a-z0-9"'])`, "i").test(question) && !names.length) {
			return `Which ${label} did you mean? Use the active ${label} for this question.`;
		}
	}
}

function liveOperationCandidate(question: string, completeEvent: boolean, completeFilter: boolean): boolean {
	if (completeEvent || completeFilter || !LIVE_READ.test(question)) return false;
	if (!LIVE_RESOURCE.test(question) && !(TRAFFIC.test(question) && LIVE_EVENT.test(question))) return false;
	if (/^(?:how (?:do|can|should|would) (?:i|we)\b|what (?:is|are) (?:an? )?\b)/i.test(question)) return false;
	if (LIVE_CONFIG.test(question)) return true;
	return LIVE_EVENT.test(question) && /\b(?:example|applied|attached|find|which)\b/i.test(question);
}

/** The primary agent may answer a referential turn while the Assistant reference remains available. */
export function isAIAssistantFollowUp(question: string): boolean {
	const reference = question.match(REFERENCE)?.[1]?.toLowerCase();
	return (
		IMPLICIT_REFERENCE.test(question) ||
		(!!reference &&
			reference !== "site" &&
			reference !== "load balancer" &&
			/^(?:what|why|how|which|explain|tell me)\b/i.test(question))
	);
}

/** Admit only the human-authored instruction. Keep its resource and query constraints verbatim. */
export function admitAIAssistantQuestion(
	input: string,
	options?: { explicit?: boolean; attachments?: boolean },
): AIAssistantAdmission {
	const text = input.trim();
	if (TRANSCRIPT_LINE.test(text)) return { kind: "other" };
	const instruction = text.replace(QUOTED_TEXT, quote => " ".repeat(quote.length));
	if (text && !instruction.trim()) return { kind: "other" };
	const delegation = text.match(DELEGATION);
	const inline = instruction.split(/[\r\n\u2028\u2029]/u, 1)[0]?.match(INLINE_DELEGATION);
	const lookup = inline && instruction.slice(0, inline.index);
	const compound = !!lookup && DISCOVERY.test(lookup) && (LIVE_RESOURCE.test(lookup) || TRAFFIC.test(lookup));
	if (NEGATED_DELEGATION.test(instruction) || (!options?.explicit && !delegation && !compound)) {
		return { kind: "other" };
	}
	let question = delegation ? text.slice(delegation[0].length).trim() : text;
	if (!question) return clarify("What question would you like to ask the F5 XC AI Assistant?");
	const comparison = delegation ? question.match(COMPARISON) : null;
	const synthesis = comparison?.[1]?.trim();
	if (comparison) question = question.slice(0, comparison.index).trim();
	if (delegation && /[.!?]\s+then\s+(?:read|review|write|draft)\b/i.test(question))
		return clarify("Which standalone question should the F5 XC AI Assistant answer first?");
	const unsupported = () => clarify("Ask a read-only XC guidance, WAAP, or MCN question. See /ai-assistant help.");
	if (CODING.test(question) || CHANGE.test(question)) return unsupported();
	if (LIVE_CONFIG.test(question) && CREATOR_FILTER.test(question)) return unsupported();
	const reference = question.match(REFERENCE)?.[1]?.toLowerCase();
	const referenceFamily = reference ? FOLLOW_UP_FAMILIES.get(reference) : undefined;
	if (
		delegation &&
		!synthesis &&
		/\band\s+(?:then\s+)?(?:compare|review|write|draft|combine|cross-check)\b/i.test(question)
	) {
		return clarify("Which standalone question should the F5 XC AI Assistant answer first?");
	}
	const ids = [...new Set(question.match(RESOURCE_ID) ?? [])];
	if (ids.length > 1) return clarify("Which single request or event ID should the AI Assistant explain?");
	const isGuidance =
		GUIDANCE.test(question) &&
		XC_TOPIC.test(question) &&
		!POSTURE.test(question) &&
		!ids.length &&
		!/^explain\s+(?:that |this )?(?:(?:a|the)\s+)?(?:request|(?:security )?event|incident)\b/i.test(question);
	const site = namedArguments(question, /\bsite(?:\s+(?:posture|health))?\s+(?:(?:for|of)\s+)?(?:the\s+)?/gi);
	const balancer = namedArguments(question, /\bload balancer\s+(?:the\s+)?/gi);
	const filtersTraffic = FILTER.test(question) && TRAFFIC.test(question) && !isGuidance;
	const windowCount = (question.match(WINDOW) ?? []).length;
	const completeEvent = EXPLANATION.test(question) && ID_LABEL.test(question) && ids.length === 1;
	const completeFilter =
		filtersTraffic && new Set(balancer).size === 1 && windowCount === 1 && !EXPLANATION.test(question);
	const completePosture =
		POSTURE.test(question) && new Set(site).size === 1 && !/\b(?:find|list|inspect|which|look up)\b/i.test(question);
	const plainFilter =
		filtersTraffic &&
		!EXPLANATION.test(question) &&
		!/\b(?:an example|example of|https|applied|attached)\b/i.test(question);
	const plainPosture = /^show (?:mcn )?site posture[?.!]?$/i.test(question);
	if (
		!completePosture &&
		!plainPosture &&
		!plainFilter &&
		!synthesis &&
		liveOperationCandidate(question, completeEvent, completeFilter)
	) {
		if (options?.attachments) return clarify("Resubmit the AI Assistant question as text without attachments.");
		if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(question))
			return clarify("Remove control characters and resend the question.");
		if (!classifyApiCatalogPreflight(question, { toolsEnabled: true })) return { kind: "live", question };
	}
	let family: AIAssistantFamily | "follow-up";
	if (POSTURE.test(question) && (site.length || !reference)) {
		if (new Set(site).size !== 1) return clarify("Which single MCN site should I check?");
		family = "posture";
	} else if (completeEvent) {
		family = "explanation";
	} else if (filtersTraffic && (balancer.length || !reference)) {
		if (new Set(balancer).size !== 1) return clarify("Which single load balancer should the filter use?");
		if (windowCount !== 1) return clarify("What single time window should the filter use?");
		family = "filter";
	} else if (reference || IMPLICIT_REFERENCE.test(question)) {
		family = "follow-up";
	} else if (isGuidance) {
		if (classifyApiCatalogPreflight(question, { toolsEnabled: true })) return unsupported();
		family = "guidance";
	} else if (EXPLANATION.test(question) && ID_LABEL.test(question)) {
		return clarify("Which request or security event ID should the AI Assistant explain?");
	} else {
		return unsupported();
	}
	if (options?.attachments) return clarify("Resubmit the AI Assistant question as text without attachments.");
	if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(question))
		return clarify("Remove control characters and resend the question.");
	return {
		kind: "ask",
		question,
		family,
		referenceFamily: family === "follow-up" ? referenceFamily : undefined,
		synthesis,
	};
}
