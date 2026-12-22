export type AuditWindow = { startTime: string; endTime: string };

const RETENTION_MS = 720 * 60 * 60 * 1000;
const MIN_WINDOW_MS = 10_000;

export function boundAuditWindow(
	window: AuditWindow,
	now: number,
): (AuditWindow & { requestedWindow?: AuditWindow }) | { error: string } {
	const start = Date.parse(window.startTime);
	const end = Date.parse(window.endTime);
	if (end - start <= RETENTION_MS) return window;

	const current = Math.floor(now / 1000) * 1000;
	const searchableStart = Math.max(start, current - RETENTION_MS);
	const searchableEnd = Math.min(end, current);
	if (searchableEnd - searchableStart < MIN_WINDOW_MS) {
		return {
			error: "XC accepts up to 720 hours per audit request. This window overlaps the last 30 days by less than ten seconds. Choose a window with at least ten seconds of retained history.",
		};
	}
	const utc = (value: number) => new Date(value).toISOString().replace(".000Z", "Z");
	return {
		startTime: utc(searchableStart),
		endTime: utc(searchableEnd),
		requestedWindow: window,
	};
}
