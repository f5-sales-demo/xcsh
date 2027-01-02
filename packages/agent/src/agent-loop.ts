/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */
import {
	type AssistantMessage,
	type Context,
	EventStream,
	streamSimple,
	TOOL_INTENT_FIELD,
	type ToolResultMessage,
	validateToolArguments,
} from "@f5-sales-demo/pi-ai";
import { isContextOverflow } from "@f5-sales-demo/pi-ai/utils/overflow";
import { classifyRecoveryFailure, RecoveryState, raceRecoveryAbort } from "@f5-sales-demo/pi-ai/utils/recovery";
import { logger } from "@f5-sales-demo/pi-utils";
import { LiveSteeringChannel } from "./live-steering";
import emptyToolSuccess from "./prompts/empty-tool-success.md" with { type: "text" };
import { AgentAbortError, AgentToolError } from "./tool-error";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolResult,
	ContextCapacityPolicy,
	PreparedAnalysis,
	StreamFn,
} from "./types";
import { getToolExecutionKind } from "./types";

class ContextCapacityError extends Error {
	constructor(model: AgentLoopConfig["model"]) {
		super(
			`Context window exceeded for ${model.provider}/${model.id}. Shorten the input, use /compact or select a family with more context in /model.`,
		);
	}
}

function isServerToolEvent(event: AgentEvent): boolean {
	return (
		event.type === "message_update" &&
		(event.assistantMessageEvent.type === "server_tool_start" ||
			event.assistantMessageEvent.type === "server_tool_end")
	);
}

function isToolActivityEvent(event: { type: string }): boolean {
	return event.type.startsWith("toolcall_") || event.type === "server_tool_start" || event.type === "server_tool_end";
}

function isStructuredInputReply(message: import("@f5-sales-demo/pi-ai").Message): boolean {
	if (message.role !== "user") return false;
	const text =
		typeof message.content === "string"
			? message.content
			: message.content
					.filter(part => part.type === "text")
					.map(part => part.text)
					.join("\n");
	try {
		const envelope = /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/.exec(
			text,
		);
		if (envelope) {
			const replies: unknown = JSON.parse(envelope[1]!);
			return (
				Array.isArray(replies) &&
				replies.length > 0 &&
				replies.every(
					reply =>
						reply &&
						typeof reply === "object" &&
						!Array.isArray(reply) &&
						typeof reply.questionItemId === "string" &&
						typeof reply.question === "string" &&
						typeof reply.answer === "string",
				)
			);
		}
		const reply = JSON.parse(text);
		return (
			reply?.type === "user_input_reply" &&
			typeof reply.itemId === "string" &&
			typeof reply.questionId === "string" &&
			typeof reply.answer === "string"
		);
	} catch {
		return false;
	}
}

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();

	(async () => {
		const newMessages: AgentMessage[] = [...prompts];
		const currentContext: AgentContext = {
			...context,
			messages: [...context.messages, ...prompts],
		};

		stream.push({ type: "agent_start" });
		stream.push({ type: "turn_start" });
		for (const prompt of prompts) {
			stream.push({ type: "message_start", message: prompt });
			stream.push({ type: "message_end", message: prompt });
		}

		await runLoop(currentContext, newMessages, config, signal, stream, streamFn);
	})();

	return stream;
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const stream = createAgentStream();

	(async () => {
		const newMessages: AgentMessage[] = [];
		const currentContext: AgentContext = { ...context };

		stream.push({ type: "agent_start" });
		stream.push({ type: "turn_start" });

		await runLoop(currentContext, newMessages, config, signal, stream, streamFn);
	})();

	return stream;
}

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
	return new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

function normalizeMessagesForProvider(
	messages: Context["messages"],
	model: AgentLoopConfig["model"],
): Context["messages"] {
	if (model.provider !== "cerebras") {
		return messages;
	}

	let changed = false;
	const normalized = messages.map(message => {
		if (message.role !== "assistant" || !Array.isArray(message.content)) {
			return message;
		}

		const filtered = message.content.filter(block => block.type !== "thinking");
		if (filtered.length === message.content.length) {
			return message;
		}

		changed = true;
		return { ...message, content: filtered };
	});

	return changed ? normalized : messages;
}

function exactToolName(choice: AgentLoopConfig["toolChoice"]): string | undefined {
	if (!choice || typeof choice === "string") return undefined;
	if (choice.type === "tool") return choice.name;
	return "function" in choice ? choice.function.name : choice.name;
}

function exactToolCall(message: AssistantMessage, name: string) {
	const calls = message.content.filter(block => block.type === "toolCall");
	return calls.length === 1 && calls[0]?.name === name ? calls[0] : undefined;
}

function forcedToolRetryContext(context: Context, toolName: string): Context {
	return {
		...context,
		messages: [
			...context.messages,
			{
				role: "developer",
				content: `The previous response ended before the required tool call. Call ${toolName} now without explanatory text.`,
				attribution: "agent",
				timestamp: Date.now(),
			},
		],
	};
}

interface BufferedAssistantResponse {
	toolActivity: boolean;
	message: AssistantMessage;
	events: Array<Extract<AgentEvent, { type: "message_start" | "message_update" | "message_end" }>>;
}

function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function sanitizedForcedToolMessage(
	model: AgentLoopConfig["model"],
	stopReason: "aborted" | "error",
): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason,
		...(stopReason === "error"
			? { errorMessage: "Required tool invocation failed." }
			: { errorMessage: "Request was aborted" }),
		timestamp: Date.now(),
	};
}

function presentPreparedMessage(
	context: AgentContext,
	model: AgentLoopConfig["model"],
	content: AssistantMessage["content"][number] | AssistantMessage["content"],
	stream: EventStream<AgentEvent, AgentMessage[]>,
	preparedAnswerFor?: string,
): AssistantMessage {
	const parts = Array.isArray(content) ? content : [content];
	const message: AssistantMessage = {
		role: "assistant",
		content: parts,
		...(preparedAnswerFor ? { preparedAnswerFor } : {}),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: parts.some(part => part.type === "toolCall") ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
	context.messages.push(message);
	stream.push({ type: "message_start", message });
	stream.push({ type: "message_end", message });
	return message;
}

function isEmptyAssistantContent(message: AssistantMessage): boolean {
	return !message.content.some(part => (part.type === "text" ? part.text.trim() : part.type !== "thinking"));
}

function markEmptyAssistantCompletion(message: AssistantMessage): void {
	if ((message.stopReason === "stop" || message.stopReason === "toolUse") && isEmptyAssistantContent(message)) {
		message.stopReason = "error";
		message.errorMessage = "The provider completed without an answer.";
		message.recoveryFailure = { kind: "terminal", stage: "stream", reason: message.errorMessage };
	}
}

async function bufferAssistantResponse(
	response: Awaited<ReturnType<StreamFn>>,
	model: AgentLoopConfig["model"],
	signal: AbortSignal | undefined,
	onConfirmed?: (
		message: AssistantMessage,
		call: Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
	) => Promise<void>,
	requiredName?: string,
): Promise<BufferedAssistantResponse> {
	const events: BufferedAssistantResponse["events"] = [];
	let toolActivity = false;
	let partialMessage: AssistantMessage | null = null;
	let addedPartial = false;
	const completed = new Set<number>();

	for await (const event of response) {
		toolActivity ||= isToolActivityEvent(event);
		if (signal?.aborted) {
			const message = sanitizedForcedToolMessage(model, "aborted");
			return {
				message,
				toolActivity,
				events: [
					{ type: "message_start", message: { ...message } },
					{ type: "message_end", message },
				],
			};
		}

		switch (event.type) {
			case "start":
				partialMessage = event.partial;
				addedPartial = true;
				events.push({ type: "message_start", message: { ...partialMessage } as AssistantMessage });
				break;
			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
			case "server_tool_start":
			case "server_tool_end":
				if (partialMessage) {
					partialMessage = event.partial;
					if (event.type === "toolcall_end" || event.type === "thinking_end" || event.type === "text_end")
						completed.add(event.contentIndex);
					events.push({
						type: "message_update",
						assistantMessageEvent: event,
						message: { ...partialMessage } as AssistantMessage,
					});
					if (
						event.type === "toolcall_end" &&
						onConfirmed &&
						event.toolCall.name === requiredName &&
						event.partial.content.filter(c => c.type === "toolCall").length === 1
					) {
						await onConfirmed(
							{ ...event.partial, content: event.partial.content.filter((_c, i) => completed.has(i)) },
							event.toolCall,
						);
						onConfirmed = undefined;
					}
				}
				break;
			case "done":
			case "error": {
				const message = await response.result();
				if (!addedPartial) events.push({ type: "message_start", message: { ...message } });
				events.push({ type: "message_end", message });
				return { message, events, toolActivity };
			}
		}
	}

	const message = await response.result();
	if (!addedPartial) events.push({ type: "message_start", message: { ...message } });
	if (!events.some(event => event.type === "message_end")) events.push({ type: "message_end", message });
	return { message, events, toolActivity };
}

export const INTENT_FIELD = TOOL_INTENT_FIELD;

function injectIntentIntoSchema(schema: unknown): unknown {
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
	const schemaRecord = schema as Record<string, unknown>;
	const propertiesValue = schemaRecord.properties;
	const properties =
		propertiesValue && typeof propertiesValue === "object" && !Array.isArray(propertiesValue)
			? (propertiesValue as Record<string, unknown>)
			: {};
	const requiredValue = schemaRecord.required;
	const required = Array.isArray(requiredValue)
		? requiredValue.filter((item): item is string => typeof item === "string")
		: [];
	if (INTENT_FIELD in properties) {
		const { [INTENT_FIELD]: intentProp, ...rest } = properties;
		const needsReorder = Object.keys(properties)[0] !== INTENT_FIELD;
		const needsRequired = !required.includes(INTENT_FIELD);
		if (!needsReorder && !needsRequired) return schema;
		return {
			...schemaRecord,
			...(needsReorder ? { properties: { [INTENT_FIELD]: intentProp, ...rest } } : {}),
			...(needsRequired ? { required: [...required, INTENT_FIELD] } : {}),
		};
	}
	return {
		...schemaRecord,
		properties: {
			[INTENT_FIELD]: {
				type: "string",
			},
			...properties,
		},
		required: [...required, INTENT_FIELD],
	};
}

function normalizeTools(tools: Context["tools"], injectIntent: boolean): Context["tools"] {
	return tools?.map(tool => ({
		...tool,
		description: tool.description || "",
		...(injectIntent && { parameters: injectIntentIntoSchema(tool.parameters) as typeof tool.parameters }),
	}));
}

function extractIntent(args: Record<string, unknown>): { intent?: string; strippedArgs: Record<string, unknown> } {
	const intent = args[INTENT_FIELD];
	if (typeof intent !== "string") {
		return { strippedArgs: args };
	}
	const { [INTENT_FIELD]: _ignored, ...strippedArgs } = args;
	const trimmed = intent.trim();
	return { intent: trimmed.length > 0 ? trimmed : undefined, strippedArgs };
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	currentContext: AgentContext,
	newMessages: AgentMessage[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	streamFn?: StreamFn,
): Promise<void> {
	const completedTools = new Map<string, ToolResultMessage>();
	const toolKey = (call: Extract<AssistantMessage["content"][number], { type: "toolCall" }>) =>
		JSON.stringify([call.id, call.name, call.arguments]);
	const priorCalls = new Map<string, string>();
	for (const message of currentContext.messages) {
		if (
			message.role === "assistant" &&
			message.provider === config.model.provider &&
			message.api === config.model.api &&
			message.model === config.model.id
		)
			for (const call of message.content) if (call.type === "toolCall") priorCalls.set(call.id, toolKey(call));
		if (message.role === "toolResult") {
			const key = priorCalls.get(message.toolCallId);
			if (key) completedTools.set(key, message);
		}
	}
	let recovery: RecoveryState | undefined;
	let recoveryToolChoiceServed = false;
	let recoveryToolChoice: { value: AgentLoopConfig["toolChoice"] } | undefined;
	let firstTurn = true;
	let preparedResponse = config.preparedResponse;
	let preparedAnalysis = config.preparedAnalysis;
	let preparedToolAnswer = config.preparedToolAnswer;
	let preparedCallsOnChat = config.preparedCallsOnChat;
	let continueAfterPreparedCalls = config.continueAfterPreparedCalls;
	// Check for steering messages at start (user may have typed while waiting)
	let pendingMessages: AgentMessage[] = (await config.getSteeringMessages?.()) || [];

	let followUpTurn = false;
	// Outer loop: continues when queued follow-up messages arrive after agent would stop
	while (true) {
		const runTurn = config.runConversationTurn ?? (async <T>(action: () => Promise<T>) => action());
		const stopped = await runTurn(async () => {
			let hasMoreToolCalls = true;
			let preparedAnswer = false;
			let completedPreparedTool: string | undefined;
			let proseToolRecoveryAttempted = false;
			let singleToolResult: ToolResultMessage | undefined;
			let capacityCompactionAttempted = false;
			const capacityRejected: AgentLoopConfig["model"][] = [];

			// Inner loop: process tool calls and steering messages
			while (hasMoreToolCalls || pendingMessages.length > 0) {
				const allowToolFreeResponse = firstTurn && pendingMessages.length === 0;
				if (!firstTurn) {
					stream.push({ type: "turn_start" });
				} else {
					firstTurn = false;
				}

				// Process pending messages (inject before next assistant response)
				if (pendingMessages.length > 0) {
					if (pendingMessages.some(message => message.role === "user")) {
						capacityCompactionAttempted = false;
						capacityRejected.length = 0;
						preparedAnswer = false;
						proseToolRecoveryAttempted = false;
						preparedResponse = undefined;
						preparedAnalysis = undefined;
						preparedToolAnswer = undefined;
						preparedCallsOnChat = false;
						continueAfterPreparedCalls = false;
						completedPreparedTool = undefined;
					}
					for (const message of pendingMessages) {
						stream.push({ type: "message_start", message });
						stream.push({ type: "message_end", message });
						currentContext.messages.push(message);
						newMessages.push(message);
					}
					pendingMessages = [];
				}

				// Refresh prompt/tool context from live state before each model call
				if (config.syncContextBeforeModelCall) {
					await logger.ttftAttr("ttft.sync-context", () => config.syncContextBeforeModelCall!(currentContext));
				}

				const hostedVideo = config.responseMedia?.some(({ file }) => file.type === "video/mp4");
				const chatOnly = config.model.litellmAudit?.capability === "chat";
				const toolsDisabled = hostedVideo || chatOnly;
				if (toolsDisabled) currentContext.tools = [];
				else if (completedPreparedTool)
					currentContext.tools = currentContext.tools?.filter(tool => tool.name !== completedPreparedTool);
				const queuedChoice =
					preparedAnalysis || hostedVideo || (chatOnly && !preparedCallsOnChat)
						? undefined
						: recoveryToolChoice
							? recoveryToolChoice.value
							: (config.getToolChoice?.() ?? config.toolChoice);
				const preparedName = exactToolName(queuedChoice);
				const prepared = preparedName && !recoveryToolChoice && config.getPreparedToolCall?.();
				const calls = Array.isArray(prepared) ? prepared : prepared ? [prepared] : [];
				const usePreparedCalls = calls.length > 0 && calls.every(call => call.name === preparedName);
				const selectedToolChoice =
					(preparedAnalysis || preparedAnswer) && !usePreparedCalls
						? "none"
						: chatOnly && !usePreparedCalls
							? undefined
							: queuedChoice;
				const recoveryOptions = config.getRecoveryOptions?.() ?? config.recoveryOptions;
				recovery ??= new RecoveryState({
					...recoveryOptions,
					isEnabled: config.getRecoveryOptions ? () => config.getRecoveryOptions!().enabled ?? true : undefined,
					maxRetries: recoveryOptions?.maxRetries ?? config.maxRetries,
					provider: config.model.provider,
					api: config.model.api,
					onStatus: status => stream.push({ type: "recovery_status", status }),
				});

				// Offer opt-in, plain user steering to the active provider without consuming other message kinds.
				const live =
					(config.model.compat as import("@f5-sales-demo/pi-ai").OpenAIResponsesCompat | undefined)
						?.supportsWebSocketSteering &&
					config.waitForSteeringMessages &&
					config.getSteeringMessages &&
					!exactToolName(selectedToolChoice) &&
					!preparedToolAnswer
						? new LiveSteeringChannel({
								wait: config.waitForSteeringMessages,
								take: () => config.getSteeringMessages!(),
								toProvider: async messages => {
									const converted = await config.convertToLlm(messages);
									// Correlated question replies must enter at a model boundary. They
									// resolve an existing item, rather than steering its in-flight text.
									if (converted.some(message => message.role !== "user" || isStructuredInputReply(message)))
										return undefined;
									return converted as import("@f5-sales-demo/pi-ai").UserMessage[];
								},
							})
						: undefined;
				const scheduler = createToolScheduler(
					currentContext,
					signal,
					stream,
					config.getSteeringMessages,
					config.interruptMode,
					config.getToolContext,
					config.transformToolCallArguments,
					config.intentTracing,
					completedTools,
					toolKey,
				);
				const streamingDispatch = config.model.api === "openai-codex-responses" && selectedToolChoice !== "none";
				const responseController = new AbortController();
				const responseSignal = signal
					? AbortSignal.any([signal, responseController.signal])
					: responseController.signal;
				const responseStartIndex = currentContext.messages.length;
				const contextCapacity = config.getContextCapacityPolicy?.();
				let preparedRequest:
					| Pick<Parameters<ContextCapacityPolicy["recover"]>[0], "context" | "options">
					| undefined;
				let contextRejected = false;
				let message: AssistantMessage;
				let lastCheckpoint: AssistantMessage | undefined;
				let preparedTool: AgentTool | undefined;
				let recoveredToolIsCurrent: (() => boolean) | undefined;
				try {
					responseSignal.throwIfAborted();
					const lastResult = currentContext.messages.at(-1);
					const answer =
						lastResult?.role === "toolResult" && (preparedAnswer || lastResult === singleToolResult)
							? ((preparedAnswer && preparedToolAnswer
									? await preparedToolAnswer(lastResult, responseSignal)
									: undefined) ??
								(!lastResult.isError ? config.renderPreparedAnswer?.(lastResult, preparedAnswer) : undefined))
							: undefined;
					responseSignal.throwIfAborted();
					const reply = preparedResponse?.();
					preparedResponse = undefined;
					if (reply) {
						message = presentPreparedMessage(
							currentContext,
							config.model,
							{ type: "text", text: typeof reply === "string" ? reply : reply.text },
							stream,
							typeof reply === "string" ? undefined : reply.preparedAnswerFor,
						);
					} else if (usePreparedCalls) {
						preparedTool = config.getPreparedTool?.(calls[0].name);
						message = presentPreparedMessage(currentContext, config.model, calls, stream);
						preparedAnswer = !continueAfterPreparedCalls;
						if (continueAfterPreparedCalls) completedPreparedTool = calls[0].name;
					} else if (
						typeof answer === "string" &&
						(answer || preparedToolAnswer) &&
						lastResult?.role === "toolResult"
					) {
						message = presentPreparedMessage(
							currentContext,
							config.model,
							answer ? { type: "text", text: answer } : [],
							stream,
							lastResult.toolName,
						);
					} else {
						const toolFreeResponse = allowToolFreeResponse ? config.toolFreeResponse : undefined;
						const proseToolRecovery =
							!proseToolRecoveryAttempted && !toolsDisabled ? config.getProseToolRecovery?.() : undefined;
						message = await streamAssistantResponse(
							currentContext,
							newMessages,
							{
								...config,
								...(live ? { liveSteering: live } : {}),
								onAssistantCheckpoint: async checkpoint => {
									await config.onAssistantCheckpoint?.(checkpoint);
									lastCheckpoint = checkpoint;
								},
								getToolChoice: undefined,
								toolFreeResponse: toolFreeResponse && {
									...toolFreeResponse,
									isCurrent: () =>
										!live?.accepted.length && !live?.deferred.length && toolFreeResponse.isCurrent(),
								},
								getProseToolRecovery: () => {
									if (!proseToolRecovery) return undefined;
									const isCurrent = () =>
										!live?.accepted.length && !live?.deferred.length && proseToolRecovery.isCurrent();
									return {
										...proseToolRecovery,
										isCurrent,
										matches: text => {
											if (!proseToolRecovery.matches(text)) return false;
											proseToolRecoveryAttempted = true;
											recoveredToolIsCurrent = isCurrent;
											return true;
										},
									};
								},
								toolChoice: selectedToolChoice,
								recovery,
								maxRetries: Math.max(0, recovery.options.maxRetries - recovery.counters.stream),
								onRecoveryStatus: status => stream.push({ type: "recovery_status", status }),
							},
							responseSignal,
							stream,
							streamFn,
							streamingDispatch ? (partial, call) => scheduler.admit(partial, [call]) : undefined,
							preparedAnalysis ?? (typeof answer === "object" ? answer : preparedAnswer),
							contextCapacity &&
								((context, options) => {
									preparedRequest = { context, options };
									if (!contextCapacity.fits(config.model, context, options)) {
										throw new ContextCapacityError(config.model);
									}
								}),
						);
					}
				} catch (error) {
					responseController.abort();
					contextRejected = error instanceof ContextCapacityError;
					const prior =
						lastCheckpoint ?? currentContext.messages.slice(responseStartIndex).find(m => m.role === "assistant");
					message =
						prior?.role === "assistant"
							? {
									...prior,
									stopReason: signal?.aborted ? "aborted" : "error",
									errorMessage: error instanceof Error ? error.message : String(error),
								}
							: {
									...sanitizedForcedToolMessage(config.model, signal?.aborted ? "aborted" : "error"),
									errorMessage: String(error),
								};
					message.content = lastCheckpoint?.content ?? [];
					message.providerPayload = lastCheckpoint?.providerPayload;
					message.recoveryFailure = contextRejected
						? { kind: "terminal", stage: "stream", reason: message.errorMessage ?? "Context window exceeded" }
						: classifyRecoveryFailure(error, "connection");
					message.recoveryId = recovery.id;
					const ownedIndex = currentContext.messages.findIndex(
						(m, index) =>
							index >= responseStartIndex && m.role === "assistant" && m.timestamp === message.timestamp,
					);
					if (ownedIndex >= 0) currentContext.messages[ownedIndex] = message;
					else currentContext.messages.push(message);
					if (
						recovery.canRetry(message.recoveryFailure, recovery.layerForFailure(message.recoveryFailure), signal)
					)
						recovery.deferOutput(message);
					if (!contextRejected)
						stream.push(
							recovery.canRetry(
								message.recoveryFailure,
								recovery.layerForFailure(message.recoveryFailure),
								signal,
							)
								? {
										type: "message_recovery",
										message: { ...message, content: [], stopReason: "stop", errorMessage: undefined },
									}
								: { type: "message_end", message },
						);
				}
				if (toolsDisabled && !usePreparedCalls && message.content.some(block => block.type === "toolCall")) {
					message.content = message.content.filter(block => block.type === "text");
					message.stopReason = "error";
					message.errorMessage = hostedVideo
						? "Hosted video turns cannot call client tools."
						: "This Chat only route returned an unexpected tool call.";
					message.providerPayload = undefined;
					message.recoveryFailure = undefined;
				}
				newMessages.push(retainedAssistant(message));
				if (message.stopReason !== "error" && message.stopReason !== "aborted") {
					recovery.settle();
					recovery = undefined;
					recoveryToolChoice = undefined;
					recoveryToolChoiceServed = false;
					const required = exactToolName(selectedToolChoice);
					scheduler.admit(
						message,
						message.content.filter(
							(c): c is Extract<AssistantMessage["content"][number], { type: "toolCall" }> =>
								c.type === "toolCall" && (!required || c.name === required),
						),
						preparedTool,
						recoveredToolIsCurrent,
					);
				}
				if (
					!streamingDispatch &&
					message.stopReason === "error" &&
					message.recoveryFailure &&
					recovery?.canRetry(message.recoveryFailure, recovery.layerForFailure(message.recoveryFailure), signal)
				) {
					scheduler.admit(
						message,
						retainedAssistant(message).content.filter(
							(c): c is Extract<AssistantMessage["content"][number], { type: "toolCall" }> =>
								c.type === "toolCall",
						),
					);
				}
				const executionResult = await scheduler.drain();
				const dispatchedResults = executionResult.toolResults;
				if (dispatchedResults.length > 0)
					singleToolResult = dispatchedResults.length === 1 ? dispatchedResults[0] : undefined;
				for (const result of dispatchedResults) {
					if (currentContext.messages.includes(result)) continue;
					currentContext.messages.push(result);
					newMessages.push(result);
				}
				if (live) {
					if (message.stopReason === "error" || message.stopReason === "aborted")
						config.restoreSteeringMessages?.([...live.accepted, ...live.deferred]);
					else {
						for (const accepted of live.accepted) {
							currentContext.messages.push(accepted);
							newMessages.push(accepted);
							stream.push({ type: "message_start", message: accepted });
							stream.push({ type: "message_end", message: accepted });
						}
					}
				}
				const steeringMessagesFromExecution = executionResult.steeringMessages;

				if (
					contextCapacity &&
					preparedRequest &&
					message.stopReason === "error" &&
					!signal?.aborted &&
					!message.content.length &&
					!dispatchedResults.length &&
					contextRejected
				) {
					capacityRejected.push(config.model);
					const next = await contextCapacity
						.recover({
							...preparedRequest,
							options: { ...preparedRequest.options, signal },
							model: config.model,
							allowCompaction: !capacityCompactionAttempted,
							rejected: capacityRejected,
						})
						.catch(error => {
							if (!signal?.aborted) logger.warn("Context recovery failed", { error });
							return undefined;
						});
					capacityCompactionAttempted = true;
					if (next && !signal?.aborted) {
						recovery?.settle();
						recovery = undefined;
						config.model = next.model;
						config.reasoning = next.reasoning;
						const isFailedMessage = (candidate: AgentMessage) =>
							candidate.role === "assistant" &&
							candidate.timestamp === message.timestamp &&
							candidate.stopReason === "error" &&
							!candidate.content.length;
						currentContext.messages = (next.messages ?? currentContext.messages).filter(m => !isFailedMessage(m));
						const failedIndex = newMessages.findLastIndex(isFailedMessage);
						if (failedIndex >= 0) newMessages.splice(failedIndex, 1);
						pendingMessages = steeringMessagesFromExecution ?? ((await config.getSteeringMessages?.()) || []);
						recoveryToolChoice = { value: selectedToolChoice };
						hasMoreToolCalls = true;
						continue;
					}
					if (signal?.aborted) {
						message.stopReason = "aborted";
						message.errorMessage = "Request was aborted";
					} else {
						message.errorMessage = new ContextCapacityError(config.model).message;
					}
					stream.push({ type: "message_start", message: { ...message } });
					stream.push({ type: "message_end", message });
				}

				if (recovery && message.stopReason === "error" && !signal?.aborted) {
					recoveryToolChoiceServed ||= !!exactToolName(selectedToolChoice) && dispatchedResults.length > 0;
					if (recoveryToolChoiceServed && message.interruption) message.interruption.toolChoiceServed = true;
					const failure =
						message.recoveryFailure ??
						classifyRecoveryFailure({
							message: message.errorMessage,
							providerFailureCode: message.providerFailureCode,
						});
					if (recovery.canRetry(failure, recovery.layerForFailure(failure), signal)) {
						let recovered = false;
						try {
							recovered = await recovery.retry(failure, recovery.layerForFailure(failure), signal);
							if (recovered && config.beforeRecoveryRetry)
								await raceRecoveryAbort(config.beforeRecoveryRetry(message), signal);
							const next = config.getRecoveryModel?.();
							if (next) {
								config.model = next.model;
								config.reasoning = next.reasoning;
								recovery.options.provider = next.model.provider;
								recovery.options.api = next.model.api;
							}
						} catch (error) {
							message.stopReason = signal?.aborted ? "aborted" : "error";
							if (!signal?.aborted) {
								message.errorMessage = error instanceof Error ? error.message : String(error);
								message.recoveryFailure = {
									kind: "blocked",
									stage: "stream",
									reason: "Recovery blocked: continuation could not be prepared",
								};
							}
							const retained = retainedAssistant(message);
							const index = newMessages.findIndex(
								m => m.role === "assistant" && m.timestamp === message.timestamp,
							);
							if (index >= 0) newMessages[index] = retained;
							const contextIndex = currentContext.messages.findIndex(
								m => m.role === "assistant" && m.timestamp === message.timestamp,
							);
							if (contextIndex >= 0) currentContext.messages[contextIndex] = retained;
						}
						if (recovered && !signal?.aborted) {
							recovery.takeDeferredOutput(message);
							const confirmed = {
								...retainedAssistant(message),
								stopReason: "toolUse" as const,
								errorMessage: undefined,
							};
							const retain = confirmed.content.length > 0;
							for (const list of [currentContext.messages, newMessages]) {
								const index = list.findIndex(m => m.role === "assistant" && m.timestamp === message.timestamp);
								if (index >= 0) {
									if (retain) list[index] = confirmed;
									else list.splice(index, 1);
								}
							}
							pendingMessages = steeringMessagesFromExecution ?? ((await config.getSteeringMessages?.()) || []);
							hasMoreToolCalls = true;
							recoveryToolChoice = {
								value:
									exactToolName(selectedToolChoice) && dispatchedResults.length > 0
										? "none"
										: selectedToolChoice,
							};
							continue;
						}
					}
				}
				if (message.stopReason === "error" || message.stopReason === "aborted") {
					if (steeringMessagesFromExecution?.length)
						config.restoreSteeringMessages?.(steeringMessagesFromExecution);
					message.recoveryId ??= recovery?.id;
					recovery?.settle(
						message.stopReason === "aborted"
							? { kind: "interrupted", stage: "stream", reason: "Request interrupted" }
							: (message.recoveryFailure ?? recoveryFailureForMessage(message)),
					);
					// Create placeholder tool results for any tool calls in the aborted message
					// This maintains the tool_use/tool_result pairing that the API requires
					type ToolCallContent = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;
					const toolCalls = message.content.filter((c): c is ToolCallContent => c.type === "toolCall");
					const toolResults: ToolResultMessage[] = [...dispatchedResults];
					for (const toolCall of toolCalls) {
						if (scheduler.has(toolCall) || message.interruption) continue;
						const result = createAbortedToolResult(toolCall, stream, message.stopReason, message.errorMessage);
						currentContext.messages.push(result);
						newMessages.push(result);
						toolResults.push(result);
					}
					stream.push({
						type: "turn_end",
						message,
						toolResults,
						...(recoveryToolChoiceServed ? { toolChoiceServed: true } : {}),
					});
					stream.push({ type: "agent_end", messages: newMessages });
					stream.end(newMessages);
					return true;
				}

				// Check for tool calls
				const toolCalls = message.content.filter(c => c.type === "toolCall");
				hasMoreToolCalls =
					(toolCalls.length > 0 && (!recoveredToolIsCurrent || !executionResult.allSkipped)) ||
					Boolean(live?.accepted.length);
				if (!hasMoreToolCalls) config.responseMedia = undefined;

				const toolResults = dispatchedResults;

				stream.push({
					type: "turn_end",
					message,
					toolResults,
					...(recoveryToolChoiceServed ? { toolChoiceServed: true } : {}),
				});

				pendingMessages = [
					...(live?.deferred ?? []),
					...(steeringMessagesFromExecution ?? ((await config.getSteeringMessages?.()) || [])),
				];
			}

			return false;
		}, followUpTurn);
		if (stopped) return;
		// Agent would stop here. Check for follow-up messages.
		const followUpMessages = (await config.getFollowUpMessages?.()) || [];
		if (followUpMessages.length > 0) {
			const selection = await config.prepareFollowUp?.();
			if (selection) {
				if (
					config.model.provider !== selection.model.provider ||
					config.model.api !== selection.model.api ||
					config.model.id !== selection.model.id
				) {
					completedTools.clear();
				}
				Object.assign(config, selection);
			}
			// Set as pending so inner loop processes them
			pendingMessages = followUpMessages;
			followUpTurn = true;
			continue;
		}

		// No more messages, exit
		break;
	}

	stream.push({ type: "agent_end", messages: newMessages });
	stream.end(newMessages);
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponse(
	context: AgentContext,
	newMessages: AgentMessage[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	streamFn?: StreamFn,
	onCompletedCall?: (
		message: AssistantMessage,
		call: Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
	) => void,
	preparedAnswer: boolean | PreparedAnalysis = false,
	checkCapacity?: (context: Context, options: AgentLoopConfig) => void,
): Promise<AssistantMessage> {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	const projection = typeof preparedAnswer === "object" ? preparedAnswer.projectContext : undefined;
	const localTranscriptFor = typeof preparedAnswer === "object" ? preparedAnswer.localTranscriptFor : undefined;
	if (projection) {
		messages = projection(messages, config.model);
	} else if (config.transformContext) {
		messages = await logger.ttftAttr("ttft.transform-context", () => config.transformContext!(messages, signal));
	}
	const injected = projection || signal?.aborted ? [] : (config.getContextMessages?.(messages) ?? []);
	for (const message of injected) {
		context.messages.push(message);
		newMessages.push(message);
		stream.push({ type: "message_start", message });
		stream.push({ type: "message_end", message });
	}
	if (injected.length > 0 && messages !== context.messages) messages = [...messages, ...injected];

	// Convert to LLM-compatible messages (AgentMessage[] → Message[])
	const llmMessages = await logger.ttftAttr("ttft.convert-to-llm", () => config.convertToLlm(messages));
	const chatOnly = config.model.litellmAudit?.capability === "chat";
	const normalizedMessages = normalizeMessagesForProvider(llmMessages, config.model).flatMap(
		(message): Context["messages"] => {
			if (!chatOnly) return [message];
			if (message.role === "toolResult") return [];
			if (message.role === "assistant") {
				const content = message.content.filter(block => block.type === "text");
				return content.length ? [{ ...message, content, providerPayload: undefined }] : [];
			}
			if (message.role === "developer")
				return [{ ...message, toolsAdded: undefined, toolsRemoved: undefined, providerPayload: undefined }];
			return [{ ...message, providerPayload: undefined }];
		},
	);

	// Build LLM context
	const llmContext: Context = {
		systemPrompt:
			typeof preparedAnswer === "object"
				? [preparedAnswer.systemPrompt ?? context.systemPrompt, preparedAnswer.instructions]
						.filter(Boolean)
						.join("\n\n")
				: context.systemPrompt,
		messages: normalizedMessages,
		restrictToolCalls: context.restrictToolCalls,
		tools: chatOnly
			? undefined
			: logger.ttftAttr("ttft.normalize-tools", () => normalizeTools(context.tools, !!config.intentTracing)),
	};

	const streamFunction = streamFn || streamSimple;
	if (chatOnly) {
		const onPayload = config.onPayload;
		config = {
			...config,
			onPayload: async (payload, model) => {
				const prepared = (await onPayload?.(payload, model)) ?? payload;
				if (prepared && typeof prepared === "object") {
					const body = prepared as Record<string, unknown>;
					delete body.tools;
					delete body.tool_choice;
					delete body.parallel_tool_calls;
				}
				return prepared;
			},
		};
	}

	// Resolve API key (important for expiring tokens)
	signal?.throwIfAborted();
	const resolvedApiKey =
		(config.getApiKey
			? await raceRecoveryAbort(Promise.resolve(config.getApiKey(config.model.provider)), signal)
			: undefined) || config.apiKey;

	const dynamicToolChoice = config.getToolChoice?.();
	const selectedToolChoice = dynamicToolChoice ?? config.toolChoice;
	const suppressToolCalls = selectedToolChoice === "none";
	const toolFreeResponse =
		!preparedAnswer && !llmContext.tools?.length && (!selectedToolChoice || selectedToolChoice === "auto")
			? config.toolFreeResponse
			: undefined;
	const isCurrent = () => !signal?.aborted && toolFreeResponse?.isCurrent();
	const withInstruction = (context: Context, content: string): Context => {
		const index = context.messages.findLastIndex(message => message.role === "user" && !message.synthetic);
		return {
			...context,
			messages: context.messages.toSpliced(index < 0 ? context.messages.length : index, 0, {
				role: "developer",
				content,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		};
	};
	const requestContext =
		toolFreeResponse && isCurrent() ? withInstruction(llmContext, toolFreeResponse.instructions) : llmContext;
	if (preparedAnswer || suppressToolCalls) requestContext.tools = undefined;
	checkCapacity?.(requestContext, { ...config, signal, toolChoice: selectedToolChoice });
	const requestNamedTool = async (
		attemptContext: Context,
		name: string,
		options: Parameters<StreamFn>[2],
		onConfirmed?: Parameters<typeof bufferAssistantResponse>[3],
	) => {
		const response = await logger.ttftAttr("ttft.stream-fn", () =>
			streamFunction(config.model, attemptContext, {
				...options,
				apiKey: resolvedApiKey,
				toolChoice: options?.toolChoice ?? { type: "tool", name },
			}),
		);
		return bufferAssistantResponse(response, config.model, options?.signal, onConfirmed, name);
	};
	const requiredToolName = preparedAnswer ? undefined : exactToolName(selectedToolChoice);
	if (requiredToolName) {
		// A named choice is a safety boundary, not a hint. Keep each attempt private until the
		// requested call is complete so truncated prose and substituted tools cannot reach state,
		// subscribers, or execution. A provider may exhaust its output budget before emitting the
		// call; retry that pre-invocation failure once with the exact same choice.
		for (let attempt = 0; attempt < 2; attempt++) {
			const attemptContext = attempt === 0 ? llmContext : forcedToolRetryContext(llmContext, requiredToolName);
			if (attempt > 0) checkCapacity?.(attemptContext, { ...config, signal, toolChoice: selectedToolChoice });
			let confirmed: AssistantMessage | undefined;
			const buffered = await requestNamedTool(
				attemptContext,
				requiredToolName,
				{ ...config, signal, toolChoice: selectedToolChoice },
				onCompletedCall
					? async (partial, call) => {
							confirmed = structuredClone({
								...partial,
								content: partial.content.filter(c => c.type !== "toolCall" || c.id === call.id),
							});
							await config.onAssistantCheckpoint?.(confirmed);
							stream.push({ type: "assistant_checkpoint", message: confirmed });
							onCompletedCall(confirmed, call);
						}
					: undefined,
			);
			if (confirmed && (buffered.message.stopReason === "error" || buffered.message.stopReason === "aborted")) {
				const failure = {
					...buffered.message,
					content: confirmed.content,
					providerPayload: confirmed.providerPayload,
				};
				if (failure.interruption)
					failure.interruption = {
						...failure.interruption,
						completedContentIndices: failure.content.map((_c, i) => i),
					};
				context.messages.push(retainedAssistant(failure));
				stream.push(assistantEndEvent(failure, config, signal));
				return failure;
			}
			if (buffered.message.stopReason === "aborted") {
				context.messages.push(buffered.message);
				for (const event of buffered.events) stream.push(event);
				return buffered.message;
			}
			if (buffered.message.stopReason === "error") {
				if (
					checkCapacity &&
					!buffered.message.content.length &&
					isContextOverflow(buffered.message) &&
					!buffered.events.some(isServerToolEvent)
				) {
					throw new ContextCapacityError(config.model);
				}
				if (onCompletedCall && buffered.message.interruption) {
					context.messages.push(retainedAssistant(buffered.message));
					stream.push(assistantEndEvent(buffered.message, config, signal));
					return buffered.message;
				}
				const failure = { ...buffered.message, content: [] };
				context.messages.push(failure);
				stream.push(assistantEndEvent(failure, config, signal));
				return failure;
			}

			const call = exactToolCall(buffered.message, requiredToolName);
			if (call) {
				if (onCompletedCall && !confirmed) {
					const checkpoint = structuredClone(buffered.message);
					await config.onAssistantCheckpoint?.(checkpoint);
					stream.push({ type: "assistant_checkpoint", message: checkpoint });
					onCompletedCall(checkpoint, call);
				}
				context.messages.push(buffered.message);
				for (const event of buffered.events) {
					if (event.type === "message_update") {
						config.onAssistantMessageEvent?.(event.message as AssistantMessage, event.assistantMessageEvent);
					}
					stream.push(event);
				}
				return buffered.message;
			}

			if (confirmed) {
				const failure = {
					...confirmed,
					stopReason: "error" as const,
					errorMessage: "Required tool invocation failed after a completed call.",
				};
				context.messages.push(failure);
				stream.push(assistantEndEvent(failure, config, signal));
				return failure;
			}
			if (
				attempt === 0 &&
				buffered.message.stopReason === "length" &&
				!buffered.message.content.some(block => block.type === "toolCall")
			)
				continue;
			break;
		}

		const failure = sanitizedForcedToolMessage(config.model, signal?.aborted ? "aborted" : "error");
		context.messages.push(failure);
		stream.push({ type: "message_start", message: { ...failure } });
		stream.push({ type: "message_end", message: failure });
		return failure;
	}
	const recoveryPolicy =
		!preparedAnswer && !chatOnly && (!selectedToolChoice || selectedToolChoice === "auto")
			? config.getProseToolRecovery?.()
			: undefined;
	const recoveryTool = recoveryPolicy && context.tools?.find(tool => tool.name === recoveryPolicy.toolName);

	async function finalizeProse(message: AssistantMessage): Promise<AssistantMessage> {
		if (
			!recoveryPolicy ||
			!recoveryTool ||
			signal?.aborted ||
			!recoveryPolicy.isCurrent() ||
			message.stopReason !== "stop" ||
			message.content.some(block => block.type === "toolCall")
		)
			return message;
		const content = message.content.flatMap(block =>
			block.type === "text" ? [{ type: "text" as const, text: block.text }] : [],
		);
		if (!recoveryPolicy.matches(content.map(block => block.text).join("\n"))) return message;

		// The draft is visible while streaming but only the validated call is committed.
		// Give the correction its own transport state so it cannot change normal continuation.
		const deadline = AbortSignal.timeout(30_000);
		const correctionSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
		try {
			const corrected = await raceRecoveryAbort(
				requestNamedTool(
					{
						...llmContext,
						messages: [
							...llmContext.messages,
							{ ...message, content, providerPayload: undefined },
							{
								role: "developer",
								content: recoveryPolicy.instructions,
								attribution: "agent",
								timestamp: Date.now(),
							},
						],
						tools: [recoveryTool],
					},
					recoveryTool.name,
					{
						...config,
						toolChoice: undefined,
						signal: correctionSignal,
						liveSteering: undefined,
						providerSessionState: undefined,
						preferWebsockets: false,
						recovery: undefined,
						maxRetries: 0,
					},
				),
				correctionSignal,
			);
			const call = exactToolCall(corrected.message, recoveryTool.name);
			if (
				!correctionSignal.aborted &&
				recoveryPolicy.isCurrent() &&
				(corrected.message.stopReason === "toolUse" || corrected.message.stopReason === "stop") &&
				call &&
				recoveryPolicy.validate(
					validateToolArguments(recoveryTool, {
						...call,
						arguments: config.intentTracing ? extractIntent(call.arguments).strippedArgs : call.arguments,
					}),
				)
			) {
				return {
					...corrected.message,
					content: [call],
					providerPayload: undefined,
					stopReason: "toolUse",
					timestamp: message.timestamp,
				};
			}
		} catch {
			// The prose remains usable when the provider or argument validation fails.
		}
		return signal?.aborted ? { ...message, stopReason: "aborted", errorMessage: "Request was aborted" } : message;
	}

	let advertisedTools = false;
	const inspectPayload =
		(correcting: boolean): AgentLoopConfig["onPayload"] =>
		async (payload, model) => {
			const prepared = (await config.onPayload?.(payload, model)) ?? payload;
			if (prepared && typeof prepared === "object") {
				const { tools, config: generationConfig } = prepared as { tools?: unknown; config?: { tools?: unknown } };
				advertisedTools ||= [tools, generationConfig?.tools].some(value =>
					Array.isArray(value) ? value.length > 0 : Boolean(value),
				);
			}
			if (correcting && advertisedTools) throw new Error("Tool-free response correction exposed tools.");
			return prepared;
		};

	async function correctEmptyResponse(original: AssistantMessage): Promise<AssistantMessage> {
		if (!toolFreeResponse || advertisedTools || !isCurrent() || !isEmptyAssistantContent(original)) return original;
		const deadline = AbortSignal.timeout(30_000);
		const correctionSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
		const failure = (message: AssistantMessage, errorMessage: string): AssistantMessage => ({
			...message,
			stopReason: "error",
			errorMessage,
			recoveryFailure: { kind: "terminal", stage: "stream", reason: errorMessage },
		});
		try {
			const buffered = await raceRecoveryAbort(
				(async () => {
					const response = await streamFunction(
						config.model,
						withInstruction(requestContext, toolFreeResponse.correction),
						{
							...config,
							apiKey: resolvedApiKey,
							onPayload: inspectPayload(true),
							toolChoice: undefined,
							signal: correctionSignal,
							liveSteering: undefined,
							providerSessionState: undefined,
							preferWebsockets: false,
							recovery: undefined,
							maxRetries: 0,
						},
					);
					return bufferAssistantResponse(response, config.model, correctionSignal);
				})(),
				correctionSignal,
			);
			const corrected = { ...buffered.message, timestamp: original.timestamp, providerPayload: undefined };
			if (
				!correctionSignal.aborted &&
				isCurrent() &&
				!advertisedTools &&
				!buffered.toolActivity &&
				!corrected.content.some(part => part.type === "toolCall")
			) {
				if (corrected.stopReason === "error")
					return failure(corrected, corrected.errorMessage ?? "Plan response correction failed.");
				if (corrected.stopReason === "stop" && !isEmptyAssistantContent(corrected)) return corrected;
			}
		} catch (error) {
			if (!correctionSignal.aborted && !advertisedTools && isCurrent())
				return failure(original, error instanceof Error ? error.message : String(error));
		}
		return signal?.aborted ? { ...original, stopReason: "aborted", errorMessage: "Request was aborted" } : original;
	}

	const response = await logger.ttftAttr("ttft.stream-fn", () =>
		streamFunction(config.model, requestContext, {
			...config,
			...(localTranscriptFor
				? {
						sessionId: undefined,
						providerSessionState: undefined,
						preferWebsockets: false,
						liveSteering: undefined,
					}
				: {}),
			apiKey: resolvedApiKey,
			...(toolFreeResponse && { onPayload: inspectPayload(false) }),
			toolChoice: preparedAnswer ? undefined : selectedToolChoice,
			signal,
		}),
	);
	if (preparedAnswer) {
		const { message, events } = await bufferAssistantResponse(response, config.model, signal);
		if (
			checkCapacity &&
			message.stopReason === "error" &&
			!message.content.length &&
			isContextOverflow(message) &&
			!events.some(isServerToolEvent)
		) {
			throw new ContextCapacityError(config.model);
		}
		if (localTranscriptFor) {
			message.preparedAnswerFor = localTranscriptFor;
			message.providerPayload = undefined;
		}
		const textOnly = withoutToolCalls(message);
		if (textOnly !== message) {
			markEmptyAssistantCompletion(textOnly);
			context.messages.push(textOnly);
			stream.push({ type: "message_start", message: textOnly });
			stream.push({ type: "message_end", message: textOnly });
			return textOnly;
		}
		markEmptyAssistantCompletion(message);
		context.messages.push(message);
		for (const event of events) {
			if (event.type === "message_update")
				config.onAssistantMessageEvent?.(event.message as AssistantMessage, event.assistantMessageEvent);
			stream.push(event);
		}
		return message;
	}
	const tAfterStream = performance.now();
	const admittedMessage = (message: AssistantMessage) => (suppressToolCalls ? withoutToolCalls(message) : message);

	let partialMessage: AssistantMessage | null = null;
	let addedPartial = false;
	let assistantIndex = -1;
	const completedIndices = new Set<number>();
	let firstDeltaMarked = false;
	let namedCallAdmitted = false;
	let unsafeServerToolActivity = false;
	let sawToolOrText = false;

	for await (const event of response) {
		if (!firstDeltaMarked && event.type === "text_delta") {
			firstDeltaMarked = true;
			logger.ttftMark("ttft.first-token-wait", performance.now() - tAfterStream);
		}
		// Check for abort signal before processing each event
		if (signal?.aborted) {
			const errorMessage = "Request was aborted";
			const abortedMessage: AssistantMessage = partialMessage
				? { ...partialMessage, stopReason: "aborted", errorMessage }
				: {
						role: "assistant",
						content: [],
						api: config.model.api,
						provider: config.model.provider,
						model: config.model.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "aborted",
						errorMessage,
						timestamp: Date.now(),
					};
			if (addedPartial) {
				context.messages[assistantIndex] = abortedMessage;
			} else {
				context.messages.push(abortedMessage);
				stream.push({ type: "message_start", message: { ...abortedMessage } });
			}
			stream.push({ type: "message_end", message: abortedMessage });
			return abortedMessage;
		}

		if (["text_delta", "thinking_delta", "toolcall_end", "server_tool_end"].includes(event.type))
			config.recovery?.activity();
		if (event.type === "server_tool_start") unsafeServerToolActivity = true;
		if (
			toolFreeResponse &&
			(isToolActivityEvent(event) ||
				(event.type === "text_delta" && event.delta.trim()) ||
				(event.type === "text_end" && event.content.trim()))
		)
			sawToolOrText = true;
		if (event.type === "toolcall_end" || event.type === "thinking_end" || event.type === "text_end")
			completedIndices.add(event.contentIndex);

		switch (event.type) {
			case "start":
				partialMessage = admittedMessage(event.partial);
				assistantIndex = context.messages.length;
				context.messages.push(partialMessage);
				addedPartial = true;
				stream.push({ type: "message_start", message: { ...partialMessage } });
				break;

			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
			// Provider-side tools (e.g. Anthropic web search) are progress signals only: they add
			// no content block and there is nothing to dispatch, but they must reach subscribers so
			// hosts can render live activity instead of a silent wait.
			case "server_tool_start":
			case "server_tool_end":
				if (suppressToolCalls && event.type.startsWith("toolcall_")) continue;
				if (partialMessage) {
					partialMessage = admittedMessage(event.partial);
					context.messages[assistantIndex] = partialMessage;
					config.onAssistantMessageEvent?.(partialMessage, event);
					if (
						onCompletedCall &&
						(event.type === "toolcall_end" || event.type === "thinking_end" || event.type === "text_end")
					) {
						completedIndices.add(event.contentIndex);
						const checkpoint = structuredClone({
							...partialMessage,
							content: partialMessage.content.filter((_c, i) => completedIndices.has(i)),
						});
						await config.onAssistantCheckpoint?.(checkpoint);
						stream.push({ type: "assistant_checkpoint", message: checkpoint });
						if (
							event.type === "toolcall_end" &&
							!signal?.aborted &&
							(!requiredToolName || (event.toolCall.name === requiredToolName && !namedCallAdmitted))
						) {
							namedCallAdmitted = true;
							onCompletedCall(checkpoint, event.toolCall);
						}
					}
					if (signal?.aborted) {
						continue;
					}
					stream.push({
						type: "message_update",
						assistantMessageEvent: event,
						message: { ...partialMessage },
					});
				}
				break;

			case "done":
			case "error": {
				const raw = await response.result();
				const received = admittedMessage(raw);
				if (
					checkCapacity &&
					!unsafeServerToolActivity &&
					received.stopReason === "error" &&
					!received.content.length &&
					isContextOverflow(received)
				) {
					throw new ContextCapacityError(config.model);
				}
				let finalMessage = received;
				if (!unsafeServerToolActivity && recoveryTool) finalMessage = await finalizeProse(received);
				if (toolFreeResponse && event.type === "done" && raw.stopReason === "stop" && !sawToolOrText)
					finalMessage = await correctEmptyResponse(raw);
				markEmptyAssistantCompletion(finalMessage);
				if (finalMessage.stopReason === "error") {
					finalMessage.recoveryFailure ??= recoveryFailureForMessage(finalMessage);
					if (unsafeServerToolActivity && finalMessage.recoveryFailure.kind !== "terminal")
						finalMessage.recoveryFailure = {
							...finalMessage.recoveryFailure,
							kind: "blocked",
							reason: "Recovery blocked: provider tool outcome cannot be safely replayed",
						};
					if (
						!finalMessage.interruption &&
						["transient", "connection"].includes(finalMessage.recoveryFailure.kind)
					)
						finalMessage.interruption = {
							transport: "sse",
							classification: "socket_closed",
							providerRetriesConsumed: 0,
							completedContentIndices: [...completedIndices],
						};
				}
				if (addedPartial) {
					context.messages[assistantIndex] = retainedAssistant(finalMessage);
				} else {
					context.messages.push(retainedAssistant(finalMessage));
				}
				if (!addedPartial) {
					stream.push({ type: "message_start", message: { ...finalMessage } });
				}
				stream.push(assistantEndEvent(finalMessage, config, signal));
				return finalMessage;
			}
		}
	}

	return admittedMessage(await response.result());
}

function withoutToolCalls(message: AssistantMessage): AssistantMessage {
	const content = message.content.filter(block => block.type !== "toolCall");
	if (content.length === message.content.length) return message;
	return {
		...message,
		content,
		providerPayload: undefined,
		stopReason: message.stopReason === "toolUse" ? "stop" : message.stopReason,
	};
}

/**
 * Execute tool calls from an assistant message.
 */
function createToolScheduler(
	{ tools, restrictToolCalls }: Pick<AgentContext, "tools" | "restrictToolCalls">,
	signal: AbortSignal | undefined,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	getSteeringMessages?: AgentLoopConfig["getSteeringMessages"],
	interruptMode: AgentLoopConfig["interruptMode"] = "immediate",
	getToolContext?: AgentLoopConfig["getToolContext"],
	transformToolCallArguments?: AgentLoopConfig["transformToolCallArguments"],
	intentTracing?: AgentLoopConfig["intentTracing"],
	completedTools = new Map<string, ToolResultMessage>(),
	toolKey: (call: Extract<AssistantMessage["content"][number], { type: "toolCall" }>) => string = call => call.id,
) {
	type ToolCallContent = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;
	const advertisedTools = tools?.map(tool => ({
		...tool,
		name: tool.name,
		label: tool.label,
		description: tool.description,
		concurrency: tool.concurrency,
		nonAbortable: tool.nonAbortable,
		lenientArgValidation: tool.lenientArgValidation,
		executionKind: tool.executionKind,
		parameters: structuredClone(tool.parameters),
		execute: tool.execute.bind(tool),
		getExecutionKind: tool.getExecutionKind?.bind(tool),
	}));
	const toolCalls: ToolCallContent[] = [];
	const admitted = new Set<string>();
	const toolCallInfos: Array<{ id: string; name: string }> = [];
	let batchId = "";

	const emittedToolResults: ToolResultMessage[] = [];

	const shouldInterruptImmediately = interruptMode !== "wait";
	const steeringAbortController = new AbortController();
	const toolSignal = signal
		? AbortSignal.any([signal, steeringAbortController.signal])
		: steeringAbortController.signal;
	const interruptState = { triggered: false };
	let steeringMessages: AgentMessage[] | undefined;
	let steeringCheck: Promise<void> | null = null;

	const makeRecord = (
		toolCall: ToolCallContent,
		preparedTool: AgentTool | undefined,
		isCurrent: (() => boolean) | undefined,
	) => ({
		toolCall,
		isCurrent,
		tool:
			advertisedTools?.find(t => t.name === toolCall.name) ??
			(preparedTool?.name === toolCall.name ? preparedTool : undefined),
		args: toolCall.arguments as Record<string, unknown>,
		started: false,
		result: undefined as AgentToolResult<any> | undefined,
		isError: false,
		skipped: false,
		toolResultMessage: undefined as ToolResultMessage | undefined,
		resultEmitted: false,
	});
	const records: ReturnType<typeof makeRecord>[] = [];

	const checkSteering = async (): Promise<void> => {
		if (!shouldInterruptImmediately || !getSteeringMessages || interruptState.triggered) {
			return;
		}
		if (steeringCheck) {
			await steeringCheck;
			return;
		}
		steeringCheck = (async () => {
			const steering = await getSteeringMessages();
			if (steering.length > 0) {
				steeringMessages = [...(steeringMessages ?? []), ...steering];
				if (steering.some(message => message.role !== "user" || !isStructuredInputReply(message))) {
					interruptState.triggered = true;
					steeringAbortController.abort(new AgentAbortError("steering"));
				}
			}
		})().finally(() => {
			steeringCheck = null;
		});
		await steeringCheck;
	};

	const emitToolResult = (record: (typeof records)[number], result: AgentToolResult<any>, isError: boolean): void => {
		if (record.resultEmitted) return;
		const normalizedResult = normalizeToolResult(result, isError);
		const { toolCall } = record;
		if (!record.started) {
			const executionKind = getToolExecutionKind(record.tool, record.args);
			stream.push({
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: record.args,
				intent: toolCall.intent,
				...(executionKind ? { executionKind } : {}),
			});
		}
		const isWarning = Boolean(normalizedResult.isWarning);
		stream.push({
			type: "tool_execution_end",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			result: normalizedResult,
			isError,
			isWarning,
		});

		const toolResultMessage: ToolResultMessage = {
			...(toolCall.customInputProperty ? { customTool: true } : {}),
			...(toolCall.toolSearch ? { toolSearch: true, tools: normalizedResult.tools ?? [] } : {}),
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			content: normalizedResult.content,
			details: normalizedResult.details,
			isError,
			isWarning,
			timestamp: Date.now(),
		};
		record.result = normalizedResult;
		record.isError = isError;
		record.toolResultMessage = toolResultMessage;
		record.resultEmitted = true;
		completedTools.set(toolKey(toolCall), toolResultMessage);
		emittedToolResults.push(toolResultMessage);

		stream.push({ type: "message_start", message: toolResultMessage });
		stream.push({ type: "message_end", message: toolResultMessage });
	};

	const runTool = async (record: (typeof records)[number], index: number): Promise<void> => {
		const completed = completedTools.get(toolKey(record.toolCall));
		if (completed) {
			record.toolResultMessage = completed;
			record.resultEmitted = true;
			emittedToolResults.push(completed);
			return;
		}
		if (interruptState.triggered || signal?.aborted || record.isCurrent?.() === false) {
			record.skipped = true;
			return;
		}

		const { toolCall, tool } = record;
		let argsForExecution = toolCall.arguments as Record<string, unknown>;
		if (intentTracing) {
			const { intent, strippedArgs } = extractIntent(toolCall.arguments);
			argsForExecution = strippedArgs;
			if (intent) {
				toolCall.intent = intent;
			}
		}
		record.args = argsForExecution;
		record.started = true;
		const executionKind = getToolExecutionKind(tool, argsForExecution);
		stream.push({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: argsForExecution,
			intent: toolCall.intent,
			...(executionKind ? { executionKind } : {}),
		});

		let result: AgentToolResult<any>;
		let isError = false;

		try {
			if (!tool) {
				throw new Error(
					restrictToolCalls
						? `Tool ${toolCall.name} is unavailable in this step. Use an offered tool or respond with the available evidence.`
						: `Tool ${toolCall.name} not found`,
				);
			}

			let effectiveArgs: Record<string, unknown>;
			try {
				effectiveArgs = validateToolArguments(tool, { ...toolCall, arguments: argsForExecution });
			} catch (validationError) {
				if (tool.lenientArgValidation) {
					effectiveArgs = argsForExecution;
				} else {
					throw validationError;
				}
			}
			const toolContext = getToolContext
				? getToolContext({
						batchId,
						index,
						total: toolCalls.length,
						toolCalls: toolCallInfos,
					})
				: undefined;
			result = await tool.execute(
				toolCall.id,
				transformToolCallArguments ? transformToolCallArguments(effectiveArgs, toolCall.name) : effectiveArgs,
				tool.nonAbortable ? undefined : toolSignal,
				partialResult => {
					stream.push({
						type: "tool_execution_update",
						toolCallId: toolCall.id,
						toolName: toolCall.name,
						args: argsForExecution,
						partialResult,
					});
				},
				toolContext,
			);
		} catch (e) {
			result =
				e instanceof AgentToolError
					? e.result
					: {
							content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
							details: {},
						};
			isError = true;
		}

		if (interruptState.triggered) {
			record.skipped = true;
			emitToolResult(record, createSkippedToolResult(), true);
		} else {
			emitToolResult(record, result, isError || result.isError === true);
		}

		await checkSteering();
	};

	let lastExclusive: Promise<void> = Promise.resolve();
	let sharedTasks: Promise<void>[] = [];
	const tasks: Promise<void>[] = [];

	const admit = (
		assistant: AssistantMessage,
		calls = assistant.content.filter((c): c is ToolCallContent => c.type === "toolCall"),
		preparedTool?: AgentTool,
		isCurrent?: () => boolean,
	) => {
		if (signal?.aborted || interruptState.triggered) return;
		batchId ||= `${assistant.timestamp}_${calls[0]?.id ?? "batch"}`;
		for (const original of calls) {
			const key = toolKey(original);
			if (admitted.has(key)) continue;
			admitted.add(key);
			const call = structuredClone(original);
			if (intentTracing) {
				const { intent } = extractIntent(call.arguments);
				if (intent) original.intent = call.intent = intent;
			}
			toolCalls.push(call);
			toolCallInfos.push({ id: call.id, name: call.name });
			const record = makeRecord(call, preparedTool, isCurrent);
			const index = records.length;
			records.push(record);
			const concurrency = record.tool?.concurrency ?? "shared";
			const start = concurrency === "exclusive" ? Promise.all([lastExclusive, ...sharedTasks]) : lastExclusive;
			const task = start.then(() => runTool(record, index));
			tasks.push(task);
			if (concurrency === "exclusive") {
				lastExclusive = task;
				sharedTasks = [];
			} else sharedTasks.push(task);
		}
	};
	const drain = async () => {
		await Promise.allSettled(tasks);

		for (const record of records) {
			if (!record.toolResultMessage) {
				record.skipped = true;
				emitToolResult(record, createSkippedToolResult(), true);
			}
		}

		return { toolResults: emittedToolResults, steeringMessages, allSkipped: records.every(record => record.skipped) };
	};
	return { admit, drain, has: (call: ToolCallContent) => admitted.has(toolKey(call)) };
}

/**
 * Create a tool result for a tool call that was aborted or errored before execution.
 * Maintains the tool_use/tool_result pairing required by the API.
 */
function createAbortedToolResult(
	toolCall: Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	reason: "aborted" | "error",
	errorMessage?: string,
): ToolResultMessage {
	const message = reason === "aborted" ? "Tool execution was aborted" : "Response interrupted before tool execution";
	const result: AgentToolResult<any> = {
		content: [{ type: "text", text: errorMessage ? `${message}: ${errorMessage}` : `${message}.` }],
		details: {},
	};

	stream.push({
		type: "tool_execution_start",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		args: toolCall.arguments,
		intent: toolCall.intent,
	});
	stream.push({
		type: "tool_execution_end",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		result,
		isError: true,
	});

	const toolResultMessage: ToolResultMessage = {
		role: "toolResult",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		content: result.content,
		details: {},
		isError: true,
		timestamp: Date.now(),
	};

	stream.push({ type: "message_start", message: toolResultMessage });
	stream.push({ type: "message_end", message: toolResultMessage });

	return toolResultMessage;
}

function createSkippedToolResult(): AgentToolResult<any> {
	return {
		content: [{ type: "text", text: "Skipped due to queued user message." }],
		details: { terminationReason: "steering" },
	};
}

function normalizeToolResult<T>(result: AgentToolResult<T>, isError: boolean): AgentToolResult<T> {
	if (isError || result.content.some(content => content.type !== "text" || content.text.trim().length > 0)) {
		return result;
	}

	return {
		...result,
		content: [{ type: "text", text: emptyToolSuccess.trim() }],
	};
}

function retainedAssistant(message: AssistantMessage): AssistantMessage {
	if (!message.interruption) return message;
	const indices = new Set(message.interruption.completedContentIndices);
	const content = message.content.filter((_c, i) => indices.has(i));
	return {
		...message,
		content,
		interruption: { ...message.interruption, completedContentIndices: content.map((_c, i) => i) },
	};
}

function assistantEndEvent(message: AssistantMessage, config: AgentLoopConfig, signal?: AbortSignal): AgentEvent {
	if (message.stopReason === "error") {
		message.recoveryFailure ??= recoveryFailureForMessage(message);
		message.recoveryId = config.recovery?.id;
		if (config.recovery && message.interruption?.providerRetriesConsumed)
			config.recovery.counters.stream += message.interruption.providerRetriesConsumed;
		if (
			config.recovery?.canRetry(
				message.recoveryFailure,
				config.recovery.layerForFailure(message.recoveryFailure),
				signal,
			)
		) {
			config.recovery.deferOutput(message);
			return {
				type: "message_recovery",
				message: { ...retainedAssistant(message), stopReason: "toolUse", errorMessage: undefined },
			};
		}
	}
	if (message.stopReason === "aborted") message.recoveryId = config.recovery?.id;
	return { type: "message_end", message };
}

function recoveryFailureForMessage(
	message: AssistantMessage,
): import("@f5-sales-demo/pi-ai/utils/recovery").RecoveryFailure {
	const failure = classifyRecoveryFailure({
		message: message.errorMessage,
		providerFailureCode: message.providerFailureCode,
	});
	if (
		!message.providerFailureCode &&
		/Anthropic stream envelope error:|litellm\.MidStreamFallbackError/i.test(message.errorMessage ?? "")
	)
		return { ...failure, kind: "transient", stage: "stream", reason: "Response stream interrupted" };
	if (message.interruption && !message.providerFailureCode)
		return {
			...failure,
			kind: "transient",
			transport: message.interruption.transport,
			reason: "Response stream interrupted",
		};
	return failure;
}
