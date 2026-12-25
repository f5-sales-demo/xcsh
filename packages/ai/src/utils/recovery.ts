import { extractHttpStatusFromError, isRetryableError, isTransportClosureError } from "./retry";
import { getRetryAfterMsFromErrorText, getRetryAfterMsFromHeaders, type HeadersLike } from "./retry-after";

export type RecoveryLayer = "request" | "stream" | "connection";
export interface RecoveryFailure {
	kind: "connection" | "transient" | "terminal" | "interrupted" | "blocked";
	stage: RecoveryLayer;
	transport?: "sse" | "websocket";
	status?: number;
	providerCode?: string;
	retryAt?: number;
	reason: string;
}
export interface RecoveryStatus {
	id: string;
	phase: "waiting" | "resumed" | "fallback" | "completed" | "exhausted" | "interrupted" | "blocked";
	layer: RecoveryLayer;
	attempt: number;
	limit?: number;
	retryAt?: number;
	reason?: string;
}
export interface RecoveryOptions {
	enabled?: boolean;
	maxRetries?: number;
	requestMaxRetries?: number;
	baseDelayMs?: number;
	unboundedConnectionRetries?: boolean;
	scope?: "sampling" | "internal";
	provider?: string;
	api?: string;
	debug?: boolean;
}
interface RecoveryRuntime extends RecoveryOptions {
	isEnabled?: () => boolean;
	id?: string;
	clock?: () => number;
	random?: () => number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	onStatus?: (status: RecoveryStatus) => void;
}

const TERMINAL_CODES =
	/^(?:credits_required|insufficient_credits|policy_violation|obsolete_client|fast_mode_not_honored|inference_speed_not_honored|insufficient_quota|usage_limit_reached|quota_exceeded|resource_exhausted|api_spend_limit_exceeded|spend_limit_exceeded|session_budget_exceeded|usage_accounting_failed|response_incomplete|inference_hook_denied|image_count_limit_exceeded|invalid_api_key|authentication_error|permission_denied|invalid_request(?:_error)?|bad_request|content_filter)$/i;
const CONNECTION_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"ENETDOWN",
	"EAI_AGAIN",
	"ENOTFOUND",
	"ETIMEDOUT",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_SOCKET",
]);

/** Adapter facts take precedence; text fallback is bounded and never grants unlimited waiting. */
export function classifyRecoveryFailure(error: unknown, stage: RecoveryLayer = "stream"): RecoveryFailure {
	const record = error && typeof error === "object" ? (error as Record<string, any>) : {};
	if (record.recoveryFailure) return record.recoveryFailure as RecoveryFailure;
	const nested = record.error && typeof record.error === "object" ? record.error : {};
	const rawCode =
		record.providerFailureCode ??
		nested.code ??
		nested.error?.code ??
		nested.error?.type ??
		nested.type ??
		record.code;
	const providerCode = typeof rawCode === "string" && /^[\w.-]{1,80}$/.test(rawCode) ? rawCode : undefined;
	const structuredStatus =
		record.status ??
		record.statusCode ??
		record.response?.status ??
		record.$metadata?.httpStatusCode ??
		record.cause?.status ??
		record.cause?.$metadata?.httpStatusCode;
	const status = extractHttpStatusFromError({ status: structuredStatus }) ?? extractHttpStatusFromError(error);
	const compatibilityEnvelope =
		record.status === undefined &&
		record.statusCode === undefined &&
		/Anthropic stream envelope error:|litellm\.MidStreamFallbackError/i.test(record.message ?? "");
	const callerAbort =
		record.name === "AbortError" ||
		record.interrupted === true ||
		/^Request (?:was )?aborted\.?$/i.test(record.message ?? "");
	const terminal =
		(providerCode !== undefined && TERMINAL_CODES.test(providerCode)) ||
		(status !== undefined && status >= 400 && status < 500 && ![408, 409, 429].includes(status));
	const connection =
		status === undefined &&
		stage === "connection" &&
		(CONNECTION_CODES.has(record.code) ||
			CONNECTION_CODES.has(record.cause?.code) ||
			record.name === "APIConnectionError" ||
			record.name === "APIConnectionTimeoutError" ||
			record.constructor?.name === "APIConnectionError" ||
			record.constructor?.name === "APIConnectionTimeoutError" ||
			(record.name === "TypeError" && /fetch failed|unable to connect|network/i.test(record.message ?? "")) ||
			isTransportClosureError(error));
	const retryable =
		record.retryable === false
			? false
			: record.retryable === true ||
				[
					"server_error",
					"internal_error",
					"overloaded_error",
					"model_error",
					"rate_limit_error",
					"rate_limit_exceeded",
					"websocket_connection_limit_reached",
					"previous_response_not_found",
				].includes(providerCode ?? "") ||
				[
					"ThrottlingException",
					"ServiceUnavailableException",
					"InternalServerException",
					"ModelTimeoutException",
				].includes(record.name) ||
				connection ||
				(status !== undefined && [408, 409, 429].includes(status)) ||
				isRetryableError(error);
	const kind = callerAbort
		? "interrupted"
		: compatibilityEnvelope && !providerCode
			? "transient"
			: terminal
				? "terminal"
				: connection
					? "connection"
					: retryable
						? "transient"
						: "terminal";
	const delay =
		getRetryAfterMsFromHeaders(
			(record.headers ?? record.cause?.headers ?? record.$response?.headers) as HeadersLike,
		) ?? getRetryAfterMsFromErrorText(record.message ?? "");
	const retryAt =
		typeof record.retryAt === "number" && Number.isFinite(record.retryAt)
			? record.retryAt
			: delay === undefined
				? undefined
				: Date.now() + delay;
	return {
		kind,
		stage,
		status,
		providerCode,
		retryAt,
		...(record.transport === "websocket" || record.transport === "sse" ? { transport: record.transport } : {}),
		reason:
			kind === "interrupted"
				? "Request interrupted"
				: kind === "connection"
					? "Waiting for network"
					: status !== undefined
						? `Provider unavailable (HTTP ${status})`
						: kind === "transient"
							? "Response stream interrupted"
							: "Provider request failed",
	};
}

export function attachRecoveryFailure<T extends object>(
	output: T,
	error: unknown,
	stage: RecoveryLayer = "stream",
): void {
	Object.assign(output, { recoveryFailure: classifyRecoveryFailure(error, stage) });
}

export function boundedRetryCount(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isFinite(value) ? Math.min(100, Math.max(0, Math.trunc(value))) : fallback;
}

export function recoverySleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const cleanup = () => signal?.removeEventListener("abort", abort);
		const abort = () => {
			clearTimeout(timer);
			cleanup();
			reject(signal?.reason);
		};
		const timer = setTimeout(
			() => {
				cleanup();
				resolve();
			},
			Math.max(0, ms),
		);
		signal?.addEventListener("abort", abort, { once: true });
	});
}

/** Stop waiting for credential or continuation preparation without admitting stale work. */
export async function raceRecoveryAbort<T>(action: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return action;
	signal.throwIfAborted();
	let abort: () => void = () => {};
	const interrupted = new Promise<never>((_resolve, reject) => {
		abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
	});
	try {
		return await Promise.race([action, interrupted]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

/** One sampling operation owns all adapter and continuation budgets, never the transcript. */
export class RecoveryState {
	#isEnabled?: () => boolean;
	#deferredOutputs = new WeakSet<object>();
	readonly id: string;
	readonly options: Required<RecoveryOptions>;
	readonly counters = { request: 0, stream: 0, connection: 0 };
	readonly diagnostics: { first?: RecoveryFailure; last?: RecoveryFailure } = {};
	retryAt?: number;
	status?: RecoveryStatus;
	#clock: () => number;
	#random: () => number;
	#sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	#onStatus?: (status: RecoveryStatus) => void;
	#waiting = false;
	#closed = false;
	#fallbackReported = false;

	constructor(runtime: RecoveryRuntime = {}) {
		this.#isEnabled = runtime.isEnabled;
		this.id = runtime.id ?? crypto.randomUUID();
		this.options = {
			enabled: runtime.enabled ?? true,
			maxRetries: boundedRetryCount(runtime.maxRetries, 5),
			requestMaxRetries: boundedRetryCount(runtime.requestMaxRetries, 4),
			baseDelayMs:
				runtime.baseDelayMs !== undefined && Number.isFinite(runtime.baseDelayMs)
					? Math.max(0, runtime.baseDelayMs)
					: 200,
			unboundedConnectionRetries: runtime.unboundedConnectionRetries ?? true,
			scope: runtime.scope ?? "sampling",
			provider: runtime.provider ?? "",
			api: runtime.api ?? "",
			debug: runtime.debug ?? false,
		};
		this.#clock = runtime.clock ?? Date.now;
		this.#random = runtime.random ?? Math.random;
		this.#sleep = runtime.sleep ?? recoverySleep;
		this.#onStatus = runtime.onStatus;
	}

	#layer(failure: RecoveryFailure, layer: "request" | "stream"): RecoveryLayer {
		return failure.kind === "connection" &&
			layer === "stream" &&
			this.options.unboundedConnectionRetries &&
			this.options.scope === "sampling" &&
			this.options.provider !== "amazon-bedrock" &&
			this.options.api !== "bedrock-converse-stream"
			? "connection"
			: layer;
	}
	layerForFailure(failure: RecoveryFailure): "request" | "stream" {
		return failure.stage !== "stream" && this.counters.request < this.options.requestMaxRetries
			? "request"
			: "stream";
	}
	canRetry(failure: RecoveryFailure, layer: "request" | "stream", signal?: AbortSignal): boolean {
		if (this.#closed || signal?.aborted || !this.enabled || !["transient", "connection"].includes(failure.kind))
			return false;
		const selected = this.#layer(failure, layer);
		return (
			selected === "connection" ||
			this.counters[selected] < (selected === "request" ? this.options.requestMaxRetries : this.options.maxRetries)
		);
	}
	#emit(phase: RecoveryStatus["phase"], layer: RecoveryLayer, reason?: string): void {
		this.status = {
			id: this.id,
			phase,
			layer,
			attempt: this.counters[layer],
			...(layer === "connection"
				? {}
				: { limit: layer === "request" ? this.options.requestMaxRetries : this.options.maxRetries }),
			...(this.retryAt === undefined ? {} : { retryAt: this.retryAt }),
			...(reason ? { reason } : {}),
		};
		this.#onStatus?.(this.status);
	}
	async retry(failure: RecoveryFailure, layer: "request" | "stream", signal?: AbortSignal): Promise<boolean> {
		this.diagnostics.first ??= failure;
		this.diagnostics.last = failure;
		if (failure.retryAt !== undefined) this.retryAt = Math.max(this.retryAt ?? 0, failure.retryAt);
		if (!this.canRetry(failure, layer, signal)) return false;
		const selected = this.#layer(failure, layer);
		const attempt = ++this.counters[selected];
		const delay =
			selected === "connection"
				? Math.min(60_000, 5000 * 2 ** Math.min(attempt - 1, 4))
				: Math.min(60_000, this.options.baseDelayMs * 2 ** Math.min(attempt - 1, 20)) *
					(0.9 + this.#random() * 0.2);
		const now = this.#clock();
		const deadline = Math.max(now + delay, this.retryAt ?? 0);
		this.#waiting = true;
		if (!(failure.transport === "websocket" && selected === "stream" && attempt === 1 && !this.options.debug)) {
			this.retryAt = deadline;
			this.#emit("waiting", selected, failure.reason);
		}
		try {
			await this.#sleep(deadline - now, signal);
			signal?.throwIfAborted();
			return this.enabled;
		} catch (error) {
			this.settle({ ...failure, kind: "interrupted" });
			throw error;
		}
	}
	observe(status: RecoveryStatus): void {
		if (status.id !== this.id || this.#closed) return;
		this.counters[status.layer] = Math.max(this.counters[status.layer], status.attempt);
		if (status.retryAt !== undefined) this.retryAt = Math.max(this.retryAt ?? 0, status.retryAt);
		this.status = status;
		if (["completed", "exhausted", "interrupted", "blocked"].includes(status.phase)) this.#closed = true;
	}
	get enabled(): boolean {
		return this.#isEnabled?.() ?? this.options.enabled;
	}
	deferOutput(message: object): void {
		this.#deferredOutputs.add(message);
	}
	takeDeferredOutput(message: object): boolean {
		return this.#deferredOutputs.delete(message);
	}
	activity(): void {
		if (!this.#waiting || this.#closed) return;
		this.#waiting = false;
		this.#emit("resumed", this.status?.layer ?? "stream");
	}
	async fallback(failure: RecoveryFailure, signal?: AbortSignal): Promise<void> {
		if (failure.retryAt !== undefined) this.retryAt = Math.max(this.retryAt ?? 0, failure.retryAt);
		const delay = (this.retryAt ?? 0) - this.#clock();
		if (delay > 0) await this.#sleep(delay, signal);
		signal?.throwIfAborted();
		if (!this.#fallbackReported) {
			this.#fallbackReported = true;
			this.#emit("fallback", "stream", "Falling back from WebSockets to HTTPS transport.");
		}
	}
	settle(failure?: RecoveryFailure): void {
		if (this.#closed) return;
		if (failure) {
			this.diagnostics.first ??= failure;
			this.diagnostics.last = failure;
		}
		this.#closed = true;
		this.#waiting = false;
		this.#emit(
			!failure
				? "completed"
				: failure.kind === "interrupted"
					? "interrupted"
					: failure.kind === "blocked"
						? "blocked"
						: "exhausted",
			this.status?.layer ?? "stream",
			failure?.reason,
		);
	}
}
