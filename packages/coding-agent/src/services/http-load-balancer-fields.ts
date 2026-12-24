import { parse } from "yaml";
import { API_SPEC_DATA } from "../internal-urls/api-spec-index.generated";
import type { OpenAPISpec } from "../internal-urls/api-spec-types";
import { CONSOLE_CATALOG_DATA } from "../internal-urls/console-catalog.generated";
import { CONSOLE_FIELD_METADATA } from "../internal-urls/console-field-metadata.generated";
import { HTTP_LOAD_BALANCER_GET_PATH } from "../internal-urls/http-load-balancer-get";
import { safeToolText } from "../modes/components/tool-evidence";

interface Schema {
	$ref?: string;
	allOf?: Schema[];
	oneOf?: Schema[];
	anyOf?: Schema[];
	properties?: Record<string, Schema>;
	items?: Schema;
	additionalProperties?: unknown;
	type?: string;
	enum?: unknown[];
	writeOnly?: boolean;
	format?: string;
	"x-displayname"?: string;
}

export interface InventoryField {
	id: string;
	label: string;
	format?: "date-time";
}

export const inventoryRecord = (value: unknown): Record<string, unknown> | undefined =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export const HTTP_LOAD_BALANCER_LIST_PATH = HTTP_LOAD_BALANCER_GET_PATH.replace("/{name}", "");
export const HTTP_LOAD_BALANCER_ROUTE = "http-load-balancers";
const virtual = API_SPEC_DATA.virtual as OpenAPISpec | undefined;
const schemas = virtual?.components?.schemas as Record<string, Schema> | undefined;
export const HTTP_LOAD_BALANCER_SCHEMA_VERSION = virtual?.info.version;
const response = virtual?.paths[HTTP_LOAD_BALANCER_GET_PATH]?.get?.responses?.["200"] as
	| { content?: { "application/json"?: { schema?: Schema } } }
	| undefined;
const root = response?.content?.["application/json"]?.schema;
const formLabels = CONSOLE_FIELD_METADATA.resources.http_loadbalancer;
const title = (key: string) => key.replaceAll("_", " ").replace(/\b\w/g, char => char.toUpperCase());
const names: Record<string, string> = {
	"metadata.name": "Name",
	"metadata.namespace": "Namespace",
	"spec.state": "DNS Info",
	"spec.auto_cert_info.dns_zones[].name": "DNS Zones",
	"spec.cert_state": "Validity",
	"spec.auto_cert_info.auto_cert_expiry": "Certificate Expiration",
	"spec.domains[]": "Domains",
	"metadata.description": "Description",
	"metadata.disable": "Disabled",
	"system_metadata.creator_id": "Creator ID",
	"system_metadata.creation_timestamp": "Created",
	"system_metadata.modification_timestamp": "Modification Timestamp",
	"spec.default_route_pools[].pool.name": "Origin Pools",
};

// These list response fields are optional, even for a complete collection.
export const OPTIONAL_LIST_METADATA_COLUMNS = [
	"metadata.description",
	"system_metadata.creator_id",
	"system_metadata.creation_timestamp",
	"system_metadata.modification_timestamp",
];

export const DEFAULT_INVENTORY_COLUMNS = [
	"metadata.name",
	"metadata.namespace",
	"spec.state",
	"spec.auto_cert_info.dns_zones[].name",
	"spec.cert_state",
	"spec.auto_cert_info.auto_cert_expiry",
	"spec.domains[]",
	"metadata.disable",
	...OPTIONAL_LIST_METADATA_COLUMNS,
];
export const INVENTORY_PREFERRED_LABELS = new Map(Object.entries(names).map(([id, label]) => [label, id]));

function protectedField(key: string, schema: Schema): boolean {
	return (
		schema.writeOnly === true ||
		schema.format === "password" ||
		/(?:^|[._/])(?:create_form|replace_form|(?:set_)?(?:request_|response_)?headers?|(?:client_|private_|secret_|access_|api_|auth_|bearer_|refresh_)?(?:secrets?|passwords?|tokens?|credentials?|private_key|api_key|passphrase|authorization|cookies?))(?:$|[._/])/i.test(
			key.replace("#/components/schemas/", ""),
		) ||
		/(?:Credentials|Authentication|Bearer|Secret|PrivateKey)(?:__|$)/.test(schema.$ref ?? "")
	);
}

let cachedFields: ReadonlyMap<string, InventoryField> | undefined;

export function httpLoadBalancerFields(): ReadonlyMap<string, InventoryField> {
	if (cachedFields) return cachedFields;
	const fields = new Map<string, InventoryField>();
	function walk(schema: Schema, path: string, label: string, refs: ReadonlySet<string>): void {
		const key = path.split(".").at(-1)?.replace(/\[\]$/, "") ?? "";
		if (protectedField(key, schema)) return;
		if (schema.$ref) {
			const name = schema.$ref.replace(/^#\/components\/schemas\//, "");
			const resolved = schemas?.[name];
			if (resolved && !refs.has(name)) walk(resolved, path, label, new Set([...refs, name]));
		}
		for (const child of [...(schema.allOf ?? []), ...(schema.oneOf ?? []), ...(schema.anyOf ?? [])]) {
			walk(child, path, label, refs);
		}
		for (const [name, child] of Object.entries(schema.properties ?? {})) {
			const id = path ? `${path}.${name}` : name;
			walk(child, id, formLabels?.[id]?.label ?? child["x-displayname"]?.replace(/\.$/, "") ?? title(name), refs);
		}
		if (schema.items) walk(schema.items, `${path}[]`, label, refs);
		const leaf = schema.enum || ["string", "integer", "number", "boolean"].includes(schema.type ?? "");
		const marker =
			schema["x-displayname"] === "Empty" ||
			(schema.type === "object" &&
				schema.properties &&
				!Object.keys(schema.properties).length &&
				!schema.additionalProperties);
		if (path && (leaf || marker))
			fields.set(path, {
				id: path,
				label: names[path] ?? label,
				...(schema.format === "date-time" && { format: "date-time" }),
			});
	}
	if (root) walk(root, "", "", new Set());
	cachedFields = fields;
	return fields;
}

export const inventoryFieldLabel = (id: string) => httpLoadBalancerFields().get(id)?.label ?? names[id] ?? id;

/** Read only schema-approved leaves. Missing and explicitly empty are distinct. */
export function inventoryFieldValue(value: unknown, id: string): string | null {
	if (!httpLoadBalancerFields().has(id)) return null;
	const path = id.split(".");
	function read(node: unknown, index: number): string[] | undefined {
		if (index === path.length) {
			if (typeof node === "string") return [safeToolText(node).replace(/[\r\n\t]+/g, " ")];
			if (typeof node === "number" || typeof node === "boolean") return [String(node)];
			if (node && inventoryRecord(node) && !Object.keys(node).length) return ["Set"];
			return undefined;
		}
		const key = path[index]!;
		const array = key.endsWith("[]");
		const child = inventoryRecord(node)?.[array ? key.slice(0, -2) : key];
		if (!array) return read(child, index + 1);
		if (!Array.isArray(child)) return undefined;
		const values = child.flatMap(item => read(item, index + 1) ?? []);
		return child.length && !values.length ? undefined : values;
	}
	const values = read(value, 0);
	if (id === "spec.auto_cert_info.auto_cert_expiry" && !values?.some(Boolean)) {
		// Recent XC responses report externally managed listener expirations here.
		const timestamps = inventoryRecord(
			inventoryRecord(value)?.spec,
		)?.downstream_tls_certificate_expiration_timestamps;
		if (
			Array.isArray(timestamps) &&
			timestamps.length &&
			timestamps.every(
				item => typeof item === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/.test(item),
			)
		)
			return [...new Set(timestamps as string[])].join(", ");
	}
	return values === undefined ? null : values.filter(Boolean).join(", ");
}

let route: { label: string; breadcrumbs: string[]; workspace: string } | undefined;

export function httpLoadBalancerRoute() {
	if (route) return route;
	const parsed = parse(CONSOLE_CATALOG_DATA.routes[HTTP_LOAD_BALANCER_ROUTE] ?? "") as {
		label: string;
		route: { breadcrumbs: string[] };
		context: { workspace: string };
	};
	route = { label: parsed.label, breadcrumbs: parsed.route.breadcrumbs, workspace: parsed.context.workspace };
	return route;
}
