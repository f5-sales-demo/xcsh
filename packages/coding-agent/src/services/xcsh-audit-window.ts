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
