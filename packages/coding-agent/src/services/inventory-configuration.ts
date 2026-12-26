import { isDeepStrictEqual } from "node:util";
import { API_SPEC_DATA } from "../internal-urls/api-spec-index.generated";
import { resolveSchemaRef } from "../internal-urls/api-spec-resolve";
import type { OpenAPISpec } from "../internal-urls/api-spec-types";
import { apiFields, safeApiText, sensitiveField } from "../tools/xcsh-api-presentation";

type Fields = Record<string, unknown>;

interface InventoryConfigurationSchema {
	api: OpenAPISpec;
	spec?: Fields;
	metadata?: Fields;
}

const schemas = new Map<string, InventoryConfigurationSchema | undefined>();
const sensitiveConfigurationKeys = new Set([
	"certificateurl",
	"trustedcaurl",
	"keyurl",
	"accesskey",
	"accesskeyid",
	"authkey",
	"clientkey",
	"sshkey",
	"passwd",
	"passwdurl",
	"tsigkeyvalue",
	"expectedresponse",
]);

export const inventoryConfigurationRequested = (columns: readonly string[]) =>
	columns.includes("name") || columns.includes("metadata.name");

export function inventoryConfigurationSchema(path: string, operation?: string) {
	const key = JSON.stringify([path, operation]);
	if (schemas.has(key)) return schemas.get(key);
	const candidates = [];
	for (const api of Object.values(API_SPEC_DATA) as OpenAPISpec[]) {
		const read = api.paths[path]?.get;
		if (
			!read ||
			(operation && read.operationId !== operation) ||
			!read.parameters?.some(param => param.in === "query" && param.name === "report_fields")
		)
			continue;
		const response = apiFields(read.responses?.["200"]);
		const media = apiFields(apiFields(response?.content)?.["application/json"]);
		const schema = apiFields(media?.schema);
		if (!schema) continue;
		const list = apiFields(resolveSchemaRef(schema, api).properties);
		const items = apiFields(apiFields(list?.items)?.items);
		if (!items) continue;
		const row = apiFields(resolveSchemaRef(items, api).properties);
		const spec = apiFields(row?.get_spec);
		const properties = spec && apiFields(resolveSchemaRef(spec, api).properties);
		if (properties && Object.keys(properties).length)
			candidates.push({ api, spec, metadata: apiFields(row?.metadata) });
	}
	const selected = candidates.length === 1 ? candidates[0] : undefined;
	schemas.set(key, selected);
	return selected;
}

function hiddenSchema(schema: Fields): boolean {
	return (
		schema.readOnly === true ||
		schema.writeOnly === true ||
		schema["x-f5xc-sensitive"] === true ||
		["password", "byte", "binary"].includes(String(schema.format))
	);
}

export function projectInventoryConfiguration(
	source: InventoryConfigurationSchema,
	spec: unknown,
	metadata: unknown,
	secrets: readonly string[],
	options: {
		isDefault?: (path: string, value: unknown) => boolean;
		explicitChoices?: ReadonlySet<string>;
	} = {},
): Fields | undefined {
	if (!apiFields(spec)) return;
	const clean = (value: string) => {
		let text = value;
		for (const secret of secrets) if (secret) text = text.replaceAll(secret, "[Redacted]");
		return safeApiText(text);
	};
	const project = (value: unknown, descriptor: Fields | undefined, path: string): unknown => {
		if (!descriptor || value == null || hiddenSchema(descriptor)) return undefined;
		const schema = resolveSchemaRef(descriptor, source.api);
		if (
			hiddenSchema(schema) ||
			isDeepStrictEqual(value, schema.default) ||
			(path === "metadata.disable" && value === false) ||
			options.isDefault?.(path, value)
		)
			return undefined;
		if (Array.isArray(value)) {
			const items = apiFields(schema.items);
			const projected = value.map(item => project(item, items, path + "[]")).filter(item => item !== undefined);
			return projected.length ? projected : undefined;
		}
		const object = apiFields(value);
		if (object) {
			const properties = apiFields(schema.properties) ?? {};
			const additional = apiFields(schema.additionalProperties);
			const entries = Object.entries(object).flatMap(([key, child]) => {
				if (
					(sensitiveField(key) && key !== "header_transformation_type") ||
					sensitiveConfigurationKeys.has(key.replace(/[^a-z0-9]/gi, "").toLowerCase())
				)
					return [];
				const knownProperty = Object.hasOwn(properties, key);
				const childSchema = knownProperty ? apiFields(properties[key]) : additional;
				const projected =
					!knownProperty && additional?.type === "string" && child === "" && !hiddenSchema(additional)
						? ""
						: project(child, childSchema, path + "." + key);
				return projected === undefined ? [] : [[clean(key), projected] as const];
			});
			if (entries.length) return Object.fromEntries(entries);
			if (options.explicitChoices?.has(path) || schema["x-displayname"] === "Empty") return {};
			return undefined;
		}
		if (typeof value === "string") {
			// URLs and probe paths can carry credentials in queries or fragments.
			const pathValue = /(?:^|[_.])(?:path|url|uri)(?:\[\])?$/i.test(path) || schema.format === "uri";
			const safe = pathValue && /^(?:\/|https?:\/\/)/i.test(value) ? value.split(/[?#]/, 1)[0]! : value;
			return clean(safe) || undefined;
		}
		if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
		return undefined;
	};
	const object = apiFields(metadata);
	const configuredMetadata = apiFields(
		project(
			{
				description: object?.description,
				disable: object?.disable,
				labels: object?.labels,
				annotations: object?.annotations,
			},
			source.metadata,
			"metadata",
		),
	);
	const configuredSpec = apiFields(project(spec, source.spec, "spec"));
	return {
		...(configuredMetadata && { metadata: configuredMetadata }),
		...(configuredSpec && { spec: configuredSpec }),
	};
}
