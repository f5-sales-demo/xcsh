import type { AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import type { XcshApiToolDetails } from "../tools/xcsh-api";
import { apiFields, displayApiText, parseApiJson } from "../tools/xcsh-api-presentation";
import { auditMatching, auditRowIdentity } from "./xcsh-audit-cursors";
import { type AuditWindow, boundAuditWindow, isUtcAuditTime } from "./xcsh-audit-window";

type AuditInput = AuditWindow & { namespace: string; kind: string; name: string };
type ApiResult = AgentToolResult<XcshApiToolDetails> & { isError?: boolean };
type AuditResponse = { body?: unknown; status: number; requestId?: string };
type Read = (path: string, payload: unknown) => Promise<ApiResult | AuditResponse>;
type FieldChange = { field: string; before?: string; after?: string };
type Change = {
	time?: string;
	actor?: string;
	operation: string;
	status?: string;
	fields: FieldChange[];
	diff: "available" | "partial" | "unavailable";
};

export type XcshAuditHistory = AuditInput & {
	requestedWindow?: AuditWindow;
	scanned: number;
	matching?: string;
	coverage: "complete" | "partial" | "unavailable";
	problems?: (
		| "conflicting totals"
		| "repeated evidence"
		| "unavailable total"
		| "inconsistent row count"
		| "requested window exceeds searchable history"
	)[];
	changes: Change[];
	pages: { path: string; status: number; requestId?: string; matching?: string }[];
};

const PAGE_LIMIT = 3;
const PAGE_SIZE = 100;
const CHANGE_LIMIT = 25;
const DIFF_LIMIT = 24;
const WRITE_OPERATION = /^(?:create|replace|update|patch|delete)$/i;
const SENSITIVE_FIELD =
	/headers?|pass(?:word|phrase)|token|credential|secret|cookie|authorization|(?:private|api)[_-]?key|certificate/i;

export function auditString(record: Record<string, unknown>, field: string): string | undefined {
	const value = record[field] ?? Object.entries(record).find(([key]) => key.endsWith(`.${field}`))?.[1];
	return typeof value === "string" ? value : typeof value === "number" ? String(value) : undefined;
}

export function auditKind(value: string): string {
	return value.match(/(?:^|\.)([a-z][a-z0-9_]*)\.Object$/)?.[1] ?? value.replace(/^ves_io_/, "");
}

export function recordedAuditOperation(record: Record<string, unknown>): string | undefined {
	// Audit reads can use POST. Prefer RPC evidence, with an operation fallback for older rows.
	return auditString(record, "rpc")?.split(".").at(-1) || auditString(record, "oper_name");
}

export function isAuditWrite(operation: string): boolean {
	return WRITE_OPERATION.test(operation);
}

function auditChange(record: Record<string, unknown>, input: AuditInput): Change | undefined {
	const field = (name: string) => auditString(record, name);
	const recordedKind = field("object_type");
	if (
		field("object_namespace") !== input.namespace ||
		field("object_name") !== input.name ||
		!recordedKind ||
		auditKind(recordedKind) !== auditKind(input.kind)
	)
		return;
	const operation = recordedAuditOperation(record);
	if (!operation || !isAuditWrite(operation)) return;

	const diff = field("oper_diff");
	const fields: FieldChange[] = [];
	let partial = false;
	let hunk = new Map<string, FieldChange>();
	const finishHunk = () => {
		fields.push(...hunk.values());
		hunk = new Map();
	};
	for (const line of diff?.split("\n") ?? []) {
		if (line.startsWith("@@")) finishHunk();
		if (!/^[+-](?![+-])/.test(line)) continue;
		const pair = /^([+-])(\s*)"([a-zA-Z0-9_.-]{1,100})"\s*:\s*(.+?),?\s*$/.exec(line);
		if (!pair) {
			if (!/^[-+]\s*[\]}],?$/.test(line)) partial = true;
			continue;
		}
		const [, sign, indent, name, raw] = pair;
		const scalar = parseApiJson(raw);
		if (SENSITIVE_FIELD.test(name) || (typeof scalar === "object" && scalar !== null) || scalar === undefined) {
			partial = true;
			continue;
		}
		const side = sign === "-" ? "before" : "after";
		const key = `${indent.length}:${name}`;
		const value = hunk.get(key) ?? { field: name };
		if (value[side] !== undefined) {
			partial = true;
			continue;
		}
		const text = JSON.stringify(scalar);
		if (text.length > 180 || /-----BEGIN|:\/\/[^/]*@/i.test(text)) {
			partial = true;
			continue;
		}
		value[side] = displayApiText(text);
		hunk.set(key, value);
	}
	finishHunk();
	return {
		time: displayApiText(field("time") ?? field("@timestamp") ?? "") || undefined,
		actor: displayApiText(field("user") ?? "") || undefined,
		operation,
		status: displayApiText(field("rsp_code") ?? "") || undefined,
		fields: fields.slice(0, DIFF_LIMIT),
		diff: !fields.length ? "unavailable" : partial || fields.length > DIFF_LIMIT ? "partial" : "available",
	};
}

export async function readXcshAuditHistory(
	input: AuditInput,
	read: Read,
	now = Date.now(),
	options?: { intersectRetention: boolean; accept?: (record: Record<string, unknown>) => boolean },
): Promise<{ history: XcshAuditHistory; details?: XcshApiToolDetails } | { error: string }> {
	const { namespace, kind, name, startTime, endTime } = input;
	const identity = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
	if (
		!identity.test(namespace) ||
		namespace === "system" ||
		!identity.test(name) ||
		!/^[a-z][a-z0-9_]{0,100}$/.test(auditKind(kind))
	) {
		return { error: "Provide the exact object kind, name, and concrete namespace." };
	}
	if (!isUtcAuditTime(startTime) || !isUtcAuditTime(endTime) || startTime >= endTime) {
		return { error: "Use increasing UTC timestamps (YYYY-MM-DDTHH:mm:ssZ)." };
	}

	const window = boundAuditWindow({ startTime, endTime }, now, options?.intersectRetention);
	if ("error" in window) return window;

	const path = `/api/data/namespaces/${namespace}/audit_logs`;
	const history: XcshAuditHistory = {
		...input,
		...window,
		kind: auditKind(kind),
		scanned: 0,
		coverage: "unavailable",
		changes: [],
		pages: [],
	};
	let details: XcshApiToolDetails | undefined;
	let cursor: string | undefined;
	let unreadable = 0;
	const seen = new Set<string>();
	const problems = new Set<NonNullable<XcshAuditHistory["problems"]>[number]>();
	if (window.requestedWindow) problems.add("requested window exceeds searchable history");
	for (let page = 0; page < PAGE_LIMIT; page++) {
		const route = cursor ? `${path}/scroll` : path;
		const result = await read(
			route,
			cursor
				? { namespace, scroll_id: cursor }
				: {
						namespace,
						query: "{}",
						start_time: window.startTime,
						end_time: window.endTime,
						limit: PAGE_SIZE,
						sort: "DESCENDING",
						scroll: true,
					},
		);
		if ("content" in result) details ??= result.details;
		const exchange: XcshAuditHistory["pages"][number] = {
			path: route,
			status: "content" in result ? (result.details?.status ?? 0) : result.status,
			requestId: "content" in result ? result.details?.requestId : result.requestId,
		};
		history.pages.push(exchange);
		const text = "content" in result ? result.content[0] : undefined;
		const body =
			"content" in result
				? !result.isError && text?.type === "text" && apiFields(parseApiJson(text.text.split("\n\n", 3)[1] ?? ""))
				: result.status === 200 && apiFields(result.body);
		if (!body) break;
		const total = auditMatching(body.total_hits);
		exchange.matching = total;
		if (total === undefined) problems.add("unavailable total");
		if (page === 0) history.matching = total;
		else if (total !== undefined && history.matching !== undefined && total !== history.matching) {
			problems.add("conflicting totals");
		}
		const rows = Array.isArray(body.logs) ? body.logs : total === "0" ? [] : undefined;
		if (!rows) break;
		history.coverage = "partial";
		for (const row of rows) {
			const identity = auditRowIdentity(row);
			if (seen.has(identity)) {
				problems.add("repeated evidence");
				continue;
			}
			seen.add(identity);
			history.scanned++;
			const entry = apiFields(typeof row === "string" ? parseApiJson(row) : row);
			if (!entry || (options?.accept && !options.accept(entry))) {
				unreadable++;
				continue;
			}
			const change = auditChange(entry, input);
			if (change) history.changes.push(change);
		}
		cursor = typeof body.scroll_id === "string" && body.scroll_id ? body.scroll_id : undefined;
		if (history.matching !== undefined && BigInt(history.scanned) >= BigInt(history.matching)) {
			if (BigInt(history.scanned) > BigInt(history.matching)) problems.add("inconsistent row count");
			if (!problems.size && !unreadable && history.changes.length <= CHANGE_LIMIT) history.coverage = "complete";
			break;
		}
		if (problems.has("repeated evidence") || problems.has("conflicting totals")) break;
		if (!cursor || !rows.length || history.changes.length >= CHANGE_LIMIT) break;
	}
	history.changes = history.changes.slice(0, CHANGE_LIMIT);
	if (problems.size) history.problems = [...problems];
	return { history, details };
}
