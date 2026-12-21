import {
	catalogMutationContract,
	compareMutationConfiguration,
	jsonFields as fields,
	validMutationSegment as pathSegment,
} from "@f5-sales-demo/pi-resource-management";
import type { OpenAPISpec } from "@f5-sales-demo/pi-resource-management/immutable-selection";
import { normalizeApiPath } from "../internal-urls/api-spec-types";

type Operation = OpenAPISpec["paths"][string][string];

type WriteMethod = "POST" | "PUT" | "PATCH" | "DELETE";

interface ReadbackRoute {
	writePath: string[];
	readPath: string[];
	method: WriteMethod;
	spec: OpenAPISpec;
	write: Operation;
	read: Operation;
}

export interface MutationReadback {
	outcome: "verified" | "mismatch" | "unavailable";
	attempts: number;
	status?: number;
	reason?: string;
}

const resourceNamespace = /^\/api\/(?:config\/(?:dns\/)?|web\/)namespaces\/([^/]+)/;
const placeholder = /^\{[^{}]+\}$/;
let catalogRoutes: ReadbackRoute[] | undefined;

function routes(): ReadbackRoute[] {
	if (catalogRoutes) return catalogRoutes;
	const { API_SPEC_DATA } = require("../internal-urls/api-spec-index.generated") as {
		API_SPEC_DATA: Readonly<Record<string, OpenAPISpec>>;
	};
	const result: ReadbackRoute[] = [];
	for (const spec of Object.values(API_SPEC_DATA)) {
		const normalized = new Map<string, Record<string, Operation>>();
		for (const [template, operations] of Object.entries(spec.paths)) {
			const path = normalizeApiPath(template);
			normalized.set(path, { ...normalized.get(path), ...operations });
		}
		for (const [path, operations] of normalized) {
			const namespace = resourceNamespace.exec(path)?.[1];
			const readPath = path.split("/");
			const last = readPath.at(-1)!;
			if (!namespace || !placeholder.test(last) || namespace === last || !operations.get) continue;
			const readCollection = readPath.slice(0, -1);
			const create = normalized.get(readCollection.join("/"))?.post;
			const read = operations.get;
			if (create) result.push({ writePath: readCollection, readPath, method: "POST", spec, write: create, read });
			for (const method of ["PUT", "PATCH", "DELETE"] as const) {
				const write = operations[method.toLowerCase()];
				if (write) result.push({ writePath: readPath, readPath, method, spec, write, read });
			}
		}
	}
	catalogRoutes = result;
	return result;
}

export function mutationReadbackTarget(
	method: string,
	apiBase: string,
	resolvedPath: string,
	payload: string | undefined,
) {
	const path = resolvedPath.split(/[?#]/, 1)[0]!.replace(/\/+$/, "");
	const namespace = resourceNamespace.exec(path)?.[1];
	const base = URL.parse(apiBase);
	const url = URL.parse(apiBase + resolvedPath);
	if (
		method === "GET" ||
		!base ||
		url?.origin !== base.origin ||
		url.pathname.replace(/\/+$/, "") !== base.pathname.replace(/\/+$/, "") + path
	)
		return;
	if (method === "POST" && path === "/api/web/namespaces") {
		const body = fields(JSON.parse(payload ?? "null"));
		const name = fields(body?.metadata)?.name;
		const identity = { namespace: undefined, name: typeof name === "string" ? name : undefined };
		const resource = "namespaces";
		if (!body || !identity.name || !pathSegment(identity.name))
			return { identity, resource, problem: "The payload does not establish a valid namespace name." };
		return {
			identity,
			resource,
			readPath: `${path}/${encodeURIComponent(identity.name)}`,
			notFound: true,
			compare: compareMutationConfiguration(body),
		};
	}
	if (!namespace) return;
	const segments = path.split("/");
	const route = routes().find(
		entry =>
			entry.method === method &&
			entry.writePath.length === segments.length &&
			entry.writePath.every((part, index) => part === segments[index] || placeholder.test(part)),
	);
	if (!route) return;
	const body = fields(JSON.parse(payload ?? "null"));
	const metadata = fields(body?.metadata);
	const resolvedNamespace = decodeURIComponent(namespace);
	const name = method === "POST" ? metadata?.name : decodeURIComponent(segments.at(-1)!);
	const resource = route.readPath.at(-2)!;
	const identity = { namespace: resolvedNamespace, name: typeof name === "string" ? name : undefined };
	if (
		typeof name !== "string" ||
		!pathSegment(name) ||
		!pathSegment(resolvedNamespace) ||
		(metadata?.name !== undefined && metadata.name !== name) ||
		(metadata?.namespace !== undefined && metadata.namespace !== "" && metadata.namespace !== resolvedNamespace)
	) {
		return {
			identity,
			resource,
			problem: "The write payload and route do not establish a consistent resource name and namespace.",
		};
	}
	const readPath = method === "POST" ? `${path}/${encodeURIComponent(name)}` : path;
	if (route.spec.paths[readPath]?.get && route.readPath.join("/") !== readPath) {
		return { identity, resource, problem: "A different documented GET occupies the resolved resource path." };
	}
	const contract = catalogMutationContract(
		route.spec,
		route.read,
		route.write,
		resource === "origin_pools" ? "origin_pool" : undefined,
	);
	if (method === "DELETE") {
		return contract.notFound
			? { identity, resource, readPath, notFound: true, ifMatch: contract.ifMatch }
			: { identity, resource, problem: "The named GET has no documented HTTP 404 response." };
	}
	if (!body || !contract.compare)
		return { identity, resource, problem: "The write has no readable configuration payload or schema." };
	const form = resource === "certificates" ? "replace_form" : undefined;
	return {
		identity,
		resource,
		readPath: form ? readPath + "?response_format=2" : readPath,
		notFound: contract.notFound,
		ifMatch: contract.ifMatch,
		compare: contract.compare(body, form),
		prepareMerge:
			contract.merge &&
			((current: Record<string, unknown>) => {
				const outgoing = contract.merge!(current, body);
				return { outgoing, compare: contract.compare!(outgoing, form) };
			}),
	};
}
