import { createHash } from "node:crypto";

type Fields = Record<string, unknown>;

export type XcshAuditContinuation = {
	startTime?: string;
	endTime?: string;
	initialMatching?: string;
	pageMatching?: string;
	coverage: "partial" | "unverified";
	note?: "conflicting totals" | "repeated evidence" | "unverified cursor" | "unavailable total";
};

type Cursor = {
	scope: string;
	startTime?: string;
	endTime?: string;
	initialMatching?: string;
	rows: Set<string>;
};

const MAX_CURSORS = 16;
const MAX_ROWS = 1_000;

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

export function auditMatching(value: unknown): string | undefined {
	if (typeof value === "string" && /^\d+$/.test(value)) return value.replace(/^0+(?=\d)/, "");
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
}

export function auditRowIdentity(row: unknown): string {
	return digest(typeof row === "string" ? row : (JSON.stringify(row) ?? ""));
}

/** Keep only bounded lineage in memory. The XC cursor itself stays in the response. */
export class XcshAuditCursors {
	#cursors = new Map<string, Cursor>();

	lookup(cursor: unknown): Cursor | undefined {
		if (typeof cursor === "string" && cursor) return this.#cursors.get(digest(cursor));
	}

	record(
		scope: string,
		request: Fields | undefined,
		response: Fields,
		isContinuation: boolean,
		previous?: Cursor,
	): XcshAuditContinuation {
		const total = auditMatching(response.total_hits);
		const startTime =
			previous?.startTime ?? (typeof request?.start_time === "string" ? request.start_time : undefined);
		const endTime = previous?.endTime ?? (typeof request?.end_time === "string" ? request.end_time : undefined);
		const initialMatching = previous ? previous.initialMatching : total;
		const rows = new Set(previous?.rows);
		let repeated = false;
		for (const row of Array.isArray(response.logs) ? response.logs : []) {
			const key = auditRowIdentity(row);
			repeated ||= rows.has(key);
			if (rows.size < MAX_ROWS) rows.add(key);
		}
		if ((!isContinuation || previous) && typeof response.scroll_id === "string" && response.scroll_id) {
			const key = digest(response.scroll_id);
			this.#cursors.delete(key);
			this.#cursors.set(key, { scope, startTime, endTime, initialMatching, rows });
			if (this.#cursors.size > MAX_CURSORS) {
				const oldest = this.#cursors.keys().next().value;
				if (oldest !== undefined) this.#cursors.delete(oldest);
			}
		}
		const note = !previous
			? "unverified cursor"
			: total === undefined || initialMatching === undefined
				? "unavailable total"
				: total !== initialMatching
					? "conflicting totals"
					: repeated
						? "repeated evidence"
						: undefined;
		return {
			startTime,
			endTime,
			initialMatching: previous?.initialMatching,
			pageMatching: total,
			coverage: previous ? "partial" : "unverified",
			note,
		};
	}
}

export function auditContinuationLines(value: XcshAuditContinuation): string[] {
	const lines = [
		`Continuation coverage: ${value.coverage}${value.note ? ` · ${value.note}` : ""}`,
		`Initial matching: ${value.initialMatching ?? "unavailable"} · This page matching: ${value.pageMatching ?? "unavailable"}`,
	];
	if (value.startTime && value.endTime) lines.push(`Original UTC window: ${value.startTime} to ${value.endTime}`);
	return lines;
}
