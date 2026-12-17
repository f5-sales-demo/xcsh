import type { OpenAPISpec } from "@f5-sales-demo/pi-resource-management";
import { kindResolver, specificationReceipt } from "@f5-sales-demo/xcsh-f5-core";
import { API_SPEC_DATA } from "../internal-urls/api-spec-index.generated";
import upstream from "./upstream-endpoints.generated.json";

export type JsonObject = Record<string, unknown>;
export function record(value: unknown): JsonObject | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

export type Disposition = "full" | "partial" | "manual prerequisite" | "excluded" | "unverified";
export type Scope = "namespace" | "system" | "tenant";
export interface Coverage {
	kind: string;
	scope: Scope;
	disposition: Disposition;
	reason: string;
	evidence: string[];
	get: string;
	list?: string;
	write: string;
	form?: boolean;
	setting?: boolean;
}

export interface WriteContract {
	schema: JsonObject;
	spec: OpenAPISpec;
}

const normalPath = (path: string) =>
	path.replaceAll("{metadata.namespace}", "{namespace}").replaceAll("{metadata.name}", "{name}");
const writeContracts = new Map<string, WriteContract>();
const readContracts = new Set<string>();

for (const raw of Object.values(API_SPEC_DATA)) {
	const spec = raw as OpenAPISpec;
	for (const [path, operations] of Object.entries(spec.paths ?? {})) {
		if (operations.get) readContracts.add(normalPath(path));
		for (const method of ["post", "put"]) {
			const content = record(operations[method]?.requestBody?.content);
			const schema = record(record(content?.["application/json"])?.schema);
			if (schema) writeContracts.set(`${method} ${normalPath(path)}`, { schema, spec });
		}
	}
}

const operational = new Set([
	"cdn_purge_command",
	"infraprotect_packet_capture",
	"entitlement",
	"addon_subscription",
	"quota",
]);
const manual = new Set([
	"cloud_credentials",
	"cloud_user_account",
	"token",
	"tpm_api_key",
	"tpm_manager",
	"child_tenant",
	"child_tenant_manager",
	"allowed_tenant",
	"managed_tenant",
	"secret_management_access",
	"contact",
]);
const secretBearing = new Set([
	"certificate",
	"container_registry",
	"alert_receiver",
	"global_log_receiver",
	"log_receiver",
	"authentication",
	"external_connector",
	"authorization_server",
	"code_base_integration",
	"ticket_tracking_system",
]);
const liveGaps: Record<string, string> = {
	app_firewall: "Some create forms diverge from the pinned write schema.",
	dns_zone: "Some configured record groups fail pinned schema validation.",
	http_loadbalancer:
		"The standard manifest validator requires a legacy origin_pools field absent from the create schema.",
	origin_pool: "Some origin configurations differ from the pinned write contract.",
};

const systemKinds = new Set([
	"dns_zone",
	"dns_domain",
	"dns_load_balancer",
	"dns_lb_pool",
	"dns_lb_health_check",
	"v1_dns_monitor",
	"v1_http_monitor",
	"tenant_configuration",
	"tenant_profile",
]);

export const backupSpec = {
	upstreamVersion: upstream.version,
	upstreamSha256: upstream.sha256,
	catalogVersion: specificationReceipt.version,
	catalogSha256: specificationReceipt.specificationSha256,
};

export function backupWriteContract(coverage: Coverage): WriteContract | undefined {
	return writeContracts.get(coverage.write);
}

function classify(kind: string, get: string, list: string, write: string, form: boolean): [Disposition, string] {
	if (operational.has(kind)) return ["excluded", "Operational, subscription, or service-managed state."];
	if (manual.has(kind))
		return ["manual prerequisite", "Recreate credentials, access, or external tenant relationships separately."];
	if (kind === "namespace" && form && readContracts.has(get) && readContracts.has(list) && writeContracts.has(write))
		return [
			"partial",
			"Namespace configuration is captured as a fragment because the standard manifest resolver lacks this kind.",
		];
	if (kind === "tenant_configuration")
		return ["excluded", "Generic inventory returned HTTP 501 in the demo tenant. Use dedicated settings reads."];
	try {
		if (kindResolver.resolveKind(kind).paths.create !== write.slice(5))
			return ["unverified", "Manifest write route differs from upstream."];
	} catch {
		return ["unverified", "Kind is unavailable in the standard manifest resolver."];
	}
	if (!/^\/api\/(?:config|web|report)\//.test(get))
		return ["unverified", "Endpoint family has not been qualified for backup."];
	if (!form || !readContracts.has(get) || !readContracts.has(list) || !writeContracts.has(write))
		return ["unverified", "Create-form and matching read/write contracts are required."];
	if (liveGaps[kind]) return ["partial", liveGaps[kind]];
	return secretBearing.has(kind)
		? ["partial", "Secret material is a manual prerequisite whenever present."]
		: [
				"full",
				"Documented create-form and matching manifest write contract. Object coverage is assessed during capture.",
			];
}

const resources = Object.entries(upstream.resources).map(([kind, row]): Coverage => {
	const [list, get, create, form, service] = row as [string, string, string, boolean, string];
	const write = `post ${normalPath(create)}`;
	const [disposition, reason] = classify(kind, normalPath(get), normalPath(list), write, form);
	return {
		kind,
		scope: kind === "namespace" ? "tenant" : systemKinds.has(kind) ? "system" : "namespace",
		disposition,
		reason,
		evidence: [
			service,
			"upstream OpenAPI",
			"xcsh enriched catalog",
			...(liveGaps[kind] ? ["Demo tenant create-form probe"] : []),
		],
		list: normalPath(list),
		get: normalPath(get),
		write,
		form,
	};
});

const settings: Coverage[] = [
	["tenant_settings", "tenant", "/api/web/namespaces/system/tenant/settings", "put"],
	["identity_settings", "tenant", "/api/web/namespaces/system/tenant/idm/settings", "put"],
	...["alert", "network", "service"].map(policy => [
		`active_${policy}_policies`,
		"namespace",
		`/api/config/namespaces/{namespace}/active_${policy}_policies`,
		"post",
	]),
].map(([kind, scope, get, method]): Coverage => {
	const write = `${method} ${get}`;
	return {
		kind: kind!,
		scope: scope as Scope,
		get: get!,
		write,
		setting: true,
		disposition: writeContracts.has(write) && readContracts.has(get!) ? "partial" : "unverified",
		evidence: ["Dedicated OpenAPI GET and write contract"],
		reason:
			kind === "active_service_policies"
				? "Policy assignments captured in application namespaces. The demo tenant returned HTTP 400 in system."
				: "Writable settings only. External identity infrastructure and platform state require separate recovery steps.",
	};
});

export const backupCoverage = new Map([...resources, ...settings].map(entry => [entry.kind, entry]));
