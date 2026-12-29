import { $env } from "@f5-sales-demo/pi-utils";
import OpenAI from "openai";
import type {
	ChatCompletionAssistantMessageParam,
	ChatCompletionChunk,
	ChatCompletionContentPart,
	ChatCompletionContentPartImage,
	ChatCompletionContentPartText,
	ChatCompletionMessageParam,
	ChatCompletionToolMessageParam,
} from "openai/resources/chat/completions";
import type { Effort } from "../model-thinking";
import { calculateCost } from "../models";
import { getEnvApiKey } from "../stream";
import {
	type AssistantMessage,
	type ChatTemplateValue,
	type Context,
	isSpecialServiceTier,
	type Message,
	type MessageAttribution,
	type Model,
	NO_AUTH_API_KEY,
	type ServiceTier,
	type StopReason,
	type StreamFunction,
	type StreamOptions,
	type TextContent,
	type ThinkingBudgets,
	type ThinkingContent,
	TOOL_INTENT_FIELD,
	type Tool,
	type ToolCall,
	type ToolChoice,
	type ToolResultMessage,
} from "../types";
import { createAbortSourceTracker } from "../utils/abort";
import { AssistantMessageEventStream } from "../utils/event-stream";
import {
	type CapturedHttpErrorResponse,
	finalizeErrorMessage,
	type RawHttpRequestDump,
	rewriteCopilotAuthError,
} from "../utils/http-inspector";
import {
	createFirstEventWatchdog,
	getOpenAIStreamIdleTimeoutMs,
	getStreamFirstEventTimeoutMs,
	iterateWithIdleTimeout,
	markFirstStreamEvent,
} from "../utils/idle-iterator";
import { parseStreamingJson } from "../utils/json-parse";
import { parseGitHubCopilotApiKey } from "../utils/oauth/github-copilot";
import { getKimiCommonHeaders } from "../utils/oauth/kimi";
import { retryProviderRequest } from "../utils/provider-retry";
import { attachRecoveryFailure } from "../utils/recovery";
import { extractHttpStatusFromError } from "../utils/retry";
import { adaptSchemaForStrict, NO_STRICT } from "../utils/schema";
import { mapToOpenAICompletionsToolChoice } from "../utils/tool-choice";
import {
	ABLITERATION_FLASH_V2_MODEL,
	AbliterationImageBudget,
	abliterationFailure,
	abliterationFetch,
	abliterationReasoning,
	abliterationSessionHeaders,
	assertAbliterationModel,
	isAbliterationRoute,
	recordAbliterationFailure,
} from "./abliteration";
import { cloudflareGatewayHeaders, resolveCloudflareEndpoint } from "./cloudflare-route";
import {
	appendReasoningDetail,
	applyReasoningDetails,
	isReasoningDetail,
	parseReasoningDetails,
	type ReasoningDetail,
} from "./completions-reasoning-details";
import {
	buildCopilotDynamicHeaders,
	hasCopilotVisionInput,
	resolveGitHubCopilotBaseUrl,
} from "./github-copilot-headers";
import { detectOpenAICompat, type ResolvedOpenAICompat, resolveOpenAICompat } from "./openai-completions-compat";
import { transformMessages } from "./transform-messages";

/**
 * Normalize tool call ID for Mistral.
 * Mistral requires tool IDs to be exactly 9 alphanumeric characters (a-z, A-Z, 0-9).
 */
function normalizeMistralToolId(id: string, isMistral: boolean): string {
	if (!isMistral) return id;
	// Remove non-alphanumeric characters
	let normalized = id.replace(/[^a-zA-Z0-9]/g, "");
	// Mistral requires exactly 9 characters
	if (normalized.length < 9) {
		// Pad with deterministic characters based on original ID to ensure matching
		const padding = "ABCDEFGHI";
		normalized = normalized + padding.slice(0, 9 - normalized.length);
	} else if (normalized.length > 9) {
		normalized = normalized.slice(0, 9);
	}
	return normalized;
}

function serializeToolArguments(value: unknown): string {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		try {
			return JSON.stringify(value);
		} catch {
			return "{}";
		}
	}

	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.length === 0) return "{}";
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return JSON.stringify(parsed);
			}
		} catch {}
		return "{}";
	}

	return "{}";
}

/**
 * Check if conversation messages contain tool calls or tool results.
 * This is needed because Anthropic (via proxy) requires the tools param
 * to be present when messages include tool_calls or tool role messages.
 */
function hasToolHistory(messages: Message[]): boolean {
	for (const msg of messages) {
		if (msg.role === "toolResult") {
			return true;
		}
		if (msg.role === "assistant") {
			if (msg.content.some(block => block.type === "toolCall")) {
				return true;
			}
		}
	}
	return false;
}

export interface OpenAICompletionsOptions extends StreamOptions {
	toolChoice?: ToolChoice;
	reasoning?: `${Effort}`;
	thinkingBudgets?: ThinkingBudgets;
	serviceTier?: ServiceTier;
}

type OpenAICompletionsSamplingParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming & {
	top_k?: number;
	min_p?: number;
	repetition_penalty?: number;
};

type AppliedToolStrictMode = "mixed" | "all_strict" | "none";
type ToolStrictModeOverride = Exclude<ResolvedOpenAICompat["toolStrictMode"], "mixed"> | undefined;

type BuiltOpenAICompletionTools = {
	tools: OpenAI.Chat.Completions.ChatCompletionTool[];
	toolStrictMode: AppliedToolStrictMode;
};

// LIMITATION: The think tag parser uses naive string matching for <think>/<thinking> tags.
// If MiniMax models output these literal strings in code blocks, XML examples, or explanations,
// they will be incorrectly consumed as thinking delimiters, truncating visible output.
// A streaming parser with arbitrary chunk boundaries cannot reliably detect code block context.
// This is acceptable because: (1) only enabled for minimax-code providers, (2) MiniMax models
// use these tags as their actual thinking format, and (3) false positives are rare in practice.
const MINIMAX_THINK_OPEN_TAGS = ["<think>", "<thinking>"] as const;
const MINIMAX_THINK_CLOSE_TAGS = ["</think>", "</thinking>"] as const;

function findFirstTag(text: string, tags: readonly string[]): { index: number; tag: string } | undefined {
	let earliestIndex = Number.POSITIVE_INFINITY;
	let earliestTag: string | undefined;
	for (const tag of tags) {
		const index = text.indexOf(tag);
		if (index !== -1 && index < earliestIndex) {
			earliestIndex = index;
			earliestTag = tag;
		}
	}
	if (!earliestTag) return undefined;
	return { index: earliestIndex, tag: earliestTag };
}

function getTrailingPartialTag(text: string, tags: readonly string[]): string {
	let maxLength = 0;
	for (const tag of tags) {
		const maxCandidateLength = Math.min(tag.length - 1, text.length);
		for (let length = maxCandidateLength; length > 0; length--) {
			if (text.endsWith(tag.slice(0, length))) {
				if (length > maxLength) maxLength = length;
				break;
			}
		}
	}
	if (maxLength === 0) return "";
	return text.slice(-maxLength);
}

const OPENAI_COMPLETIONS_FIRST_EVENT_TIMEOUT_MESSAGE =
	"OpenAI completions stream timed out while waiting for the first event";

export const streamOpenAICompletions: StreamFunction<"openai-completions"> = (
	model: Model<"openai-completions">,
	context: Context,
	options?: OpenAICompletionsOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const startTime = Date.now();
		let firstTokenTime: number | undefined;
		let getCapturedErrorResponse: (() => CapturedHttpErrorResponse | undefined) | undefined;

		const output: AssistantMessage = {
			role: "assistant",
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
			stopReason: "stop",
			timestamp: Date.now(),
		};
		let rawRequestDump: RawHttpRequestDump | undefined;
		const abortTracker = createAbortSourceTracker(options?.signal);
		const firstEventTimeoutAbortError = new Error(OPENAI_COMPLETIONS_FIRST_EVENT_TIMEOUT_MESSAGE);
		const { requestAbortController, requestSignal } = abortTracker;

		const abliteration = isAbliterationRoute(model.provider);
		const hideReasoning = abliteration && abliterationReasoning(model.id, options?.reasoning, model.api).hidden;
		try {
			if (abliteration) assertAbliterationModel(model);
			const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
			const idleTimeoutMs = getOpenAIStreamIdleTimeoutMs();
			const {
				client,
				copilotPremiumRequests,
				baseUrl,
				requestHeaders,
				getCapturedErrorResponse: captureErrorResponse,
				clearCapturedErrorResponse,
			} = await createClient(model, context, apiKey, options?.headers, options?.initiatorOverride, options);
			getCapturedErrorResponse = captureErrorResponse;
			let appliedToolStrictMode: AppliedToolStrictMode = "mixed";
			const createCompletionsStream = async (toolStrictModeOverride?: ToolStrictModeOverride) => {
				clearCapturedErrorResponse();
				const imageBudget = abliteration ? new AbliterationImageBudget(model.api, context.messages) : undefined;
				const built = buildParams(model, context, options, baseUrl, toolStrictModeOverride, imageBudget);
				let params = built.params;
				if (imageBudget) output.imageOmissions = imageBudget.project(params);
				const { toolStrictMode } = built;
				appliedToolStrictMode = toolStrictMode;
				const replacement = await options?.onPayload?.(params, model);
				if (replacement !== undefined) params = replacement as OpenAICompletionsSamplingParams;
				imageBudget?.validate(params);
				rawRequestDump = {
					provider: model.provider,
					api: output.api,
					model: model.id,
					method: "POST",
					url: `${baseUrl}/chat/completions`,
					headers: requestHeaders,
					body: params,
				};
				const response = await retryProviderRequest(
					() =>
						client.chat.completions
							.create(params, {
								signal: requestSignal,
								maxRetries: 0,
								...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
							})
							.withResponse(),
					{
						recovery: options?.recovery,
						maxRetries: options?.maxRetries ?? 4,
						maxRetryDelayMs: options?.maxRetryDelayMs,
						signal: requestSignal,
					},
				);
				await options?.onResponse?.(
					{ status: response.response.status, headers: Object.fromEntries(response.response.headers.entries()) },
					model,
				);
				return response.data;
			};
			let openaiStream: AsyncIterable<ChatCompletionChunk>;
			try {
				openaiStream = await createCompletionsStream();
			} catch (error) {
				const capturedErrorResponse = getCapturedErrorResponse();
				if (!shouldRetryWithoutStrictTools(error, capturedErrorResponse, appliedToolStrictMode, context.tools)) {
					throw error;
				}
				openaiStream = await createCompletionsStream("none");
			}
			const firstEventWatchdog = createFirstEventWatchdog(
				options?.streamFirstEventTimeoutMs ?? getStreamFirstEventTimeoutMs(idleTimeoutMs),
				() => abortTracker.abortLocally(firstEventTimeoutAbortError),
			);
			if (copilotPremiumRequests !== undefined) output.usage.premiumRequests = copilotPremiumRequests;
			stream.push({ type: "start", partial: output });

			const parseMiniMaxThinkTags = model.provider === "minimax-code";
			type OpenAIStreamBlock = TextContent | ThinkingContent | (ToolCall & { partialArgs: string });
			let currentBlock: OpenAIStreamBlock | undefined;
			const callsByIndex = new Map<number, Extract<OpenAIStreamBlock, { type: "toolCall" }>>();
			const finished = new Set<OpenAIStreamBlock>();
			const reasoningDetails: ReasoningDetail[] = [];
			const grammarProperties = new Map(
				(context.tools ?? []).flatMap(tool =>
					tool.constrainedSampling &&
					tool.constrainedSampling.type === "grammar" &&
					(tool.parameters as { required?: string[] }).required?.[0]
						? [[tool.name, (tool.parameters as unknown as { required: string[] }).required[0]!]]
						: [],
				),
			);
			let reasoningDetailBlock: ThinkingContent | undefined;
			const blockIndex = (block: OpenAIStreamBlock | undefined): number => {
				if (!block) return Math.max(0, output.content.length - 1);
				return output.content.indexOf(block);
			};
			const finishCurrentBlock = (block: OpenAIStreamBlock | undefined): void => {
				if (!block) return;
				if (block.type === "toolCall") return;
				if (finished.has(block)) return;
				finished.add(block);
				const contentIndex = blockIndex(block);
				if (contentIndex < 0) return;
				if (block.type === "text") {
					stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
					return;
				}
				if (block.type === "thinking") {
					if (block === reasoningDetailBlock) applyReasoningDetails(block, reasoningDetails);
					stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
					return;
				}
			};
			const appendText = (
				message: AssistantMessage,
				eventStream: AssistantMessageEventStream,
				text: string,
			): void => {
				if (currentBlock?.type !== "text") {
					finishCurrentBlock(currentBlock);
					currentBlock = { type: "text", text: "" };
					message.content.push(currentBlock);
					eventStream.push({ type: "text_start", contentIndex: blockIndex(currentBlock), partial: message });
				}
				currentBlock.text += text;
				eventStream.push({
					type: "text_delta",
					contentIndex: blockIndex(currentBlock),
					delta: text,
					partial: message,
				});
			};
			const appendThinking = (
				message: AssistantMessage,
				eventStream: AssistantMessageEventStream,
				thinking: string,
				signature?: string,
			): void => {
				if (
					currentBlock?.type !== "thinking" ||
					(signature !== undefined && currentBlock.thinkingSignature !== signature)
				) {
					finishCurrentBlock(currentBlock);
					currentBlock = { type: "thinking", thinking: "", thinkingSignature: signature };
					message.content.push(currentBlock);
					eventStream.push({
						type: "thinking_start",
						contentIndex: blockIndex(currentBlock),
						partial: message,
					});
				}
				if (signature !== undefined && !currentBlock.thinkingSignature) {
					currentBlock.thinkingSignature = signature;
				}
				currentBlock.thinking += thinking;
				eventStream.push({
					type: "thinking_delta",
					contentIndex: blockIndex(currentBlock),
					delta: thinking,
					partial: message,
				});
			};

			let taggedTextBuffer = "";
			let insideTaggedThinking = false;
			const appendTextDelta = (text: string) => {
				if (!text) return;
				if (!firstTokenTime) firstTokenTime = Date.now();
				appendText(output, stream, text);
			};
			const appendThinkingDelta = (thinking: string, signature?: string) => {
				if (!thinking) return;
				if (!firstTokenTime) firstTokenTime = Date.now();
				appendThinking(output, stream, thinking, signature);
			};

			const flushTaggedTextBuffer = () => {
				while (taggedTextBuffer.length > 0) {
					if (insideTaggedThinking) {
						const closingTag = findFirstTag(taggedTextBuffer, MINIMAX_THINK_CLOSE_TAGS);
						if (closingTag) {
							appendThinkingDelta(taggedTextBuffer.slice(0, closingTag.index));
							taggedTextBuffer = taggedTextBuffer.slice(closingTag.index + closingTag.tag.length);
							insideTaggedThinking = false;
							continue;
						}

						const trailingPartialTag = getTrailingPartialTag(taggedTextBuffer, MINIMAX_THINK_CLOSE_TAGS);
						const flushLength = taggedTextBuffer.length - trailingPartialTag.length;
						appendThinkingDelta(taggedTextBuffer.slice(0, flushLength));
						taggedTextBuffer = trailingPartialTag;
						break;
					}

					const openingTag = findFirstTag(taggedTextBuffer, MINIMAX_THINK_OPEN_TAGS);
					if (openingTag) {
						appendTextDelta(taggedTextBuffer.slice(0, openingTag.index));
						taggedTextBuffer = taggedTextBuffer.slice(openingTag.index + openingTag.tag.length);
						insideTaggedThinking = true;
						continue;
					}

					const trailingPartialTag = getTrailingPartialTag(taggedTextBuffer, MINIMAX_THINK_OPEN_TAGS);
					const flushLength = taggedTextBuffer.length - trailingPartialTag.length;
					appendTextDelta(taggedTextBuffer.slice(0, flushLength));
					taggedTextBuffer = trailingPartialTag;
					break;
				}
			};

			let sawFinishReason = false;
			for await (const chunk of iterateWithIdleTimeout(markFirstStreamEvent(openaiStream, firstEventWatchdog), {
				idleTimeoutMs,
				errorMessage: "OpenAI completions stream stalled while waiting for the next event",
				onIdle: () => requestAbortController.abort(),
			})) {
				if (!chunk || typeof chunk !== "object") continue;
				if (abliteration && "error" in chunk) {
					const failure = abliterationFailure(undefined, chunk);
					throw Object.assign(new Error(failure.message), { code: failure.code });
				}
				if (hideReasoning && Array.isArray(chunk.choices)) {
					for (const { delta } of chunk.choices) {
						if (delta)
							for (const field of ["reasoning_content", "reasoning", "reasoning_text", "reasoning_details"])
								Reflect.deleteProperty(delta, field);
					}
				}
				await options?.onProviderStreamEvent?.(chunk, model);

				// OpenAI documents ChatCompletionChunk.id as the unique chat completion identifier,
				// and each chunk in a streamed completion carries the same id.
				output.responseId ||= chunk.id;

				if (chunk.usage) {
					output.usage = parseChunkUsage(chunk.usage, model, copilotPremiumRequests);
				}

				const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
				if (!choice) continue;

				if (!chunk.usage) {
					const choiceUsage = getChoiceUsage(choice);
					if (choiceUsage) {
						output.usage = parseChunkUsage(choiceUsage, model, copilotPremiumRequests);
					}
				}

				if (choice.finish_reason) {
					sawFinishReason = true;
					const finishReasonResult = mapStopReason(choice.finish_reason);
					output.stopReason = finishReasonResult.stopReason;
					if (finishReasonResult.errorMessage) {
						output.errorMessage = finishReasonResult.errorMessage;
					}
				}

				if (choice.delta) {
					if (
						choice.delta.content !== null &&
						choice.delta.content !== undefined &&
						choice.delta.content.length > 0
					) {
						if (!firstTokenTime) firstTokenTime = Date.now();
						if (parseMiniMaxThinkTags) {
							taggedTextBuffer += choice.delta.content;
							flushTaggedTextBuffer();
						} else {
							appendTextDelta(choice.delta.content);
						}
					}

					// Some endpoints return reasoning in reasoning_content (llama.cpp),
					// or reasoning (other openai compatible endpoints)
					// Use the first non-empty reasoning field to avoid duplication
					// (e.g., chutes.ai returns both reasoning_content and reasoning with same content)
					const reasoningFields = ["reasoning_content", "reasoning", "reasoning_text"];
					let foundReasoningField: string | null = null;
					for (const field of reasoningFields) {
						if (
							(choice.delta as any)[field] !== null &&
							(choice.delta as any)[field] !== undefined &&
							(choice.delta as any)[field].length > 0
						) {
							if (!foundReasoningField) {
								foundReasoningField = field;
								break;
							}
						}
					}

					if (foundReasoningField) {
						const delta = (choice.delta as any)[foundReasoningField];
						appendThinkingDelta(delta, foundReasoningField);
					}

					if (choice?.delta?.tool_calls) {
						for (const toolCall of choice.delta.tool_calls) {
							const custom = (toolCall as unknown as { custom?: { name?: string; input?: string } }).custom;
							let callBlock = callsByIndex.get(toolCall.index);
							if (!callBlock) {
								finishCurrentBlock(currentBlock);
								currentBlock = {
									type: "toolCall",
									id: toolCall.id || "",
									name: custom?.name ?? toolCall.function?.name ?? "",
									...(custom
										? { customInputProperty: grammarProperties.get(custom.name ?? "") ?? "input" }
										: {}),
									arguments: {},
									partialArgs: "",
								};
								output.content.push(currentBlock);
								callBlock = currentBlock;
								callsByIndex.set(toolCall.index, callBlock);
								stream.push({
									type: "toolcall_start",
									contentIndex: blockIndex(currentBlock),
									partial: output,
								});
							}

							currentBlock = callBlock;
							if (currentBlock.type === "toolCall") {
								if (toolCall.id) currentBlock.id = toolCall.id;
								if (toolCall.function?.name) currentBlock.name = toolCall.function.name;
								if (custom?.name) {
									currentBlock.name = custom.name;
									currentBlock.customInputProperty = grammarProperties.get(custom.name) ?? "input";
								}
								let delta = "";
								if (custom?.input !== undefined) {
									delta = custom.input;
									currentBlock.partialArgs += custom.input;
									currentBlock.arguments = {
										[currentBlock.customInputProperty ?? "input"]: currentBlock.partialArgs,
									};
								}
								if (toolCall.function?.arguments) {
									delta = toolCall.function.arguments;
									currentBlock.partialArgs += toolCall.function.arguments;
									currentBlock.arguments = parseStreamingJson(currentBlock.partialArgs);
								}
								stream.push({
									type: "toolcall_delta",
									contentIndex: blockIndex(currentBlock),
									delta,
									partial: output,
								});
							}
						}
					}

					const rawDetails = (choice.delta as any).reasoning_details;
					if (Array.isArray(rawDetails)) {
						for (const detail of rawDetails) {
							if (!isReasoningDetail(detail)) continue;
							appendReasoningDetail(reasoningDetails, detail);
							if (!reasoningDetailBlock) {
								if (currentBlock?.type !== "thinking") appendThinking(output, stream, "");
								reasoningDetailBlock = currentBlock as ThinkingContent;
							}
							if (detail.type === "reasoning.encrypted" && detail.id && detail.data) {
								const matchingToolCall = output.content.find(
									b => b.type === "toolCall" && b.id === detail.id,
								) as ToolCall | undefined;
								if (matchingToolCall) {
									matchingToolCall.thoughtSignature = JSON.stringify(detail);
								}
							}
						}
					}
				}
			}

			if (
				!sawFinishReason &&
				!abortTracker.wasCallerAbort() &&
				!abortTracker.getLocalAbortReason() &&
				getCompat(model, baseUrl).supportsFinishReason !== false
			)
				throw Object.assign(new Error("OpenAI completion stream ended before a finish reason"), {
					code: "ERR_STREAM_PREMATURE_CLOSE",
				});
			if (parseMiniMaxThinkTags && taggedTextBuffer.length > 0) {
				if (insideTaggedThinking) {
					appendThinkingDelta(taggedTextBuffer);
				} else {
					appendTextDelta(taggedTextBuffer);
				}
				taggedTextBuffer = "";
			}

			finishCurrentBlock(currentBlock);
			for (const block of callsByIndex.values()) {
				if (block.customInputProperty) block.arguments = { [block.customInputProperty]: block.partialArgs };
				else {
					try {
						const value = JSON.parse(block.partialArgs || "{}");
						if (!value || typeof value !== "object" || Array.isArray(value))
							throw new Error("Tool arguments must be an object");
						block.arguments = value;
					} catch (error) {
						throw new Error(`Provider returned malformed completed tool arguments for ${block.name}`, {
							cause: error,
						});
					}
				}
				delete (block as { partialArgs?: string }).partialArgs;
				stream.push({
					type: "toolcall_end",
					contentIndex: output.content.indexOf(block),
					toolCall: block,
					partial: output,
				});
			}
			if (reasoningDetailBlock) applyReasoningDetails(reasoningDetailBlock, reasoningDetails);
			if (
				getCompat(model, baseUrl).supportsFinishReason === false &&
				output.content.some(block => block.type === "toolCall")
			)
				output.stopReason = "toolUse";

			const firstEventTimeoutError = abortTracker.getLocalAbortReason();
			if (firstEventTimeoutError) {
				throw firstEventTimeoutError;
			}
			if (abortTracker.wasCallerAbort()) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "aborted") {
				throw new Error("Request was aborted");
			}
			if (output.stopReason === "error") {
				throw new Error(output.errorMessage || "Provider returned an error stop reason");
			}

			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			for (const block of output.content) delete (block as any).index;
			const firstEventTimeoutError = abortTracker.getLocalAbortReason();
			attachRecoveryFailure(output, firstEventTimeoutError ?? error);
			output.stopReason = abortTracker.wasCallerAbort() ? "aborted" : "error";
			output.errorMessage =
				firstEventTimeoutError?.message ??
				(abliteration
					? undefined
					: await finalizeErrorMessage(error, rawRequestDump, getCapturedErrorResponse?.())) ??
				"";
			// Some providers via OpenRouter include extra details here.
			const rawMetadata = (error as { error?: { metadata?: { raw?: string } } })?.error?.metadata?.raw;
			if (rawMetadata && !abliteration) output.errorMessage += `\n${rawMetadata}`;
			output.errorMessage = rewriteCopilotAuthError(output.errorMessage, error, model.provider);
			if (abliteration) recordAbliterationFailure(output, error, firstEventTimeoutError?.message);
			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

async function createClient(
	model: Model<"openai-completions">,
	context: Context,
	apiKey?: string,
	extraHeaders?: Record<string, string>,
	initiatorOverride?: MessageAttribution,
	options?: OpenAICompletionsOptions,
): Promise<{
	client: OpenAI;
	copilotPremiumRequests: number | undefined;
	baseUrl: string | undefined;
	requestHeaders: Record<string, string>;
	getCapturedErrorResponse: () => CapturedHttpErrorResponse | undefined;
	clearCapturedErrorResponse: () => void;
}> {
	if (!apiKey) {
		if (isAbliterationRoute(model.provider))
			throw new Error("Abliteration requires reauthentication. Reconnect Abliteration in /model.");
		if (!$env.OPENAI_API_KEY) {
			throw new Error(
				"OpenAI API key is required. Set OPENAI_API_KEY environment variable or pass it as an argument.",
			);
		}
		apiKey = $env.OPENAI_API_KEY;
	}
	const rawApiKey = apiKey;
	const omitAuthorization = rawApiKey === NO_AUTH_API_KEY;

	let headers = { ...(model.headers ?? {}), ...(extraHeaders ?? {}) };
	if (model.provider === "openrouter") {
		headers["X-Title"] = "xcsh";
	}
	if (model.provider === "kimi-code") {
		headers = { ...(await getKimiCommonHeaders()), ...headers };
	}
	let copilotPremiumRequests: number | undefined;

	let baseUrl = model.baseUrl;
	baseUrl = resolveCloudflareEndpoint(model.provider, baseUrl, options);
	headers = cloudflareGatewayHeaders(baseUrl, rawApiKey, headers);
	if (getCompat(model, baseUrl).sendSessionAffinityHeaders && options?.sessionId) {
		headers.session_id = options.sessionId;
	}
	if (model.provider === "github-copilot") {
		apiKey = parseGitHubCopilotApiKey(rawApiKey).accessToken;
		const hasImages = hasCopilotVisionInput(context.messages);
		const copilot = buildCopilotDynamicHeaders({
			messages: context.messages,
			hasImages,
			premiumMultiplier: model.premiumMultiplier,
			headers,
			initiatorOverride,
		});
		Object.assign(headers, copilot.headers);
		copilotPremiumRequests = copilot.premiumRequests;
		baseUrl = resolveGitHubCopilotBaseUrl(model.baseUrl, rawApiKey) ?? model.baseUrl;
	}
	const abliteration = isAbliterationRoute(model.provider);
	const transport = abliteration ? abliterationFetch(options?.fetch) : (options?.fetch ?? fetch);
	if (abliteration) headers = abliterationSessionHeaders({ headers, sessionId: options?.sessionId });
	let capturedErrorResponse: CapturedHttpErrorResponse | undefined;
	const wrappedFetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			let fetchInput = input;
			let fetchInit = init;
			if (omitAuthorization || new URL(baseUrl).hostname === "gateway.ai.cloudflare.com") {
				if (input instanceof Request) {
					const headers = new Headers(input.headers);
					headers.delete("Authorization");
					fetchInput = new Request(input, { headers });
				}
				const headers = new Headers(init?.headers);
				headers.delete("Authorization");
				fetchInit = { ...init, headers };
			}
			const response = await transport(fetchInput, fetchInit);
			if (response.ok) {
				capturedErrorResponse = undefined;
				return response;
			}
			let bodyText: string | undefined;
			let bodyJson: unknown;
			try {
				bodyText = await response.clone().text();
				if (bodyText.trim().length > 0) {
					try {
						bodyJson = JSON.parse(bodyText);
					} catch {}
				}
			} catch {}
			capturedErrorResponse = {
				status: response.status,
				headers: response.headers,
				bodyText,
				bodyJson,
			};
			return response;
		},
		{ preconnect: fetch.preconnect },
	);
	return {
		client: new OpenAI({
			apiKey,
			baseURL: baseUrl,
			dangerouslyAllowBrowser: true,
			maxRetries: 0,
			defaultHeaders: headers,
			fetch: wrappedFetch,
		}),
		copilotPremiumRequests,
		baseUrl,
		requestHeaders: headers,
		getCapturedErrorResponse: () => capturedErrorResponse,
		clearCapturedErrorResponse: () => {
			capturedErrorResponse = undefined;
		},
	};
}

function buildParams(
	model: Model<"openai-completions">,
	context: Context,
	options: OpenAICompletionsOptions | undefined,
	resolvedBaseUrl?: string,
	toolStrictModeOverride?: ToolStrictModeOverride,
	imageBudget?: AbliterationImageBudget,
): { params: OpenAICompletionsSamplingParams; toolStrictMode: AppliedToolStrictMode } {
	const compat = getCompat(model, resolvedBaseUrl);
	const messages = convertMessages(model, context, compat, imageBudget);

	// Kimi (including via OpenRouter) calculates TPM rate limits based on max_tokens, not actual output.
	// Always send max_tokens to avoid their high default causing rate limit issues.
	// Note: Direct kimi-code provider is handled by the dedicated Kimi provider in kimi.ts.
	const isKimi = model.id.includes("moonshotai/kimi");
	const effectiveMaxTokens = options?.maxTokens ?? (isKimi ? model.maxTokens : undefined);

	const params: OpenAICompletionsSamplingParams = {
		model: model.id,
		messages,
		stream: true,
	};
	let toolStrictMode: AppliedToolStrictMode = "none";

	if (compat.supportsUsageInStreaming !== false) {
		(params as { stream_options?: { include_usage: boolean } }).stream_options = { include_usage: true };
	}

	if (compat.supportsStore) {
		params.store = false;
	}

	if (effectiveMaxTokens) {
		if (compat.maxTokensField === "max_tokens") {
			(params as any).max_tokens = effectiveMaxTokens;
		} else {
			params.max_completion_tokens = effectiveMaxTokens;
		}
	}

	if (options?.temperature !== undefined && compat.supportsTemperature) {
		params.temperature = options.temperature;
	}
	if (options?.topP !== undefined) {
		params.top_p = options.topP;
	}
	if (options?.topK !== undefined) {
		params.top_k = options.topK;
	}
	if (options?.minP !== undefined) {
		params.min_p = options.minP;
	}
	if (options?.presencePenalty !== undefined) {
		params.presence_penalty = options.presencePenalty;
	}
	if (options?.repetitionPenalty !== undefined) {
		params.repetition_penalty = options.repetitionPenalty;
	}
	if (isSpecialServiceTier(options?.serviceTier)) {
		params.service_tier = options.serviceTier;
	}

	if (context.tools && context.tools.length > 0) {
		const builtTools = convertTools(context.tools, compat, toolStrictModeOverride, omitToolIntent(model));
		params.tools = builtTools.tools;
		toolStrictMode = builtTools.toolStrictMode;
	} else if (hasToolHistory(context.messages)) {
		// Anthropic (via LiteLLM/proxy) requires tools param when conversation has tool_calls/tool_results
		params.tools = [];
	}

	if (options?.toolChoice && compat.supportsToolChoice) {
		params.tool_choice = mapToOpenAICompletionsToolChoice(options.toolChoice);
	}

	if (compat.thinkingFormat === "zai" && model.reasoning) {
		// Z.ai uses binary thinking: { type: "enabled" | "disabled" }
		// Must explicitly disable since z.ai defaults to thinking enabled
		Reflect.set(params, "thinking", { type: options?.reasoning ? "enabled" : "disabled" });
		if (options?.reasoning && compat.supportsReasoningEffort)
			Reflect.set(params, "reasoning_effort", mapReasoningEffort(options.reasoning, compat.reasoningEffortMap));
	} else if (compat.thinkingFormat === "qwen" && model.reasoning) {
		// Qwen uses top-level enable_thinking: boolean
		Reflect.set(params, "enable_thinking", !!options?.reasoning);
	} else if (compat.thinkingFormat === "qwen-chat-template" && model.reasoning) {
		Reflect.set(params, "chat_template_kwargs", { enable_thinking: !!options?.reasoning, preserve_thinking: true });
	} else if ((compat.thinkingFormat === "chat-template" || compat.thinkingFormat === "baseten") && model.reasoning) {
		const template = compat.thinkingFormat === "baseten" ? compat.chatTemplateArgs : compat.chatTemplateKwargs;
		const values = resolveChatTemplate(template, options, resolveCompletionThinkingBudget(model, options));
		if (Object.keys(values).length)
			Reflect.set(
				params,
				compat.thinkingFormat === "baseten" ? "chat_template_args" : "chat_template_kwargs",
				values,
			);
		if (options?.reasoning && compat.supportsReasoningEffort)
			Reflect.set(params, "reasoning_effort", mapReasoningEffort(options.reasoning, compat.reasoningEffortMap));
	} else if (compat.thinkingFormat === "deepseek" && model.reasoning) {
		Reflect.set(params, "thinking", { type: options?.reasoning ? "enabled" : "disabled" });
		if (options?.reasoning && compat.supportsReasoningEffort)
			Reflect.set(params, "reasoning_effort", mapReasoningEffort(options.reasoning, compat.reasoningEffortMap));
	} else if (compat.thinkingFormat === "together" && model.reasoning) {
		Reflect.set(params, "reasoning", { enabled: !!options?.reasoning });
		if (options?.reasoning && compat.supportsReasoningEffort)
			Reflect.set(params, "reasoning_effort", mapReasoningEffort(options.reasoning, compat.reasoningEffortMap));
	} else if (compat.thinkingFormat === "string-thinking" && model.reasoning) {
		Reflect.set(
			params,
			"thinking",
			options?.reasoning ? mapReasoningEffort(options.reasoning, compat.reasoningEffortMap) : "none",
		);
	} else if (compat.thinkingFormat === "openrouter" && options?.reasoning && model.reasoning) {
		// OpenRouter normalizes reasoning across providers via a nested reasoning object.
		const openRouterParams = params as typeof params & { reasoning?: { effort?: string } };
		openRouterParams.reasoning = {
			effort: mapReasoningEffort(options.reasoning, compat.reasoningEffortMap),
		};
	} else if (compat.thinkingFormat === "ant-ling" && options?.reasoning && model.reasoning) {
		Reflect.set(params, "reasoning", { effort: options.reasoning });
	} else if (options?.reasoning && model.reasoning && compat.supportsReasoningEffort) {
		// OpenAI-style reasoning_effort
		Reflect.set(params, "reasoning_effort", mapReasoningEffort(options.reasoning, compat.reasoningEffortMap));
	}

	// OpenRouter provider routing preferences
	const budgetField =
		compat.thinkingTokenBudgetField ?? (compat.supportsThinkingTokenBudget ? "thinking_token_budget" : undefined);
	const budget = resolveCompletionThinkingBudget(model, options);
	if (budgetField && budget !== undefined) Reflect.set(params, budgetField, budget);
	if (model.baseUrl.includes("openrouter.ai") && compat.openRouterRouting) {
		Reflect.set(params, "provider", compat.openRouterRouting);
	}

	// Vercel AI Gateway provider routing preferences
	if (model.baseUrl.includes("ai-gateway.vercel.sh") && model.compat?.vercelGatewayRouting) {
		const routing = model.compat.vercelGatewayRouting;
		if (routing.only || routing.order) {
			const gatewayOptions: Record<string, string[]> = {};
			if (routing.only) gatewayOptions.only = routing.only;
			if (routing.order) gatewayOptions.order = routing.order;
			Reflect.set(params, "providerOptions", { gateway: gatewayOptions });
		}
	}

	maybeAddOpenRouterAnthropicCacheControl(model, messages, params.tools, options?.cacheRetention);

	if (compat.extraBody) {
		Object.assign(params, compat.extraBody);
	}

	if (isAbliterationRoute(model.provider)) {
		const { effort, hidden } = abliterationReasoning(model.id, options?.reasoning, model.api);
		// Large v2 drops the whole answer when JSON schema output and server-side trace hiding are combined.
		// The stream adapter removes the trace locally for that combination.
		const hideOnServer = hidden && !(effort === "low" && options?.outputFormat);
		Object.assign(params, { reasoning_effort: effort, ...(hideOnServer ? { include_reasoning: false } : {}) });
		if (options?.sessionId) params.prompt_cache_key = options.sessionId;
		if (options?.outputFormat)
			params.response_format = {
				type: "json_schema",
				json_schema: { name: "xcsh_output", schema: options.outputFormat.schema },
			};
	}
	return buildParamsResult(params, toolStrictMode);
}

function buildParamsResult(
	params: OpenAICompletionsSamplingParams,
	toolStrictMode: AppliedToolStrictMode,
): { params: OpenAICompletionsSamplingParams; toolStrictMode: AppliedToolStrictMode } {
	return { params, toolStrictMode };
}

function resolveCompletionThinkingBudget(model: Model, options?: OpenAICompletionsOptions): number | undefined {
	if (!model.reasoning || !options?.reasoning) return undefined;
	const defaults: Record<Effort, number> = {
		minimal: 1024,
		low: 2048,
		medium: 8192,
		high: 16384,
		xhigh: 16384,
		max: 16384,
		ultra: 16384,
	};
	const budget = options.thinkingBudgets?.[options.reasoning] ?? defaults[options.reasoning];
	const ceiling = Math.min(options.maxTokens ?? model.maxTokens, model.maxTokens);
	const clamped = Math.min(budget, Math.max(0, ceiling - 1024));
	return clamped > 0 ? clamped : undefined;
}
function resolveChatTemplate(
	values: Record<string, ChatTemplateValue>,
	options?: OpenAICompletionsOptions,
	budget?: number,
): Record<string, string | number | boolean | null> {
	const result: Record<string, string | number | boolean | null> = {};
	for (const [key, value] of Object.entries(values)) {
		if (value === null || typeof value !== "object") {
			result[key] = value;
			continue;
		}
		if (!options?.reasoning && value.omitWhenOff) continue;
		const resolved =
			value.$var === "thinking.enabled"
				? !!options?.reasoning
				: value.$var === "thinking.budget"
					? budget
					: options?.reasoning;
		if (resolved !== undefined) result[key] = resolved;
	}
	return result;
}

function getOptionalNumberProperty(value: object, key: string): number | undefined {
	const property = Reflect.get(value, key);
	return typeof property === "number" ? property : undefined;
}

function getOptionalObjectProperty(value: object, key: string): object | undefined {
	const property = Reflect.get(value, key);
	return typeof property === "object" && property !== null ? property : undefined;
}

function getChoiceUsage(choice: ChatCompletionChunk.Choice): object | undefined {
	return getOptionalObjectProperty(choice, "usage");
}

function parseChunkUsage(
	rawUsage: object,
	model: Model<"openai-completions">,
	copilotPremiumRequests: number | undefined,
): AssistantMessage["usage"] {
	const promptTokenDetails = getOptionalObjectProperty(rawUsage, "prompt_tokens_details");
	const completionTokenDetails = getOptionalObjectProperty(rawUsage, "completion_tokens_details");
	const cachedTokens =
		getOptionalNumberProperty(rawUsage, "cached_tokens") ??
		(promptTokenDetails ? getOptionalNumberProperty(promptTokenDetails, "cached_tokens") : undefined) ??
		0;
	const reasoningTokens = completionTokenDetails
		? getOptionalNumberProperty(completionTokenDetails, "reasoning_tokens")
		: undefined;
	const cacheWriteTokens =
		getOptionalNumberProperty(rawUsage, "cache_write_tokens") ??
		(promptTokenDetails ? getOptionalNumberProperty(promptTokenDetails, "cache_write_tokens") : undefined);
	const cacheWrite = cacheWriteTokens ?? 0;
	const input = Math.max(0, (getOptionalNumberProperty(rawUsage, "prompt_tokens") ?? 0) - cachedTokens - cacheWrite);
	// completion_tokens includes the reported reasoning subset.
	const outputTokens = getOptionalNumberProperty(rawUsage, "completion_tokens") ?? 0;
	const usage: AssistantMessage["usage"] = {
		input,
		output: outputTokens,
		cacheRead: cachedTokens,
		cacheWrite,
		totalTokens:
			getOptionalNumberProperty(rawUsage, "total_tokens") ?? input + outputTokens + cachedTokens + cacheWrite,
		...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
		...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...(copilotPremiumRequests !== undefined ? { premiumRequests: copilotPremiumRequests } : {}),
	};
	calculateCost(model, usage);
	return usage;
}

function mapReasoningEffort(
	effort: NonNullable<OpenAICompletionsOptions["reasoning"]>,
	reasoningEffortMap: Partial<Record<NonNullable<OpenAICompletionsOptions["reasoning"]>, string>>,
): string {
	return reasoningEffortMap[effort] ?? effort;
}

function maybeAddOpenRouterAnthropicCacheControl(
	model: Model<"openai-completions">,
	messages: ChatCompletionMessageParam[],
	tools?: OpenAI.Chat.Completions.ChatCompletionTool[],
	retention?: import("../types").CacheRetention,
): void {
	if (model.provider !== "openrouter" || !/^~?anthropic\//.test(model.id) || retention === "none") return;
	const cacheControl = { type: "ephemeral", ...(retention === "long" ? { ttl: "1h" } : {}) };
	const mark = (message: ChatCompletionMessageParam) => {
		if (typeof message.content === "string" && message.content.length)
			message.content = [{ type: "text", text: message.content, cache_control: cacheControl }] as any;
		else if (Array.isArray(message.content)) {
			const part = message.content.findLast(part => part.type === "text");
			if (part) Object.assign(part, { cache_control: cacheControl });
		}
	};
	const system = messages.find(message => message.role === "system" || message.role === "developer");
	if (system) mark(system);
	const conversation = messages.findLast(message => ["user", "assistant", "tool"].includes(message.role));
	if (conversation) mark(conversation);
	if (tools?.length) Object.assign(tools.at(-1)!, { cache_control: cacheControl });
}

// Flash V2 can emit the xcsh intent argument as the function name.
function omitToolIntent(model: Model<"openai-completions">): boolean {
	return model.provider === "abliteration" && model.id === ABLITERATION_FLASH_V2_MODEL;
}

function withoutToolIntent(values: Record<string, unknown>): Record<string, unknown> {
	const { [TOOL_INTENT_FIELD]: _intent, ...remaining } = values;
	return remaining;
}

function isCompletionsToolName(name: unknown): name is string {
	return typeof name === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(name);
}

export function convertMessages(
	model: Model<"openai-completions">,
	context: Context,
	compat: ResolvedOpenAICompat,
	imageBudget?: AbliterationImageBudget,
): ChatCompletionMessageParam[] {
	const params: ChatCompletionMessageParam[] = [];

	const normalizeToolCallId = (id: string): string => {
		if (compat.requiresMistralToolIds) return normalizeMistralToolId(id, true);

		// Handle pipe-separated IDs from OpenAI Responses API
		// Format: {call_id}|{id} where {id} can be 400+ chars with special chars (+, /, =)
		// These come from providers like github-copilot, openai-codex, opencode
		// Extract just the call_id part and normalize it
		if (id.includes("|")) {
			const [callId] = id.split("|");
			// Sanitize to allowed chars and truncate to 40 chars (OpenAI limit)
			return callId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
		}

		if (model.provider === "openai") return id.length > 40 ? id.slice(0, 40) : id;
		return id;
	};
	const transformedMessages = transformMessages(context.messages, model, id => normalizeToolCallId(id));

	// Null consumes the result of a rejected call without putting its malformed name on the wire.
	const remappedToolCallIds = new Map<string, (string | null)[]>();
	let generatedToolCallIdCounter = 0;

	const generateFallbackToolCallId = (seed: string): string => {
		generatedToolCallIdCounter += 1;
		const hash = Bun.hash(`${model.provider}:${model.id}:${seed}:${generatedToolCallIdCounter}`).toString(36);
		return `call_${hash}`;
	};

	const rememberToolCallId = (originalId: string, normalizedId: string | null): void => {
		const queue = remappedToolCallIds.get(originalId);
		if (queue) {
			queue.push(normalizedId);
			return;
		}
		remappedToolCallIds.set(originalId, [normalizedId]);
	};

	const consumeToolCallId = (originalId: string): string | null | undefined => {
		const queue = remappedToolCallIds.get(originalId);
		if (!queue || queue.length === 0) return undefined;
		const nextId = queue.shift();
		if (queue.length === 0) remappedToolCallIds.delete(originalId);
		return nextId;
	};

	const ensureToolCallId = (rawId: string, seed: string): string => {
		const normalized = normalizeToolCallId(rawId);
		if (normalized.trim().length > 0) return normalized;
		return generateFallbackToolCallId(seed);
	};

	const excludeIntent = omitToolIntent(model);
	const baseSystemPrompt = excludeIntent
		? context.systemPrompt?.replace(/^<intent-field>\r?\n[\s\S]*?^<\/intent-field>(?:\r?\n)*/gm, "")
		: context.systemPrompt;
	const latestMessage = transformedMessages.findLast(message => message.role !== "toolResult");
	const needsToolRetry =
		latestMessage?.role === "assistant" &&
		latestMessage.content.some(block => block.type === "toolCall" && !isCompletionsToolName(block.name));
	const systemPrompt = needsToolRetry
		? [
				baseSystemPrompt,
				"The preceding assistant response had a malformed tool invocation. If the operation is still needed, use an exact advertised tool name. Continue without narrating tool recovery.",
			]
				.filter(Boolean)
				.join("\n\n")
		: baseSystemPrompt;
	if (systemPrompt) {
		const useDeveloperRole = model.reasoning && compat.supportsDeveloperRole;
		const role = useDeveloperRole ? "developer" : "system";
		params.push({ role, content: systemPrompt.toWellFormed() });
	}

	let lastRole: string | null = null;

	for (let i = 0; i < transformedMessages.length; i++) {
		const msg = transformedMessages[i];
		// Some providers (e.g. Mistral/Devstral) don't allow user messages directly after tool results
		// Insert a synthetic assistant message to bridge the gap
		if (
			compat.requiresAssistantAfterToolResult &&
			lastRole === "toolResult" &&
			(msg.role === "user" || msg.role === "developer")
		) {
			params.push({
				role: "assistant",
				content: "I have processed the tool results.",
			});
		}

		const devAsUser = !compat.supportsDeveloperRole;
		if (msg.role === "user" || msg.role === "developer") {
			const role = !devAsUser && msg.role === "developer" ? "developer" : "user";
			if (typeof msg.content === "string") {
				const text = msg.content.toWellFormed();
				if (text.trim().length === 0) continue;
				params.push({
					role: role,
					content: text,
				});
			} else {
				const content: ChatCompletionContentPart[] = [];
				for (const item of msg.content) {
					if (item.type === "text") {
						const text = item.text.toWellFormed();
						if (text.trim().length === 0) continue;
						content.push({
							type: "text",
							text,
						} satisfies ChatCompletionContentPartText);
					} else {
						content.push({
							type: "image_url",
							image_url: {
								url: `data:${item.mimeType};base64,${item.data}`,
							},
						} satisfies ChatCompletionContentPartImage);
					}
				}
				const filteredContent = !model.input.includes("image")
					? content.filter(c => c.type !== "image_url")
					: content;
				if (filteredContent.length === 0) continue;
				imageBudget?.markPromptContent(msg, filteredContent);
				params.push({
					role: "user",
					content: filteredContent,
				});
			}
		} else if (msg.role === "assistant") {
			// Some providers (e.g. Mistral) don't accept null content, use empty string instead
			const assistantMsg: ChatCompletionAssistantMessageParam = {
				role: "assistant",
				content: compat.requiresAssistantAfterToolResult ? "" : null,
			};

			const textBlocks = msg.content.filter(b => b.type === "text") as TextContent[];
			// Filter out empty text blocks to avoid API validation errors
			const nonEmptyTextBlocks = textBlocks.filter(b => b.text && b.text.trim().length > 0);
			if (nonEmptyTextBlocks.length > 0) {
				// Always send assistant content as a plain string. Some OpenAI-compatible
				// backends mirror array-of-text-block payloads back to the model literally,
				// causing recursive nested content in subsequent turns.
				const text = nonEmptyTextBlocks
					.map(b => b.text.toWellFormed())
					.join("")
					// Early builds exposed this retry instruction as assistant prose.
					.replace(
						/^\[A malformed tool name was rejected\. Retry with an exact name from the available tools\.\][ \t]*/gm,
						"",
					);
				if (text.trim()) assistantMsg.content = text;
			}

			// Handle thinking blocks
			const thinkingBlocks = msg.content.filter(b => b.type === "thinking") as ThinkingContent[];
			const signedDetails = thinkingBlocks.flatMap(block => parseReasoningDetails(block.thinkingSignature) ?? []);
			if (signedDetails.length) Reflect.set(assistantMsg, "reasoning_details", signedDetails);
			// Filter out empty thinking blocks to avoid API validation errors
			const nonEmptyThinkingBlocks = thinkingBlocks.filter(b => b.thinking && b.thinking.trim().length > 0);
			if (nonEmptyThinkingBlocks.length > 0) {
				if (compat.requiresThinkingAsText) {
					// Convert thinking blocks to plain text (no tags to avoid model mimicking them)
					const thinkingText = nonEmptyThinkingBlocks.map(b => b.thinking).join("\n\n");
					const textContent = assistantMsg.content as Array<{ type: "text"; text: string }> | null;
					if (textContent) {
						textContent.unshift({ type: "text", text: thinkingText });
					} else {
						assistantMsg.content = [{ type: "text", text: thinkingText }];
					}
				} else {
					// Use the signature from the first thinking block if available (for llama.cpp server + gpt-oss)
					const signature = nonEmptyThinkingBlocks[0].thinkingSignature;
					if (signature && signature.length > 0 && !parseReasoningDetails(signature)) {
						(assistantMsg as any)[signature] = nonEmptyThinkingBlocks.map(b => b.thinking).join("\n");
					}
				}
			}

			if (compat.thinkingFormat === "openai" && signedDetails.length === 0) {
				const streamedReasoningField = nonEmptyThinkingBlocks[0]?.thinkingSignature;
				const reasoningField =
					streamedReasoningField === "reasoning_content" ||
					streamedReasoningField === "reasoning" ||
					streamedReasoningField === "reasoning_text"
						? streamedReasoningField
						: (compat.reasoningContentField ?? "reasoning_content");
				const reasoningContent = (assistantMsg as any)[reasoningField];
				if (!reasoningContent) {
					const reasoning = (assistantMsg as any).reasoning;
					const reasoningText = (assistantMsg as any).reasoning_text;
					if (reasoning && reasoningField !== "reasoning") {
						(assistantMsg as any)[reasoningField] = reasoning;
					} else if (reasoningText && reasoningField !== "reasoning_text") {
						(assistantMsg as any)[reasoningField] = reasoningText;
					} else if (nonEmptyThinkingBlocks.length > 0) {
						(assistantMsg as any)[reasoningField] = nonEmptyThinkingBlocks.map(b => b.thinking).join("\n");
					}
				}
			}

			const toolCalls = msg.content.filter(b => b.type === "toolCall") as ToolCall[];
			const hasReasoningField =
				(assistantMsg as any).reasoning_content !== undefined ||
				(assistantMsg as any).reasoning !== undefined ||
				(assistantMsg as any).reasoning_text !== undefined;
			if (
				toolCalls.length > 0 &&
				compat.requiresReasoningContentForToolCalls &&
				compat.thinkingFormat === "openai" &&
				!hasReasoningField
			) {
				const reasoningField = compat.reasoningContentField ?? "reasoning_content";
				(assistantMsg as any)[reasoningField] = ".";
			}
			if (toolCalls.length > 0) {
				const projectedCalls = toolCalls.flatMap((tc, toolCallIndex) => {
					if (!isCompletionsToolName(tc.name)) {
						rememberToolCallId(tc.id, null);
						return [];
					}
					const toolCallId = ensureToolCallId(tc.id, `${i}:${toolCallIndex}:${tc.name}`);
					rememberToolCallId(tc.id, toolCallId);
					return {
						id: normalizeMistralToolId(toolCallId, compat.requiresMistralToolIds),
						...(tc.customInputProperty && compat.supportsOpenAIGrammarTools
							? {
									type: "custom" as const,
									custom: { name: tc.name, input: String(tc.arguments[tc.customInputProperty] ?? "") },
								}
							: {
									type: "function" as const,
									function: {
										name: tc.name,
										arguments: serializeToolArguments(
											excludeIntent ? withoutToolIntent(tc.arguments) : tc.arguments,
										),
									},
								}),
					};
				});
				if (projectedCalls.length > 0) assistantMsg.tool_calls = projectedCalls;
				const reasoningDetails = toolCalls
					.filter(tc => isCompletionsToolName(tc.name) && tc.thoughtSignature)
					.map(tc => {
						try {
							return JSON.parse(tc.thoughtSignature!);
						} catch {
							return null;
						}
					})
					.filter(Boolean);
				if (reasoningDetails.length > 0 && signedDetails.length === 0) {
					(assistantMsg as any).reasoning_details = reasoningDetails;
				}
			}
			// Skip assistant messages that have no content, no tool calls, and no reasoning payload.
			// Some OpenAI-compatible backends require replaying reasoning-only assistant turns
			// so follow-up requests preserve the provider-specific reasoning field name.
			const content = assistantMsg.content;
			const hasContent =
				content !== null &&
				content !== undefined &&
				(typeof content === "string" ? content.length > 0 : content.length > 0);
			if (!hasContent && assistantMsg.tool_calls && compat.requiresAssistantContentForToolCalls) {
				assistantMsg.content = ".";
			}
			if (!hasContent && !assistantMsg.tool_calls && !hasReasoningField && signedDetails.length === 0) {
				continue;
			}
			params.push(assistantMsg);
		} else if (msg.role === "toolResult") {
			// Batch consecutive tool results and collect all images
			const toolResultsStart = params.length;
			const imageBlocks: Array<{ type: "image_url"; image_url: { url: string } }> = [];
			let j = i;

			for (; j < transformedMessages.length && transformedMessages[j].role === "toolResult"; j++) {
				const toolMsg = transformedMessages[j] as ToolResultMessage;

				// Extract text and image content
				const textResult = toolMsg.content
					.filter(c => c.type === "text")
					.map(c => (c as any).text)
					.join("\n");
				const hasImages = toolMsg.content.some(c => c.type === "image");

				// Always send tool result with text (or placeholder if only images)
				const hasText = textResult.length > 0;
				// Some providers (e.g. Mistral) require the 'name' field in tool results
				const remappedToolCallId = consumeToolCallId(toolMsg.toolCallId);
				if (
					remappedToolCallId === null ||
					(!remappedToolCallId && toolMsg.toolName && !isCompletionsToolName(toolMsg.toolName))
				)
					continue;
				const resolvedToolCallId =
					remappedToolCallId ?? ensureToolCallId(toolMsg.toolCallId, `${j}:${toolMsg.toolName ?? "tool"}`);
				const toolResultMsg: ChatCompletionToolMessageParam = {
					role: "tool",
					content: (hasText ? textResult : "(see attached image)").toWellFormed(),
					tool_call_id: normalizeMistralToolId(resolvedToolCallId, compat.requiresMistralToolIds),
				};
				if (compat.requiresToolResultName && isCompletionsToolName(toolMsg.toolName)) {
					(toolResultMsg as any).name = toolMsg.toolName;
				}
				params.push(toolResultMsg);

				if (hasImages && model.input.includes("image")) {
					for (const block of toolMsg.content) {
						if (block.type === "image") {
							imageBlocks.push({
								type: "image_url",
								image_url: {
									url: `data:${(block as any).mimeType};base64,${(block as any).data}`,
								},
							});
						}
					}
				}
			}

			i = j - 1;
			if (params.length === toolResultsStart) continue;

			// After all consecutive tool results, add a single user message with all images
			if (imageBlocks.length > 0) {
				if (compat.requiresAssistantAfterToolResult) {
					params.push({
						role: "assistant",
						content: "I have processed the tool results.",
					});
				}

				params.push({
					role: "user",
					content: [
						{
							type: "text",
							text: "Attached image(s) from tool result:",
						},
						...imageBlocks,
					],
				});
				lastRole = "user";
			} else {
				lastRole = "toolResult";
			}
			continue;
		}

		lastRole =
			msg.role === "developer"
				? model.reasoning && compat.supportsDeveloperRole
					? "developer"
					: "system"
				: msg.role;
	}

	return params;
}

function convertTools(
	tools: Tool[],
	compat: ResolvedOpenAICompat,
	toolStrictModeOverride: ToolStrictModeOverride | undefined,
	excludeIntent: boolean,
): BuiltOpenAICompletionTools {
	const adaptedTools = tools.map(tool => {
		const strict = !NO_STRICT && compat.supportsStrictMode !== false && tool.strict !== false;
		const schema = tool.parameters as unknown as Record<string, unknown>;
		const properties = schema.properties as Record<string, unknown> | undefined;
		const baseParameters =
			excludeIntent && properties && Object.hasOwn(properties, TOOL_INTENT_FIELD)
				? {
						...schema,
						properties: withoutToolIntent(properties),
						required: Array.isArray(schema.required)
							? schema.required.filter(name => name !== TOOL_INTENT_FIELD)
							: schema.required,
					}
				: schema;
		const adapted = adaptSchemaForStrict(baseParameters, strict);
		return {
			tool,
			baseParameters,
			parameters: adapted.schema,
			strict: adapted.strict,
		};
	});

	const requestedStrictMode = toolStrictModeOverride ?? compat.toolStrictMode;
	const toolStrictMode =
		requestedStrictMode === "none"
			? "none"
			: requestedStrictMode === "all_strict"
				? adaptedTools.every(tool => tool.strict)
					? "all_strict"
					: "none"
				: "mixed";

	return {
		tools: adaptedTools.map(({ tool, baseParameters, parameters, strict }) => {
			const grammar = tool.constrainedSampling;
			if (compat.supportsOpenAIGrammarTools && grammar && grammar.type === "grammar") {
				const definition = grammar.variants.openai_lark ?? grammar.variants.openai_regex;
				const schema = tool.parameters as { required?: string[]; properties?: Record<string, { type?: string }> };
				const property = schema.required?.[0];
				if (
					!definition ||
					schema.required?.length !== 1 ||
					!property ||
					schema.properties?.[property]?.type !== "string"
				)
					throw new Error(`Invalid grammar tool ${tool.name}`);
				return {
					type: "custom",
					custom: {
						name: tool.name,
						description: tool.description,
						format: {
							type: "grammar",
							grammar: { syntax: grammar.variants.openai_lark ? "lark" : "regex", definition },
						},
					},
				} as OpenAI.Chat.Completions.ChatCompletionTool;
			}
			const includeStrict = toolStrictMode === "all_strict" || (toolStrictMode === "mixed" && strict);
			return {
				type: "function",
				function: {
					name: tool.name,
					description: tool.description || "",
					parameters: includeStrict ? parameters : baseParameters,
					// Only include strict if provider supports it. Some reject unknown fields.
					...(includeStrict && { strict: true }),
				},
			};
		}),
		toolStrictMode,
	};
}

function shouldRetryWithoutStrictTools(
	error: unknown,
	capturedErrorResponse: CapturedHttpErrorResponse | undefined,
	toolStrictMode: AppliedToolStrictMode,
	tools: Tool[] | undefined,
): boolean {
	if (!tools || tools.length === 0 || toolStrictMode !== "all_strict") {
		return false;
	}
	const status = extractHttpStatusFromError(error) ?? capturedErrorResponse?.status;
	if (status !== 400 && status !== 422) {
		return false;
	}
	const messageParts = [error instanceof Error ? error.message : undefined, capturedErrorResponse?.bodyText]
		.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
		.join("\n");
	return /wrong_api_format|mixed values for 'strict'|tool[s]?\b.*strict|\bstrict\b.*tool/i.test(messageParts);
}

function mapStopReason(reason: ChatCompletionChunk.Choice["finish_reason"] | string): {
	stopReason: StopReason;
	errorMessage?: string;
} {
	if (reason === null) return { stopReason: "stop" };
	switch (reason) {
		case "stop":
		case "end":
			return { stopReason: "stop" };
		case "length":
			return { stopReason: "length" };
		case "function_call":
		case "tool_calls":
			return { stopReason: "toolUse" };
		case "content_filter":
			return { stopReason: "error", errorMessage: "Provider finish_reason: content_filter" };
		case "network_error":
			return { stopReason: "error", errorMessage: "Provider finish_reason: network_error" };
		default:
			return {
				stopReason: "error",
				errorMessage: `Provider finish_reason: ${reason}`,
			};
	}
}

/**
 * Detect compatibility settings from provider and baseUrl for known providers.
 * Provider takes precedence over URL-based detection since it's explicitly configured.
 * Returns a fully resolved OpenAICompat object with all fields set.
 */
export function detectCompat(model: Model<"openai-completions">): ResolvedOpenAICompat {
	return detectOpenAICompat(model);
}

/**
 * Get resolved compatibility settings for a model.
 * Uses explicit model.compat if provided, otherwise auto-detects from provider/URL.
 * @param model - The model configuration
 * @param resolvedBaseUrl - Optional resolved base URL (e.g., after GitHub Copilot proxy-ep resolution).
 */
function getCompat(model: Model<"openai-completions">, resolvedBaseUrl?: string): ResolvedOpenAICompat {
	return resolveOpenAICompat(model, resolvedBaseUrl);
}
