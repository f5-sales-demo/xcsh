import type { SessionManager } from "../session/session-manager";
import { apiFields, apiRequestEvidence, parseApiJson, safeApiText } from "../tools/xcsh-api-presentation";
import { type ContextExecutionSnapshot, isUnchangedConsoleExecution } from "./context-execution";
import { normalizedOperationPath } from "./xcsh-api-paths";

export const SECURITY_EVENT_COLUMNS = [
	"UTC time",
	"Event type",
	"Action",
	"Request risk",
	"Request ID",
	"Signature IDs",
];
export const SECURITY_METRIC_COLUMNS = ["Series", "UTC time", "Count"];
export const SECURITY_PREVIEW_LIMIT = 10;
export const SECURITY_METRIC_LABELS = ["NAMESPACE", "VH_NAME", "SEC_EVENT_TYPE", "SRC_SITE", "SRC_INSTANCE"] as const;
export const SECURITY_METRICS_PATH = "/api/data/namespaces/{namespace}/app_security/metrics";
export const SECURITY_METRIC_AUDIT_COVERAGE =
	"Configuration audit coverage: run a separate audit query for configuration changes.";

export function securityTelemetryRoute(path: string) {
	const match =
		/^(?:\/managed_tenant\/[^/]+)?\/api\/data\/namespaces\/([^/]+)\/app_security\/(events(?:\/scroll)?|all_ns_events|metrics)\/?$/i.exec(
			normalizedOperationPath(path),
		);
	if (!match) return;
	const [, namespace, route] = match;
	return { namespace: namespace!, route: route!.toLowerCase() };
}

export interface SecurityEventPage {
	returned?: number;
	matching?: number;
	undecodable: number;
	more: boolean;
	rows: string[][];
	request?: string[];
	artifactUrl?: string;
	continuation?: string;
}

export interface SecurityMetrics {
	step?: string;
	series: number;
	points: number;
	undecodable: number;
	rows: string[][];
	request?: string[];
}

type Settings = Parameters<typeof isUnchangedConsoleExecution>[0];
type Cursor = {
	sessionId: string;
	snapshot: ContextExecutionSnapshot;
	path: string;
	namespace: string;
	request: string[];
	matching?: number;
	seen: number;
	provider: string;
	expires: number;
};

// The provider's scroll ID is valid for two minutes. Only an xcsh handle leaves this store.
const cursors = new WeakMap<SessionManager, Map<string, Cursor>>();

export function recordSecurityEventCursor(owner: SessionManager, cursor: Omit<Cursor, "expires">): string {
	const pages = cursors.get(owner) ?? new Map<string, Cursor>();
	cursors.set(owner, pages);
	const now = Date.now();
	for (const [id, previous] of pages)
		if (previous.sessionId !== cursor.sessionId || previous.expires <= now) pages.delete(id);
	if (pages.size >= 128) pages.delete(pages.keys().next().value!);
	const id = crypto.randomUUID();
	pages.set(id, { ...cursor, expires: now + 120_000 });
	return id;
}

export function takeSecurityEventCursor(owner: SessionManager, id: string, settings: Settings): Cursor | undefined {
	const pages = cursors.get(owner);
	const cursor = pages?.get(id);
	if (!cursor) return;
	pages!.delete(id);
	if (cursor.expires <= Date.now() || cursor.sessionId !== owner.getSessionId()) return;
	if (!isUnchangedConsoleExecution(settings, cursor.snapshot)) return;
	return cursor;
}

export function countLabel(value: number): string {
	return value.toLocaleString("en-US");
}

function count(value: unknown): number | undefined {
	if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return;
	const result = Number(value);
	if (Number.isSafeInteger(result) && result >= 0) return result;
}

function utc(value: unknown): string | undefined {
	const numeric = typeof value === "number" || (typeof value === "string" && /^\d{1,10}(?:\.\d+)?$/.test(value));
	const timestamp = numeric ? Number(value) * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
	if (!Number.isFinite(timestamp) || Math.abs(timestamp) > 8.64e15) return;
	return new Date(timestamp).toISOString().replace(".000Z", "Z");
}

function label(value: unknown): string | undefined {
	return typeof value === "string" && /^[\w.-]{1,64}$/.test(value) ? value : undefined;
}

function eventType(value: unknown): string | undefined {
	const kind = label(value)
		?.toLowerCase()
		.replace(/_sec_event$/, "");
	if (kind === "waf") return "WAF";
	if (kind === "ddos" || kind === "l7_ddos") return "DDoS";
	if (kind === "api") return "API";
	return kind?.replaceAll("_", " ").replace(/\b\w/g, letter => letter.toUpperCase());
}

function action(value: unknown): string | undefined {
	const kind = label(value)?.toLowerCase();
	if (kind === "block" || kind === "blocked" || kind === "deny" || kind === "denied") return "Blocked";
	if (kind === "allow" || kind === "allowed" || kind === "pass") return "Allowed";
	return kind?.replaceAll("_", " ").replace(/\b\w/g, letter => letter.toUpperCase());
}

function eventRow(raw: unknown): string[] | undefined {
	const event = apiFields(typeof raw === "string" ? parseApiJson(raw) : raw);
	if (!event) return;
	const time = utc(event.time ?? event.timestamp);
	const type = eventType(event.sec_event_type);
	const disposition = action(event.action);
	const level = label(event.req_risk)
		?.replace(/^req_risk_/i, "")
		.toLowerCase();
	const risk = level && level[0]!.toUpperCase() + level.slice(1);
	const requestId = typeof event.req_id === "string" && /^[\w-]{1,100}$/.test(event.req_id) ? event.req_id : undefined;
	const ids = Array.isArray(event.signatures)
		? event.signatures.flatMap(signature => {
				const id = apiFields(signature)?.id;
				return (typeof id === "string" || typeof id === "number") && /^\d{1,20}$/.test(String(id))
					? [String(id)]
					: [];
			})
		: [];
	if (!time && !type && !disposition && !risk && !requestId && !ids.length) return;
	return [time, type, disposition, risk, requestId, [...new Set(ids)].join(", ")].map(value => value || "—");
}

export function projectSecurityEvents(value: unknown, previous?: Pick<Cursor, "seen" | "matching">): SecurityEventPage {
	const body = apiFields(value);
	const raw = Array.isArray(body?.events) ? body.events : undefined;
	const receivedMatching = count(body?.total_hits);
	const matching = previous?.matching ?? receivedMatching;
	const returned = raw?.length ?? (matching === 0 && body?.events == null ? 0 : undefined);
	const rows =
		raw?.flatMap(item => {
			const row = eventRow(item);
			return row ? [row] : [];
		}) ?? [];
	return {
		matching,
		returned,
		undecodable: (returned ?? 0) - rows.length,
		more:
			(typeof body?.scroll_id === "string" && body.scroll_id.length > 0) ||
			body?.has_more === true ||
			(matching ?? 0) > (previous?.seen ?? 0) + (returned ?? 0),
		rows,
	};
}

export function securityEventCoverage(page: SecurityEventPage): string {
	const returned =
		page.returned === undefined ? "Returned count unavailable" : `${countLabel(page.returned)} returned`;
	const matching = page.matching === undefined ? "" : ` of ${countLabel(page.matching)} matching`;
	return returned + matching + (page.more ? " · More pages available" : "");
}

export function securityTelemetryRows(columns: readonly string[], rows: string[][]): string {
	return rows.map(row => columns.map((heading, i) => `${heading}: ${row[i]}`).join(" · ")).join("\n");
}

export function legacySecurityEventArtifact(text: string): string {
	const body = apiFields(parseApiJson(text.replace(/^\d{3}[^\n]*\n\n/, "").split("\n\n", 1)[0] ?? ""));
	const page = projectSecurityEvents(body);
	if (page.returned === undefined) return "Security event records are unavailable in the retained response.";
	const rows = securityTelemetryRows(SECURITY_EVENT_COLUMNS, page.rows);
	return [
		rows || securityEventCoverage(page),
		...(page.undecodable ? [`Undecodable rows: ${countLabel(page.undecodable)}`] : []),
	].join("\n");
}

export function validateSecurityMetricLabels(value: unknown): string | undefined {
	const body = apiFields(value);
	for (const key of ["group_by", "label_filter"] as const) {
		const entries = body?.[key];
		if (entries === undefined) continue;
		if (!Array.isArray(entries)) return `Invalid ${key}. Supply an array. No request was sent.`;
		for (const [i, entry] of entries.entries()) {
			const value = key === "group_by" ? entry : apiFields(entry)?.label;
			if (SECURITY_METRIC_LABELS.some(label => label === value)) continue;
			const field = key === "group_by" ? `${key}[${i}]` : `${key}[${i}].label`;
			return `Invalid ${field}. Use VH_NAME for virtual host or another supported label (${SECURITY_METRIC_LABELS.join(", ")}). No request was sent.`;
		}
	}
}

export function securityRequestEvidence(path: string, value: unknown): string[] {
	const body = apiFields(value);
	const start = utc(body?.start_time);
	const end = utc(body?.end_time);
	const evidence = [
		...(start || end ? [`UTC window: ${start ?? "API default"} to ${end ?? "API default"}`] : []),
		...apiRequestEvidence(path, {
			query: typeof body?.query === "string" ? body.query : undefined,
			filter: typeof body?.filter === "string" ? body.filter : undefined,
			limit: count(body?.limit),
			step: label(body?.step),
			group_by: Array.isArray(body?.group_by)
				? body.group_by.filter(entry => SECURITY_METRIC_LABELS.some(label => label === entry))
				: undefined,
		}),
	];
	if (Array.isArray(body?.label_filter)) {
		for (const raw of body.label_filter) {
			const filter = apiFields(raw);
			if (!filter || !SECURITY_METRIC_LABELS.some(label => label === filter.label)) continue;
			const op = label(filter.op) ?? "EQ";
			const value = label(filter.value);
			evidence.push(`Filter: ${filter.label} ${op}${value ? ` ${value}` : ""}`);
		}
	}
	return evidence.slice(0, 16).map(line => safeApiText(line).slice(0, 220));
}

export function projectSecurityMetrics(value: unknown): SecurityMetrics | undefined {
	const body = apiFields(value);
	if (!Array.isArray(body?.data)) return;
	const rows: string[][] = [];
	let points = 0;
	let undecodable = 0;
	for (const raw of body.data) {
		const series = apiFields(raw);
		if (!Array.isArray(series?.metric)) {
			undecodable++;
			continue;
		}
		const id = apiFields(series.id);
		const name =
			SECURITY_METRIC_LABELS.flatMap(key => {
				const value = label(id?.[key.toLowerCase()]);
				return value ? [key === "SEC_EVENT_TYPE" ? eventType(value) : value] : [];
			}).join(" · ") || "All events";
		for (const rawPoint of series.metric) {
			const point = apiFields(rawPoint);
			const timestamp = utc(point?.timestamp);
			const value = count(point?.value);
			if (!timestamp || value === undefined) {
				undecodable++;
				continue;
			}
			points++;
			if (rows.length < SECURITY_PREVIEW_LIMIT) rows.push([name, timestamp, countLabel(value)]);
		}
	}
	return {
		step: typeof body.step === "string" && /^\d{1,10}[smhd]$/.test(body.step) ? body.step : undefined,
		series: body.data.length,
		points,
		undecodable,
		rows,
	};
}
