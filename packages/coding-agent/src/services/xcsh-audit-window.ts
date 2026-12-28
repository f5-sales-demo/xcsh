import type { ActiveHumanInput } from "../tools";

export type AuditWindow = { startTime: string; endTime: string };

const HOUR_MS = 60 * 60 * 1000;
const RETENTION_MS = 720 * HOUR_MS;
const MIN_WINDOW_MS = 10_000;

function utc(value: number): string {
	return new Date(value).toISOString().replace(".000Z", "Z");
}

export function lastHourAuditWindow(input?: ActiveHumanInput): AuditWindow | { error: string } | undefined {
	if (
		!input ||
		!/^what (?:configuration )?changed (?:in|over|during) (?:the )?(?:last|past) hour[?!.]*$/i.test(input.text.trim())
	)
		return;

	const end = Math.floor(input.timestamp / 1000) * 1000;
	const start = end - HOUR_MS;
	if (!Number.isFinite(new Date(start).getTime()) || !Number.isFinite(new Date(end).getTime())) {
		return { error: "The admission clock for this turn is unavailable. Ask for the audit start and end in UTC." };
	}
	return { startTime: utc(start), endTime: utc(end) };
}

export function boundAuditWindow(
	window: AuditWindow,
	now: number,
	intersect = false,
): (AuditWindow & { requestedWindow?: AuditWindow }) | { error: string } {
	const start = Date.parse(window.startTime);
	const end = Date.parse(window.endTime);
	if (!intersect && end - start <= RETENTION_MS) return window;

	const current = Math.floor(now / 1000) * 1000;
	const searchableStart = Math.max(start, current - RETENTION_MS);
	const searchableEnd = Math.min(end, current);
	if (searchableEnd - searchableStart < MIN_WINDOW_MS) {
		return {
			error: "XC accepts up to 720 hours per audit request. This window overlaps the last 30 days by less than ten seconds. Choose a window with at least ten seconds of retained history.",
		};
	}
	if (start === searchableStart && end === searchableEnd) return window;
	return {
		startTime: utc(searchableStart),
		endTime: utc(searchableEnd),
		requestedWindow: window,
	};
}

export type AuditActivityQuery = AuditWindow & { tenantWide?: true };

export function isUtcAuditTime(value: string): boolean {
	return (
		/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) &&
		Number.isFinite(Date.parse(value)) &&
		utc(Date.parse(value)) === value
	);
}

const tenantWideScope =
	/\s+(?:(?:across|in|for) all namespaces|(?:in|for) (?:the )?system(?: namespace)?|(?:for )?(?:tenant[- ]wide(?: activity)?|system activity))$/i;

const tenantWideAudit = /\b(?:tenant[- ]wide|system) (?=(?:xc )?audit logs?\b)/i;

export function requestsTenantAudit(question: string): boolean {
	return question
		.split(/[?!;\n]/)
		.some(clause => tenantWideScope.test(clause.trim().replace(/\.$/, "")) || tenantWideAudit.test(clause));
}

export function prepareAuditActivity(
	question: string,
	timestamp: number,
): { query: AuditActivityQuery; remainder?: string } | { error: string } | undefined {
	const [first, ...rest] = question.trim().split(/(?:[?!.]\s+|;\s*|\n+|,?\s+and then\s+)(?=\S)/i);
	const text = first!.trim().replace(/[?!.]+$/, "");
	const tenantWide = tenantWideScope.test(text) || tenantWideAudit.test(text);
	const scoped = text.replace(tenantWideScope, "").replace(tenantWideAudit, "");
	const auditLog =
		/^(?:please |can you )?(?:check|read|review) (?:the )?(?:xc )?audit logs? (.+) and summarize (?:which users (?:are changing things|changed (?:the )?configuration)|who changed what)$/i;
	const changed = /^(?:please )?(?:summarize )?who changed (?:what|(?:the )?(?:xc )?configuration) (.+)$/i;
	const time = (auditLog.exec(scoped) ?? changed.exec(scoped))?.[1];
	if (!time) return;
	const absolute = /^from (\S+) to (\S+)$/i.exec(time);
	let window: AuditWindow;
	if (/^(?:from|in|over|during) (?:the )?(?:past|last) (?:3|three) days$/i.test(time)) {
		const end = Math.floor(timestamp / 1000) * 1000;
		const start = end - 72 * HOUR_MS;
		if (!Number.isFinite(new Date(start).getTime()) || !Number.isFinite(new Date(end).getTime()))
			return { error: "The admission clock for this turn is unavailable. Provide the audit start and end in UTC." };
		window = { startTime: utc(start), endTime: utc(end) };
	} else if (absolute && isUtcAuditTime(absolute[1]!) && isUtcAuditTime(absolute[2]!)) {
		window = { startTime: absolute[1]!, endTime: absolute[2]! };
	} else return;
	return {
		query: { ...window, ...(tenantWide && { tenantWide: true }) },
		...(rest.length && { remainder: rest.join("\n") }),
	};
}
