import { createHash } from "node:crypto";
import { apiFields, parseApiJson } from "../tools/xcsh-api-presentation";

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
	value: string;
	expires: number;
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

function canonicalRow(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalRow);
	const object = apiFields(value);
	if (!object) return value;
	return Object.fromEntries(
		Object.keys(object)
			.sort()
			.map(key => [key, canonicalRow(object[key])]),
	);
}

export function auditRowIdentity(row: unknown): string {
	const decoded = typeof row === "string" ? (parseApiJson(row) ?? row) : row;
	// XC may reuse a message type UUID across unrelated audit events.
	return digest(`row:${JSON.stringify(canonicalRow(decoded))}`);
}

/** Keep bounded lineage and opaque XC cursors in memory. */
export class XcshAuditCursors {
	#cursors = new Map<string, Cursor>();

	lookup(cursor: unknown): Cursor | undefined {
		if (typeof cursor !== "string" || !cursor) return;
		const key = digest(cursor);
		const entry = this.#cursors.get(key);
		if (entry && entry.expires > Date.now()) return entry;
		this.#cursors.delete(key);
	}

	resume(scope: string, startTime: unknown, endTime: unknown): Cursor | undefined {
		if (typeof startTime !== "string" || typeof endTime !== "string") return;
		const matches = [...this.#cursors.values()].filter(
			entry =>
				entry.scope === scope &&
				entry.startTime === startTime &&
				entry.endTime === endTime &&
				entry.expires > Date.now(),
		);
		if (matches.length === 1) return matches[0];
	}

	consume(cursor: Cursor) {
		this.#cursors.delete(digest(cursor.value));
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
			this.#cursors.set(key, {
				value: response.scroll_id,
				expires: Date.now() + 120_000,
				scope,
				startTime,
				endTime,
				initialMatching,
				rows,
			});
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
