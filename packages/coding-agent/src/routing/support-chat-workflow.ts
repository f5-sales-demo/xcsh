import { supportReadQuestion } from "./support-list-intent";

export interface SupportWorkflowReference {
	caseId?: string;
	orderedCaseIds?: readonly string[];
	awaitingAction?: SupportCaseAction;
	quotaCase?: boolean;
}

type SupportCaseAction = "open" | "reply" | "verify" | "verify-quota";
type SupportWorkflow =
	| { action: "overview"; listQuestion: string; limit: number }
	| { action: SupportCaseAction; caseId?: string }
	| { action: "status"; caseId: string };

const collection = /\b(?:support (?:tickets|cases|requests)|tickets|cases)\b/i;
const verification =
	/\b(?:verify|confirm|check (?:that|if|whether)|validate|make sure)\b|^(?:(?:now|then|and)\s+)?(?:did|is|has) (?:it|the)\b/i;
export const supportQuotaChange =
	/\b(?:quotas?|limits?)\b[^.!?]*\b(?:increase[ds]?|increasing|raise[ds]?|raising|change[ds]?|changing)\b|\b(?:increase[ds]?|increasing|raise[ds]?|raising)\b[^.!?]*\bquotas?\b/i;
const verifyReference =
	/^(?:(?:please|now|then|and)\s+)*(?:verify|confirm|validate|check)\s+(?:it|that|the change|the increase)(?: again)?[.!?]*$/i;
const fix =
	/\b(?:fix(?:ed)?|resolv(?:ed|ution)|recover(?:ed|y)|work(?:ing|s) (?:now|again)|(?:the|reported) change)\b/i;
const explicitTicket = /\b(?:case|ticket|support request)\s+(?:(?:number|no\.?)\s+)?#?(\d{1,20})(?![\w-])/gi;
const statusProjection = String.raw`(?:(?:the )?status and (?:the )?last update(?: time)?|(?:the )?last update(?: time)? and (?:the )?status)`;
const statusTicket = String.raw`(?:(?:F5 XC|F5|XC) )?(?:Support (?:case|ticket|request)|case|ticket) (?:(?:number|no\.?) )?#?\d{1,20}`;
const statusQuestion = new RegExp(
	String.raw`^(?:(?:can|could|would) you )?(?:please )?(?:show(?: me)?|read|report|check|give(?: me)?|what(?:['’]s| is| are)) (?:only )?(?:${statusProjection} (?:for|of|on) ${statusTicket}|${statusTicket}(?:['’]s)? (?:only )?${statusProjection})(?: only)?[.!?]*$`,
	"i",
);
const ordinal = /\b(?:first|second|third|1st|2nd|3rd)(?=\s+(?:one|(?:support )?(?:case|ticket|request))\b)/i;
const ordinalIndex: Record<string, number> = { first: 0, "1st": 0, second: 1, "2nd": 1, third: 2, "3rd": 2 };
const countWords: Record<string, number> = { one: 1, two: 2, three: 3 };
const collectionCount =
	/\b(?:(?:up to|top|first|last|just|only)\s+)?(one|two|three|\d{1,3})\s+(?=(?:(?:recent|latest|newest|open|active|closed|resolved|pending|unresolved|support|xc|f5) )*(?:tickets|cases|requests)\b)/i;
const trailingCount = /(?:,?\s+(?:up to|limit(?: it)? to|first|top)\s+)(one|two|three|\d{1,3})(?=[.!?]*$)/i;

function overview(question: string): Extract<SupportWorkflow, { action: "overview" }> | undefined {
	if (!collection.test(question)) return;
	const prefix =
		/^(?:(?:can|could|would) you )?(?:please )?(?:(?:summari[sz]e|recap|brief me on|catch me up on)\s+|(?:(?:give|show|provide)(?: me| us)?\s+)?(?:an? |the )?(?:(?:quick|brief|overall|high-level|tenant[- ]wide) )?(?:overview|summary|synopsis|recap) (?:of|on|for)\s+|what(?:['’]s| is) the (?:overall )?status (?:of|on)\s+)/i.exec(
			question,
		);
	if (!prefix) return;
	let text = question.slice(prefix[0].length).replace(/\s+at a glance(?=[.!?]*$)/i, "");
	if (/\b(?:and|then|plus|also)\s+(?:show|list|check|verify|read|summari[sz]e|open)\b/i.test(text)) return;
	const beforeTopic = text.search(/\s(?:about|related to|regarding|matching|mention(?:ing)?|with the words)\s/i);
	const head = beforeTopic === -1 ? text : text.slice(0, beforeTopic);
	const leading = collectionCount.exec(head);
	const trailing = beforeTopic === -1 ? trailingCount.exec(text) : undefined;
	const count = leading ?? trailing;
	const limit = count ? Math.min(3, countWords[count[1].toLowerCase()] ?? Number(count[1])) : 3;
	if (count) text = text.slice(0, count.index) + text.slice(count.index + count[0].length);
	return { action: "overview", listQuestion: "List " + text, limit };
}

export function prepareSupportWorkflow(
	question: string,
	reference?: SupportWorkflowReference,
): SupportWorkflow | undefined {
	const input = supportReadQuestion(question);
	if (!input) return;
	const ids = [...new Set(Array.from(input.matchAll(explicitTicket), match => match[1]))];
	if (ids.length === 1 && statusQuestion.test(input)) return { action: "status", caseId: ids[0] };
	const collectionSummary = overview(input);
	if (collectionSummary) return collectionSummary;

	const ordinalMatch = ordinal.exec(input);
	const followUpNumber = reference?.awaitingAction && /^#?(\d{1,20})[.!?]*$/.exec(input)?.[1];
	const caseId =
		ids.length > 1
			? undefined
			: (ids[0] ??
				(followUpNumber || undefined) ??
				(ordinalMatch
					? reference?.orderedCaseIds?.[ordinalIndex[ordinalMatch[0].toLowerCase()]]
					: (reference?.caseId ??
						(reference?.orderedCaseIds?.length === 1 ? reference.orderedCaseIds[0] : undefined))));
	let action: SupportCaseAction | undefined;
	if (
		followUpNumber ||
		(reference?.awaitingAction && /^(?:the )?(?:first|second|third|1st|2nd|3rd) one[.!?]*$/i.test(input))
	)
		action = reference?.awaitingAction;
	else if (
		verification.test(input) &&
		(supportQuotaChange.test(input) || (reference?.quotaCase && (verifyReference.test(input) || fix.test(input))))
	)
		action = "verify-quota";
	else if (reference?.caseId && verifyReference.test(input)) action = "verify";
	else if (
		verification.test(input) &&
		fix.test(input) &&
		(ids.length || ordinalMatch || reference || /\b(?:the|that|this) (?:fix|change)\b/i.test(input))
	)
		action = "verify";
	else if (
		!/\b(?:latest|most recent(?:ly)?)\b/i.test(input) &&
		/\bwhat did (?:f5 )?support say\b|\b(?:show|read) (?:me )?(?:the )?(?:support )?repl(?:y|ies)\b/i.test(input) &&
		(ids.length || ordinalMatch || reference || /\b(?:this|that) (?:case|ticket)\b/i.test(input))
	)
		action = "reply";
	else if (
		/^(?:(?:can|could|would) you )?(?:please )?(?:(?:now|then) )?(?:open|show(?: me)?|read|look up|check)\b/i.test(
			input,
		) &&
		(ids.length || ordinalMatch || /\b(?:this|that|the same) (?:(?:support )?case|ticket|one)\b/i.test(input)) &&
		!/\b(?:summari[sz]e|recap|what was fixed|next steps?|resolution|and|then)\b/i.test(
			input.replace(/^(?:now|then) /i, ""),
		)
	)
		action = "open";

	if (action) return { action, ...(caseId ? { caseId } : {}) };
}
