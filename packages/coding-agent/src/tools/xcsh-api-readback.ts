import { setTimeout as delay } from "node:timers/promises";
import { configurationMismatch } from "@f5-sales-demo/pi-resource-management";
import { createBody, type OpenAPISpec } from "@f5-sales-demo/pi-resource-management/immutable-selection";
import { normalizeApiPath } from "../internal-urls/api-spec-types";

type Fields = Record<string, unknown>;
type Operation = OpenAPISpec["paths"][string][string];

function fields(value: unknown): Fields | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : undefined;
}

type WriteMethod = "POST" | "PUT" | "PATCH" | "DELETE";

interface ReadbackRoute {
	writePath: string[];
	readPath: string[];
	method: WriteMethod;
	spec: OpenAPISpec;
	write: Operation;
	notFound: boolean;
}

export interface MutationReadback {
	outcome: "verified" | "mismatch" | "unavailable";
	attempts: number;
	status?: number;
	reason?: string;
}

export interface MutationPreflight {
	outcome: "present" | "absent" | "unavailable";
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
			const notFound = Object.hasOwn(fields(operations.get.responses) ?? {}, "404");
			if (create)
				result.push({ writePath: readCollection, readPath, method: "POST", spec, write: create, notFound });
			for (const method of ["PUT", "PATCH", "DELETE"] as const) {
				const write = operations[method.toLowerCase()];
				if (write) result.push({ writePath: readPath, readPath, method, spec, write, notFound });
			}
		}
	}
	catalogRoutes = result;
	return result;
}

function pathSegment(value: string): boolean {
	return Boolean(value) && !/[\\/\p{Cc}]/u.test(value) && value !== "." && value !== "..";
}

export function mutationReadbackTarget(method: string, url: string, resolvedPath: string, payload: string | undefined) {
	const path = resolvedPath.split(/[?#]/, 1)[0]!.replace(/\/+$/, "");
	const namespace = resourceNamespace.exec(path)?.[1];
	if (method === "GET" || URL.parse(url)?.pathname.replace(/\/+$/, "") !== path) return;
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
			body,
			plainBody: true,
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
	if (method === "DELETE") {
		return route.notFound
			? { identity, resource, readPath, notFound: true }
			: { identity, resource, problem: "The named GET has no documented HTTP 404 response." };
	}
	const content = fields(route.write.requestBody?.content);
	const schema = fields(fields(content?.["application/json"])?.schema);
	if (!body || !schema)
		return { identity, resource, problem: "The write has no readable configuration payload or schema." };
	return { identity, resource, readPath, notFound: route.notFound, spec: route.spec, schema, body };
}

type Target = NonNullable<ReturnType<typeof mutationReadbackTarget>>;
type NamedRead = (path: string, signal: AbortSignal) => Promise<Response>;
const MAX_ATTEMPTS = 5;
const READBACK_MS = 8_000;

export async function inspectMutationState(
	target: Target,
	fetchRead: NamedRead,
	signal: AbortSignal,
): Promise<MutationPreflight> {
	if (!target.readPath) return { outcome: "unavailable", reason: target.problem };
	let status: number | undefined;
	try {
		signal.throwIfAborted();
		const response = await fetchRead(target.readPath, signal);
		status = response.status;
		if (!response.ok || response.redirected) {
			await response.body?.cancel().catch(() => {});
			signal.throwIfAborted();
			if (status === 404 && target.notFound && !response.redirected) return { outcome: "absent", status };
			const reason = response.redirected
				? "The named GET followed a redirect."
				: `The named GET returned HTTP ${status}.`;
			return { outcome: "unavailable", status, reason };
		}
		const metadata = fields(fields(await response.json())?.metadata);
		signal.throwIfAborted();
		if (
			metadata?.name === target.identity.name &&
			(target.identity.namespace === undefined || metadata?.namespace === target.identity.namespace)
		)
			return { outcome: "present", status };
		return {
			outcome: "unavailable",
			status,
			reason: "The named GET did not confirm the requested name and namespace.",
		};
	} catch {
		const reason = signal.aborted
			? "The named GET was cancelled or timed out."
			: status === undefined
				? "The named GET failed before an HTTP response."
				: "The named GET did not return usable resource identity.";
		return { outcome: "unavailable", status, reason };
	}
}

export async function verifyMutation(
	target: Target,
	fetchRead: NamedRead,
	deadline: AbortSignal,
	callerSignal?: AbortSignal,
): Promise<MutationReadback> {
	if (!target.readPath) return { outcome: "unavailable", attempts: 0, reason: target.problem };
	const signal = AbortSignal.any([deadline, AbortSignal.timeout(READBACK_MS)]);
	const expires = performance.now() + READBACK_MS;
	let status: number | undefined;
	let attempts = 0;
	let outcome: MutationReadback["outcome"] = "unavailable";
	let reason = "Readback did not complete.";
	try {
		const expected = target.plainBody
			? target.body
			: target.schema && fields(createBody(target.body, target.schema, target.spec));
		if (target.schema && !expected) {
			return { outcome: "unavailable", attempts, reason: "The requested configuration could not be compared." };
		}
		while (attempts < MAX_ATTEMPTS) {
			signal.throwIfAborted();
			attempts++;
			let waitMs = 400 * 2 ** (attempts - 1);
			try {
				status = undefined;
				outcome = "unavailable";
				const response = await fetchRead(target.readPath, signal);
				status = response.status;
				if (!response.ok) {
					await response.body?.cancel().catch(() => {});
					signal.throwIfAborted();
					if (status === 404 && target.notFound) {
						if (!expected) return { outcome: "verified", attempts, status };
						outcome = "mismatch";
						reason = "The named resource was absent.";
					} else {
						reason = `The named GET returned HTTP ${status}.`;
						if (status !== 408 && status !== 429 && status < 500) break;
						const retryAfter = response.headers.get("retry-after");
						if (retryAfter) {
							const serverDelay = /^\d+$/.test(retryAfter)
								? Number(retryAfter) * 1000
								: Date.parse(retryAfter) - Date.now();
							if (Number.isFinite(serverDelay)) waitMs = Math.max(waitMs, serverDelay);
						}
					}
				} else {
					const object = fields(await response.json().catch(() => undefined));
					signal.throwIfAborted();
					const metadata = fields(object?.metadata);
					if (
						!object ||
						typeof metadata?.name !== "string" ||
						(target.identity.namespace !== undefined && typeof metadata.namespace !== "string")
					) {
						reason = "The named GET did not return usable resource identity.";
						break;
					}
					outcome = "mismatch";
					if (
						metadata.name !== target.identity.name ||
						(target.identity.namespace !== undefined && metadata.namespace !== target.identity.namespace)
					) {
						reason = "The returned name or namespace differed from the requested identity.";
						break;
					}
					reason = "The named resource was still present.";
					if (expected) {
						const writable = target.schema
							? createBody(object.create_form ?? object, target.schema, target.spec)
							: object;
						const mismatch = configurationMismatch(writable, expected);
						if (!mismatch) return { outcome: "verified", attempts, status };
						reason = `The requested writable field ${mismatch} differed or was missing.`;
					}
				}
			} catch {
				signal.throwIfAborted();
				outcome = "unavailable";
				reason =
					status === undefined
						? "The named GET failed before an HTTP response."
						: "The returned configuration could not be compared.";
				if (status !== undefined) break;
			}
			if (attempts === MAX_ATTEMPTS || performance.now() + waitMs >= expires) break;
			await delay(waitMs, undefined, { signal });
		}
	} catch {
		outcome = "unavailable";
		reason = callerSignal?.aborted
			? "Readback was cancelled."
			: signal.aborted
				? "Readback reached its deadline."
				: "The requested configuration could not be compared.";
	}
	return { outcome, attempts, status, reason };
}
