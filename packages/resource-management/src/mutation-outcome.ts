import { setTimeout as delay } from "node:timers/promises";
import {
	type CreateOutcome,
	type CreateQuotaGuard,
	configurationMismatch,
	describeCreateRejection,
} from "./create-outcome";
import type { HttpTransportResponse } from "./types";

type Fields = Record<string, unknown>;
export type MutationOperation = "create" | "update" | "delete";
export interface MutationTarget {
	tenant: string;
	namespace?: string;
	name?: string;
	path: string;
}
type Reason =
	| "scope"
	| "lookup"
	| "quota"
	| "rate-limit"
	| "authentication"
	| "authorization"
	| "validation"
	| "conflict"
	| "api";

export interface MutationPreflight {
	outcome: "present" | "absent" | "unavailable";
	status?: number;
	requestId?: string;
	reason?: string;
}

export interface MutationObservation {
	evidence: MutationPreflight;
	resource?: Fields;
	etag?: string;
	retryAfter?: string;
}

export interface MutationVerification {
	outcome: "verified" | "mismatch" | "unavailable" | "concurrent" | "pending";
	attempts: number;
	status?: number;
	requestIds: string[];
	requests: { requestId: string; status?: number }[];
	reason?: string;
}

export interface MutationOutcome {
	operation: MutationOperation;
	target: MutationTarget;
	outcome: "verified" | "unchanged" | "blocked" | "rejected" | "unverified" | "pending" | "unavailable";
	preflight?: MutationPreflight;
	dispatch: {
		disposition: "skipped" | "acknowledged" | "accepted" | "rejected" | "ambiguous";
		status?: number;
		requestId?: string;
	};
	verification?: MutationVerification;
	quotaReads?: { requestId: string; status: number }[];
	reason?: Reason;
	message: string;
	warnings?: string[];
}

export interface MutationCompletion {
	poll(
		response: HttpTransportResponse,
		signal: AbortSignal,
	): Promise<{
		state: "pending" | "succeeded" | "failed";
		response: HttpTransportResponse;
	}>;
}

/** Admit an operation link only against the endpoint's documented route and target scope. */
export function bindMutationCompletion(options: {
	apiBase: string;
	matchesPath: (path: string) => boolean;
	read: (url: string, signal: AbortSignal) => Promise<HttpTransportResponse>;
	classify: (response: HttpTransportResponse) => "pending" | "succeeded" | "failed";
}): MutationCompletion {
	const base = new URL(options.apiBase);
	const prefix = base.pathname.replace(/\/+$/, "");
	return {
		async poll(response, signal) {
			const location = response.location;
			const url = location && URL.parse(location, base.origin);
			if (
				!url ||
				url.origin !== base.origin ||
				url.username ||
				url.password ||
				url.search ||
				url.hash ||
				!url.pathname.startsWith(prefix + "/api/") ||
				!options.matchesPath(url.pathname.slice(prefix.length))
			)
				throw new Error("Operation response did not identify an admitted completion endpoint.");
			const observed = await options.read(url.href, signal);
			return { state: options.classify(observed), response: observed };
		},
	};
}

interface Options {
	operation: MutationOperation;
	target: MutationTarget;
	read: (signal: AbortSignal) => Promise<MutationObservation>;
	write: (headers: Record<string, string>) => Promise<HttpTransportResponse>;
	assertCurrent?: () => void;
	signal?: AbortSignal;
	before?: MutationObservation;
	quota?: CreateQuotaGuard;
	problem?: string;
	compare?: (actual: Fields) => string | undefined;
	prepare?: (actual: Fields) => void;
	unchanged?: (actual: Fields) => boolean;
	ifMatch?: boolean;
	completion?: MutationCompletion;
	writeRequestId: string;
}

interface Result {
	evidence: MutationOutcome;
	resource?: Fields;
}

const READBACK_MS = 8_000;
const MAX_ATTEMPTS = 5;

function readSignal(caller?: AbortSignal) {
	const timeout = AbortSignal.timeout(READBACK_MS);
	return caller ? AbortSignal.any([caller, timeout]) : timeout;
}

export function jsonFields(value: unknown): Fields | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : undefined;
}

export const mutationReadHeaders = { "Cache-Control": "no-cache" };

export async function mutationHttpResponse(
	response: Response,
	requestId: string,
	allowFollowed = false,
): Promise<HttpTransportResponse> {
	if (response.redirected && !allowFollowed) return { httpStatus: 0, requestId };
	const raw = await response.text().catch(() => "");
	let body: Fields | undefined;
	try {
		body = jsonFields(JSON.parse(raw));
	} catch {
		// Keep the HTTP disposition for empty or non-JSON responses.
	}
	return {
		httpStatus: response.status,
		body,
		requestId,
		retryAfter: response.headers.get("retry-after") ?? undefined,
		etag: response.headers.get("etag") ?? undefined,
		location: response.headers.get("location") ?? undefined,
	};
}

export function validMutationSegment(value: string): boolean {
	return Boolean(value) && !/[\\/\p{Cc}]/u.test(value) && value !== "." && value !== "..";
}

export function mutationUid(resource?: Fields): string | undefined {
	const uid = jsonFields(resource?.system_metadata)?.uid ?? jsonFields(resource?.metadata)?.uid;
	return typeof uid === "string" && uid ? uid : undefined;
}

export function compareMutationConfiguration(
	expected: Fields,
	project: (value: unknown) => unknown = value => value,
	form = "create_form",
): (actual: Fields) => string | undefined {
	const projectSettings = (value: unknown) => {
		const projected = jsonFields(project(value));
		if (!projected) return undefined;
		const { resource_version: _precondition, ...settings } = projected;
		return settings;
	};
	const requested = projectSettings(expected);
	if (!requested) throw new Error("Invalid writable configuration");
	return actual => configurationMismatch(projectSettings(actual[form] ?? actual), requested);
}

export function observeMutation(
	response: HttpTransportResponse,
	target: Pick<MutationTarget, "name" | "namespace">,
	notFound: boolean,
): MutationObservation {
	const { httpStatus: status, body, requestId, retryAfter, etag } = response;
	if (status === 404 && notFound) return { evidence: { outcome: "absent", status, requestId } };
	const metadata = jsonFields(body?.metadata);
	if (
		status === 200 &&
		body &&
		target.name &&
		metadata?.name === target.name &&
		(target.namespace === undefined || metadata.namespace === target.namespace)
	) {
		return { evidence: { outcome: "present", status, requestId }, resource: body, etag };
	}
	return {
		evidence: {
			outcome: "unavailable",
			status,
			requestId,
			reason:
				status === 200
					? typeof metadata?.name === "string" &&
						(target.namespace === undefined || typeof metadata.namespace === "string")
						? "The returned name or namespace differed from the requested identity."
						: "The named GET did not return usable resource identity."
					: status
						? "The named GET returned HTTP " + status + "."
						: "The named GET failed before an HTTP response.",
		},
		retryAfter,
	};
}

function transient(status?: number): boolean {
	return !status || status === 408 || status === 429 || status >= 500;
}

export function mutationDisposition(status?: number): MutationOutcome["dispatch"]["disposition"] {
	if (!status || status === 408 || status >= 500 || (status >= 300 && status < 400)) return "ambiguous";
	if (status === 202) return "accepted";
	if (status >= 200 && status < 300) return "acknowledged";
	return "rejected";
}

function rejection(status: number, body?: Fields): { reason: Reason; message: string } {
	const code = body?.code;
	let reason: Reason;
	if (status === 401 || code === 16 || code === "UNAUTHENTICATED") reason = "authentication";
	else if (status === 403 || code === 7 || code === "PERMISSION_DENIED") reason = "authorization";
	else if (status === 412 || code === 9 || code === "FAILED_PRECONDITION") reason = "conflict";
	else if (code === 3 || code === "INVALID_ARGUMENT") reason = "validation";
	else {
		const classified = describeCreateRejection(status, body).reason;
		reason =
			classified === "quota" ||
			classified === "rate-limit" ||
			classified === "validation" ||
			classified === "conflict"
				? classified
				: "api";
	}
	const label: Record<Reason, string> = {
		authentication: "F5 XC could not authenticate the request.",
		authorization: "F5 XC denied permission for the write.",
		validation: "F5 XC rejected the write payload.",
		conflict:
			status === 412
				? "The resource failed the write precondition. Review its current state before submitting a new request."
				: "F5 XC reported a conflict. Changes to dependent resources require a separate request.",
		quota: "F5 XC reported exhausted quota.",
		"rate-limit": "F5 XC rate-limited the write.",
		api: "F5 XC rejected the write.",
		scope: "",
		lookup: "",
	};
	return { reason, message: "HTTP " + status + ". " + label[reason] };
}

function retryDelay(attempt: number, header?: string): number {
	const jitter = 400 * 2 ** (attempt - 1) * (0.5 + Math.random() * 0.5);
	const server = header && (/^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now());
	return Math.max(jitter, typeof server === "number" && Number.isFinite(server) ? server : 0);
}

async function observe(options: Options, signal: AbortSignal): Promise<MutationObservation> {
	signal.throwIfAborted();
	options.assertCurrent?.();
	const observation = await options.read(signal).catch(
		(): MutationObservation => ({
			evidence: { outcome: "unavailable", reason: "The named GET failed before an HTTP response." },
		}),
	);
	signal.throwIfAborted();
	options.assertCurrent?.();
	return observation;
}

async function verify(
	options: Options,
	before: MutationObservation,
	response: HttpTransportResponse | undefined,
	duplicate: boolean,
): Promise<{ evidence: MutationVerification; resource?: Fields }> {
	const signal = readSignal(options.signal);
	const expires = performance.now() + READBACK_MS;
	const evidence: MutationVerification = {
		outcome: "unavailable",
		attempts: 0,
		requestIds: [],
		requests: [],
		reason: "Readback did not complete.",
	};
	let resource: Fields | undefined;
	let pending = response?.httpStatus === 202;
	const originalUid = mutationUid(before.resource);
	try {
		while (evidence.attempts < MAX_ATTEMPTS) {
			signal.throwIfAborted();
			let retryAfter: string | undefined;
			if (pending) {
				if (!options.completion || !response)
					return {
						evidence: {
							...evidence,
							outcome: "pending",
							reason: "The endpoint did not document an operation completion mechanism.",
						},
					};
				options.assertCurrent?.();
				evidence.attempts++;
				const operation = await options.completion.poll(response, signal);
				signal.throwIfAborted();
				options.assertCurrent?.();
				evidence.status = operation.response.httpStatus;
				if (operation.response.requestId) {
					evidence.requestIds.push(operation.response.requestId);
					evidence.requests.push({ requestId: operation.response.requestId, status: evidence.status });
				}
				retryAfter = operation.response.retryAfter;
				if (operation.state === "failed")
					return { evidence: { ...evidence, reason: "F5 XC reported that the asynchronous operation failed." } };
				pending = operation.state !== "succeeded";
				evidence.outcome = pending ? "pending" : "unavailable";
				evidence.reason = pending
					? "F5 XC has not reported operation completion."
					: "The operation completed. Resource readback was unavailable.";
				if (!pending) continue;
			} else {
				evidence.attempts++;
				const observation = await observe(options, signal);
				const read = observation.evidence;
				evidence.status = read.status;
				if (read.requestId) {
					evidence.requestIds.push(read.requestId);
					evidence.requests.push({ requestId: read.requestId, status: read.status });
				}
				retryAfter = observation.retryAfter;
				resource = observation.resource;
				if (read.outcome === "unavailable") {
					evidence.outcome = read.reason?.startsWith("The returned name") ? "mismatch" : "unavailable";
					evidence.reason = read.reason;
					if (!transient(read.status)) break;
				} else if (read.outcome === "absent") {
					if (options.operation === "delete")
						return { evidence: { ...evidence, outcome: "verified", reason: undefined } };
					evidence.outcome = "mismatch";
					evidence.reason = "The named resource was absent.";
				} else {
					const uid = mutationUid(resource);
					if (originalUid && uid && uid !== originalUid)
						return {
							evidence: {
								...evidence,
								outcome: "concurrent",
								reason: "A different resource UID occupies the requested name.",
							},
						};
					if (originalUid && !uid)
						return {
							evidence: {
								...evidence,
								outcome: "unavailable",
								reason: "Readback did not confirm the original UID.",
							},
						};
					if (duplicate) return { evidence: { ...evidence, outcome: "verified", reason: undefined }, resource };
					evidence.outcome = "mismatch";
					if (options.operation === "delete") evidence.reason = "The named resource was still present.";
					else {
						const mismatch = options.compare?.(resource!);
						if (!mismatch) return { evidence: { ...evidence, outcome: "verified", reason: undefined }, resource };
						evidence.reason = "The requested writable field " + mismatch + " differed or was missing.";
					}
				}
			}
			if (duplicate || evidence.attempts === MAX_ATTEMPTS) break;
			const wait = retryDelay(evidence.attempts, retryAfter);
			if (performance.now() + wait >= expires) break;
			await delay(wait, undefined, { signal });
		}
	} catch {
		evidence.outcome = pending ? "pending" : "unavailable";
		evidence.reason = options.signal?.aborted
			? "Readback was cancelled."
			: signal.aborted
				? "Readback reached its deadline."
				: "The target scope changed or readback could not be compared.";
	}
	return { evidence };
}

export async function runVerifiedMutation(options: Options): Promise<Result> {
	const { operation, target } = options;
	const evidence: MutationOutcome = {
		operation,
		target,
		dispatch: { disposition: "skipped" },
		outcome: "blocked",
		message: "",
	};
	const finish = (
		outcome: MutationOutcome["outcome"],
		message: string,
		reason?: Reason,
		resource?: Fields,
	): Result => ({ evidence: { ...evidence, outcome, message, reason }, resource });
	if (options.problem) return finish("blocked", options.problem + " No write was sent.", "validation");
	let before: MutationObservation;
	let quota: Awaited<ReturnType<CreateQuotaGuard["check"]>> | undefined;
	try {
		options.signal?.throwIfAborted();
		options.assertCurrent?.();
		before = options.before ?? (await observe(options, readSignal(options.signal)));
		evidence.preflight = before.evidence;
		const state = before.evidence.outcome;
		if (state === "unavailable")
			return finish(
				"blocked",
				"Could not confirm the resource state. " + (before.evidence.reason ?? "") + " No write was sent.",
				before.evidence.status === 401
					? "authentication"
					: before.evidence.status === 403
						? "authorization"
						: "lookup",
			);
		if (state === "present" && operation === "create")
			return finish(
				"unchanged",
				"The named resource already exists. No create request was sent.",
				undefined,
				before.resource,
			);
		if (state === "absent" && operation !== "create")
			return operation === "delete"
				? finish("unchanged", "Already absent. The named GET confirmed HTTP 404. No delete request was sent.")
				: finish("blocked", "The named resource does not exist. No update request was sent.", "lookup");
		if (before.resource && options.prepare) {
			try {
				options.prepare(before.resource);
			} catch {
				return finish(
					"blocked",
					"The existing writable configuration could not be prepared for the requested update. No write was sent.",
					"validation",
				);
			}
		}
		if (before.resource && options.unchanged?.(before.resource))
			return finish(
				"unchanged",
				"Requested configuration is already present. No write was sent.",
				undefined,
				before.resource,
			);
		if (operation === "create") quota = await options.quota?.check(target.path);
		options.signal?.throwIfAborted();
		options.assertCurrent?.();
		if (quota?.outcome === "blocked")
			return finish("blocked", quota.message ?? "Tenant quota exhausted. No create request was sent.", "quota");
	} catch {
		return finish(
			"blocked",
			"The target scope changed or the operation was cancelled before dispatch. No write was sent.",
			"scope",
		);
	}
	const precondition = options.ifMatch && before.etag && !before.etag.startsWith("W/") ? before.etag : undefined;
	let response: HttpTransportResponse | undefined;
	try {
		response = await options.write(precondition ? { "If-Match": precondition } : {});
	} catch {
		// Reconcile an ambiguous response through the same named target.
	}
	const status = response?.httpStatus || undefined;
	const disposition = mutationDisposition(status);
	evidence.dispatch = { disposition, status, requestId: response?.requestId ?? options.writeRequestId };
	const rejected = disposition === "rejected" && status ? rejection(status, response?.body) : undefined;
	const duplicate = operation === "create" && status !== 412 && rejected?.reason === "conflict";
	if (rejected && !duplicate) {
		const message =
			operation === "create" && status && status !== 412
				? describeCreateRejection(status, response?.body).message
				: rejected.message;
		return finish("rejected", message, rejected.reason);
	}
	if (status && status >= 300 && status < 400) {
		options.quota && quota?.kind && options.quota.recordUncertain(quota.kind);
		return finish("unverified", "F5 XC returned a redirect. The redirect was rejected.", "api");
	}

	const verification = await verify(options, before, response, duplicate);
	evidence.verification = verification.evidence;
	if (verification.evidence.outcome === "verified") {
		if (duplicate)
			return finish(
				"unchanged",
				"The named resource already exists. A named read confirmed it after the create conflict.",
				undefined,
				verification.resource,
			);
		if (quota?.kind) options.quota?.recordCreate(quota.kind);
		if (quota?.message) evidence.warnings = [quota.message];
		const verified =
			operation === "delete" ? "Absence verified by readback." : "Requested configuration verified by readback.";
		return finish(
			"verified",
			disposition === "ambiguous" ? "The write response was inconclusive. " + verified : verified,
			undefined,
			verification.resource,
		);
	}
	if (rejected) return finish("rejected", rejected.message, rejected.reason);
	if (quota?.kind) options.quota?.recordUncertain(quota.kind);
	const message = verification.evidence.reason ?? "Readback could not establish the requested state.";
	if (verification.evidence.outcome === "pending") return finish("pending", "Pending. " + message);
	const acknowledged = disposition === "acknowledged" ? "F5 XC accepted the write. " : "";
	return finish(
		"unverified",
		acknowledged + "Unverified. " + message + " Inspect the named resource before retrying.",
	);
}

export function legacyCreateOutcome(evidence: MutationOutcome): CreateOutcome {
	const attempted = evidence.dispatch.disposition !== "skipped";
	const outcome =
		evidence.outcome === "verified"
			? "created"
			: evidence.outcome === "unchanged"
				? "duplicate"
				: evidence.outcome === "blocked" || evidence.outcome === "rejected"
					? evidence.outcome
					: "unverified";
	const reason =
		evidence.reason === "authentication" || evidence.reason === "authorization" ? "permission" : evidence.reason;
	return {
		outcome,
		attempted,
		status: evidence.dispatch.status ?? (!attempted ? evidence.preflight?.status : undefined),
		reason,
		message: evidence.message,
		warnings: outcome === "duplicate" ? [evidence.message] : evidence.warnings,
	};
}
