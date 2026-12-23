import type { XcshApiToolDetails } from "../tools/xcsh-api";
import { apiFields, displayApiText, parseApiJson, safeApiText, sensitiveField } from "../tools/xcsh-api-presentation";
import { auditMatching, auditRowIdentity } from "./xcsh-audit-cursors";
import { auditRecordedReferences, readAuditRelationships } from "./xcsh-audit-relationships";
import {
	type AuditWindow,
	boundAuditWindow,
	MIN_AUDIT_WINDOW_MS,
	type SearchableAuditWindow,
	wholeUtc,
} from "./xcsh-audit-window";

export type AuditResource = { kind: string; name: string };
type Window = AuditWindow & { namespace: string };
type Outcome = "successful" | "failed" | "unknown";
export type AuditInput = Window &
	(
		| (AuditResource & { mode?: "history"; excludeEnd?: true })
		| (AuditResource & { mode: "latest"; field?: string })
		| {
				mode: "activity";
				actors?: string[];
				resources?: AuditResource[];
				outcome?: Outcome;
				groupBy?: "actor" | "resource" | "outcome";
				excludeEnd?: boolean;
				pageSize?: number;
				continue?: boolean;
		  }
	);
type FieldChange = { field: string; before?: string; after?: string };
export type AuditChange = {
	time?: string;
	actor?: string;
	operation: string;
	status?: string;
	outcome: Outcome;
	resource?: AuditResource;
	objectId?: string;
	reference: string;
	fields: FieldChange[];
	diff: "available" | "partial" | "unavailable";
};
type Coverage = "complete" | "partial" | "unavailable";
export type AuditReceipt = { path: string; status: number; requestId?: string; matching?: string };
type Problem =
	| "conflicting totals"
	| "repeated evidence"
	| "unavailable total"
	| "inconsistent row count"
	| "unreadable records"
	| "unavailable event time"
	| "missing continuation"
	| "page limit"
	| "request limit"
	| "access denied"
	| "rate limited"
	| "audit read failed"
	| "continuation expired"
	| "requested window exceeds searchable history"
	| "unranked changes";

type Scan = {
	scanned: number;
	matching?: string;
	coverage: Coverage;
	problems?: Problem[];
	changes: AuditChange[];
	pages: AuditReceipt[];
	canContinue?: boolean;
	previouslyScanned?: number;
};
type Nearby = Window &
	Omit<Scan, "changes" | "canContinue"> & {
		anchor: string;
		sameActor: AuditChange[];
		otherActors: AuditChange[];
		relationships: Awaited<ReturnType<typeof readAuditRelationships>>;
		summaryLimited?: boolean;
	};

export type XcshAuditHistory = Window &
	Scan & {
		requestedWindow?: AuditWindow;
		excludeEnd?: true;
		mode?: AuditInput["mode"];
		kind?: string;
		name?: string;
		field?: string;
		fieldCoverage?: "complete" | "partial";
		filters?: Pick<
			Extract<AuditInput, { mode: "activity" }>,
			"actors" | "resources" | "outcome" | "groupBy" | "excludeEnd"
		>;
		outcomes?: Record<Outcome, number>;
		groups?: { key: string; count: number }[];
		groupsOmitted?: number;
		omitted?: number;
		nearby?: Nearby[];
		nearbyOmitted?: number;
	};

export type AuditRead = (
	method: "GET" | "POST",
	path: string,
	payload?: unknown,
) => Promise<{ body?: Record<string, unknown>; status: number; details?: XcshApiToolDetails; limited?: boolean }>;

type Progress = {
	window?: SearchableAuditWindow;
	cursor?: string;
	scanned: number;
	matching?: string;
	seen: Set<string>;
	expires: number;
	problems: Set<Problem>;
};

export const AUDIT_SYSTEM_SCOPE_MESSAGE =
	"The system audit endpoint can span the tenant. Exact system namespace coverage is unavailable.";

const PAGE_LIMIT = 3;
const PAGE_SIZE = 100;
const CHANGE_LIMIT = 25;
const DIFF_LIMIT = 24;
const CURSOR_LIFETIME = 120_000;
const MAX_CURSORS = 16;
const MAX_CURSOR_ROWS = 3_000;
const NEARBY_SECONDS = 15 * 60;
const WRITE_OPERATION = /^(?:create|replace|update|patch|delete)$/i;
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const KIND = /^[a-z][a-z0-9_]{0,100}$/;
const FIELD = /^[a-zA-Z0-9_.-]{1,100}$/;
const ACCOUNT = /^[\p{L}\p{N}][\p{L}\p{N} ._@:+/-]{0,159}$/u;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export function auditString(record: Record<string, unknown>, field: string): string | undefined {
	const value = record[field] ?? Object.entries(record).find(([key]) => key.endsWith(`.${field}`))?.[1];
	return typeof value === "string" ? value : typeof value === "number" ? String(value) : undefined;
}

function auditKind(value: string): string {
	return value.match(/(?:^|\.)([a-z][a-z0-9_]*)\.Object$/)?.[1] ?? value.replace(/^ves_io_/, "");
}

function validResource(resource: AuditResource): boolean {
	return typeof resource?.kind === "string" && KIND.test(auditKind(resource.kind)) && NAME.test(resource.name);
}

export function sameAuditResource(a: AuditResource | undefined, b: AuditResource): boolean {
	return a?.name === b.name && a.kind === auditKind(b.kind);
}

export function auditNamespaceError(namespace: string): string | undefined {
	if (!NAME.test(namespace)) return "Provide a concrete namespace.";
	if (namespace === "system") return AUDIT_SYSTEM_SCOPE_MESSAGE;
}

function timestamp(value: string | undefined): bigint | undefined {
	const match = value?.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/);
	if (!match) return;
	if (!wholeUtc(`${match[1]}Z`)) return;
	const base = Date.parse(`${match[1]}${match[3]}`);
	if (Number.isFinite(base)) return BigInt(base) * 1_000_000n + BigInt((match[2] ?? "").padEnd(9, "0"));
}

function safeScalar(text: string) {
	return text.length <= 180 && safeApiText(text) === text && !/-----BEGIN|:\/\/[^/]*@/i.test(text);
}

function sensitiveDiffField(name: string) {
	return (
		name.split(".").some(sensitiveField) ||
		/certificate|private[_-]?key/i.test(name) ||
		/^(?:value|raw|request|response|command|script)$/i.test(name)
	);
}

function auditDiff(diff: string | undefined, field?: string): Pick<AuditChange, "fields" | "diff"> {
	const fields: FieldChange[] = [];
	if (diff && diff.length > 256_000) return { fields, diff: "unavailable" };
	let partial = false;
	let decoded = false;
	let hunk = new Map<string, FieldChange>();
	const qualifiedField = field?.includes(".") ? field : undefined;
	const parents: Record<"-" | "+", { depth: number; safe: boolean; path: string }[]> = { "-": [], "+": [] };
	const finishHunk = () => {
		fields.push(...hunk.values());
		hunk = new Map();
		parents["-"] = [];
		parents["+"] = [];
	};
	for (const line of diff?.split("\n") ?? []) {
		if (line.startsWith("@@")) {
			finishHunk();
			continue;
		}
		if (/^(?:---|\+\+\+)/.test(line)) continue;
		const changed = line[0] === "-" || line[0] === "+";
		const pair = /^[ +-](\s*)"([a-zA-Z0-9_.-]{1,100})"\s*:\s*(.*?),?\s*$/.exec(line);
		if (!pair) {
			if (changed && !/^[-+]\s*[\]}],?$/.test(line)) partial = true;
			continue;
		}
		const [, indent, name, raw] = pair;
		if (indent === undefined || !name || raw === undefined) continue;
		const sides: ("-" | "+")[] = changed ? [line[0] as "-" | "+"] : ["-", "+"];
		for (const sign of sides) {
			const stack = parents[sign];
			while (stack.length && stack.at(-1)!.depth >= indent.length) stack.pop();
			const parent = stack.at(-1);
			const path = parent ? `${parent.path}.${name}` : name;
			const safe = !sensitiveDiffField(name) && (parent?.safe ?? true);
			if (/^[[{]$/.test(raw)) {
				stack.push({ depth: indent.length, safe, path });
				partial ||= changed;
				continue;
			}
			if (!changed) continue;
			const scalar = parseApiJson(raw);
			const value = JSON.stringify(scalar);
			if (!safe || (typeof scalar === "object" && scalar !== null) || value === undefined || !safeScalar(value)) {
				partial = true;
				continue;
			}
			decoded = true;
			// XC can emit a resource's spec fields directly at the diff root.
			const flattenedSpec = !parent && indent.length <= 2 && field === `spec.${name}`;
			if (field !== undefined && field !== (qualifiedField ? path : name) && !flattenedSpec) continue;
			const side = sign === "-" ? "before" : "after";
			const key = qualifiedField ?? `${indent.length}:${name}`;
			const entry = hunk.get(key) ?? { field: name };
			if (entry[side] !== undefined) {
				partial = true;
				continue;
			}
			entry[side] = displayApiText(value);
			hunk.set(key, entry);
		}
	}
	finishHunk();
	return {
		fields: fields.slice(0, DIFF_LIMIT),
		diff:
			partial && (decoded || fields.length)
				? "partial"
				: !decoded
					? "unavailable"
					: fields.length > DIFF_LIMIT
						? "partial"
						: "available",
	};
}

export function auditChange(
	record: Record<string, unknown>,
	identity: string,
	field?: string,
): AuditChange | undefined {
	const get = (name: string) => auditString(record, name);
	const rpc = get("rpc")?.split(".").at(-1);
	// Some read RPCs use POST. Prefer the RPC to the recorded operation.
	const operation = rpc || get("oper_name");
	if (!operation || !WRITE_OPERATION.test(operation)) return;
	const name = get("object_name");
	const kind = auditKind(get("object_type") ?? "");
	const status = get("rsp_code");
	const actor = get("user");
	const time = get("time") ?? get("@timestamp");
	const objectId = get("object_uid");
	return {
		time: timestamp(time) !== undefined ? time : undefined,
		actor: actor && ACCOUNT.test(actor) && safeScalar(actor) ? actor : undefined,
		operation,
		status: status && /^[1-5]\d\d$/.test(status) ? status : undefined,
		outcome: /^2\d\d$/.test(status ?? "") ? "successful" : /^[45]\d\d$/.test(status ?? "") ? "failed" : "unknown",
		resource: name && NAME.test(name) && KIND.test(kind) ? { kind, name } : undefined,
		objectId: objectId && SAFE_ID.test(objectId) && safeScalar(objectId) ? objectId : undefined,
		reference: identity.slice(0, 16),
		...auditDiff(get("oper_diff"), field),
	};
}

function readProblem(status: number, continuation: boolean): Problem {
	if (status === 401 || status === 403) return "access denied";
	if (status === 429) return "rate limited";
	if (continuation && (status === 404 || status === 410)) return "continuation expired";
	return "audit read failed";
}

function createProgress(): Progress {
	return { scanned: 0, expires: 0, seen: new Set(), problems: new Set() };
}

async function scanAudit(
	input: Window,
	progress: Progress,
	read: AuditRead,
	select: (record: Record<string, unknown>, identity: string) => void,
	pageSize = PAGE_SIZE,
) {
	const { namespace, startTime, endTime } = input;
	const path = `/api/data/namespaces/${namespace}/audit_logs`;
	const { problems } = progress;
	const pages: AuditReceipt[] = [];
	let details: XcshApiToolDetails | undefined;
	let readable = progress.scanned > 0;
	let exhausted = false;
	let limited = false;
	for (let page = 0; page < PAGE_LIMIT; page++) {
		const cursor = progress.cursor;
		const route = cursor ? `${path}/scroll` : path;
		const result = await read(
			"POST",
			route,
			cursor
				? { namespace, scroll_id: cursor }
				: {
						namespace,
						query: "{}",
						start_time: startTime,
						end_time: endTime,
						limit: pageSize,
						sort: "DESCENDING",
						scroll: true,
					},
		);
		if (result.limited) {
			limited = true;
			break;
		}
		details ??= result.details;
		const total = auditMatching(result.body?.total_hits);
		pages.push({ path: route, status: result.status, requestId: result.details?.requestId, matching: total });
		progress.cursor = undefined;
		if (!result.body || result.status < 200 || result.status >= 300) {
			problems.add(readProblem(result.status, !!cursor));
			break;
		}
		if (total === undefined) problems.add("unavailable total");
		if (!cursor) progress.matching = total;
		else if (total !== undefined && progress.matching !== undefined && total !== progress.matching) {
			problems.add("conflicting totals");
		}
		const rows = Array.isArray(result.body.logs) ? result.body.logs : total === "0" ? [] : undefined;
		if (!rows) {
			problems.add("unreadable records");
			break;
		}
		readable = true;
		for (const row of rows) {
			const identity = auditRowIdentity(row);
			if (progress.seen.has(identity)) {
				problems.add("repeated evidence");
				continue;
			}
			progress.seen.add(identity);
			progress.scanned++;
			const entry = apiFields(typeof row === "string" ? parseApiJson(row) : row);
			if (entry) select(entry, identity);
			else problems.add("unreadable records");
		}
		if (progress.matching !== undefined && BigInt(progress.scanned) >= BigInt(progress.matching)) {
			exhausted = true;
			if (BigInt(progress.scanned) > BigInt(progress.matching)) problems.add("inconsistent row count");
			break;
		}
		if (problems.has("repeated evidence") || problems.has("conflicting totals")) break;
		if (!rows.length || typeof result.body.scroll_id !== "string" || !result.body.scroll_id) {
			problems.add("missing continuation");
			break;
		}
		if (progress.seen.size >= MAX_CURSOR_ROWS) {
			problems.add("page limit");
			break;
		}
		progress.cursor = result.body.scroll_id;
		progress.expires = Date.now() + CURSOR_LIFETIME;
	}
	const gaps = [...problems];
	if (limited) gaps.push("request limit");
	else if (progress.cursor) gaps.push("page limit");
	return {
		details,
		scan: {
			scanned: progress.scanned,
			matching: progress.matching,
			coverage: (!readable ? "unavailable" : exhausted && !gaps.length ? "complete" : "partial") as Coverage,
			pages,
			...(gaps.length > 0 && { problems: gaps }),
		},
	};
}

function inWindow(change: AuditChange, start: bigint, end: bigint, excludeEnd = false) {
	const time = timestamp(change.time);
	return time === undefined || (start <= time && (time < end || (!excludeEnd && time === end)));
}

function compareRecordedTime(a: AuditChange, b: AuditChange) {
	const x = timestamp(a.time) ?? -1n;
	const y = timestamp(b.time) ?? -1n;
	return x === y ? 0 : x > y ? -1 : 1;
}

function nearbyBounds(input: Window, anchor: AuditChange): Window {
	const time = timestamp(anchor.time)!;
	const seconds = Number(time / 1_000_000_000n);
	const rounding = time % 1_000_000_000n ? 1 : 0;
	const utc = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
	return {
		namespace: input.namespace,
		startTime: utc(Math.max(Date.parse(input.startTime), (seconds - NEARBY_SECONDS) * 1000)),
		endTime: utc(Math.min(Date.parse(input.endTime), (seconds + NEARBY_SECONDS + rounding) * 1000)),
	};
}

export function verifiedNearbyAnchor(history: XcshAuditHistory) {
	if (
		auditNamespaceError(history.namespace) ||
		history.coverage !== "complete" ||
		history.omitted ||
		history.changes.length !== 1 ||
		!history.pages.length ||
		history.pages.some(page => page.status !== 200 || !page.requestId)
	)
		return;
	const change = history.changes[0]!;
	const time = timestamp(change.time);
	const start = timestamp(history.startTime);
	const end = timestamp(history.endTime);
	if (
		time === undefined ||
		start === undefined ||
		end === undefined ||
		!change.resource ||
		!change.reference ||
		time < start ||
		time > end
	)
		return;
	const window = nearbyBounds(history, change);
	if (Date.parse(window.endTime) - Date.parse(window.startTime) < MIN_AUDIT_WINDOW_MS) return;
	return {
		window,
		event: change.reference,
		actor: change.actor,
		minute: new Date(Number(time / 1_000_000n)).toISOString().slice(11, 16),
	};
}

async function readNearby(
	input: Window,
	anchors: AuditChange[],
	recorded: Map<string, ReturnType<typeof auditRecordedReferences>>,
	read: AuditRead,
): Promise<Nearby[]> {
	const windows = new Map<string, { window: Window; scan: Omit<Scan, "changes">; changes: AuditChange[] }>();
	const nearby: Nearby[] = [];
	for (const anchor of anchors.slice(0, 2)) {
		if (!anchor.time || !anchor.resource) continue;
		const window = nearbyBounds(input, anchor);
		const key = JSON.stringify(window);
		let activity = windows.get(key);
		if (!activity) {
			const changes: AuditChange[] = [];
			const { scan } = await scanAudit(window, createProgress(), read, (record, identity) => {
				if (auditString(record, "object_namespace") !== window.namespace) return;
				const change = auditChange(record, identity);
				if (change) {
					changes.push(change);
					rememberReferences(change, record, window.namespace, recorded);
				}
			});
			activity = { window, scan, changes };
			windows.set(key, activity);
		}
		const time = timestamp(anchor.time)!;
		const duration = BigInt(NEARBY_SECONDS) * 1_000_000_000n;
		const events = activity.changes
			.filter(
				change =>
					change.time &&
					inWindow(change, time - duration, time + duration) &&
					change.reference !== anchor.reference,
			)
			.sort(compareRecordedTime);
		const sameActor = events.filter(change => anchor.actor !== undefined && change.actor === anchor.actor);
		const others = events.filter(change => anchor.actor && change.actor && change.actor !== anchor.actor);
		const relationships = await readAuditRelationships(
			window.namespace,
			{ ...anchor, resource: anchor.resource },
			events,
			others,
			recorded,
			read,
		);
		const otherActors = others.filter(change =>
			relationships.links.some(link => sameAuditResource(change.resource, link.resource)),
		);
		nearby.push({
			...window,
			...activity.scan,
			anchor: anchor.reference,
			sameActor: sameActor.slice(0, 10),
			otherActors: otherActors.slice(0, 10),
			relationships,
			...((sameActor.length > 10 || otherActors.length > 10) && { summaryLimited: true }),
		});
	}
	return nearby;
}

export class XcshAuditInvestigation {
	#pending = new Map<string, Progress>();

	async read(
		input: AuditInput,
		scope: string,
		read: AuditRead,
		now = Date.now(),
	): Promise<{ history: XcshAuditHistory; details?: XcshApiToolDetails } | { error: string }> {
		const { namespace, startTime: requestedStart, endTime: requestedEnd } = input;
		const namespaceError = auditNamespaceError(namespace);
		if (namespaceError) return { error: namespaceError };
		if (!wholeUtc(requestedStart) || !wholeUtc(requestedEnd) || requestedStart >= requestedEnd) {
			return { error: "Use increasing UTC timestamps (YYYY-MM-DDTHH:mm:ssZ)." };
		}
		if (
			(input.mode === "latest" || input.mode === "activity") &&
			Date.parse(requestedEnd) - Date.parse(requestedStart) < MIN_AUDIT_WINDOW_MS
		) {
			return { error: "XC audit queries require a window of at least ten seconds." };
		}
		const activity = input.mode === "activity" ? input : undefined;
		const target = input.mode !== "activity" ? input : undefined;
		const exclusiveHistory = target?.mode !== "latest" && target?.excludeEnd;
		const field = input.mode === "latest" ? input.field : undefined;
		if (target && !validResource(target)) {
			return { error: "Provide the exact object kind, name, and concrete namespace." };
		}
		if (field !== undefined && (!FIELD.test(field) || sensitiveDiffField(field))) {
			return { error: "Provide one non-sensitive field name or dotted field path." };
		}
		if (
			activity &&
			((activity.actors &&
				(!activity.actors.length ||
					activity.actors.length > 10 ||
					activity.actors.some(actor => !ACCOUNT.test(actor) || !safeScalar(actor)))) ||
				(activity.resources &&
					(!activity.resources.length ||
						activity.resources.length > 10 ||
						activity.resources.some(resource => !validResource(resource)))) ||
				(activity.outcome !== undefined && !["successful", "failed", "unknown"].includes(activity.outcome)) ||
				(activity.pageSize !== undefined &&
					(!Number.isInteger(activity.pageSize) || activity.pageSize < 1 || activity.pageSize > PAGE_SIZE)))
		)
			return {
				error: "Use up to ten exact actors and ten exact resources with a supported outcome. Page size must be 1 to 100.",
			};
		const filters = activity && {
			actors: activity.actors,
			resources: activity.resources?.map(resource => ({ kind: auditKind(resource.kind), name: resource.name })),
			outcome: activity.outcome,
			groupBy: activity.groupBy,
			excludeEnd: activity.excludeEnd,
		};

		const key = JSON.stringify([scope, namespace, requestedStart, requestedEnd, filters, activity?.pageSize]);
		const previous = this.#pending.get(key);
		if (activity?.continue && (!previous || previous.expires <= Date.now())) {
			this.#pending.delete(key);
			return { error: "No active audit continuation for this scope and window. Start a fresh audit read." };
		}
		this.#pending.delete(key);
		const progress = activity?.continue ? previous! : createProgress();
		const window = progress.window ?? boundAuditWindow({ startTime: requestedStart, endTime: requestedEnd }, now);
		if ("error" in window) return window;
		progress.window = window;
		const { startTime, endTime } = window;
		if (window.requestedWindow) progress.problems.add("requested window exceeds searchable history");
		const previouslyScanned = progress.scanned;
		const changes: AuditChange[] = [];
		const recorded = new Map<string, ReturnType<typeof auditRecordedReferences>>();
		const start = timestamp(startTime)!;
		const end = timestamp(endTime)!;
		const { scan, details } = await scanAudit(
			{ namespace, startTime, endTime },
			progress,
			read,
			(record, identity) => {
				if (auditString(record, "object_namespace") !== namespace) return;
				const change = auditChange(record, identity, field);
				if (!change || (target && !sameAuditResource(change.resource, target))) return;
				if (filters?.actors && !filters.actors.some(actor => actor === change.actor)) return;
				if (filters?.resources && !filters.resources.some(resource => sameAuditResource(change.resource, resource)))
					return;
				if (filters?.outcome && change.outcome !== filters.outcome) return;
				if ((activity || exclusiveHistory) && !change.time) {
					progress.problems.add("unavailable event time");
					return;
				}
				if (
					(activity || input.mode === "latest" || exclusiveHistory) &&
					!inWindow(change, start, end, exclusiveHistory || filters?.excludeEnd)
				)
					return;
				changes.push(change);
				if (input.mode === "latest") rememberReferences(change, record, namespace, recorded);
			},
			activity?.pageSize,
		);
		if (activity && progress.cursor) {
			this.#pending.set(key, progress);
			while (this.#pending.size > MAX_CURSORS) this.#pending.delete(this.#pending.keys().next().value!);
		}
		const history: XcshAuditHistory = {
			namespace,
			...window,
			...(exclusiveHistory && { excludeEnd: true as const }),
			mode: input.mode,
			field,
			filters,
			...(target && { kind: auditKind(target.kind), name: target.name }),
			...scan,
			changes,
			...(activity && { canContinue: !!progress.cursor, ...(previouslyScanned > 0 && { previouslyScanned }) }),
		};
		if (input.mode === "activity" || input.mode === "latest") {
			changes.sort(compareRecordedTime);
			history.outcomes = { successful: 0, failed: 0, unknown: 0 };
			for (const change of changes) history.outcomes[change.outcome]++;
		}
		if (activity?.groupBy) {
			const counts = new Map<string, number>();
			for (const change of changes) {
				const group =
					activity.groupBy === "actor"
						? change.actor
						: activity.groupBy === "outcome"
							? change.outcome
							: change.resource && `${change.resource.kind}/${change.resource.name}`;
				const key = group ?? "Unavailable";
				counts.set(key, (counts.get(key) ?? 0) + 1);
			}
			history.groups = [...counts]
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
				.slice(0, CHANGE_LIMIT)
				.map(([key, count]) => ({ key, count }));
			if (counts.size > CHANGE_LIMIT) history.groupsOmitted = counts.size - CHANGE_LIMIT;
		}
		if (input.mode === "latest") {
			const successful = changes.filter(change => change.outcome === "successful");
			const ranked = successful.filter(change => change.time && (!field || change.fields.length));
			const latest = ranked[0];
			const latestTime = timestamp(latest?.time);
			history.changes = latest ? ranked.filter(change => timestamp(change.time) === latestTime) : [];
			if (successful.some(change => !change.time)) markPartial(history, "unranked changes");
			if (field) {
				history.fieldCoverage = successful.some(
					change => change.diff !== "available" && (!latest || compareRecordedTime(change, latest) <= 0),
				)
					? "partial"
					: "complete";
			}
			if (latest && !scan.problems?.includes("rate limited") && !scan.problems?.includes("request limit")) {
				history.nearby = await readNearby({ ...input, startTime, endTime }, history.changes, recorded, read);
				if (history.changes.length > history.nearby.length)
					history.nearbyOmitted = history.changes.length - history.nearby.length;
			}
		}
		if (history.changes.length > CHANGE_LIMIT) {
			history.omitted = history.changes.length - CHANGE_LIMIT;
			history.changes = history.changes.slice(0, CHANGE_LIMIT);
			if (!input.mode || input.mode === "history") markPartial(history);
		}
		return { history, details };
	}
}

function markPartial(history: XcshAuditHistory, reason?: Problem) {
	if (history.coverage === "complete") history.coverage = "partial";
	if (reason) {
		history.problems ??= [];
		history.problems.push(reason);
	}
}

function rememberReferences(
	change: AuditChange,
	record: Record<string, unknown>,
	namespace: string,
	recorded: Map<string, ReturnType<typeof auditRecordedReferences>>,
) {
	if (!change.resource || change.outcome !== "successful") return;
	const references = auditRecordedReferences(
		auditString(record, "oper_diff"),
		change.resource,
		namespace,
		change.operation,
	);
	if (references.length) recorded.set(change.reference, references);
}
