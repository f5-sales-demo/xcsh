import { auditNamespaceError } from "./xcsh-audit-history";
import { MIN_AUDIT_WINDOW_MS, wholeUtc } from "./xcsh-audit-window";

const NAME = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const OBJECT = `[\x60'"]?(${NAME})[\x60'"]?`;
const SCOPE = `(?: in (?:the )?namespace ${OBJECT})?`;
const CURRENT_POOL = new RegExp(
	`^show (?:me )?which (?:origin )?pool (?:the )?${OBJECT} (?:(http|tcp) )?load balancer uses (?:now|currently)${SCOPE}[.!?]$`,
	"i",
);
const CURRENT_TYPED_POOL = new RegExp(
	`^show (?:me )?which (?:origin )?pool (?:the )?(http|tcp) load balancer (?:named )?${OBJECT} uses (?:now|currently)${SCOPE}[.!?]$`,
	"i",
);
const HISTORICAL_POOL =
	/^(?:is there (?:recorded |audit )?evidence (?:that )?it (?:used|referenced) (?:the same|that) (?:origin )?pool|which (?:origin )?pool did it use) during (?:the )?([a-z][a-z -]{0,30})[?!.]?$/i;
const CONTEXT_SENTENCE =
	/^(?:for (?:this|the) (?:exercise|investigation|review), use |the [\w ,-]+ (?:is|are) |use (?:the|these) [\w -]+ (?:by default|as the default) |[a-z][a-z ,-]{0,100} (?:refer to|refers to|ran|was|is) )/i;
const INTERVAL =
	/^([a-z][a-z ,-]{0,100}) (?:refer to|refers to|ran|was|is) (?:on )?((?:\d{4}-\d\d-\d\d)|(?:[A-Za-z]+ \d{1,2}(?:, \d{4})?)) from (\d\d:\d\d(?::\d\d)?) (?:to|through) (\d\d:\d\d(?::\d\d)?) UTC[.]?$/i;
const MONTHS = [
	"january",
	"february",
	"march",
	"april",
	"may",
	"june",
	"july",
	"august",
	"september",
	"october",
	"november",
	"december",
];

function explicitDay(date: string, context: string): string | undefined {
	if (/^\d{4}-\d\d-\d\d$/.test(date)) return date;
	const match = /^([a-z]+) (\d{1,2})(?:, (\d{4}))?$/i.exec(date);
	if (!match) return;
	const [_, month, day, explicitYear] = match;
	const index = MONTHS.indexOf(month!.toLowerCase());
	if (index < 0) return;
	// A named interval without a year needs an explicit date with the same month and day elsewhere.
	const years = new Set(
		[...context.matchAll(new RegExp(`\\b${month} 0?${Number(day)}, (\\d{4})\\b`, "gi"))].map(item => item[1]),
	);
	const year = explicitYear ?? (years.size === 1 ? [...years][0] : undefined);
	if (!year) return;
	return `${year}-${String(index + 1).padStart(2, "0")}-${day!.padStart(2, "0")}`;
}

function namedWindow(context: string[], label: string) {
	const matches = context.flatMap(sentence => {
		const interval = INTERVAL.exec(sentence);
		if (!interval) return [];
		const labels = interval[1]!
			.toLowerCase()
			.replace(/\band\b/g, ",")
			.split(",")
			.map(item => item.trim().replace(/^the\s+/, ""));
		return labels.includes(label.toLowerCase()) ? [interval] : [];
	});
	if (matches.length !== 1) return;
	const [, , date, from, to] = matches[0]!;
	const day = explicitDay(date!, context.join(" "));
	if (!day) return;
	const toIso = (clock: string) => `${day}T${clock.length === 5 ? `${clock}:00` : clock}Z`;
	const startTime = toIso(from!);
	const endTime = toIso(to!);
	if (!wholeUtc(startTime) || !wholeUtc(endTime) || Date.parse(endTime) - Date.parse(startTime) < MIN_AUDIT_WINDOW_MS)
		return;
	return { startTime, endTime };
}

/** Keep current and recorded pool reads attached to one named HTTP load balancer. */
export function compoundAuditRequest(question?: string, activeNamespace?: string) {
	if (!question || /[`]{3}|(?:^|\n)\s*>/.test(question)) return;
	const sentences = question.trim().split(/(?<=[.!?])\s+/);
	if (sentences.length < 2) return;
	const context = sentences.slice(0, -2);
	const current = CURRENT_POOL.exec(sentences.at(-2)!);
	const typed = CURRENT_TYPED_POOL.exec(sentences.at(-2)!);
	const historical = HISTORICAL_POOL.exec(sentences.at(-1)!);
	if ((!current && !typed) || !historical || context.some(sentence => !CONTEXT_SENTENCE.test(sentence))) return;
	const name = current?.[1] ?? typed?.[2];
	const requestedKind = (current?.[2] ?? typed?.[1])?.toLowerCase();
	const explicitNamespace = (current?.[3] ?? typed?.[3])?.toLowerCase();
	const namespace = explicitNamespace ?? activeNamespace;
	if (!namespace || auditNamespaceError(namespace) || !name || name !== name.toLowerCase()) return;
	const kinds = (["http", "tcp"] as const).filter(kind => !requestedKind || kind === requestedKind);
	return {
		namespace,
		name,
		window: namedWindow(context, historical[1]!),
		probes: kinds.map(kind => ({
			kind: `${kind}_loadbalancer` as const,
			path: `/api/config/namespaces/${namespace}/${kind}_loadbalancers/${name}`,
		})),
	};
}
