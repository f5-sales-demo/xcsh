import type { OpenAPISpec } from "./immutable-selection";
import { createBody, resolveSchema } from "./immutable-selection";
import {
	compareMutationConfiguration,
	jsonFields,
	type MutationCompletion,
	type MutationOperation,
} from "./mutation-outcome";

type Endpoint = OpenAPISpec["paths"][string][string];

export interface MutationEndpointContract {
	notFound: boolean;
	supported?: boolean;
	compare?: (
		payload: Record<string, unknown>,
		form?: string,
	) => (actual: Record<string, unknown>) => string | undefined;
	ifMatch?: boolean;
	completion?: (
		target: { apiBase: string; namespace: string; name: string },
		read: Parameters<typeof import("./mutation-outcome").bindMutationCompletion>[0]["read"],
	) => MutationCompletion;
	merge?: (
		current: Record<string, unknown>,
		changes: Record<string, unknown>,
		form?: string,
	) => Record<string, unknown>;
}

function mergeConfig(current: Record<string, unknown>, changes: Record<string, unknown>): Record<string, unknown> {
	const entries = Object.entries(changes).map(([key, value]) => {
		const previous = Object.hasOwn(current, key) ? jsonFields(current[key]) : undefined;
		const next = jsonFields(value);
		return [key, previous && next && Object.keys(next).length ? mergeConfig(previous, next) : value];
	});
	return { ...current, ...Object.fromEntries(entries) };
}

/** An origin pool's typed health-check reference can omit its redundant kind in XC readback. */
export function originPoolHealthCheckKinds(projected: unknown, original = projected): unknown {
	const body = jsonFields(projected);
	const spec = jsonFields(body?.spec);
	const originalSpec = jsonFields(jsonFields(original)?.spec);
	if (!Array.isArray(spec?.healthcheck) || !Array.isArray(originalSpec?.healthcheck)) return projected;
	const originalRefs = originalSpec.healthcheck;
	return {
		...body,
		spec: {
			...spec,
			healthcheck: spec.healthcheck.map((ref, index) => {
				const fields = jsonFields(ref);
				const kind = jsonFields(originalRefs[index])?.kind;
				return fields ? { ...fields, kind: kind === undefined ? "healthcheck" : kind } : ref;
			}),
		},
	};
}

export function catalogMutationContract(
	spec: OpenAPISpec,
	read?: Endpoint,
	write?: Endpoint,
	resourceKind?: string,
): MutationEndpointContract {
	const schema = jsonFields(jsonFields(jsonFields(write?.requestBody?.content)?.["application/json"])?.schema);
	const properties = schema && jsonFields(resolveSchema(schema, spec).properties);
	const resourceVersion = jsonFields(properties?.resource_version);
	const concurrency = jsonFields(resourceVersion?.["x-f5xc-concurrency-token"]);
	const echoVersion =
		concurrency?.server_assigned === true &&
		Array.isArray(concurrency.echo_on_operations) &&
		concurrency.echo_on_operations.includes("replace");

	const parameters = Array.isArray(write?.parameters) ? write.parameters : [];
	return {
		notFound: Object.hasOwn(jsonFields(read?.responses) ?? {}, "404"),
		supported: !!(read && write),
		ifMatch: parameters.some(parameter => {
			const field = jsonFields(parameter);
			return field?.in === "header" && typeof field.name === "string" && field.name.toLowerCase() === "if-match";
		}),
		merge: schema
			? (current, changes, form = "replace_form") => {
					const writable = jsonFields(createBody(current[form] ?? current, schema, spec));
					if (!writable) throw new Error("Missing writable configuration");
					if (!echoVersion) delete writable.resource_version;
					return mergeConfig(writable, changes);
				}
			: undefined,
		compare: schema
			? (payload, form) =>
					compareMutationConfiguration(
						payload,
						value => {
							const projected = createBody(value, schema, spec);
							return resourceKind === "origin_pool" ? originPoolHealthCheckKinds(projected, value) : projected;
						},
						form,
					)
			: undefined,
	};
}

const methods = { create: "post", update: "put", delete: "delete" } as const;
const normalize = (path: string) => path.replace(/\{(?:metadata|system_metadata)\.(namespace|name)\}/g, "{$1}");

export function manifestMutationContracts(
	specs: Readonly<Record<string, OpenAPISpec>>,
	paths: { get: string } & Record<MutationOperation, string>,
	resourceKind: string,
): (operation: MutationOperation) => MutationEndpointContract {
	let contracts: Record<MutationOperation, MutationEndpointContract> | undefined;
	return operation => {
		if (!contracts) {
			const getPath = normalize(paths.get);
			const writePaths = Object.fromEntries(
				Object.entries(methods).map(([op]) => [op, normalize(paths[op as MutationOperation])]),
			);
			contracts = {
				create: { notFound: false, supported: false },
				update: { notFound: false, supported: false },
				delete: { notFound: false, supported: false },
			};
			for (const spec of Object.values(specs)) {
				let read: Endpoint | undefined;
				const writes: Partial<Record<MutationOperation, Endpoint>> = {};
				for (const [path, endpoints] of Object.entries(spec.paths)) {
					const normalized = normalize(path);
					if (normalized === getPath && endpoints.get) read = endpoints.get;
					for (const op of ["create", "update", "delete"] as const) {
						const write = endpoints[methods[op]];
						if (normalized === writePaths[op] && write) writes[op] = write;
					}
				}
				if (read) {
					for (const op of ["create", "update", "delete"] as const) {
						if (writes[op] || !contracts[op].supported)
							contracts[op] = catalogMutationContract(spec, read, writes[op], resourceKind);
					}
				}
			}
		}
		return contracts[operation];
	};
}
