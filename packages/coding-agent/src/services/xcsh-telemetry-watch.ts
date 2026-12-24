import { setTimeout as delay } from "node:timers/promises";
import type { AsyncJobProgress } from "../async";
import { apiFields, parseApiJson } from "../tools/xcsh-api-presentation";

type Source = "access" | "security";
type Filter = { requestId: string } | { path: string };
export type TelemetryWatchInput = {
	namespace: string;
	loadBalancer: string;
	source: Source | "both";
	filter: Filter;
	match?: "all" | "any";
	intervalMs?: number;
	timeoutMs?: number;
	initialDelayMs?: number;
};

type Coverage = {
	complete: number;
	empty: number;
	partial: number;
	errors: number;
	lastStatus?: number;
	firstObservedAt?: string;
};
type Query = {
	namespace: string;
	query: string;
	start_time: string;
	end_time: string;
	limit: number;
	sort: "DESCENDING";
	scroll: false;
};
type Read = (
	source: Source,
	path: string,
	query: Query,
	signal: AbortSignal,
) => Promise<{
	status: number;
	body?: unknown;
}>;
export type TelemetryWatchResult = {
	status: "running" | "matched" | "timeout" | "cancelled" | "scope_changed";
	namespace: string;
	loadBalancer: string;
	attempts: number;
	sources: Partial<Record<Source, Coverage>>;
	firstObserved?: Source;
};
type WatchOptions = {
	read: Read;
	isCurrent: () => boolean;
	signal?: AbortSignal;
	onProgress?: (result: TelemetryWatchResult, progress: AsyncJobProgress) => void;
};

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const ROUTES = {
	access: { path: "access_logs", collection: "logs" },
	security: { path: "app_security/events", collection: "events" },
} as const;
const LIMIT = 20;
const MAX_MS = 30 * 60_000;

export function validateTelemetryWatch(input: TelemetryWatchInput): string | undefined {
	if (!NAME.test(input.namespace) || input.namespace === "system" || !NAME.test(input.loadBalancer))
		return "Provide an exact namespace and HTTP load balancer name.";
	const range = (value: number | undefined, min: number) =>
		value === undefined || (Number.isInteger(value) && value >= min && value <= MAX_MS);
	if (
		!range(input.intervalMs, 1_000) ||
		!range(input.timeoutMs, 1_000) ||
		!range(input.initialDelayMs, 0) ||
		(input.initialDelayMs ?? 0) >= (input.timeoutMs ?? 300_000)
	)
		return "Use a cadence and budget between one second and 30 minutes, and an initial delay shorter than the budget.";
	if ("requestId" in input.filter) {
		if ("path" in input.filter || !/^[a-zA-Z0-9-]{4,100}$/u.test(input.filter.requestId))
			return "Provide exactly one request ID or path.";
	} else if (
		!input.filter.path.startsWith("/") ||
		input.filter.path.length > 2_048 ||
		/[?#\p{Cc}]/u.test(input.filter.path)
	)
		return "Provide an exact URL path starting with /. Omit query and fragment.";
}

export async function watchXcTelemetry(
	{
		namespace,
		loadBalancer,
		source,
		filter,
		match = "all",
		intervalMs = 30_000,
		timeoutMs = 300_000,
		initialDelayMs = 0,
	}: TelemetryWatchInput,
	{ read, isCurrent, signal, onProgress }: WatchOptions,
): Promise<TelemetryWatchResult> {
	const selected: Source[] = source === "both" ? ["access", "security"] : [source];
	const host = `ves-io-http-loadbalancer-${loadBalancer}`;
	const [field, expected] = "requestId" in filter ? ["req_id", filter.requestId] : ["req_path", filter.path];
	const query = `{namespace=${JSON.stringify(namespace)},vh_name=${JSON.stringify(host)},${field}=${JSON.stringify(expected)}}`;
	const result: TelemetryWatchResult = { status: "running", namespace, loadBalancer, attempts: 0, sources: {} };
	const pending = selected.map(source => {
		const coverage: Coverage = { complete: 0, empty: 0, partial: 0, errors: 0 };
		result.sources[source] = coverage;
		return { source, coverage };
	});

	const started = performance.now();
	const startedWall = Date.now();
	// Look back one interval on the initial read and keep a fixed lower bound for late arrivals.
	const start_time = new Date(startedWall - intervalMs).toISOString();
	const deadline = started + timeoutMs;
	const deadlineSignal = AbortSignal.timeout(timeoutMs);
	const watchSignal = signal ? AbortSignal.any([signal, deadlineSignal]) : deadlineSignal;
	const stopReason = () => {
		if (!isCurrent()) return "scope_changed";
		if (signal?.aborted) return "cancelled";
		if (deadlineSignal.aborted || performance.now() >= deadline) return "timeout";
	};

	const deadlineAt = startedWall + timeoutMs;
	let lastObservation: string | undefined;
	const publish = (state: string, next?: number) => {
		onProgress?.(structuredClone(result), {
			state,
			lastObservation,
			nextCheckAt: next !== undefined && next < deadline ? startedWall + Math.ceil(next - started) : undefined,
			deadlineAt,
		});
	};

	const initialStop = stopReason();
	if (initialStop) return { ...result, status: initialStop };

	for (let next = started + initialDelayMs; ; next += intervalMs) {
		const remaining = Math.min(next, deadline) - performance.now();
		if (remaining > 0) {
			publish("waiting", next);
			await delay(Math.ceil(remaining), undefined, { signal: watchSignal }).catch(() => {});
		}
		const stop = stopReason();
		if (stop) return { ...result, status: stop };

		result.attempts += 1;
		publish("checking");
		const end_time = new Date(startedWall + Math.ceil(performance.now() - started)).toISOString();
		const stopSweep = new AbortController();
		const readSignal = match === "any" ? AbortSignal.any([watchSignal, stopSweep.signal]) : watchSignal;
		await Promise.all(
			pending
				.filter(({ coverage }) => !coverage.firstObservedAt)
				.map(async ({ source, coverage }) => {
					if (stopReason() || readSignal.aborted) return;
					const route = ROUTES[source];
					const path = `/api/data/namespaces/${namespace}/${route.path}`;
					const response = await read(
						source,
						path,
						{ namespace, query, start_time, end_time, limit: LIMIT, sort: "DESCENDING", scroll: false },
						readSignal,
					).catch(() => ({ status: 0, body: undefined }));
					if (stopReason() || stopSweep.signal.aborted) return;
					coverage.lastStatus = response.status;
					const body = apiFields(response.body);
					const raw = body?.[route.collection];
					const total = body?.total_hits === undefined ? NaN : Number(body.total_hits);
					if (response.status < 200 || response.status >= 300 || !body || (!Array.isArray(raw) && total !== 0)) {
						coverage.errors++;
						return;
					}
					const rows = Array.isArray(raw) ? raw : [];
					const exact = rows.filter(row => {
						const record = apiFields(typeof row === "string" ? parseApiJson(row) : row);
						return (
							record?.[field] === expected &&
							record.vh_name === host &&
							(record.namespace === undefined || record.namespace === namespace)
						);
					});
					if (
						rows.length !== exact.length ||
						total > rows.length ||
						rows.length >= LIMIT ||
						body.partial === true
					) {
						coverage.partial++;
					} else {
						coverage.complete++;
						if (rows.length === 0) coverage.empty++;
					}
					if (exact.length > 0) {
						coverage.firstObservedAt = new Date().toISOString();
						result.firstObserved ??= source;
						if (match === "any") stopSweep.abort();
					}
				}),
		);
		const stopped = stopReason();
		if (stopped) return { ...result, status: stopped };
		if (match === "any" ? result.firstObserved : pending.every(({ coverage }) => coverage.firstObservedAt))
			return { ...result, status: "matched" };
		lastObservation = telemetryCoverageSummary(result);
		// Skip missed slots when a request took longer than the cadence.
		next += Math.floor(Math.max(0, performance.now() - next) / intervalMs) * intervalMs;
	}
}

export function telemetryCoverageSummary(result: TelemetryWatchResult): string {
	return Object.entries(result.sources)
		.map(([source, coverage]) => {
			const name = source === "access" ? "Access" : "Security";
			const observed = coverage.firstObservedAt ? ", matched" : "";
			return `${name} ${coverage.complete} complete (${coverage.empty} empty), ${coverage.partial} partial, ${coverage.errors} failed${observed}`;
		})
		.join(" | ");
}

export function formatTelemetryWatch(result: TelemetryWatchResult): string {
	const state = {
		running: "running",
		matched: "requested match observed",
		timeout: "time budget reached",
		cancelled: "cancelled",
		scope_changed: "stopped because the XC scope changed",
	}[result.status];
	const lines = [
		`Telemetry watch ${state} for ${result.namespace}/${result.loadBalancer} after ${result.attempts} checks.`,
	];
	for (const [source, coverage] of Object.entries(result.sources)) {
		const label = source === "access" ? "Access logs" : "Security events";
		const match = coverage.firstObservedAt
			? `exact match observed at ${coverage.firstObservedAt}`
			: coverage.complete > 0
				? "no exact match in successful reads"
				: "no conclusive read";
		lines.push(
			`${label} — ${match}. ${coverage.complete} complete (${coverage.empty} empty), ${coverage.partial} partial, ${coverage.errors} failed.`,
		);
	}
	if (result.firstObserved && Object.keys(result.sources).length > 1)
		lines.push(`First observed in ${result.firstObserved === "access" ? "access logs" : "security events"}.`);
	return lines.join("\n");
}
