import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import { apiFields } from "../tools/xcsh-api-presentation";
import type { InventoryField } from "./http-load-balancer-fields";

export const SHARED_CONFIGURATION = "shared-configuration";

export const sharedInventoryFields = {
	labelKey: "Key",
	labelValue: "Value",
	certificateName: "Common Name",
	certificateExpiry: "Expires",
	certificateDomains: "Domains",
	ipv4: "IPv4 address",
	ipv6: "IPv6 address",
	siteType: "Site Type",
	virtualSiteCount: "Virtual Sites",
	routeCount: "Routes",
	vcpus: "vCPUs",
	memory: "Memory (MiB)",
	storage: "Ephemeral Storage (MiB)",
	ruleCount: "Rules",
	featureCount: "Features",
	algorithm: "Algorithm",
	mitigationType: "Mitigation Type",
	reportStatus: "Generation Status",
	deliveryStatus: "Delivery Status",
	sentAt: "Sent",
} as const;

type FieldId = keyof typeof sharedInventoryFields;
type Projection = { id: FieldId; key: string; count?: true; format?: RegExp; certificate?: true };

const enumValue = /^[A-Z][A-Z_0-9]{0,79}$/;
const ipValue = /^[\da-f.:]+$/i;
const byKind: Readonly<Partial<Record<string, readonly Projection[]>>> = {
	certificate: [
		{ id: "certificateName", key: "common_name", format: /^(?:\*\.)?[a-z\d][a-z\d.-]{0,252}$/i, certificate: true },
		{
			id: "certificateExpiry",
			key: "expiry",
			format: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/,
			certificate: true,
		},
		{ id: "certificateDomains", key: "subject_alternative_names", count: true, certificate: true },
	],
	public_ip: [
		{ id: "ipv4", key: "ip", format: ipValue },
		{ id: "ipv6", key: "ipv6", format: ipValue },
		{ id: "virtualSiteCount", key: "virtual_sites", count: true },
	],
	route: [{ id: "routeCount", key: "routes", count: true }],
	virtual_site: [{ id: "siteType", key: "site_type", format: enumValue }],
	workload_flavor: [
		{ id: "vcpus", key: "vcpus" },
		{ id: "memory", key: "memory" },
		{ id: "storage", key: "ephemeral_storage" },
	],
	app_type: [{ id: "featureCount", key: "features", count: true }],
	secret_policy: [
		{ id: "algorithm", key: "algo", format: enumValue },
		{ id: "ruleCount", key: "rules", count: true },
	],
	service_policy: [
		{ id: "algorithm", key: "algo", format: enumValue },
		{ id: "ruleCount", key: "rules", count: true },
	],
	malicious_user_mitigation: [{ id: "mitigationType", key: "mitigation_type", format: enumValue }],
};

const projections = (route: ConsoleInventoryRoute | undefined) =>
	route?.reader?.kind === "collection" && route.workspace === SHARED_CONFIGURATION
		? (byKind[route.reader.detail?.objectKind ?? ""] ?? [])
		: [];

export function sharedInventoryColumns(route: ConsoleInventoryRoute): InventoryField[] {
	let ids: readonly FieldId[];
	if (route.reader?.kind === "reports-history") ids = ["reportStatus", "deliveryStatus", "sentAt"];
	else if (route.reader?.kind === "collection" && route.reader.arrayField)
		ids = route.reader.arrayField === "label" ? ["labelKey", "labelValue"] : ["labelKey"];
	else ids = projections(route).map(({ id }) => id);
	return ids.map(id => ({ id, label: sharedInventoryFields[id] }));
}

export const sharedInventorySpecRequested = (route: ConsoleInventoryRoute | undefined, columns: readonly string[]) =>
	projections(route).some(({ id }) => columns.includes(id));

export function projectSharedInventorySpec(route: ConsoleInventoryRoute | undefined, value: unknown) {
	const spec = apiFields(value);
	if (!spec) return {};
	return Object.fromEntries(
		projections(route).flatMap(({ id, key, count, format, certificate }) => {
			const source = certificate ? Array.isArray(spec.infos) && apiFields(spec.infos[0]) : spec;
			const field = source ? source[key] : undefined;
			const value = count
				? Array.isArray(field)
					? field.length
					: undefined
				: format
					? typeof field === "string" && format.test(field)
						? field
						: undefined
					: typeof field === "number" && Number.isFinite(field) && field >= 0
						? field
						: undefined;
			return value === undefined ? [] : [[id, value]];
		}),
	);
}
