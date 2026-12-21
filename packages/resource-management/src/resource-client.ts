import { computeResourceDiff } from "./diff-engine";
import type { ExportedManifest } from "./manifest-export";
import { toManifest, toManifestList } from "./manifest-export";
import { originPoolHealthCheckKinds } from "./mutation-contract";
import {
	compareMutationConfiguration,
	jsonFields,
	legacyCreateOutcome,
	type MutationObservation,
	type MutationOperation,
	mutationHttpResponse,
	mutationReadHeaders,
	observeMutation,
	runVerifiedMutation,
	validMutationSegment,
} from "./mutation-outcome";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

import type {
	HttpTransport,
	HttpTransportRequest,
	HttpTransportResponse,
	KindResolver,
	OperationResult,
	ResolvedKind,
	ResourceClientOptions,
	ResourceDiff,
	ResourceError,
	ResourceManifest,
} from "./types";

export class FetchTransport implements HttpTransport {
	readonly #apiToken: string;

	constructor(apiToken: string) {
		this.#apiToken = apiToken;
	}

	async request(req: HttpTransportRequest): Promise<HttpTransportResponse> {
		const headers: Record<string, string> = {
			Authorization: `APIToken ${this.#apiToken}`,
			Accept: "application/json",
			"X-Request-ID": crypto.randomUUID(),
			...req.headers,
		};

		let resolvedBody: string | undefined;
		if (req.body && req.method !== "GET") {
			headers["Content-Type"] = "application/json";
			resolvedBody = JSON.stringify(req.body);
		}

		let lastError: Error | undefined;

		const retries = req.method !== "GET" || req.signal ? 0 : MAX_RETRIES;
		for (let attempt = 0; attempt <= retries; attempt++) {
			try {
				const init: RequestInit = {
					method: req.method,
					headers,
					signal: req.signal
						? AbortSignal.any([req.signal, AbortSignal.timeout(30_000)])
						: AbortSignal.timeout(30_000),
					redirect: req.method !== "GET" || req.signal ? "manual" : undefined,
					body: resolvedBody,
				};
				const response = await fetch(req.url, init);

				if (RETRYABLE_STATUSES.has(response.status) && attempt < retries) {
					const retryAfter = response.headers.get("retry-after");
					const seconds = retryAfter ? Number.parseInt(retryAfter, 10) : Number.NaN;
					const delayMs =
						Number.isFinite(seconds) && seconds > 0
							? Math.min(seconds * 1000, 10_000)
							: Math.min(1000 * 2 ** attempt, 10_000);
					await sleep(delayMs);
					continue;
				}

				return mutationHttpResponse(response, headers["X-Request-ID"]!, req.method === "GET" && !req.signal);
			} catch (err) {
				lastError = err as Error;
				if (attempt >= retries) break;
				await sleep(Math.min(1000 * 2 ** attempt, 10_000));
			}
		}

		throw lastError ?? new Error("Request failed after retries");
	}
}

const XCSH_ERROR_CODES: Record<number, string> = {
	3: "INVALID_ARGUMENT",
	5: "NOT_FOUND",
	6: "ALREADY_EXISTS",
	7: "PERMISSION_DENIED",
	8: "RESOURCE_EXHAUSTED",
	9: "FAILED_PRECONDITION",
	13: "INTERNAL",
	14: "UNAVAILABLE",
	16: "UNAUTHENTICATED",
};

const MAX_RETRIES = 3;
const RETRYABLE_STATUSES = new Set([429, 503, 408]);

type MutationInspection = { status: number; body?: Record<string, unknown>; error?: ResourceError };

export class ResourceClient {
	readonly #apiUrl: string;
	readonly #defaultNamespace: string;
	readonly #resolvePayloadVars?: (json: string) => string;
	readonly #transport: HttpTransport;
	readonly #createQuota: ResourceClientOptions["createQuota"];
	readonly #assertCurrent: ResourceClientOptions["assertCurrent"];
	readonly #signal?: AbortSignal;
	readonly #tenant: string;
	readonly #inspections = new WeakMap<
		MutationInspection,
		{ url: string; observation: MutationObservation; expires: number }
	>();

	constructor(options: ResourceClientOptions) {
		// Strip trailing slash(es) so `#buildUrl`'s `${apiUrl}${path}` concat (path
		// templates begin with `/api/...`) cannot emit `//`, which a consumer's
		// `new URL()` would parse as a protocol-relative authority and collapse the
		// request host to a bare label.
		this.#apiUrl = options.apiUrl.replace(/\/+$/, "");
		this.#defaultNamespace = options.namespace;
		this.#resolvePayloadVars = options.resolvePayloadVars;
		this.#transport = options.transport ?? new FetchTransport(options.apiToken);
		this.#createQuota = options.createQuota;
		this.#assertCurrent = options.assertCurrent;
		this.#signal = options.signal;
		this.#tenant = options.tenant ?? URL.parse(this.#apiUrl)?.hostname ?? this.#apiUrl;
	}

	async apply(
		manifest: ResourceManifest,
		resolved: ResolvedKind,
		namespaceOverride?: string,
		dryRun?: "client",
	): Promise<OperationResult> {
		const namespace = this.#resolveNamespace(manifest, namespaceOverride);
		const before = await this.inspectForMutation(resolved, manifest.metadata.name, namespace);
		const operation = before.status === 404 ? "create" : "update";
		if (dryRun && operation === "create") return { status: "dry-run", action: "create" };
		return this.#mutate(operation, resolved, manifest.metadata.name, namespace, manifest, dryRun, before);
	}

	async create(
		manifest: ResourceManifest,
		resolved: ResolvedKind,
		namespaceOverride?: string,
		dryRun?: "client",
		before?: MutationInspection,
	): Promise<OperationResult> {
		if (dryRun) return { status: "dry-run", action: "create" };
		return this.#mutate(
			"create",
			resolved,
			manifest.metadata.name,
			this.#resolveNamespace(manifest, namespaceOverride),
			manifest,
			undefined,
			before,
		);
	}

	async update(
		manifest: ResourceManifest,
		resolved: ResolvedKind,
		namespaceOverride?: string,
		dryRun?: "client",
		before?: MutationInspection,
	): Promise<OperationResult> {
		return this.#mutate(
			"update",
			resolved,
			manifest.metadata.name,
			this.#resolveNamespace(manifest, namespaceOverride),
			manifest,
			dryRun,
			before,
		);
	}

	async delete(
		kind: string,
		name: string,
		resolved: ResolvedKind,
		namespaceOverride?: string,
		dryRun?: "client",
		before?: MutationInspection,
	): Promise<OperationResult> {
		if (dryRun) return { status: "dry-run", action: "delete" };
		return this.#mutate(
			"delete",
			resolved,
			name,
			namespaceOverride ?? this.#defaultNamespace,
			undefined,
			undefined,
			before,
			kind,
		);
	}

	async get(
		resolved: ResolvedKind,
		name?: string,
		namespaceOverride?: string,
	): Promise<{
		items?: Record<string, unknown>[];
		resource?: Record<string, unknown>;
		error?: ResourceError;
		listIncomplete?: boolean;
	}> {
		const namespace = namespaceOverride ?? this.#defaultNamespace;

		if (name) {
			const url = this.#buildUrl(resolved.paths.get, namespace, name);
			const result = await this.#fetchResource(url);
			if (result.error) return { error: result.error };
			return { resource: result.body! };
		}

		const url = this.#buildUrl(resolved.paths.list, namespace);
		const result = await this.#fetchResource(url);
		if (result.error) return { error: result.error };

		const body = result.body!;
		const items = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
		const listIncomplete =
			!Array.isArray(body.items) ||
			(Array.isArray(body.errors) && body.errors.length > 0) ||
			Boolean(body.next_page || body.next_page_token || body.has_more === true);
		return listIncomplete ? { items, listIncomplete } : { items };
	}

	async exportOne(
		kind: string,
		resolved: ResolvedKind,
		name: string,
		namespaceOverride?: string,
	): Promise<{ manifest?: ExportedManifest; error?: ResourceError }> {
		const namespace = namespaceOverride ?? this.#defaultNamespace;
		const url = this.#buildUrl(resolved.paths.get, namespace, name);
		const result = await this.#fetchResource(url);
		if (result.error) return { error: result.error };
		return { manifest: toManifest(result.body!, kind) };
	}

	async exportAll(
		kindResolver: KindResolver,
		namespaceOverride?: string,
		onProgress?: (kind: string, count: number) => void,
	): Promise<{ manifests: ExportedManifest[]; errors: Array<{ kind: string; error: ResourceError }> }> {
		const namespace = namespaceOverride ?? this.#defaultNamespace;
		const kinds = kindResolver.getKindsWithApiPaths();
		const manifests: ExportedManifest[] = [];
		const errors: Array<{ kind: string; error: ResourceError }> = [];

		for (const kind of kinds) {
			try {
				const resolved = kindResolver.resolveKind(kind);
				const url = this.#buildUrl(resolved.paths.list, namespace);
				const result = await this.#fetchResource(url);

				if (result.error) {
					errors.push({ kind, error: result.error });
					continue;
				}

				const exported = toManifestList(result.body!, kind);
				if (exported.length > 0) {
					manifests.push(...exported);
					onProgress?.(kind, exported.length);
				}
			} catch {
				errors.push({ kind, error: { kind: "api", message: `Failed to export ${kind}` } });
			}
		}

		return { manifests, errors };
	}

	async diff(
		manifest: ResourceManifest,
		resolved: ResolvedKind,
		namespaceOverride?: string,
	): Promise<{ diff?: ResourceDiff; isNew: boolean; error?: ResourceError }> {
		const namespace = this.#resolveNamespace(manifest, namespaceOverride);
		const name = manifest.metadata.name;
		const url = this.#buildUrl(resolved.paths.get, namespace, name);

		const existing = await this.#fetchComparisonResource(url, resolved);
		if (existing.status === 404) {
			return { isNew: true };
		}
		if (existing.error) return { isNew: false, error: existing.error };

		const diff = computeManifestDiff(existing.body!, manifest);
		return { diff, isNew: false };
	}

	async inspectForMutation(
		resolved: ResolvedKind,
		name: string,
		namespaceOverride?: string,
	): Promise<MutationInspection> {
		const namespace = namespaceOverride ?? this.#defaultNamespace;
		const url = this.#mutationReadUrl(resolved, namespace, name);
		const signal = this.#mutationSignal();
		const notFound = resolved.mutationContract?.("delete").notFound ?? true;
		const observation = await this.#readMutation(url, name, namespace, notFound, signal);
		const { status = 0, outcome, reason } = observation.evidence;
		const result = {
			status: status === 404 && outcome === "unavailable" ? 0 : status,
			body: observation.resource,
			...(outcome !== "present" && { error: this.#inspectionError(status, reason) }),
		};
		this.#inspections.set(result, { url, observation, expires: performance.now() + 8_000 });
		return result;
	}

	#mutationSignal(): AbortSignal {
		const timeout = AbortSignal.timeout(8_000);
		return this.#signal ? AbortSignal.any([timeout, this.#signal]) : timeout;
	}

	#mutationReadUrl(resolved: ResolvedKind, namespace: string, name: string): string {
		const url = this.#buildUrl(resolved.paths.get, namespace, name);
		// Certificates omit protected key material from the normal read projection.
		return resolved.kind === "certificate" ? url + "?response_format=2" : url;
	}

	async #readMutation(url: string, name: string, namespace: string, notFound: boolean, signal: AbortSignal) {
		const requestId = crypto.randomUUID();
		if (!validMutationSegment(name) || !validMutationSegment(namespace))
			return { evidence: { outcome: "unavailable" as const, reason: "Invalid resource name or namespace." } };
		try {
			this.#assertCurrent?.();
			signal.throwIfAborted();
			const response = await this.#transport.request({
				method: "GET",
				url,
				signal,
				headers: { ...mutationReadHeaders, "X-Request-ID": requestId },
			});
			this.#assertCurrent?.();
			signal.throwIfAborted();
			const replacement = url.endsWith("?response_format=2") ? jsonFields(response.body?.replace_form) : undefined;
			return observeMutation(
				{ ...response, body: replacement ?? response.body, requestId: response.requestId ?? requestId },
				{ name, namespace },
				notFound,
			);
		} catch {
			return {
				evidence: { outcome: "unavailable" as const, requestId, reason: "The named GET was cancelled or failed." },
			};
		}
	}

	#inspectionError(status: number, reason?: string): ResourceError {
		if (!status) return { kind: "network", message: reason ?? "The named GET did not complete." };
		if (status === 200)
			return { kind: "validation", message: reason ?? "The named GET returned an invalid identity." };
		return this.#toResourceError(status, undefined, "");
	}

	#resolveNamespace(manifest: ResourceManifest, override?: string): string {
		return override ?? manifest.metadata.namespace ?? this.#defaultNamespace;
	}

	#buildUrl(pathTemplate: string, namespace: string, name?: string): string {
		let resolved = pathTemplate.replace(/\{namespace\}/g, encodeURIComponent(namespace));
		if (name) {
			resolved = resolved.replace(/\{name\}/g, encodeURIComponent(name));
		}
		return `${this.#apiUrl}${resolved}`;
	}

	async #mutate(
		operation: MutationOperation,
		resolved: ResolvedKind,
		name: string,
		namespace: string,
		manifest?: ResourceManifest,
		dryRun?: "client",
		inspection?: MutationInspection,
		kind = resolved.kind,
	): Promise<OperationResult> {
		const start = performance.now();
		const url = this.#buildUrl(resolved.paths[operation], namespace, name);
		const readUrl = this.#mutationReadUrl(resolved, namespace, name);
		const target = { tenant: this.#tenant, namespace, name, path: url.slice(this.#apiUrl.length) };
		const requestId = crypto.randomUUID();
		const contract = resolved.mutationContract?.(operation);
		const notFound = contract?.notFound ?? true;
		const cached = inspection && this.#inspections.get(inspection);
		const before =
			cached && cached.url === readUrl && cached.expires > performance.now() ? cached.observation : undefined;
		const read = (signal: AbortSignal) => this.#readMutation(readUrl, name, namespace, notFound, signal);
		const body = manifest && this.#resolveBody(this.#buildRequestBody(manifest, namespace));
		const metadata = jsonFields(body?.metadata);
		const invalidIdentity =
			!validMutationSegment(name) ||
			!validMutationSegment(namespace) ||
			(body && (metadata?.name !== name || metadata.namespace !== namespace));
		const problem = invalidIdentity
			? "The resolved payload and route did not establish a consistent resource name and namespace."
			: contract &&
					(contract.supported === false ||
						(!notFound && operation !== "update") ||
						(operation !== "delete" && !contract.compare))
				? "The catalog did not establish a verification contract for this resource."
				: undefined;
		let diff: ResourceDiff | undefined;
		const unchanged =
			operation === "update" && manifest
				? (actual: Record<string, unknown>) => {
						diff = computeManifestDiff(actual, manifest);
						return !diff.hasDifferences;
					}
				: undefined;
		if (dryRun) {
			const initial = before ?? (await read(this.#mutationSignal()));
			if (initial.evidence.outcome !== "present")
				return {
					status: "error",
					error: this.#inspectionError(initial.evidence.status ?? 0, initial.evidence.reason),
				};
			if (unchanged?.(initial.resource!)) return { status: "unchanged", resource: initial.resource! };
			return { status: "dry-run", action: "update", diff };
		}
		let rejectedWrite: HttpTransportResponse | undefined;
		const { evidence, resource } = await runVerifiedMutation({
			operation,
			target,
			read,
			before,
			problem,
			unchanged,
			signal: this.#signal,
			ifMatch: contract?.ifMatch,
			completion: contract?.completion?.({ apiBase: this.#apiUrl, namespace, name }, (url, signal) => {
				const requestId = crypto.randomUUID();
				return this.#transport
					.request({ method: "GET", url, signal, headers: { ...mutationReadHeaders, "X-Request-ID": requestId } })
					.then(response => ({ ...response, requestId: response.requestId ?? requestId }));
			}),
			compare:
				body &&
				(contract?.compare?.(body, resolved.kind === "certificate" ? "replace_form" : undefined) ??
					compareMutationConfiguration(
						body,
						resolved.kind === "origin_pool" ? originPoolHealthCheckKinds : undefined,
					)),
			quota: this.#createQuota,
			assertCurrent: this.#assertCurrent,
			writeRequestId: requestId,
			write: async headers =>
				(rejectedWrite = await this.#transport.request({
					method: operation === "create" ? "POST" : operation === "update" ? "PUT" : "DELETE",
					url,
					body,
					headers: { ...headers, "X-Request-ID": requestId },
					signal: this.#signal,
				})),
		});
		const details = {
			mutationOutcome: evidence,
			...(operation === "create" && { createOutcome: legacyCreateOutcome(evidence) }),
		};
		const durationMs = Math.round(performance.now() - start);
		if (evidence.outcome === "unchanged") return { status: "unchanged", resource: resource ?? {}, ...details };
		if (evidence.outcome === "verified") {
			if (operation === "delete") return { status: "deleted", name, kind, durationMs, ...details };
			if (operation === "create") return { status: "created", resource: resource!, durationMs, ...details };
			return { status: "updated", resource: resource!, diff: diff!, durationMs, ...details };
		}

		const httpStatus =
			evidence.dispatch.status ??
			(evidence.dispatch.disposition === "skipped" ? evidence.preflight?.status : undefined);
		const errorKind =
			evidence.reason === "authentication" || evidence.reason === "authorization"
				? "auth"
				: evidence.reason === "validation"
					? "validation"
					: evidence.reason === "conflict" || evidence.verification?.outcome === "concurrent"
						? "conflict"
						: evidence.reason === "lookup" && httpStatus === 404
							? "not_found"
							: evidence.outcome === "unverified" && !httpStatus
								? "network"
								: "api";
		const server = jsonFields(rejectedWrite?.body);
		const diagnostic = server?.message ?? server?.error;
		const message =
			evidence.outcome === "rejected" && errorKind === "conflict" && typeof diagnostic === "string"
				? evidence.message + " " + diagnostic
				: evidence.message;
		return { status: "error", error: { kind: errorKind, message, httpStatus }, ...details };
	}

	#buildRequestBody(manifest: ResourceManifest, namespace: string): Record<string, unknown> {
		const { kind: _kind, ...rest } = manifest.rawObject;
		const body = {
			...rest,
			metadata: { ...(rest.metadata as Record<string, unknown>), namespace },
		};
		return body;
	}

	async #fetchComparisonResource(
		url: string,
		resolved: ResolvedKind,
		signal?: AbortSignal,
	): Promise<{ status: number; body?: Record<string, unknown>; error?: ResourceError }> {
		// The normal certificate projection omits encrypted key material. Compare
		// against its writable form instead of treating an omitted key as a change.
		if (resolved.kind !== "certificate") return this.#fetchResource(url, signal);
		const comparisonUrl = new URL(url);
		comparisonUrl.searchParams.set("response_format", "2");
		const result = await this.#fetchResource(comparisonUrl.toString(), signal);
		const replaceForm = result.body?.replace_form;
		if (replaceForm && typeof replaceForm === "object" && !Array.isArray(replaceForm))
			return { ...result, body: replaceForm as Record<string, unknown> };
		return result;
	}

	async #fetchResource(
		url: string,
		signal?: AbortSignal,
	): Promise<{ status: number; body?: Record<string, unknown>; error?: ResourceError }> {
		const result = await this.#fetch(url, "GET", undefined, signal);
		return { status: result.httpStatus, body: result.body, error: result.error };
	}

	#resolveBody(body?: Record<string, unknown>): Record<string, unknown> | undefined {
		return body && this.#resolvePayloadVars
			? (JSON.parse(this.#resolvePayloadVars(JSON.stringify(body))) as Record<string, unknown>)
			: body;
	}

	async #fetch(
		url: string,
		method: string,
		body?: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<{ httpStatus: number; body?: Record<string, unknown>; error?: ResourceError }> {
		const resolvedBody = this.#resolveBody(body);

		try {
			const result = await this.#transport.request({
				method: method as "GET" | "POST" | "PUT" | "DELETE",
				url,
				body: resolvedBody,
				signal,
			});

			if (result.httpStatus >= 200 && result.httpStatus < 300) {
				return { httpStatus: result.httpStatus, body: result.body ?? {} };
			}

			return {
				httpStatus: result.httpStatus,
				error: this.#toResourceError(result.httpStatus, result.body, url),
			};
		} catch (err) {
			return {
				httpStatus: 0,
				error: { kind: "network", message: `Network error: ${(err as Error).message}` },
			};
		}
	}

	#toResourceError(status: number, body: Record<string, unknown> | undefined, _url: string): ResourceError {
		const code = body?.code as number | undefined;
		const codeLabel = code != null ? XCSH_ERROR_CODES[code] : undefined;
		const message = (body?.message as string) ?? (body?.error as string) ?? `HTTP ${status}`;
		const prefix = codeLabel ? `[${codeLabel}] ` : "";

		if (status === 401 || status === 403) {
			return {
				kind: "auth",
				message: `${prefix}${message}. Check your API token and context credentials.`,
				httpStatus: status,
			};
		}
		if (status === 404) {
			return { kind: "not_found", message: `${prefix}Resource not found.`, httpStatus: status };
		}
		if (status === 409) {
			return { kind: "conflict", message: `${prefix}${message}`, httpStatus: status };
		}

		return { kind: "api", message: `${prefix}${message}`, httpStatus: status };
	}
}

function filterToManifestKeys(serverVal: unknown, manifestVal: unknown): unknown {
	if (manifestVal === null || manifestVal === undefined) return manifestVal;
	if (serverVal === null || serverVal === undefined) return serverVal;
	if (typeof manifestVal !== "object" || typeof serverVal !== "object") return serverVal;

	if (Array.isArray(manifestVal) && Array.isArray(serverVal)) {
		return serverVal.map((item, i) => (i < manifestVal.length ? filterToManifestKeys(item, manifestVal[i]) : item));
	}

	if (Array.isArray(manifestVal) || Array.isArray(serverVal)) return serverVal;

	const mObj = manifestVal as Record<string, unknown>;
	const sObj = serverVal as Record<string, unknown>;
	const mKeys = Object.keys(mObj);
	if (mKeys.length === 0) return {};
	const filtered: Record<string, unknown> = {};
	for (const key of mKeys) {
		if (key in sObj) {
			filtered[key] = filterToManifestKeys(sObj[key], mObj[key]);
		}
	}
	return filtered;
}

export function computeManifestDiff(serverResource: Record<string, unknown>, manifest: ResourceManifest): ResourceDiff {
	const currentSpec = (serverResource.spec ?? {}) as Record<string, unknown>;
	const filteredSpec = filterToManifestKeys(currentSpec, manifest.spec) as Record<string, unknown>;
	const specDiff = computeResourceDiff(filteredSpec, manifest.spec);

	const currentMeta = (serverResource.metadata ?? {}) as Record<string, unknown>;
	const desiredMeta = manifest.rawObject.metadata as Record<string, unknown>;
	const metaDiff = computeResourceDiff(
		filterToManifestKeys(currentMeta, desiredMeta) as Record<string, unknown>,
		desiredMeta,
	);

	return {
		hasDifferences: specDiff.hasDifferences || metaDiff.hasDifferences,
		added: [...specDiff.added, ...metaDiff.added],
		removed: [...specDiff.removed, ...metaDiff.removed],
		changed: [...specDiff.changed, ...metaDiff.changed],
		unchangedCount: specDiff.unchangedCount + metaDiff.unchangedCount,
	};
}
