import { cloudstatusIntent, cloudstatusSummaryTopics } from "./cloudstatus-intent";
import { externalProviders, regionalEdgeMapIntent } from "./regional-edge-intent";

export const docsCitationDirective =
	/^\s*(?:please\s+)?cite (?:the )?(?:(?:pinned|published|official|provider|product|F5)\s+)*(?:sources?|docs?|documentation|references?)[.!?]?\s*$/i;

const requestLead = /^\s*(?:(?:(?:can|could|would|will) you|please|also|now)\s+)*/i;
const question =
	/^(?:what|which|where|when|why|how|does|is|are|explain|describe|compare|find|show|read|summarize|look up|tell me)\b/i;
const documentation = /\b(?:docs?|documentation|guide|walkthrough|reference|documented|write-up|published example)\b/i;
const subject =
	/\b(?:F5(?: XC| Distributed Cloud)?|xcsh|Canada topology|Canadian traffic path|Terraform|HCL|provider schema|sales demo|Regional Edges?|Client[- ]Side Defense|CDN simulator|origin server)\b/i;
const live =
	/\b(?:my|our|current|selected|live)\s+(?:F5 XC\s+|XC\s+)?(?:tenant|namespace|inventory|case|ticket|configuration|deployment|workspace)\b/i;

/** Recognize a request to open a bundled API-spec URI, including the explicit read-tool form. */
export function explicitApiSpecRead(text: string): string | undefined {
	return /^\s*(?:please\s+)?(?:(?:use|call|invoke)\s+(?:the\s+)?`?read`?(?:\s+tool)?(?:\s+(?:to\s+)?(?:open|read))?|open|read)\s+[`"']?(xcsh:\/\/api-spec\/[^\s`"'<>]*?)(?=[.!?]?(?:[\s`"'<>]|$))/i.exec(
		text,
	)?.[1];
}

export function apiSchemaQuestionField(text: string): string | undefined {
	if (!/\bF5 (?:XC|Distributed Cloud)\b/i.test(text) || !/\bschema\b/i.test(text)) return;
	return /\bthe\s+`?([a-z][\w.]*)`?\s+field\b/i.exec(text)?.[1];
}

export function isDocsQuestion(text: string): boolean {
	const prose = text.replace(/"[^"]*"|“[^”]*”|\x60[^\x60]*\x60/g, " ");
	const explicitDocs = documentation.test(prose);
	const request = prose.replace(requestLead, "");
	if (!question.test(request)) return false;
	const status = cloudstatusIntent(prose, false);
	const explicitLocation = /\b(?:where|locate|location of|list)\b/i.test(prose);
	if (
		!explicitDocs &&
		(live.test(prose) ||
			regionalEdgeMapIntent(prose) ||
			(/\b(?:outages?|incidents?|maintenance|uptime)\b/i.test(prose) &&
				[...prose.matchAll(externalProviders)].length > 0) ||
			cloudstatusSummaryTopics(prose, status) ||
			((status?.operation === "history" || status?.operation === "uptime") && status.provider === "f5") ||
			(status?.operation === "locations" && explicitLocation))
	)
		return false;
	if (/\b(?:the|this|a|local)\s+(?:file|checkout|workspace)\b|\b[\w-]+\.(?:md|txt|ts)\b/i.test(prose)) return false;
	if (/\b(?:support cases?|support tickets?|inventory)\b/i.test(prose) && !explicitDocs) return false;
	return (
		subject.test(prose) &&
		(explicitDocs || /^(?:explain|how|what|which|where|when|why|does|is|are|tell me|compare)\b/i.test(request))
	);
}

export function isDocsFollowup(text: string): boolean {
	return (
		!live.test(text) &&
		/^\s*(?:and (?:what|how|where|why)|what about|how about|where is (?:that|this) documented|show (?:that|this) in|same (?:question|thing) in)\b/i.test(
			text,
		)
	);
}

/** Reported speech alone does not request a lookup. */
export function isReportedDocsRequest(text: string): boolean {
	const quote =
		/^\s*(?:the user|someone|they)\s+(?:wrote|said|asked)\s*:?[ \t]*(?:"([^"]+)"|“([^”]+)”)\s*[.!?]?\s*$/i.exec(text);
	return !!quote && isDocsQuestion(quote[1] ?? quote[2]);
}
