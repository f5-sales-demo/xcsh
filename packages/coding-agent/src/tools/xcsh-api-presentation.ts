import type { XcshQueryKind } from "../services/xcsh-api-paths";

type Fields = Record<string, unknown>;

export function apiFields(value: unknown): Fields | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : undefined;
}

export function parseApiJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

export function displayApiText(text: string, limit = 180): string {
	const clean = text
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
		.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.trim();
	return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

function scalar(value: unknown): string | undefined {
	if (typeof value === "string") return displayApiText(value) || undefined;
	if (typeof value === "boolean" || typeof value === "number") return String(value);
}

function firstField(row: Fields, keys: readonly string[]): string | undefined {
	return keys.map(key => scalar(row[key])).find(value => value !== undefined);
}

function timestamp(value: unknown): string | undefined {
	const display = scalar(value);
	if (!display) return;
	const n = Number(display);
	if (!Number.isFinite(n)) return display;
	// The metrics API emits Unix timestamps. Logs can use seconds, milliseconds, or nanoseconds.
	const ms = n >= 1e17 ? n / 1e6 : n >= 1e14 ? n / 1e3 : n >= 1e11 ? n : n * 1e3;
	const date = new Date(ms);
	return Number.isNaN(date.getTime()) ? display : date.toISOString().replace(".000Z", "Z");
}

function dateField(row: Fields, keys: readonly string[]): string | undefined {
	return keys.map(key => timestamp(row[key])).find(value => value !== undefined);
}

function appendField(lines: string[], label: string, value: string | undefined): void {
	if (value !== undefined) lines.push(`${label}: ${value}`);
}

function boundRows(lines: string[], total: number, shown: number, noun: string): void {
	if (shown < total) lines.push(`… ${total - shown} more ${noun}`);
}

const RECORDS = {
	events: { field: "events", label: "Security events", item: "Event" },
	incidents: { field: "incidents", label: "Security incidents", item: "Incident" },
	access: { field: "logs", label: "Access logs", item: "Log" },
	audit: { field: "logs", label: "Audit records", item: "Audit" },
	suspicious: { field: "logs", label: "Suspicious-user logs", item: "Log" },
	alerts: { field: "alerts", label: "Alerts", item: "Alert" },
} as const;

const APP_FIELDS = ["vh_name", "virtual_host", "load_balancer", "application", "app"];
const TIME_FIELDS = ["time", "timestamp", "last_event_time", "start_time", "startsAt", "event_time", "created_at"];
const TYPE_FIELDS = ["sec_event_type", "sec_event_name", "event_type", "incident_type", "classification", "type"];

function signatureNames(record: Fields): string | undefined {
	const signatures = record.signatures ?? record.signature_names ?? record.signature ?? record.attack_signatures;
	const entries = Array.isArray(signatures) ? signatures : [signatures];
	const names = entries.slice(0, 5).flatMap(entry => {
		const details = apiFields(entry);
		const name = details ? firstField(details, ["name", "signature_name", "signature_id", "id"]) : scalar(entry);
		return name ? [name] : [];
	});
	return names.length ? names.join(", ") + (entries.length > 5 ? ` … (${entries.length - 5} more)` : "") : undefined;
}

function latency(record: Fields): string | undefined {
	for (const [key, unit] of [
		["latency_ms", "ms"],
		["duration_ms", "ms"],
		["request_time_ms", "ms"],
		["rtt_upstream_seconds", "s"],
		["time_to_first_byte", undefined],
		["latency", undefined],
		["duration", undefined],
	] as const) {
		const value = scalar(record[key]);
		if (value !== undefined) return unit ? `${value} ${unit}` : `${value} (unit unavailable)`;
	}
}

function recordLines(record: Fields, kind: keyof typeof RECORDS, expanded: boolean): string[] {
	const time = dateField(
		record,
		kind === "events" ? ["time", "timestamp", "last_event_time", "event_time"] : TIME_FIELDS,
	);
	const alertLabels = kind === "alerts" ? apiFields(record.labels) : undefined;
	const name =
		kind === "alerts"
			? (firstField(record, ["name", "alert_name", "alertname"]) ?? scalar(alertLabels?.alertname))
			: firstField(record, APP_FIELDS);
	const type = kind === "audit" ? firstField(record, ["rpc", "method"]) : firstField(record, TYPE_FIELDS);
	const lines = [[time, name, type].filter(Boolean).join(" · ") || `${RECORDS[kind].item} fields unavailable`];
	const facts: string[] = [];
	if (kind === "access") {
		appendField(facts, "Method", firstField(record, ["req_method", "method", "http_method"]));
		appendField(facts, "Status", firstField(record, ["rsp_code", "status", "status_code"]));
		appendField(facts, "Latency", latency(record));
	} else if (kind === "audit") {
		appendField(facts, "Status", firstField(record, ["rsp_code", "status", "status_code"]));
	} else if (kind === "alerts") {
		appendField(facts, "Severity", scalar(record.severity ?? alertLabels?.severity));
		appendField(facts, "State", firstField(record, ["state", "status"]) ?? scalar(apiFields(record.status)?.state));
	} else {
		appendField(
			facts,
			kind === "incidents" ? "Severity" : "Risk",
			firstField(
				record,
				kind === "incidents" ? ["severity", "risk", "risk_level"] : ["risk", "risk_level", "severity", "req_risk"],
			),
		);
		appendField(facts, "Action", firstField(record, ["action", "waf_action", "enforcement_action", "actual_action"]));
		appendField(
			facts,
			"Recommended",
			firstField(record, ["recommended_action", "recommend_action", "waf_recommended_action"]),
		);
	}
	if (facts.length) lines.push(`  ${facts.join(" · ")}`);
	if (kind === "events") appendField(lines, "  Signature", signatureNames(record));
	if (expanded) {
		const extras: string[] = [];
		appendField(extras, "Application", kind === "alerts" ? firstField(record, APP_FIELDS) : undefined);
		appendField(extras, "Site", firstField(record, ["src_site", "site"]));
		if (kind === "alerts") appendField(extras, "Ended", dateField(record, ["endsAt", "end_time"]));
		appendField(
			extras,
			"Last event",
			time === timestamp(record.last_event_time) ? undefined : timestamp(record.last_event_time),
		);
		appendField(extras, "Event count", firstField(record, ["event_count", "count"]));
		if (extras.length) lines.push(`  ${extras.join(" · ")}`);
	}
	return lines;
}

function hasContinuation(body: Fields): boolean {
	return (
		[body.scroll_id, body.next_page, body.next_page_token].some(
			value => typeof value === "string" && value.length > 0,
		) ||
		[body.last_sort_values, body.sort_values].some(value => {
			const cursor = apiFields(value);
			return cursor && Object.values(cursor).some(entry => typeof entry === "string" && entry.length > 0);
		})
	);
}

type ApiSection = { label: string; lines: string[] };

function summarizeRecords(body: Fields, kind: keyof typeof RECORDS, limit: number, expanded: boolean): ApiSection {
	const { field, label, item } = RECORDS[kind];
	const matching = scalar(body.total_hits);
	const records = body[field];
	// Protobuf JSON can omit an empty repeated field. An explicit zero confirms the empty result.
	const rows = Array.isArray(records) ? records : records === undefined && matching === "0" ? [] : undefined;
	const lines = [`Returned: ${rows?.length ?? "unavailable"} · Matching: ${matching ?? "unavailable"}`];
	if (hasContinuation(body)) lines.push("Continuation available.");
	if (!rows) lines.push(`${item} records unavailable.`);
	else if (rows.length === 0) lines.push(`No ${label.toLowerCase()} returned.`);
	else {
		const decoded = rows.map(value => apiFields(typeof value === "string" ? parseApiJson(value) : value));
		// Alert history serializes groups containing their own alerts array.
		const grouped = kind === "alerts" && decoded.some(record => Array.isArray(record?.alerts));
		const entries = grouped
			? decoded.flatMap(record => (Array.isArray(record?.alerts) ? record.alerts.map(apiFields) : [record]))
			: decoded;
		if (grouped) {
			lines.push(`Alerts in returned records: ${entries.length}`);
			if (!entries.length) lines.push("No alert entries returned.");
		}
		const valid = entries.filter((value): value is Fields => value !== undefined);
		const unreadable = entries.length - valid.length;
		if (unreadable) lines.push(`${unreadable} unreadable ${unreadable === 1 ? "record" : "records"}.`);
		for (const row of valid.slice(0, limit)) lines.push(...recordLines(row, kind, expanded));
		boundRows(lines, valid.length, limit, "records");
	}
	return { label, lines };
}

function summarizeAggregation(body: Fields, limit: number, includeMatching = true): ApiSection {
	const aggs = apiFields(body.aggs);
	const lines = includeMatching ? [`Matching: ${scalar(body.total_hits) ?? "unavailable"}`] : [];
	if (!aggs) lines.push("Aggregation buckets unavailable.");
	else if (!Object.keys(aggs).length) lines.push("No aggregation buckets returned.");
	else {
		const entries = Object.entries(aggs);
		for (const [name, raw] of entries.slice(0, limit)) {
			const agg = apiFields(raw);
			const fieldAggregation = apiFields(agg?.field_aggregation);
			const buckets = agg?.buckets ?? fieldAggregation?.buckets;
			const bucketMap = apiFields(buckets);
			const rows = Array.isArray(buckets)
				? buckets
				: bucketMap && Object.entries(bucketMap).map(([key, value]) => ({ key, ...apiFields(value) }));
			lines.push(displayApiText(name));
			if (!rows) appendField(lines, "  Value", scalar(agg?.value) ?? scalar(raw) ?? "unavailable");
			else if (rows.length === 0) lines.push("  No buckets returned.");
			else {
				for (const value of rows.slice(0, limit)) {
					const bucket = apiFields(value) ?? {};
					const key = firstField(bucket, ["key_as_string", "key", "name"]);
					appendField(
						lines,
						`  ${key ?? "Bucket"}`,
						firstField(bucket, ["doc_count", "count", "value"]) ?? "unavailable",
					);
				}
				boundRows(lines, rows.length, limit, "buckets");
			}
			appendField(
				lines,
				"  Other matches",
				scalar(agg?.sum_other_doc_count ?? fieldAggregation?.sum_other_doc_count),
			);
		}
		boundRows(lines, entries.length, limit, "aggregations");
	}
	return { label: "Aggregation", lines };
}

function summarizeMetrics(body: Fields, limit: number): ApiSection {
	const lines = [`Interval: ${scalar(body.step) ?? "unavailable"}`];
	const series = Array.isArray(body.data) ? body.data : undefined;
	if (!series) lines.push("Time series unavailable.");
	else if (series.length === 0) lines.push("No time series returned.");
	else {
		for (const value of series.slice(0, limit)) {
			const entry = apiFields(value);
			const id = apiFields(entry?.id) ?? {};
			const label = ["sec_event_type", "vh_name", "src_site", "src_instance", "namespace"]
				.map(key => scalar(id[key]))
				.filter(Boolean);
			lines.push(label.join(" · ") || "Series labels unavailable");
			const points = Array.isArray(entry?.metric) ? entry.metric : [];
			for (const value of points.slice(0, limit)) {
				const point = apiFields(value);
				appendField(
					lines,
					`  ${timestamp(point?.timestamp) ?? "Time unavailable"}`,
					scalar(point?.value) ?? "unavailable",
				);
			}
			if (!points.length) lines.push("  No points returned.");
			boundRows(lines, points.length, limit, "points");
		}
		boundRows(lines, series.length, limit, "series");
	}
	return { label: "Security-event counts", lines };
}

function summarizeDnsHealth(body: Fields, limit: number): ApiSection {
	const rows = Array.isArray(body.items) ? body.items : undefined;
	const summary = Array.isArray(body.dns_load_balancer_status_summary) ? body.dns_load_balancer_status_summary : [];
	const lines: string[] = [];
	if (!rows?.length) lines.push(rows ? "No DNS load balancers returned." : "DNS load balancer status unavailable.");
	for (const value of rows?.slice(0, limit) ?? []) {
		const row = apiFields(value);
		const health = Array.isArray(row?.status) ? latestSample(row.status)?.value : row?.status;
		appendField(lines, scalar(row?.name) ?? "Name unavailable", scalar(health) ?? "Unavailable");
	}
	boundRows(lines, rows?.length ?? 0, limit, "rows");
	for (const value of summary.slice(0, limit)) {
		const group = apiFields(value);
		const count = Array.isArray(group?.count) ? latestSample(group.count)?.value : group?.count;
		appendField(lines, scalar(group?.status) ?? "Status unavailable", scalar(count));
	}
	return { label: "DNS load balancer health", lines };
}

function latestSample(samples: unknown[]): Fields | undefined {
	let latest: Fields | undefined;
	for (const value of samples) {
		const sample = apiFields(value);
		if (sample && (!latest || Number(sample.timestamp) >= Number(latest.timestamp))) latest = sample;
	}
	return latest;
}

export function xcshQueryCollectionCoverage(kind: XcshQueryKind, body: Fields): string[] | undefined {
	if (kind !== "graph" && kind !== "billing-summary" && kind !== "billing-details" && kind !== "app-inventory") return;

	const graph = apiFields(body.data);
	const collections =
		kind === "graph"
			? { Nodes: graph?.nodes, Edges: graph?.edges }
			: kind === "billing-summary"
				? { "Usage summary items": body.usage_summary_items }
				: kind === "billing-details"
					? { "Usage series": body.usage_data }
					: {
							"HTTP load balancers": apiFields(body.http_loadbalancers)?.httplb_results,
							"TCP load balancers": apiFields(body.tcp_loadbalancers)?.tcplb_results,
							"UDP load balancers": apiFields(body.udp_loadbalancers)?.udplb_results,
							"CDN load balancers": apiFields(body.cdn_loadbalancers)?.cdnlb_results,
						};
	const lines = Object.entries(collections).map(([label, items]) =>
		Array.isArray(items) ? `${label} returned: ${items.length}` : `${label}: coverage unavailable`,
	);
	if (hasContinuation(body)) lines.push("Continuation available");
	return lines;
}

export function summarizeXcshQuery(kind: XcshQueryKind, body: Fields, expanded: boolean): ApiSection[] {
	const limit = expanded ? 24 : 6;
	const coverage = xcshQueryCollectionCoverage(kind, body);
	if (kind === "graph" || kind === "billing-summary" || kind === "billing-details" || kind === "app-inventory") {
		return [{ label: "Coverage", lines: coverage ?? [] }];
	}
	if (kind === "metrics") return [summarizeMetrics(body, limit)];
	if (kind === "dns") return [summarizeDnsHealth(body, limit)];
	if (kind === "aggregation") return [summarizeAggregation(body, limit)];
	const sections = [summarizeRecords(body, kind, limit, expanded)];
	const aggs = apiFields(body.aggs);
	if (aggs && Object.keys(aggs).length) sections.push(summarizeAggregation(body, limit, false));
	return sections;
}

function sensitiveField(key: string): boolean {
	return /headers?|body|password|passphrase|token|credential|secret|cookie|authorization|private.?key|api.?key|cursor|scroll.?id|sort.?values|^next.?page$|^last.?doc.?id$/i.test(
		key,
	);
}

function readableName(key: string): string {
	const words = key.replaceAll("_", " ").replace(/\b(?:https?|tls|dns|ip|waf)\b/gi, acronym => acronym.toUpperCase());
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Bounded field evidence for general API objects and nested resource configuration. */
export function apiEvidence(value: unknown, limit: number, readable = false): string[] {
	const lines: string[] = [];
	const visit = (entry: unknown, path: string, depth: number): void => {
		if (lines.length > limit) return;
		if (depth > 10) {
			lines.push(`${path}: … deeper fields`);
			return;
		}
		if (Array.isArray(entry) && entry.length) {
			for (let i = 0; i < entry.length && lines.length <= limit; i++) {
				const item = entry[i];
				const label = readable && !path && !apiFields(item) ? "" : `${path}[${i + 1}]`;
				visit(item, label, depth + 1);
			}
			return;
		}
		const fields = apiFields(entry);
		if (fields && Object.keys(fields).length) {
			for (const [key, child] of Object.entries(fields)) {
				if (lines.length > limit) break;
				if (sensitiveField(key)) continue;
				const label = displayApiText(readable ? readableName(key) : key, 80);
				visit(child, [path, label].filter(Boolean).join(readable ? " / " : "."), depth + 1);
			}
			return;
		}
		if (depth === 0 && fields && !readable) return;
		const text = scalar(entry);
		const shown =
			text && /^(?:\{\s*"|\[\s*[{"[])/.test(text)
				? "Encoded value omitted"
				: (text ?? (entry === null ? "Unset" : Array.isArray(entry) ? "Empty" : fields ? "Present" : undefined));
		if (shown !== undefined) lines.push(path ? `${path}: ${shown}` : shown);
	};
	visit(value, "", 0);
	if (lines.length > limit) lines[limit] = "… additional fields omitted.";
	return lines;
}

const DETAIL_FIELDS: Record<string, ReadonlyArray<readonly [key: string, label: string]>> = {
	http_loadbalancers: [
		["domains", "Domains"],
		["http", "HTTP listener"],
		["https", "HTTPS listener"],
		["https_auto_cert", "HTTPS with automatic certificate"],
		["default_route_pools", "Default origin pools"],
		["app_firewall", "WAF policy"],
		["disable_waf", "WAF disabled"],
		["active_service_policies", "Service policies"],
		["disable_service_policies", "Service policies disabled"],
		["no_service_policies", "No service policies"],
	],
	origin_pools: [
		["origin_servers", "Origin servers"],
		["healthcheck", "Health checks"],
		["port", "Origin port"],
		["automatic_port", "Automatic port"],
		["use_tls", "Origin TLS"],
		["no_tls", "Origin TLS disabled"],
		["loadbalancer_algorithm", "Load-balancing algorithm"],
	],
	app_firewalls: [
		["blocking", "WAF enforcement mode"],
		["monitoring", "WAF enforcement mode"],
		["use_default_blocking", "WAF enforcement mode"],
		["allow_all_response_codes", "Allow all response codes"],
		["detection_settings", "Detection settings"],
	],
};
const ENFORCEMENT_MODES: Record<string, string> = {
	blocking: "Blocking",
	monitoring: "Monitoring",
	use_default_blocking: "Default blocking",
};

export function configPreview(kind: string, spec: Fields): ApiSection[] {
	const keys = DETAIL_FIELDS[kind];
	if (!keys) return [];
	return keys.flatMap(([key, label]) => {
		if (!Object.hasOwn(spec, key)) return [];
		const value = spec[key];
		const selectedMode = apiFields(value) ? ENFORCEMENT_MODES[key] : undefined;
		const lines = apiEvidence(value, 4, true);
		if (selectedMode) {
			return [{ label, lines: [selectedMode, ...lines.filter(line => line !== "Present")] }];
		}
		return [{ label, lines: lines.length ? lines : ["Fields unavailable."] }];
	});
}

const REQUEST_FIELDS = [
	"start_time",
	"end_time",
	"limit",
	"sort",
	"sort_by",
	"step",
	"group_by",
	"namespace",
	"scroll",
	"search_after",
];

export function apiRequestEvidence(url: string | undefined, payload: unknown): string[] {
	const fields = apiFields(payload);
	let params: URLSearchParams | undefined;
	try {
		if (url) params = new URL(url, "https://xcsh.invalid").searchParams;
	} catch {
		// Older sessions may lack a resolved URL.
	}
	const request: Fields = {};
	for (const key of REQUEST_FIELDS) {
		const value = fields?.[key] ?? params?.get(key);
		if (value !== undefined && value !== null) request[key] = value;
	}
	const filter = scalar(fields?.query ?? fields?.filter ?? params?.get("filter") ?? params?.get("query"));
	if (filter) {
		const recognized = [
			...filter.matchAll(
				/(?:^|[,{\s])((?:vh_name|virtual_host|sec_event_type|rsp_code|req_method)\s*(?:!=|=~|!~|=)\s*"[^"]*")/g,
			),
		].map(match => match[1]);
		request.filter = recognized.length ? recognized.join(", ") : "Applied";
	}
	if (fields?.label_filter) request.label_filter = "Applied";
	if (Array.isArray(fields?.filters)) request.filters = `${fields.filters.length} applied`;
	if (fields?.aggs) request.aggregations = Object.keys(apiFields(fields.aggs) ?? {});
	if (
		(fields && hasContinuation(fields)) ||
		(params && [...params.keys()].some(key => /^(?:scroll_id|sort_values|next_page|cursor)$/.test(key)))
	)
		request.continuation = "Supplied";
	return apiEvidence(request, 24);
}
