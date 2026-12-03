/**
 * Proxy stream function for apps that route LLM calls through a server.
 * The server manages auth and proxies requests to LLM providers.
 */
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessagePhase,
	type Context,
	EventStream,
	type Model,
	type SimpleStreamOptions,
	type StopReason,
	type ToolCall,
} from "@f5-sales-demo/pi-ai";
import { parseStreamingJson } from "@f5-sales-demo/pi-ai/utils/json-parse";
import { attachRecoveryFailure, type RecoveryStatus } from "@f5-sales-demo/pi-ai/utils/recovery";
import { readSseJson } from "@f5-sales-demo/pi-utils";

// Create stream class matching ProxyMessageEventStream
class ProxyMessageEventStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			event => event.type === "done" || event.type === "error",
			event => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
	}
}

/**
 * Proxy event types - server sends these with partial field stripped to reduce bandwidth.
 */
export type ProxyAssistantMessageEvent =
	| { type: "recovery_status"; status: RecoveryStatus }
	| { type: "start" }
	| { type: "text_start"; contentIndex: number; phase?: AssistantMessagePhase }
	| { type: "text_delta"; contentIndex: number; delta: string }
	| { type: "text_end"; contentIndex: number; contentSignature?: string; phase?: AssistantMessagePhase }
	| { type: "thinking_start"; contentIndex: number }
	| { type: "thinking_delta"; contentIndex: number; delta: string }
	| { type: "thinking_end"; contentIndex: number; contentSignature?: string }
	| { type: "toolcall_start"; contentIndex: number; id: string; toolName: string }
	| { type: "toolcall_delta"; contentIndex: number; delta: string }
	| {
			type: "toolcall_end";
			contentIndex: number;
			toolCall?: ToolCall;
			providerPayload?: AssistantMessage["providerPayload"];
	  }
	| {
			type: "done";
			reason: Extract<StopReason, "stop" | "length" | "toolUse">;
			usage: AssistantMessage["usage"];
			providerPayload?: AssistantMessage["providerPayload"];
			interruption?: AssistantMessage["interruption"];
			recoveryFailure?: AssistantMessage["recoveryFailure"];
			recoveryId?: string;
	  }
	| {
			type: "error";
			reason: Extract<StopReason, "aborted" | "error">;
			errorMessage?: string;
			usage: AssistantMessage["usage"];
			providerPayload?: AssistantMessage["providerPayload"];
			interruption?: AssistantMessage["interruption"];
			recoveryFailure?: AssistantMessage["recoveryFailure"];
			recoveryId?: string;
	  };

export interface ProxyStreamOptions extends SimpleStreamOptions {
	/** Auth token for the proxy server */
	authToken: string;
	/** Proxy server URL (e.g., "https://genai.example.com") */
	proxyUrl: string;
}

/**
 * Stream function that proxies through a server instead of calling LLM providers directly.
 * The server strips the partial field from delta events to reduce bandwidth.
 * We reconstruct the partial message client-side.
 *
 * Use this as the `streamFn` option when creating an Agent that needs to go through a proxy.
 *
 * @example
 * ```typescript
 * const agent = new Agent({
 *   streamFn: (model, context, options) =>
 *     streamProxy(model, context, {
 *       ...options,
 *       authToken: await getAuthToken(),
 *       proxyUrl: "https://genai.example.com",
 *     }),
 * });
 * ```
 */
export function streamProxy(model: Model, context: Context, options: ProxyStreamOptions): ProxyMessageEventStream {
	const stream = new ProxyMessageEventStream();

	(async () => {
		// Initialize the partial message that we'll build up from events
		const partial: AssistantMessage = {
			role: "assistant",
			stopReason: "stop",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};

		let response: Response | null = null;
		const abortHandler = () => {
			const body = response?.body;
			if (body) {
				body.cancel("Request aborted by user").catch(() => {});
			}
		};
		if (options.signal) {
			options.signal.addEventListener("abort", abortHandler, { once: true });
		}

		try {
			response = await fetch(`${options.proxyUrl}/api/stream`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${options.authToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model,
					context,
					options: {
						temperature: options.temperature,
						topP: options.topP,
						topK: options.topK,
						minP: options.minP,
						presencePenalty: options.presencePenalty,
						repetitionPenalty: options.repetitionPenalty,
						maxTokens: options.maxTokens,
						reasoning: options.reasoning,
						maxRetries: options.maxRetries,
						recoveryOptions: options.recoveryOptions,
						recoveryId: options.recovery?.id,
						retryAt: options.recovery?.retryAt,
					},
				}),
				signal: options.signal,
			});

			if (!response.ok) {
				let errorMessage = `Proxy error: ${response.status} ${response.statusText}`;
				try {
					const errorData = (await response.json()) as { error?: string };
					if (errorData.error) {
						errorMessage = `Proxy error: ${errorData.error}`;
					}
				} catch {
					// Couldn't parse error response
				}
				throw Object.assign(new Error(errorMessage), { status: response.status, headers: response.headers });
			}

			let sawTerminalEvent = false;
			for await (const event of readSseJson<ProxyAssistantMessageEvent>(
				response.body as ReadableStream<Uint8Array>,
				options.signal,
			)) {
				if (event.type === "recovery_status") {
					if (options.recovery && event.status.id !== options.recovery.id) continue;
					event.status.reason =
						event.status.phase === "fallback"
							? "Falling back from WebSockets to HTTPS transport."
							: event.status.phase === "interrupted"
								? "Request interrupted"
								: event.status.layer === "connection"
									? "Waiting for network"
									: "Response stream interrupted";
					options.recovery?.observe(event.status);
					options.onRecoveryStatus?.(event.status);
					continue;
				}
				if (
					(event.type === "done" || event.type === "error") &&
					event.recoveryId &&
					options.recovery &&
					event.recoveryId !== options.recovery.id
				) {
					partial.content = [];
					partial.providerPayload = undefined;
					throw Object.assign(new Error("Proxy recovery identity does not match this sampling"), {
						recoveryFailure: {
							kind: "blocked",
							stage: "stream",
							reason: "Recovery blocked: proxy sampling identity changed",
						},
					});
				}
				const parsedEvent = processProxyEvent(event, partial);
				if (parsedEvent) {
					if (parsedEvent.type === "done" || parsedEvent.type === "error") {
						sawTerminalEvent = true;
					}
					stream.push(parsedEvent);
				}
			}

			if (options.signal?.aborted && !sawTerminalEvent) {
				const reason = options.signal.reason;
				throw reason instanceof Error ? reason : new Error(String(reason ?? "Request aborted"));
			}
			if (!sawTerminalEvent)
				throw Object.assign(new Error("Proxy stream ended before terminal completion"), {
					code: "ERR_STREAM_PREMATURE_CLOSE",
				});

			stream.end();
		} catch (error) {
			attachRecoveryFailure(partial, error, response ? "stream" : "connection");
			const errorMessage = error instanceof Error ? error.message : String(error);
			const reason = options.signal?.aborted ? "aborted" : "error";
			partial.stopReason = reason;
			partial.errorMessage = errorMessage;
			stream.push({
				type: "error",
				reason,
				error: partial,
			});
			stream.end();
		} finally {
			if (options.signal) {
				options.signal.removeEventListener("abort", abortHandler);
			}
		}
	})();

	return stream;
}

/**
 * Process a proxy event and update the partial message.
 */
function processProxyEvent(
	proxyEvent: ProxyAssistantMessageEvent,
	partial: AssistantMessage,
): AssistantMessageEvent | undefined {
	switch (proxyEvent.type) {
		case "recovery_status":
			return undefined;
		case "start":
			return { type: "start", partial };

		case "text_start":
			partial.content[proxyEvent.contentIndex] = {
				type: "text",
				text: "",
				phase: proxyEvent.phase ?? "final_answer",
			};
			return {
				type: "text_start",
				contentIndex: proxyEvent.contentIndex,
				phase: proxyEvent.phase ?? "final_answer",
				partial,
			};

		case "text_delta": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "text") {
				content.text += proxyEvent.delta;
				return {
					type: "text_delta",
					contentIndex: proxyEvent.contentIndex,
					delta: proxyEvent.delta,
					partial,
				};
			}
			throw new Error("Received text_delta for non-text content");
		}

		case "text_end": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "text") {
				content.textSignature = proxyEvent.contentSignature;
				content.phase = proxyEvent.phase ?? content.phase ?? "final_answer";
				return {
					type: "text_end",
					contentIndex: proxyEvent.contentIndex,
					content: content.text,
					phase: content.phase,
					partial,
				};
			}
			throw new Error("Received text_end for non-text content");
		}

		case "thinking_start":
			partial.content[proxyEvent.contentIndex] = { type: "thinking", thinking: "" };
			return { type: "thinking_start", contentIndex: proxyEvent.contentIndex, partial };

		case "thinking_delta": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "thinking") {
				content.thinking += proxyEvent.delta;
				return {
					type: "thinking_delta",
					contentIndex: proxyEvent.contentIndex,
					delta: proxyEvent.delta,
					partial,
				};
			}
			throw new Error("Received thinking_delta for non-thinking content");
		}

		case "thinking_end": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "thinking") {
				content.thinkingSignature = proxyEvent.contentSignature;
				return {
					type: "thinking_end",
					contentIndex: proxyEvent.contentIndex,
					content: content.thinking,
					partial,
				};
			}
			throw new Error("Received thinking_end for non-thinking content");
		}

		case "toolcall_start":
			partial.content[proxyEvent.contentIndex] = {
				type: "toolCall",
				id: proxyEvent.id,
				name: proxyEvent.toolName,
				arguments: {},
				partialJson: "",
			} satisfies ToolCall & { partialJson: string } as ToolCall;
			return { type: "toolcall_start", contentIndex: proxyEvent.contentIndex, partial };

		case "toolcall_delta": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "toolCall") {
				(content as any).partialJson += proxyEvent.delta;
				content.arguments = parseStreamingJson((content as any).partialJson) || {};
				partial.content[proxyEvent.contentIndex] = { ...content }; // Trigger reactivity
				return {
					type: "toolcall_delta",
					contentIndex: proxyEvent.contentIndex,
					delta: proxyEvent.delta,
					partial,
				};
			}
			throw new Error("Received toolcall_delta for non-toolCall content");
		}

		case "toolcall_end": {
			if (proxyEvent.providerPayload) partial.providerPayload = proxyEvent.providerPayload;
			if (proxyEvent.toolCall) partial.content[proxyEvent.contentIndex] = proxyEvent.toolCall;
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "toolCall") {
				delete (content as any).partialJson;
				return {
					type: "toolcall_end",
					contentIndex: proxyEvent.contentIndex,
					toolCall: content,
					partial,
				};
			}
			return undefined;
		}

		case "done":
			partial.stopReason = proxyEvent.reason;
			partial.usage = proxyEvent.usage;
			partial.providerPayload = proxyEvent.providerPayload ?? partial.providerPayload;
			partial.interruption = proxyEvent.interruption;
			partial.recoveryFailure = proxyEvent.recoveryFailure;
			partial.recoveryId = proxyEvent.recoveryId;
			return { type: "done", reason: proxyEvent.reason, message: partial };

		case "error":
			partial.stopReason = proxyEvent.reason;
			partial.errorMessage = proxyEvent.errorMessage;
			partial.usage = proxyEvent.usage;
			partial.providerPayload = proxyEvent.providerPayload ?? partial.providerPayload;
			partial.interruption = proxyEvent.interruption;
			partial.recoveryFailure = proxyEvent.recoveryFailure;
			partial.recoveryId = proxyEvent.recoveryId;
			return { type: "error", reason: proxyEvent.reason, error: partial };
	}
}
