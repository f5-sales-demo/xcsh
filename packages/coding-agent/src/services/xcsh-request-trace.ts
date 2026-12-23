import type { AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import type { XcshApiToolDetails } from "../tools/xcsh-api";
import { apiFields, displayApiText, parseApiJson } from "../tools/xcsh-api-presentation";

type TraceInput = { namespace: string; requestId: string; startTime: string; endTime: string };
type ApiResult = AgentToolResult<XcshApiToolDetails> & { isError?: boolean };
type Read = (method: "GET" | "POST", path: string, payload?: unknown) => Promise<ApiResult>;
type Evidence = { time?: string; httpStatus?: number; action?: string; eventType?: string; loadBalancer?: string };
type TraceSource = {
	label: string;
	path: string;
	httpStatus: number;
	readId?: string;
	coverage: "complete" | "partial" | "unavailable";
	records: Evidence[];
};
type ConfigReference = { kind: string; namespace: string; name: string };
type ConfigRead = ConfigReference & {
	retrievedAt: string;
	path: string;
	httpStatus: number;
	readId?: string;
	verified: boolean;
};

export type XcshRequestTrace = TraceInput & {
	sources: TraceSource[];
	configuration: ConfigRead[];
	configurationNote?: string;
};

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RECORD_LIMIT = 5;
const REFERENCE_LIMIT = 6;

export function xcshReadJsonBody(result: ApiResult) {
	const block = result.content[0];
	if (result.isError || block?.type !== "text" || !result.details || result.details.status >= 300) return;
	return apiFields(parseApiJson(block.text.split("\n\n", 3)[1] ?? ""));
}

function traceEvidence(entry: Record<string, unknown>): Evidence {
	const value = (field: string) => (typeof entry[field] === "string" ? displayApiText(entry[field], 100) : undefined);
	const status =
		typeof entry.rsp_code === "number" || typeof entry.rsp_code === "string" ? Number(entry.rsp_code) : NaN;
	const loadBalancer = value("vh_name")?.match(/^ves-io-http-loadbalancer-([a-z0-9-]+)$/)?.[1];
	return {
		time: value("time") ?? value("timestamp"),
		httpStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
		action: value("action") ?? value("waf_action"),
		eventType: value("sec_event_type"),
		loadBalancer,
	};
}

export async function readXcshRequestTrace(
	input: TraceInput,
	read: Read,
): Promise<{ trace: XcshRequestTrace; details?: XcshApiToolDetails } | { error: string }> {
	const { namespace, requestId, startTime, endTime } = input;
	if (!NAME.test(namespace) || namespace === "system" || !/^[a-zA-Z0-9-]{4,100}$/.test(requestId)) {
		return { error: "Provide a concrete namespace and an exact request ID containing letters, digits, or hyphens." };
	}
	const utc = (value: string) =>
		/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) &&
		Number.isFinite(Date.parse(value)) &&
		new Date(value).toISOString().replace(".000Z", "Z") === value;
	if (!utc(startTime) || !utc(endTime) || startTime >= endTime) {
		return { error: "Use increasing UTC timestamps (YYYY-MM-DDTHH:mm:ssZ)." };
	}
	const query = `{req_id=${JSON.stringify(requestId)}}`;
	const readSource = async (label: string, route: string, field: string) => {
		const path = `/api/data/namespaces/${namespace}/${route}`;
		const response = await read("POST", path, {
			namespace,
			query,
			start_time: startTime,
			end_time: endTime,
			limit: RECORD_LIMIT,
			sort: "DESCENDING",
			scroll: false,
		});
		const body = xcshReadJsonBody(response);
		const raw = body?.[field];
		const total = body?.total_hits === undefined ? NaN : Number(body.total_hits);
		const rows = Array.isArray(raw) ? raw : [];
		const matches = rows.flatMap(row => {
			const record = apiFields(typeof row === "string" ? parseApiJson(row) : row);
			return record?.req_id === requestId && (record.namespace === undefined || record.namespace === namespace)
				? [traceEvidence(record)]
				: [];
		});
		const coverage =
			!body || (!Array.isArray(raw) && total !== 0)
				? "unavailable"
				: rows.length !== matches.length ||
						total > matches.length ||
						(rows.length >= RECORD_LIMIT && !Number.isFinite(total))
					? "partial"
					: "complete";
		return {
			source: {
				label,
				path,
				httpStatus: response.details?.status ?? 0,
				readId: response.details?.requestId,
				coverage,
				records: matches,
			} satisfies TraceSource,
			details: response.details,
		};
	};
	const [access, events] = await Promise.all([
		readSource("Access logs", "access_logs", "logs"),
		readSource("Security events", "app_security/events", "events"),
	]);
	const sources = [access.source, events.source];
	const configuration: ConfigRead[] = [];
	const trace: XcshRequestTrace = { ...input, sources, configuration };
	const loadBalancers = new Set(
		sources.flatMap(source => source.records.flatMap(row => (row.loadBalancer ? [row.loadBalancer] : []))),
	);
	const [loadBalancer] = loadBalancers;
	const details = access.details ?? events.details;
	if (loadBalancers.size > 1) trace.configurationNote = "Exact records identify more than one load balancer.";
	if (!loadBalancer || loadBalancers.size !== 1 || !NAME.test(loadBalancer)) return { trace, details };

	const readConfig = async (ref: ConfigReference) => {
		const path = `/api/config/namespaces/${ref.namespace}/${ref.kind}/${ref.name}`;
		const result = await read("GET", path);
		const retrievedAt = new Date().toISOString();
		const body = xcshReadJsonBody(result);
		const identity = apiFields(body?.metadata);
		const verified = identity?.namespace === ref.namespace && identity?.name === ref.name;
		return {
			spec: verified ? apiFields(body?.spec) : undefined,
			reference: {
				...ref,
				retrievedAt,
				path,
				verified,
				httpStatus: result.details?.status ?? 0,
				readId: result.details?.requestId,
			},
		};
	};
	const lb = await readConfig({ kind: "http_loadbalancers", namespace, name: loadBalancer });
	configuration.push(lb.reference);
	if (!lb.spec) {
		trace.configurationNote = "Load balancer configuration is unavailable.";
		return { trace, details };
	}
	const refs = new Map<string, ConfigReference>();
	const add = (kind: string, candidate: unknown) => {
		const ref = apiFields(candidate);
		const name = ref?.name;
		const ns = ref?.namespace ?? namespace;
		if (typeof name !== "string" || typeof ns !== "string" || !NAME.test(name) || !NAME.test(ns)) return;
		refs.set(`${kind}/${ns}/${name}`, { kind, namespace: ns, name });
	};
	add("app_firewalls", lb.spec.app_firewall);
	const policies = apiFields(lb.spec.active_service_policies)?.policies;
	if (Array.isArray(policies)) for (const policy of policies) add("service_policys", policy);
	if (refs.size > REFERENCE_LIMIT)
		trace.configurationNote = `Read the first ${REFERENCE_LIMIT} of ${refs.size} references.`;
	if ("service_policies_from_namespace" in lb.spec) {
		trace.configurationNote = "The LB selects namespace policies. Only explicit references are shown.";
	}
	const referenced = await Promise.all([...refs.values()].slice(0, REFERENCE_LIMIT).map(readConfig));
	configuration.push(...referenced.map(result => result.reference));
	return { trace, details };
}
