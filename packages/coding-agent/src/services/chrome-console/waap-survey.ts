import { waapPostReads } from "./routes";

type Operation = (typeof waapPostReads)[number][0];
type Shape = Record<string, (value: unknown) => boolean>;
const text = (value: unknown) => typeof value === "string";
const strings = (value: unknown) => Array.isArray(value) && value.every(text);
const boolean = (value: unknown) => typeof value === "boolean";
const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
const epochSeconds = (value: unknown) => typeof value === "string" && /^\d{10}$/.test(value);
const interval = (value: unknown) => typeof value === "string" && /^[1-9]\d{0,5}s$/.test(value);
const timestamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));

const aggregations = { aggs: object, end_time: timestamp, namespace: text, query: text, start_time: timestamp };
const shapes: Record<Operation, Shape> = {
	"config/application_inventory": {},
	"data/app_firewall/metrics": {
		end_time: epochSeconds,
		field_selector: strings,
		filter: text,
		group_by: strings,
		namespace: text,
		start_time: epochSeconds,
		step: interval,
	},
	"data/app_security/events/aggregation": aggregations,
	"data/app_security/incidents/aggregation": aggregations,
	"ml/data/api_endpoints/stats": {
		include_per_vhost_stats: boolean,
		namespace: text,
		vhosts_filter: strings,
		vhosts_types_filter: strings,
	},
};

type Report = "dashboard" | "all-delivery-resources/dashboard" | "malicious-users" | "threat-campaigns";

const reportMarkers: Record<Report, readonly string[]> = {
	dashboard: ["Security Events", "DDoS Attack Activity", "API Classification"],
	"all-delivery-resources/dashboard": ["Security Events", "Events by Country", "API Classification"],
	"malicious-users": [],
	"threat-campaigns": ["Attack Analysis", "Threat Campaigns Timeline"],
};

export function waapReportScope(path: string) {
	const match =
		/^\/web\/workspaces\/web-app-and-api-protection\/namespaces\/([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)\/overview\/security\/(dashboard|all-delivery-resources\/dashboard|malicious-users|threat-campaigns)$/.exec(
			path,
		);
	if (!match) return undefined;
	const report = match[2] as Report;
	return { namespace: match[1]!, report, markers: reportMarkers[report] };
}

export function waapReportReads(
	prefix: string,
	{ namespace, report }: NonNullable<ReturnType<typeof waapReportScope>>,
) {
	const dashboard = report === "dashboard" || report === "all-delivery-resources/dashboard";
	const operations = dashboard
		? waapPostReads
		: waapPostReads.filter(([name]) => name === "data/app_security/events/aggregation");
	return new Map<string, Operation>(
		operations.map(([operation]) => {
			const family = operation.startsWith("ml/data/") ? "ml/data" : operation.split("/", 1)[0]!;
			const endpoint = operation.slice(family.length + 1);
			return [`${prefix}/api/${family}/namespaces/${namespace}/${endpoint}`, operation] as const;
		}),
	);
}

// The documented read operations share one route scope. Their observed
// request shapes supply no effective-tenant override.
export function validWaapDashboardRead(body: Record<string, unknown>, operation: Operation, namespace: string) {
	const shape = shapes[operation];
	if ("namespace" in shape && body.namespace !== namespace) return false;
	if (!Object.entries(shape).every(([key, check]) => Object.hasOwn(body, key) && check(body[key]))) return false;
	if (typeof body.start_time === "string" && typeof body.end_time === "string") {
		const toTime = operation === "data/app_firewall/metrics" ? Number : Date.parse;
		if (toTime(body.start_time) >= toTime(body.end_time)) return false;
	}
	return Object.keys(body).every(
		key =>
			Object.hasOwn(shape, key) ||
			(operation === "data/app_firewall/metrics" && key === "is_trend_request" && boolean(body[key])),
	);
}
