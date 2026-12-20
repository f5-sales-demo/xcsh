import { mapWithConcurrencyLimit } from "../task/parallel";
import { configPath } from "./waf-coverage";
import {
	array,
	type CatalogSnapshot,
	type EvidenceRequest,
	exactCve,
	type JsonObject,
	object,
	type ReadApi,
	type WafRequestScope,
} from "./waf-signatures";

const resourceName = /^[a-z0-9][a-z0-9_.-]{0,252}$/;
const requestIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const eventLimit = 2;

interface MatchedSignature {
	id: string;
	state?: string;
	name?: string;
	accuracy?: string;
	catalogRisk?: string;
	cves?: string[];
	attackType?: string;
}

export const wafEventRequest = Symbol("wafEventRequest");

export interface WafEvidence {
	[wafEventRequest]?: WafRequestScope;
	status: "observed" | "missing" | "ambiguous" | "unavailable";
	namespace: string;
	application: string;
	request: EvidenceRequest;
	diagnostics: string[];
	event?: {
		time: string;
		virtualHost: string;
		site?: string;
		type?: string;
		action?: string;
		recommendedAction?: string;
		requestRisk?: string;
		score?: number;
		scoreComponents: Record<string, string>;
		signatures: MatchedSignature[];
		violations: string[];
	};
}

function validateWindow(request: EvidenceRequest) {
	const times = [request.start, request.end].map(value => {
		const ms = Date.parse(value);
		if (
			!utcTimestamp.test(value) ||
			!Number.isFinite(ms) ||
			new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)
		)
			throw Error("Use UTC timestamps such as 2026-01-01T00:00:00Z for --start and --end.");
		return ms;
	});
	const [start, end] = times as [number, number];
	if (start >= end) throw Error("The UTC evidence window must end after it starts.");
	return { start, end };
}

function readList(response: unknown): JsonObject[] {
	const list = object(response);
	if (!Array.isArray(list.items) || array(list.errors).length || list.next_page_token)
		throw Error("Incomplete application identity inventory");
	return list.items.map(object);
}

function asEvent(raw: unknown): JsonObject {
	const event = object(typeof raw === "string" ? JSON.parse(raw) : raw);
	if (
		typeof event.namespace !== "string" ||
		!event.namespace ||
		typeof event.req_id !== "string" ||
		!event.req_id ||
		typeof event.vh_name !== "string" ||
		!event.vh_name ||
		typeof event.time !== "string" ||
		!Number.isFinite(Date.parse(event.time))
	)
		throw Error("Malformed security-event identity");
	return event;
}

function label(value: unknown): string | undefined {
	if (typeof value === "string" && /^[a-z0-9][a-z0-9 ._()/+-]{0,119}$/i.test(value)) return value;
}

function finiteNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
}

function eventCount(value: unknown): number | undefined {
	// XC returns some int64 counters as JSON strings.
	const count = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
	if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) return count;
}

function eventRequestScope(event: JsonObject): WafRequestScope | undefined {
	const host = typeof event.authority === "string" && /^([a-z0-9.-]+)(?::\d{1,5})?$/i.exec(event.authority)?.[1];
	const path = typeof event.req_path === "string" && event.req_path.split(/[?#]/, 1)[0];
	const method = typeof event.method === "string" && event.method.toUpperCase();
	if (host && path && /^\/[^\s]*$/.test(path) && method && /^[A-Z]{3,12}$/.test(method)) return { host, path, method };
}

function eventDetails(event: JsonObject, catalog: CatalogSnapshot | undefined): NonNullable<WafEvidence["event"]> {
	const risk = object(event.risk_score_info);
	const scoreComponents: Record<string, string> = {};
	for (const [field, title] of [
		["source", "Score source"],
		["exploit_maturity", "Exploit maturity"],
		["confidentiality_impact", "Confidentiality impact"],
		["integrity_impact", "Integrity impact"],
		["availability_impact", "Availability impact"],
	] as const) {
		const value = label(risk[field]);
		if (value !== undefined) scoreComponents[title] = value;
	}
	const epss = finiteNumber(risk.epss);
	if (epss !== undefined) scoreComponents.EPSS = String(epss);
	if (typeof risk.cve === "string" && exactCve.test(risk.cve)) scoreComponents.CVE = risk.cve;
	return {
		time: new Date(Date.parse(String(event.time))).toISOString(),
		virtualHost: String(event.vh_name),
		site: label(event.site),
		type: label(event.sec_event_type),
		action: label(event.action),
		recommendedAction: label(event.recommended_action),
		requestRisk: label(event.req_risk),
		score: finiteNumber(risk.score),
		scoreComponents,
		signatures: array(event.signatures).flatMap(raw => {
			const row = object(raw);
			const id = String(row.id ?? "");
			if (!/^\d{1,15}$/.test(id)) return [];
			const entry = catalog?.byId.get(id);
			return [
				{
					id,
					state: label(row.state),
					name: entry?.name,
					accuracy: entry?.accuracy,
					catalogRisk: entry?.risk,
					cves: catalog?.signatureCves.get(id),
					attackType: entry?.attack_type,
				},
			];
		}),
		violations: array(event.violations).flatMap(raw => {
			const name = label(object(raw).name);
			return name ? [name] : [];
		}),
	};
}

export async function lookupWafEvidence(
	namespace: string,
	application: string,
	request: EvidenceRequest,
	readConfig: ReadApi,
	readEvents: (path: string, body: JsonObject) => Promise<unknown>,
	readCatalog: () => Promise<CatalogSnapshot>,
	signal?: AbortSignal,
): Promise<WafEvidence> {
	if (!resourceName.test(namespace)) throw Error("Select a default namespace before looking up request evidence.");
	const parts = application.split("/");
	const name = parts.at(-1)!;
	const kinds = ["http_loadbalancers", "cdn_loadbalancers", "virtual_hosts"];
	const selected = parts.length === 2 && kinds.includes(parts[0]!) ? [parts[0]!] : kinds;
	if (!resourceName.test(name) || (parts.length !== 1 && selected === kinds))
		throw Error("Use an application name or collection/name for --app.");
	if (!requestIdPattern.test(request.requestId)) throw Error("Use the exact F5 request UUID for --request-id.");
	const { start, end } = validateWindow(request);
	const result: WafEvidence = { status: "unavailable", namespace, application, request, diagnostics: [] };
	let stage = "Application inventory";
	try {
		const collections = await Promise.all(
			[...new Set([...selected, "virtual_hosts"])].map(
				async kind => [kind, readList(await readConfig(configPath(namespace, kind)))] as const,
			),
		);
		signal?.throwIfAborted();
		const inventories = new Map(collections);
		const candidates = selected.flatMap(kind =>
			(inventories.get(kind) ?? []).flatMap(item => {
				if (item.name !== name || item.namespace !== namespace) return [];
				const owner = object(item.owner_view);
				if (
					kind === "virtual_hosts" &&
					["http_loadbalancer", "cdn_loadbalancer"].includes(String(owner.kind)) &&
					!application.includes("/")
				)
					return [];
				return [{ kind, item }];
			}),
		);
		if (candidates.length !== 1) {
			result.status = candidates.length ? "ambiguous" : "missing";
			result.diagnostics.push(
				candidates.length
					? "Multiple applications share this name."
					: "Application identity was absent from the bound inventory.",
			);
			return result;
		}
		const { kind, item } = candidates[0]!;
		const hosts =
			kind === "virtual_hosts"
				? [name]
				: (inventories.get("virtual_hosts") ?? []).flatMap(row => {
						const owner = object(row.owner_view);
						return row.namespace === namespace &&
							typeof row.name === "string" &&
							resourceName.test(row.name) &&
							owner.name === name &&
							owner.namespace === namespace &&
							`${owner.kind}s` === kind &&
							(!item.uid || owner.uid === item.uid)
							? [row.name]
							: [];
					});
		if (!hosts.length) {
			result.diagnostics.push("No virtual host with a verified application owner was visible.");
			return result;
		}
		stage = "Security-event query";
		const path = `/api/data/namespaces/${encodeURIComponent(namespace)}/app_security/events`;
		const { results } = await mapWithConcurrencyLimit(
			[...new Set(hosts)],
			4,
			async host => {
				const response = object(
					await readEvents(path, {
						namespace,
						start_time: request.start,
						end_time: request.end,
						limit: eventLimit,
						sort: "DESCENDING",
						query: `{req_id=${JSON.stringify(request.requestId)},vh_name=${JSON.stringify(host)}}`,
					}),
				);
				if (
					!Array.isArray(response.events) ||
					(response.errors != null && (!Array.isArray(response.errors) || response.errors.length))
				)
					throw Error("Incomplete security-event records");
				const total = eventCount(response.total_hits);
				if (response.total_hits != null && (total === undefined || total < response.events.length))
					throw Error("Invalid security-event hit count");
				const matches = response.events.map(asEvent).filter(event => {
					const time = Date.parse(String(event.time));
					return (
						event.namespace === namespace &&
						event.req_id === request.requestId &&
						event.vh_name === host &&
						time >= start &&
						time <= end
					);
				});
				const truncated =
					Boolean(response.next_page_token) ||
					(total ?? 0) > response.events.length ||
					(total === undefined && response.events.length >= eventLimit);
				return { matches, count: response.events.length, truncated };
			},
			signal,
		);
		signal?.throwIfAborted();
		const matches = results.flatMap(batch => batch?.matches ?? []);
		const count = results.reduce((sum, batch) => sum + (batch?.count ?? 0), 0);
		result.diagnostics.push(`Checked ${count} security event(s) against ${results.length} verified virtual host(s).`);
		if (matches.length > 1 || results.some(batch => batch?.truncated)) {
			result.status = "ambiguous";
			result.diagnostics.push("Multiple exact matches or a truncated event query prevent a unique join.");
			return result;
		}
		if (!matches.length) {
			result.status = "missing";
			result.diagnostics.push("No event matched the exact request ID, virtual host, namespace and time window.");
			return result;
		}
		const event = matches[0]!;
		const catalog = array(event.signatures).length ? await readCatalog().catch(() => undefined) : undefined;
		signal?.throwIfAborted();
		if (!catalog && array(event.signatures).length)
			result.diagnostics.push("F5 catalog unavailable for matched signature IDs.");
		result.event = eventDetails(event, catalog);
		result[wafEventRequest] = eventRequestScope(event);
		result.status = "observed";
		return result;
	} catch (err) {
		signal?.throwIfAborted();
		const detail = err instanceof Error ? err.message : "";
		result.diagnostics.push(
			`${stage} unavailable${/^F5 (?:read|event query) failed .*\(HTTP \d{3}\)$/.test(detail) ? ` · ${detail}` : ""}.`,
		);
		return result;
	}
}
