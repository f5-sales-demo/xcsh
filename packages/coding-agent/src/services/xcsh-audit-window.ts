import type { ActiveHumanInput } from "../tools";

export type AuditWindow = { startTime: string; endTime: string };
export type SearchableAuditWindow = AuditWindow & { requestedWindow?: AuditWindow };

const HOUR_MS = 60 * 60 * 1000;
const RETENTION_HOURS = 720;
const RETENTION_MS = RETENTION_HOURS * HOUR_MS;
export const MIN_AUDIT_WINDOW_MS = 10_000;

const AGE_HOURS: Record<string, number> = { hour: 1, day: 24, week: 168, month: 672, year: 8760 };
const AGE_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** Recognize a standalone attribution question whose relative age is wholly outside retention. */
export function isExpiredAuditQuestion(input?: ActiveHumanInput): boolean {
	const text = input?.text.trim();
	if (!text) return false;
	const match =
		/(?:^|[.!]\s+)(?:who (?:last )?changed [\w.-]+|what (?:configuration )?changed(?: (?:in|on|to) [\w.-]+)?) (\d+|[a-z]+) (hour|day|week|month|year)s? ago[?!.]*$/i.exec(
			text,
		);
	if (!match) return false;
	const preface = text.slice(0, match.index);
	if (
		preface.includes("?") ||
		/(?:^|[.!]\s+)(?:please )?(?:show|list|read|check|find|audit|compare|run|update|delete)\b/i.test(preface)
	)
		return false;

	const amount = match[1]!.toLowerCase();
	const count = /^\d+$/.test(amount) ? Number(amount) : AGE_WORDS.indexOf(amount);
	// A month can be shorter than 30 days. Only rule out dates even at the shortest age.
	return Number.isSafeInteger(count) && count * AGE_HOURS[match[2]!.toLowerCase()]! > RETENTION_HOURS;
}

function utc(value: number): string {
	return new Date(value).toISOString().replace(".000Z", "Z");
}

export function wholeUtc(value: string): boolean {
	return (
		/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) &&
		Number.isFinite(Date.parse(value)) &&
		utc(Date.parse(value)) === value
	);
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

export function boundAuditWindow(window: AuditWindow, now: number): SearchableAuditWindow | { error: string } {
	const start = Date.parse(window.startTime);
	const end = Date.parse(window.endTime);
	if (end - start <= RETENTION_MS) return window;

	const current = Math.floor(now / 1000) * 1000;
	const searchableStart = Math.max(start, current - RETENTION_MS);
	const searchableEnd = Math.min(end, current);
	if (searchableEnd - searchableStart < MIN_AUDIT_WINDOW_MS) {
		return {
			error: "XC accepts up to 720 hours per audit request. This window overlaps the last 30 days by less than ten seconds. Choose a window with at least ten seconds of retained history.",
		};
	}
	return {
		startTime: utc(searchableStart),
		endTime: utc(searchableEnd),
		requestedWindow: window,
	};
}
