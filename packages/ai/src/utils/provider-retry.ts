import type { StreamOptions } from "../types";
import { attachRecoveryFailure, classifyRecoveryFailure, RecoveryState } from "./recovery";

interface ProviderRetryOptions {
	maxRetries?: number;
	maxRetryDelayMs?: number;
	signal?: AbortSignal;
	recovery?: RecoveryState;
}

/** SDK retries are disabled; the sampling owns request timing and a separate request budget. */
export async function retryProviderRequest<T>(
	request: () => Promise<T>,
	options: ProviderRetryOptions = {},
): Promise<T> {
	const recovery =
		options.recovery ?? new RecoveryState({ requestMaxRetries: options.maxRetries ?? 4, scope: "internal" });
	for (;;) {
		options.signal?.throwIfAborted();
		try {
			return await request();
		} catch (error) {
			const failure = classifyRecoveryFailure(error, "connection");
			const headers = (error as { headers?: Headers } | null)?.headers;
			if (headers instanceof Headers && headers.get("x-should-retry") === "false") failure.kind = "terminal";
			if (options.signal?.aborted) {
				failure.kind = "interrupted";
			}
			if (
				["connection", "transient"].includes(failure.kind) &&
				options.maxRetryDelayMs !== undefined &&
				options.maxRetryDelayMs > 0 &&
				failure.retryAt !== undefined &&
				failure.retryAt - Date.now() > options.maxRetryDelayMs
			) {
				const message = `Server requested ${Math.ceil((failure.retryAt - Date.now()) / 1000)}s retry delay (max: ${Math.ceil(options.maxRetryDelayMs / 1000)}s). ${error instanceof Error ? error.message : "Provider request failed"}`;
				throw Object.assign(new Error(message, { cause: error }), {
					recoveryFailure: {
						...failure,
						kind: "terminal",
						reason: "Server retry delay exceeds the configured limit",
					},
				});
			}
			if (error && typeof error === "object") Object.assign(error, { recoveryFailure: failure });
			if (!(await recovery.retry(failure, "request", options.signal))) throw error;
		}
	}
}

/** HTTP adapters retain structured status/code/deadline facts before converting failures to text. */
export function recoveryFetch(options?: StreamOptions): typeof fetch {
	const fetcher = options?.fetch ?? globalThis.fetch;
	return (async (input: string | URL | Request, init?: RequestInit) =>
		retryProviderRequest(
			async () => {
				const response = await fetcher(input, init);
				if (response.ok) return response;
				let body: Record<string, any> = {};
				try {
					body = (await response.clone().json()) as Record<string, any>;
				} catch {
					/* Non-JSON bodies need no text classification. */
				}
				const error = Object.assign(
					new Error(body.error?.message ?? body.message ?? `Provider request failed (HTTP ${response.status})`),
					{ status: response.status, headers: response.headers, error: body.error, code: body.code },
				);
				attachRecoveryFailure(error, error, "request");
				void response.body?.cancel().catch(() => {});
				throw error;
			},
			{
				recovery: options?.recovery,
				maxRetries: options?.maxRetries ?? 4,
				maxRetryDelayMs: options?.maxRetryDelayMs,
				signal: options?.signal ?? init?.signal ?? undefined,
			},
		)) as typeof fetch;
}
