import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { HttpTransportResponse } from "./types";

export interface CreateOutcome {
	outcome: "created" | "duplicate" | "blocked" | "rejected" | "unverified";
	attempted: boolean;
	status?: number;
	reason?: "scope" | "lookup" | "quota" | "rate-limit" | "permission" | "validation" | "conflict" | "api";
	message: string;
	warnings?: string[];
}

export type CreateQuotaDecision =
	| { outcome: "unknown"; kind?: string; message?: never }
	| {
			outcome: "allowed" | "blocked";
			kind: string;
			observedUsage: number;
			acceptedCreates: number;
			limit: number;
			projectedRemaining: number;
			message?: string;
	  };

export interface CreateQuotaGuard {
	check(path: string): Promise<CreateQuotaDecision>;
	recordCreate(kind: string): void;
	recordUncertain(kind: string): void;
}

export interface CreateProbe {
	outcome: "present" | "absent" | "unavailable";
	status?: number;
	reason?: string;
}

export function configurationMismatch(actual: unknown, expected: unknown, path = "configuration"): string | undefined {
	if (Array.isArray(expected)) {
		if (!Array.isArray(actual) || actual.length !== expected.length) return path;
		for (const [index, value] of expected.entries()) {
			const mismatch = configurationMismatch(actual[index], value, `${path}[${index}]`);
			if (mismatch) return mismatch;
		}
		return;
	}
	if (!expected || typeof expected !== "object") return isDeepStrictEqual(actual, expected) ? undefined : path;
	if (!actual || typeof actual !== "object" || Array.isArray(actual)) return path;
	const observed = actual as Record<string, unknown>;
	for (const [key, value] of Object.entries(expected)) {
		const mismatch = configurationMismatch(
			Object.hasOwn(observed, key) ? observed[key] : undefined,
			value,
			`${path}.${key}`,
		);
		if (mismatch) return mismatch;
	}
}

export function describeCreateRejection(
	status: number,
	body?: Record<string, unknown>,
): Pick<CreateOutcome, "reason" | "message"> {
	const detail = [body?.message, body?.error, body?.code].filter(value => typeof value === "string").join(" ");
	let reason: CreateOutcome["reason"] = "api";
	let message = "F5 XC rejected the create";
	if (status === 401 || status === 403) {
		reason = "permission";
		message = "F5 XC denied permission to create the resource";
	} else if (
		/\bquota\b.{0,100}\b(exceed(?:ed|s)?|exhaust(?:ed|ion)?|reached)\b|\b(exceed(?:ed|s)?|exhaust(?:ed|ion)?|reached)\b.{0,100}\bquota\b|\bquota_exceeded\b/i.test(
			detail,
		)
	) {
		reason = "quota";
		message = "F5 XC reported exhausted quota";
	} else if (status === 429) {
		reason = "rate-limit";
		message = "F5 XC rate-limited the create";
	} else if (status === 409 || body?.code === 6 || body?.code === "ALREADY_EXISTS") {
		reason = "conflict";
		message = "F5 XC reported a conflict";
	} else if (status === 400 || status === 422) {
		reason = "validation";
		message = "F5 XC rejected the create payload";
	}
	return { reason, message: `${message} (HTTP ${status}).` };
}

export async function runVerifiedCreate(options: {
	path: string;
	probe: () => Promise<CreateProbe>;
	write: () => Promise<HttpTransportResponse>;
	verify: () => Promise<{ verified: boolean; reason?: string }>;
	assertCurrent?: () => void;
	quota?: CreateQuotaGuard;
}): Promise<CreateOutcome> {
	const blocked = (reason: CreateOutcome["reason"], message: string, status?: number): CreateOutcome => ({
		outcome: "blocked",
		reason,
		message,
		status,
		attempted: false,
	});
	const duplicate = (attempted: boolean, status?: number): CreateOutcome => {
		const message = attempted
			? "The named resource already exists. A named read confirmed it after the create conflict."
			: "The named resource already exists. No create request was sent.";
		return { outcome: "duplicate", attempted, status, message, warnings: [message] };
	};
	let before: CreateProbe;
	let quota: CreateQuotaDecision | undefined;
	try {
		options.assertCurrent?.();
		before = await options.probe().catch((): CreateProbe => ({ outcome: "unavailable" }));
		options.assertCurrent?.();
		if (before.outcome === "present") return duplicate(false, before.status);
		if (before.outcome === "unavailable")
			return blocked(
				"lookup",
				`Could not confirm the resource state. ${before.reason ?? ""} No create request was sent.`.replace(
					/ +/g,
					" ",
				),
				before.status,
			);
		quota = await options.quota?.check(options.path);
		options.assertCurrent?.();
		if (quota?.outcome === "blocked")
			return blocked("quota", quota.message ?? "Tenant quota exhausted. No create request was sent.");
	} catch {
		return blocked(
			"scope",
			"The target scope changed or the create was cancelled before dispatch. No create request was sent.",
		);
	}

	const unverified = (message: string, status?: number): CreateOutcome => {
		if (quota?.kind) options.quota?.recordUncertain(quota.kind);
		return {
			outcome: "unverified",
			attempted: true,
			status,
			message: `${message} Inspect the named resource before retrying.`,
		};
	};
	let response: HttpTransportResponse;
	try {
		response = await options.write();
	} catch {
		return unverified("The create request ended without a confirmed response.");
	}
	const { httpStatus: status, body } = response;
	if (!status || status === 408 || status >= 500 || (status >= 300 && status < 400))
		return unverified(
			status
				? `The create outcome is uncertain (HTTP ${status}).`
				: "The create request ended without a confirmed response.",
			status,
		);
	if (status < 200 || status >= 300) {
		const rejection = describeCreateRejection(status, body);
		if (rejection.reason === "conflict") {
			try {
				options.assertCurrent?.();
				const current = await options.probe();
				options.assertCurrent?.();
				if (current.outcome === "present") return duplicate(true, status);
			} catch {
				// Retain the rejection when the named read cannot confirm a duplicate.
			}
		}
		return { outcome: "rejected", attempted: true, status, ...rejection };
	}
	if (quota?.kind) options.quota?.recordCreate(quota.kind);
	try {
		options.assertCurrent?.();
		const verification = await options.verify();
		options.assertCurrent?.();
		if (verification.verified)
			return {
				outcome: "created",
				attempted: true,
				status,
				message: "Created. Requested configuration verified by readback.",
				...(quota?.message && { warnings: [quota.message] }),
			};
		return unverified(
			`F5 XC accepted the create (HTTP ${status}). ${verification.reason ?? "Readback could not establish the requested state."}`,
			status,
		);
	} catch {
		return unverified(
			`F5 XC accepted the create (HTTP ${status}). Readback could not establish the requested state.`,
			status,
		);
	}
}

export async function pollCreateReadback(
	read: (signal: AbortSignal) => Promise<{ verified: boolean; retry?: boolean; reason?: string }>,
	callerSignal?: AbortSignal,
) {
	const deadline = AbortSignal.timeout(8_000);
	const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
	try {
		for (let attempt = 0; attempt < 5; attempt++) {
			signal.throwIfAborted();
			const result = await read(signal);
			signal.throwIfAborted();
			if (result.verified || !result.retry || attempt === 4) return result;
			await delay(400 * 2 ** attempt, undefined, { signal });
		}
	} catch {
		return { verified: false, reason: "Readback failed, was cancelled, or reached its deadline." };
	}
	return { verified: false };
}
