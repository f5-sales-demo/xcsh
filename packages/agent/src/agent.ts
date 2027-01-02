/** Agent class that uses the agent-loop directly.
 * No transport abstraction - calls streamSimple via the loop.
 */
import {
	type AnthropicRequestControls,
	type AssistantMessage,
	type AssistantMessageEvent,
	type CursorExecHandlers,
	type CursorToolResultHandler,
	type Effort,
	getBundledModel,
	type ImageContent,
	type Message,
	type Model,
	type ProviderSessionState,
	type ServiceTier,
	type SimpleStreamOptions,
	streamSimple,
	type TextContent,
	type ThinkingBudgets,
	type ToolChoice,
	type ToolResultMessage,
} from "@f5-sales-demo/pi-ai";
import { logger } from "@f5-sales-demo/pi-utils";
import { agentLoop, agentLoopContinue } from "./agent-loop";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentState,
	AgentTool,
	AgentToolContext,
	ContextCapacityPolicy,
	StreamFn,
	ToolCallContext,
} from "./types";

/**
 * Default convertToLlm: Keep only LLM-compatible messages, convert attachments.
 */
function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	return messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult");
}

function refreshToolChoiceForActiveTools(
	toolChoice: ToolChoice | undefined,
	tools: AgentContext["tools"] = [],
): ToolChoice | undefined {
	if (!toolChoice || typeof toolChoice === "string") {
		return toolChoice;
	}

	const toolName =
		toolChoice.type === "tool"
			? toolChoice.name
			: "function" in toolChoice
				? toolChoice.function.name
				: toolChoice.name;

	return tools.some(tool => tool.name === toolName) ? toolChoice : undefined;
}

export class AgentBusyError extends Error {
	constructor(
		message: string = "Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.",
	) {
		super(message);
		this.name = "AgentBusyError";
	}
}
type SessionToolProjection = (
	messages: readonly AgentMessage[],
	tools: AgentTool[],
) => { tools: AgentTool[]; instruction: string } | undefined;

export interface AgentOptions {
	beforeRecoveryRetry?: AgentLoopConfig["beforeRecoveryRetry"];
	getRecoveryOptions?: () => import("@f5-sales-demo/pi-ai/utils/recovery").RecoveryOptions;
	anthropicControls?: AnthropicRequestControls;
	initialState?: Partial<AgentState>;

	/**
	 * Converts AgentMessage[] to LLM-compatible Message[] before each LLM call.
	 * Default filters to user/assistant/toolResult and converts attachments.
	 */
	convertToLlm?: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;

	/**
	 * Optional transform applied to context before convertToLlm.
	 * Use for context pruning, injecting external context, etc.
	 */
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;

	/**
	 * Steering mode: "all" = send all steering messages at once, "one-at-a-time" = one per turn
	 */
	steeringMode?: "all" | "one-at-a-time";

	/**
	 * Follow-up mode: "all" = send all follow-up messages at once, "one-at-a-time" = one per turn
	 */
	followUpMode?: "all" | "one-at-a-time";

	/**
	 * When to interrupt tool execution for steering messages.
	 * - "immediate": check after each tool call (default)
	 * - "wait": defer steering until the current turn completes
	 */
	interruptMode?: "immediate" | "wait";

	/**
	 * API format for Kimi Code provider: "openai" or "anthropic" (default: "anthropic")
	 */
	kimiApiFormat?: "openai" | "anthropic";

	/** Hint that websocket transport should be preferred when supported by the provider implementation. */
	preferWebsockets?: boolean;

	/**
	 * Custom stream function (for proxy backends, etc.). Default uses streamSimple.
	 */
	streamFn?: StreamFn;

	/**
	 * Optional session identifier forwarded to LLM providers.
	 * Used by providers that support session-based caching (e.g., OpenAI Codex).
	 */
	sessionId?: string;
	/**
	 * Shared provider state map for session-scoped transport/session caches.
	 */
	providerSessionState?: Map<string, ProviderSessionState>;

	/**
	 * Resolves an API key dynamically for each LLM call.
	 * Useful for expiring tokens (e.g., GitHub Copilot OAuth).
	 */
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;

	/**
	 * Inspect or replace provider payloads before they are sent.
	 */
	onPayload?: SimpleStreamOptions["onPayload"];
	/** Observe the final provider payload after all transforms. Must not retain raw content. */
	onFinalPayload?: SimpleStreamOptions["onPayload"];
	/**
	 * Inspect assistant streaming events before they are emitted to subscribers.
	 * Use this when abort decisions must happen before buffered events continue flowing.
	 */
	onAssistantCheckpoint?: (message: AssistantMessage) => Promise<void>;
	onAssistantMessageEvent?: (message: AssistantMessage, event: AssistantMessageEvent) => void;
	/**
	 * Custom token budgets for thinking levels (token-based providers only).
	 */
	thinkingBudgets?: ThinkingBudgets;

	/**
	 * Sampling temperature for LLM calls. `undefined` uses provider default.
	 */
	temperature?: number;

	/** Additional sampling controls for providers that support them. */
	topP?: number;
	topK?: number;
	minP?: number;
	presencePenalty?: number;
	repetitionPenalty?: number;
	serviceTier?: ServiceTier;

	/**
	 * Maximum delay in milliseconds to wait for a retry when the server requests a long wait.
	 * If the server's requested delay exceeds this value, the request fails immediately,
	 * allowing higher-level retry logic to handle it with user visibility.
	 * Unset and zero leave server deadlines uncapped. An explicit positive cap
	 * terminates recovery when the requested delay exceeds it.
	 */
	maxRetryDelayMs?: number;

	/**
	 * Provides tool execution context, resolved per tool call.
	 * Use for late-bound UI or session state access.
	 */
	getToolContext?: (toolCall?: ToolCallContext) => AgentToolContext | undefined;

	/**
	 * Optional transform applied to tool call arguments before execution.
	 * Use for deobfuscating secrets or rewriting arguments.
	 */
	transformToolCallArguments?: (args: Record<string, unknown>, toolName: string) => Record<string, unknown>;

	/** Enable intent tracing schema injection/stripping in the harness. */
	intentTracing?: boolean;
	/** Dynamic tool choice override, resolved per LLM call. */
	getToolChoice?: () => ToolChoice | undefined;
	getPreparedToolCall?: AgentLoopConfig["getPreparedToolCall"];
	getPreparedTool?: AgentLoopConfig["getPreparedTool"];
	renderPreparedAnswer?: AgentLoopConfig["renderPreparedAnswer"];

	/**
	 * Cursor exec handlers for local tool execution.
	 */
	cursorExecHandlers?: CursorExecHandlers;

	/**
	 * Cursor tool result callback for exec tool responses.
	 */
	cursorOnToolResult?: CursorToolResultHandler;
}

export interface AgentPromptOptions {
	/** Explicit capability set for this prompt. */
	tools?: AgentContext["tools"];
	signal?: AbortSignal;
	toolFreeResponse?: AgentLoopConfig["toolFreeResponse"];
	preparedToolAnswer?: AgentLoopConfig["preparedToolAnswer"];
	preparedAnalysis?: AgentLoopConfig["preparedAnalysis"];
	preparedCallsOnChat?: AgentLoopConfig["preparedCallsOnChat"];
	continueAfterPreparedCalls?: AgentLoopConfig["continueAfterPreparedCalls"];
	/** Publish a host-prepared reply for this turn when it is still applicable. */
	preparedResponse?: AgentLoopConfig["preparedResponse"];
	responseMedia?: readonly import("@f5-sales-demo/pi-ai").OpenAIResponseMedia[];
	toolChoice?: ToolChoice;
	/**
	 * Raw provider "server tool" specs to append to THIS turn's request `tools`
	 * (e.g. Anthropic's `{type:"web_search_20250305", name:"web_search", max_uses:N}`).
	 * Injected via the provider `onPayload` seam so it touches only this turn — every
	 * other turn/session is unchanged. Empty/undefined ⇒ no-op.
	 */
	serverTools?: Record<string, unknown>[];
}

/**
 * Compose the per-turn `onPayload` seam: run the base (extension) hook first, then
 * append any per-turn server-tool specs to the request `tools`. Returns `undefined`
 * (a true no-op — the provider skips the hook entirely) when there's neither a base
 * hook nor server tools, so the default path is byte-identical to before.
 */
export function composeOnPayload(
	base: SimpleStreamOptions["onPayload"] | undefined,
	serverTools: Record<string, unknown>[] | undefined,
	final: SimpleStreamOptions["onPayload"] | undefined = undefined,
): SimpleStreamOptions["onPayload"] | undefined {
	const hasServerTools = Array.isArray(serverTools) && serverTools.length > 0;
	if (!base && !hasServerTools && !final) return undefined;
	return async (payload, model) => {
		let p = payload;
		if (base) {
			const replaced = await base(p, model);
			if (replaced !== undefined) p = replaced;
		}
		if (hasServerTools && p && typeof p === "object") {
			const params = p as { tools?: unknown[] };
			params.tools = [...(params.tools ?? []), ...serverTools];
		}
		if (final) {
			const replaced = await final(p, model);
			if (replaced !== undefined) p = replaced;
		}
		return p;
	};
}

/** Buffered Cursor tool result with text position at time of call */
interface CursorToolResultEntry {
	toolResult: ToolResultMessage;
	textLengthAtCall: number;
}

export class Agent {
	#state: AgentState = {
		systemPrompt: "",
		model: getBundledModel("google", "gemini-2.5-flash-lite-preview-06-17"),
		thinkingLevel: undefined,
		tools: [],
		messages: [],
		isStreaming: false,
		streamMessage: null,
		pendingToolCalls: new Set<string>(),
		error: undefined,
	};

	#listeners = new Set<(e: AgentEvent) => void>();
	#abortController?: AbortController;
	#getContextCapacityPolicy?: () => ContextCapacityPolicy | undefined;
	#convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	#contextMessages?: AgentLoopConfig["getContextMessages"];
	#applyFollowUpModelSelection?: () => Promise<boolean>;
	#runConversationTurn?: AgentLoopConfig["runConversationTurn"];
	#getProseToolRecovery?: AgentLoopConfig["getProseToolRecovery"];
	#transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	#sessionContextTransform?: (messages: AgentMessage[]) => AgentMessage[];
	#sessionToolProjection?: SessionToolProjection;
	#steeringQueue: AgentMessage[] = [];
	#steeringWaiters = new Set<() => void>();
	#followUpQueue: AgentMessage[] = [];
	#steeringMode: "all" | "one-at-a-time";
	#followUpMode: "all" | "one-at-a-time";
	#interruptMode: "immediate" | "wait";
	#sessionId?: string;
	#providerSessionState?: Map<string, ProviderSessionState>;
	#thinkingBudgets?: ThinkingBudgets;
	#temperature?: number;
	#topP?: number;
	#topK?: number;
	#minP?: number;
	#presencePenalty?: number;
	#repetitionPenalty?: number;
	#serviceTier?: ServiceTier;
	#anthropicControls: AnthropicRequestControls = {};
	#maxRetryDelayMs?: number;
	#getRecoveryOptions?: AgentOptions["getRecoveryOptions"];
	#beforeRecoveryRetry?: AgentOptions["beforeRecoveryRetry"];
	#getToolContext?: (toolCall?: ToolCallContext) => AgentToolContext | undefined;
	#cursorExecHandlers?: CursorExecHandlers;
	#cursorOnToolResult?: CursorToolResultHandler;
	#runningPrompt?: Promise<void>;
	#resolveRunningPrompt?: () => void;
	#kimiApiFormat?: "openai" | "anthropic";
	#preferWebsockets?: boolean;
	#transformToolCallArguments?: (args: Record<string, unknown>, toolName: string) => Record<string, unknown>;
	#intentTracing: boolean;
	#getToolChoice?: () => ToolChoice | undefined;
	#getPreparedToolCall?: AgentLoopConfig["getPreparedToolCall"];
	#getPreparedTool?: AgentLoopConfig["getPreparedTool"];
	#renderPreparedAnswer?: AgentLoopConfig["renderPreparedAnswer"];
	#onPayload?: SimpleStreamOptions["onPayload"];
	#onFinalPayload?: SimpleStreamOptions["onPayload"];
	#checkpointTimestamps = new Set<number>();
	#onAssistantCheckpoint?: (message: AssistantMessage) => Promise<void>;
	#onAssistantMessageEvent?: (message: AssistantMessage, event: AssistantMessageEvent) => void;

	/** Buffered Cursor tool results with text length at time of call (for correct ordering) */
	#cursorToolResultBuffer: CursorToolResultEntry[] = [];

	streamFn: StreamFn;
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;

	constructor(opts: AgentOptions = {}) {
		this.#state = { ...this.#state, ...opts.initialState };
		this.#convertToLlm = opts.convertToLlm || defaultConvertToLlm;
		this.#transformContext = opts.transformContext;
		this.#steeringMode = opts.steeringMode || "one-at-a-time";
		this.#followUpMode = opts.followUpMode || "one-at-a-time";
		this.#interruptMode = opts.interruptMode || "immediate";
		this.streamFn = opts.streamFn || streamSimple;
		this.#sessionId = opts.sessionId;
		this.#providerSessionState = opts.providerSessionState;
		this.#thinkingBudgets = opts.thinkingBudgets;
		this.#temperature = opts.temperature;
		this.#topP = opts.topP;
		this.#topK = opts.topK;
		this.#minP = opts.minP;
		this.#presencePenalty = opts.presencePenalty;
		this.#repetitionPenalty = opts.repetitionPenalty;
		this.#serviceTier = opts.serviceTier;
		this.#anthropicControls = opts.anthropicControls ?? {};
		this.#maxRetryDelayMs = opts.maxRetryDelayMs;
		this.#getRecoveryOptions = opts.getRecoveryOptions;
		this.#beforeRecoveryRetry = opts.beforeRecoveryRetry;
		this.getApiKey = opts.getApiKey;
		this.#onPayload = opts.onPayload;
		this.#onFinalPayload = opts.onFinalPayload;
		this.#getToolContext = opts.getToolContext;
		this.#cursorExecHandlers = opts.cursorExecHandlers;
		this.#cursorOnToolResult = opts.cursorOnToolResult;
		this.#kimiApiFormat = opts.kimiApiFormat;
		this.#preferWebsockets = opts.preferWebsockets;
		this.#transformToolCallArguments = opts.transformToolCallArguments;
		this.#intentTracing = opts.intentTracing === true;
		this.#getToolChoice = opts.getToolChoice;
		this.#getPreparedToolCall = opts.getPreparedToolCall;
		this.#getPreparedTool = opts.getPreparedTool;
		this.#renderPreparedAnswer = opts.renderPreparedAnswer;
		this.#onAssistantMessageEvent = opts.onAssistantMessageEvent;
		this.#onAssistantCheckpoint = opts.onAssistantCheckpoint;
	}

	/**
	 * Get the current session ID used for provider caching.
	 */
	get sessionId(): string | undefined {
		return this.#sessionId;
	}

	/**
	 * Set the session ID for provider caching.
	 * Call this when switching sessions (new session, branch, resume).
	 */
	set sessionId(value: string | undefined) {
		this.#sessionId = value;
	}

	/**
	 * Get provider-scoped mutable session state store.
	 */
	get providerSessionState(): Map<string, ProviderSessionState> | undefined {
		return this.#providerSessionState;
	}

	/**
	 * Set provider-scoped mutable session state store.
	 */
	set providerSessionState(value: Map<string, ProviderSessionState> | undefined) {
		this.#providerSessionState = value;
	}

	/**
	 * Get the current thinking budgets.
	 */
	get thinkingBudgets(): ThinkingBudgets | undefined {
		return this.#thinkingBudgets;
	}

	/**
	 * Set custom thinking budgets for token-based providers.
	 */
	set thinkingBudgets(value: ThinkingBudgets | undefined) {
		this.#thinkingBudgets = value;
	}

	/**
	 * Get the current sampling temperature.
	 */
	get temperature(): number | undefined {
		return this.#temperature;
	}

	/**
	 * Set sampling temperature for LLM calls. `undefined` uses provider default.
	 */
	set temperature(value: number | undefined) {
		this.#temperature = value;
	}

	get topP(): number | undefined {
		return this.#topP;
	}

	set topP(value: number | undefined) {
		this.#topP = value;
	}

	get topK(): number | undefined {
		return this.#topK;
	}

	set topK(value: number | undefined) {
		this.#topK = value;
	}

	get minP(): number | undefined {
		return this.#minP;
	}

	set minP(value: number | undefined) {
		this.#minP = value;
	}

	get presencePenalty(): number | undefined {
		return this.#presencePenalty;
	}

	set presencePenalty(value: number | undefined) {
		this.#presencePenalty = value;
	}

	get repetitionPenalty(): number | undefined {
		return this.#repetitionPenalty;
	}

	set repetitionPenalty(value: number | undefined) {
		this.#repetitionPenalty = value;
	}

	get anthropicControls(): AnthropicRequestControls {
		return this.#anthropicControls;
	}
	set anthropicControls(value: AnthropicRequestControls) {
		this.#anthropicControls = value;
	}

	get serviceTier(): ServiceTier | undefined {
		return this.#serviceTier;
	}

	set serviceTier(value: ServiceTier | undefined) {
		this.#serviceTier = value;
	}

	/**
	 * Get the current max retry delay in milliseconds.
	 */
	get maxRetryDelayMs(): number | undefined {
		return this.#maxRetryDelayMs;
	}

	/**
	 * Set the maximum delay to wait for server-requested retries.
	 * Set to 0 to disable the cap.
	 */
	set maxRetryDelayMs(value: number | undefined) {
		this.#maxRetryDelayMs = value;
	}

	get state(): AgentState {
		return this.#state;
	}

	subscribe(fn: (e: AgentEvent) => void): () => void {
		this.#listeners.add(fn);
		return () => this.#listeners.delete(fn);
	}

	setRecoveryRetryHandler(fn: NonNullable<AgentOptions["beforeRecoveryRetry"]>): void {
		this.#beforeRecoveryRetry = fn;
	}

	setRecoveryOptionsProvider(fn: NonNullable<AgentOptions["getRecoveryOptions"]>): void {
		this.#getRecoveryOptions = fn;
	}

	setAssistantCheckpointHandler(fn: (message: AssistantMessage) => Promise<void>): void {
		this.#onAssistantCheckpoint = fn;
	}

	setAssistantMessageEventInterceptor(
		fn: ((message: AssistantMessage, event: AssistantMessageEvent) => void) | undefined,
	): void {
		this.#onAssistantMessageEvent = fn;
	}

	emitExternalEvent(event: AgentEvent) {
		switch (event.type) {
			case "message_start":
			case "message_update":
				this.#state.streamMessage = event.message;
				break;
			case "assistant_checkpoint": {
				this.#checkpointTimestamps.add(event.message.timestamp);
				const index = this.#state.messages.findIndex(
					m => m.role === "assistant" && m.timestamp === event.message.timestamp,
				);
				if (index >= 0) this.#state.messages[index] = event.message;
				else this.appendMessage(event.message);
				break;
			}
			case "message_end": {
				this.#state.streamMessage = null;
				const index =
					event.message.role === "assistant" &&
					(this.#checkpointTimestamps.has(event.message.timestamp) || !!event.message.interruption)
						? this.#state.messages.findIndex(
								m => m.role === "assistant" && m.timestamp === event.message.timestamp,
							)
						: -1;
				if (index >= 0) this.#state.messages[index] = event.message;
				else this.appendMessage(event.message);
				this.#checkpointTimestamps.delete(event.message.timestamp);
				break;
			}
			case "tool_execution_start": {
				const pending = new Set(this.#state.pendingToolCalls);
				pending.add(event.toolCallId);
				this.#state.pendingToolCalls = pending;
				break;
			}
			case "tool_execution_end": {
				const pending = new Set(this.#state.pendingToolCalls);
				pending.delete(event.toolCallId);
				this.#state.pendingToolCalls = pending;
				break;
			}
		}

		this.#emit(event);
	}

	// State mutators
	setSystemPrompt(v: string) {
		this.#state.systemPrompt = v;
	}

	setModel(m: Model) {
		this.#state.model = m;
	}

	setThinkingLevel(l: Effort | undefined) {
		this.#state.thinkingLevel = l;
	}

	setSteeringMode(mode: "all" | "one-at-a-time") {
		this.#steeringMode = mode;
	}

	getSteeringMode(): "all" | "one-at-a-time" {
		return this.#steeringMode;
	}

	setFollowUpMode(mode: "all" | "one-at-a-time") {
		this.#followUpMode = mode;
	}

	getFollowUpMode(): "all" | "one-at-a-time" {
		return this.#followUpMode;
	}

	setInterruptMode(mode: "immediate" | "wait") {
		this.#interruptMode = mode;
	}

	getInterruptMode(): "immediate" | "wait" {
		return this.#interruptMode;
	}

	setTools(t: AgentTool<any>[]) {
		this.#state.tools = t;
	}

	replaceMessages(ms: AgentMessage[]) {
		this.#state.messages = ms.slice();
	}

	/** Install the owning session's model-context provider. It must not start work. */

	setFollowUpModelSelectionHandler(apply: () => Promise<boolean>): void {
		this.#applyFollowUpModelSelection = apply;
	}

	setProseToolRecovery(policy: AgentLoopConfig["getProseToolRecovery"]): void {
		this.#getProseToolRecovery = policy;
	}

	setConversationTurnScope(scope: AgentLoopConfig["runConversationTurn"]): void {
		this.#runConversationTurn = scope;
	}

	/** Compose the owning session's transient context before extension transforms. */
	setSessionContextTransform(transform: (messages: AgentMessage[]) => AgentMessage[]): () => void {
		this.#sessionContextTransform = transform;
		return () => {
			if (this.#sessionContextTransform === transform) this.#sessionContextTransform = undefined;
		};
	}

	/** Limit the tools available for an individual request without changing session tool registration. */
	setSessionToolProjection(project: SessionToolProjection): () => void {
		this.#sessionToolProjection = project;
		return () => {
			if (this.#sessionToolProjection === project) this.#sessionToolProjection = undefined;
		};
	}

	setContextMessagesProvider(provider?: AgentLoopConfig["getContextMessages"]): () => void {
		this.#contextMessages = provider;
		return () => {
			if (this.#contextMessages === provider) this.#contextMessages = undefined;
		};
	}

	appendMessage(m: AgentMessage) {
		this.#state.messages = [...this.#state.messages, m];
	}

	popMessage(): AgentMessage | undefined {
		const messages = this.#state.messages.slice(0, -1);
		const removed = this.#state.messages.at(-1);
		this.#state.messages = messages;

		if (removed && this.#state.streamMessage === removed) {
			this.#state.streamMessage = null;
		}

		return removed;
	}

	/**
	 * Queue a steering message to interrupt the agent mid-run.
	 * Delivered after current tool execution, skips remaining tools.
	 */
	steer(m: AgentMessage) {
		this.#steeringQueue.push(m);
		for (const wake of this.#steeringWaiters) wake();
	}

	/** Wake when steering is queued, leaving the message for the agent loop to consume. */
	waitForSteering(signal: AbortSignal): Promise<void> {
		if (this.#steeringQueue.length || signal.aborted) return Promise.resolve();
		return new Promise<void>(resolve => {
			const wake = () => {
				this.#steeringWaiters.delete(wake);
				signal.removeEventListener("abort", wake);
				resolve();
			};
			this.#steeringWaiters.add(wake);
			signal.addEventListener("abort", wake, { once: true });
		});
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 */
	followUp(m: AgentMessage) {
		this.#followUpQueue.push(m);
	}

	clearSteeringQueue() {
		this.#steeringQueue = [];
	}

	clearFollowUpQueue() {
		this.#followUpQueue = [];
	}

	clearAllQueues(keep?: (message: AgentMessage) => boolean) {
		this.#steeringQueue = keep ? this.#steeringQueue.filter(keep) : [];
		this.#followUpQueue = keep ? this.#followUpQueue.filter(keep) : [];
	}

	setContextCapacityPolicy(provider: () => ContextCapacityPolicy | undefined): void {
		this.#getContextCapacityPolicy = provider;
	}

	get queuedContextMessages(): readonly AgentMessage[] {
		return [...this.#steeringQueue, ...this.#followUpQueue];
	}

	hasQueuedMessages(): boolean {
		return this.#steeringQueue.length > 0 || this.#followUpQueue.length > 0;
	}

	#dequeueSteeringMessages(): AgentMessage[] {
		if (this.#steeringMode === "one-at-a-time") {
			if (this.#steeringQueue.length > 0) {
				const first = this.#steeringQueue[0];
				this.#steeringQueue = this.#steeringQueue.slice(1);
				return [first];
			}
			return [];
		}
		const steering = this.#steeringQueue.slice();
		this.#steeringQueue = [];
		return steering;
	}

	#dequeueFollowUpMessages(): AgentMessage[] {
		if (this.#followUpMode === "one-at-a-time") {
			if (this.#followUpQueue.length > 0) {
				const first = this.#followUpQueue[0];
				this.#followUpQueue = this.#followUpQueue.slice(1);
				return [first];
			}
			return [];
		}
		const followUp = this.#followUpQueue.slice();
		this.#followUpQueue = [];
		return followUp;
	}

	/**
	 * Remove and return the last steering message from the queue (LIFO).
	 * Used by dequeue keybinding.
	 */
	popLastSteer(): AgentMessage | undefined {
		return this.#steeringQueue.pop();
	}

	/**
	 * Remove and return the last follow-up message from the queue (LIFO).
	 * Used by dequeue keybinding.
	 */
	popLastFollowUp(): AgentMessage | undefined {
		return this.#followUpQueue.pop();
	}

	clearMessages() {
		this.#state.messages = [];
	}

	abort(reason?: unknown) {
		this.#abortController?.abort(reason);
	}

	waitForIdle(): Promise<void> {
		return this.#runningPrompt ?? Promise.resolve();
	}

	reset() {
		this.#state.messages = [];
		this.#state.isStreaming = false;
		this.#state.streamMessage = null;
		this.#state.pendingToolCalls = new Set<string>();
		this.#state.error = undefined;
		this.#steeringQueue = [];
		this.#followUpQueue = [];
	}

	/** Send a prompt with an AgentMessage */
	async prompt(message: AgentMessage | AgentMessage[], options?: AgentPromptOptions): Promise<void>;
	async prompt(input: string, options?: AgentPromptOptions): Promise<void>;
	async prompt(input: string, images?: ImageContent[], options?: AgentPromptOptions): Promise<void>;
	async prompt(
		input: string | AgentMessage | AgentMessage[],
		imagesOrOptions?: ImageContent[] | AgentPromptOptions,
		options?: AgentPromptOptions,
	) {
		if (this.#state.isStreaming) {
			throw new AgentBusyError();
		}

		const model = this.#state.model;
		if (!model) throw new Error("No model configured");

		let msgs: AgentMessage[];
		let promptOptions: AgentPromptOptions | undefined;
		let images: ImageContent[] | undefined;

		if (Array.isArray(input)) {
			msgs = input;
			promptOptions = imagesOrOptions as AgentPromptOptions | undefined;
		} else if (typeof input === "string") {
			if (Array.isArray(imagesOrOptions)) {
				images = imagesOrOptions;
				promptOptions = options;
			} else {
				promptOptions = imagesOrOptions;
			}
			const content: Array<TextContent | ImageContent> = [{ type: "text", text: input }];
			if (images && images.length > 0) {
				content.push(...images);
			}
			msgs = [
				{
					role: "user",
					content,
					timestamp: Date.now(),
				},
			];
		} else {
			msgs = [input];
			promptOptions = imagesOrOptions as AgentPromptOptions | undefined;
		}

		await this.#runLoop(msgs, promptOptions);
	}

	/**
	 * Continue from current context (used for retries and resuming queued messages).
	 */
	async continue(options?: Pick<AgentPromptOptions, "tools">) {
		if (this.#state.isStreaming) {
			throw new AgentBusyError();
		}

		const messages = this.#state.messages;
		if (messages.length === 0) {
			throw new Error("No messages to continue from");
		}
		if (messages[messages.length - 1].role === "assistant") {
			const queuedSteering = this.#dequeueSteeringMessages();
			if (queuedSteering.length > 0) {
				await this.#runLoop(queuedSteering, { ...options, skipInitialSteeringPoll: true });
				return;
			}

			const queuedFollowUp = this.#dequeueFollowUpMessages();
			if (queuedFollowUp.length > 0) {
				await this.#runLoop(queuedFollowUp, options);
				return;
			}

			throw new Error("Cannot continue from message role: assistant");
		}

		await this.#runLoop(undefined, options);
	}

	/**
	 * Run the agent loop.
	 * If messages are provided, starts a new conversation turn with those messages.
	 * Otherwise, continues from existing context.
	 */
	async #runLoop(messages?: AgentMessage[], options?: AgentPromptOptions & { skipInitialSteeringPoll?: boolean }) {
		const model = this.#state.model;
		if (!model) throw new Error("No model configured");

		let skipInitialSteeringPoll = options?.skipInitialSteeringPoll === true;

		const { promise, resolve } = Promise.withResolvers<void>();
		this.#runningPrompt = promise;
		this.#resolveRunningPrompt = resolve;

		this.#abortController = new AbortController();
		this.#state.isStreaming = true;
		this.#state.streamMessage = null;
		this.#state.error = undefined;

		// Clear Cursor tool result buffer at start of each run
		this.#cursorToolResultBuffer = [];

		const reasoning = this.#state.thinkingLevel;

		const { context, config } = logger.ttftAttr("ttft.runloop-setup", () => {
			const context: AgentContext = {
				systemPrompt: this.#state.systemPrompt,
				messages: this.#state.messages.slice(),
				tools: options?.tools ?? this.#state.tools,
			};

			const cursorOnToolResult =
				this.#cursorExecHandlers || this.#cursorOnToolResult
					? async (message: ToolResultMessage) => {
							let finalMessage = message;
							if (this.#cursorOnToolResult) {
								try {
									const updated = await this.#cursorOnToolResult(message);
									if (updated) {
										finalMessage = updated;
									}
								} catch {}
							}
							// Buffer tool result with current text length for correct ordering later.
							// Cursor executes tools server-side during streaming, so the assistant message
							// already incorporates results. We buffer here and emit in correct order
							// when the assistant message ends.
							const textLength = this.#getAssistantTextLength(this.#state.streamMessage);
							this.#cursorToolResultBuffer.push({ toolResult: finalMessage, textLengthAtCall: textLength });
							return finalMessage;
						}
					: undefined;

			let projectedTools: AgentTool[] | undefined;
			const getToolChoice = () => {
				const directive = this.#getToolChoice?.();
				return projectedTools
					? refreshToolChoiceForActiveTools(directive ?? options?.toolChoice, projectedTools)
					: (directive ??
							refreshToolChoiceForActiveTools(options?.toolChoice, options?.tools ?? this.#state.tools));
			};

			const config: AgentLoopConfig = {
				...this.#anthropicControls,
				responseMedia: options?.responseMedia,
				preparedResponse: options?.preparedResponse,
				preparedAnalysis: options?.preparedAnalysis,
				preparedToolAnswer: options?.preparedToolAnswer,
				preparedCallsOnChat: options?.preparedCallsOnChat,
				continueAfterPreparedCalls: options?.continueAfterPreparedCalls,
				model,
				getContextCapacityPolicy: this.#getContextCapacityPolicy,
				reasoning,
				temperature: this.#temperature,
				topP: this.#topP,
				topK: this.#topK,
				minP: this.#minP,
				presencePenalty: this.#presencePenalty,
				repetitionPenalty: this.#repetitionPenalty,
				serviceTier: this.#serviceTier,
				interruptMode: this.#interruptMode,
				sessionId: this.#sessionId,
				providerSessionState: this.#providerSessionState,
				thinkingBudgets: this.#thinkingBudgets,
				maxRetryDelayMs: this.#maxRetryDelayMs,
				recoveryOptions: this.#getRecoveryOptions?.(),
				getRecoveryOptions: this.#getRecoveryOptions,
				beforeRecoveryRetry: this.#beforeRecoveryRetry,
				getRecoveryModel: () => ({ model: this.#state.model, reasoning: this.#state.thinkingLevel }),
				kimiApiFormat: this.#kimiApiFormat,
				preferWebsockets: this.#preferWebsockets,
				convertToLlm: this.#convertToLlm,
				getContextMessages: messages => this.#contextMessages?.(messages) ?? [],
				transformContext: async (messages, signal) => {
					const prepared = this.#sessionContextTransform?.(messages) ?? messages;
					return this.#transformContext ? this.#transformContext(prepared, signal) : prepared;
				},
				// Per-turn: compose the extension hook with any server-tool injection for
				// THIS prompt (e.g. Office "Search the web"). No-op when neither is present.
				onPayload: composeOnPayload(
					this.#onPayload,
					options?.serverTools,
					this.#onFinalPayload
						? (payload, payloadModel) => this.#onFinalPayload?.(payload, payloadModel ?? model)
						: undefined,
				),
				getApiKey: this.getApiKey,
				getToolContext: this.#getToolContext,
				syncContextBeforeModelCall: async context => {
					if (this.#listeners.size > 0) {
						await Bun.sleep(0);
					}
					const tools = options?.tools ?? this.#state.tools;
					const projection = this.#sessionToolProjection?.(context.messages, tools);
					projectedTools = projection?.tools;
					context.tools = projectedTools ?? tools;
					context.restrictToolCalls = !!projection;
					context.systemPrompt = projection
						? `${this.#state.systemPrompt}

${projection.instruction}`
						: this.#state.systemPrompt;
				},
				cursorExecHandlers: this.#cursorExecHandlers,
				cursorOnToolResult,
				transformToolCallArguments: this.#transformToolCallArguments,
				intentTracing: this.#intentTracing,
				onAssistantMessageEvent: this.#onAssistantMessageEvent,
				onAssistantCheckpoint: this.#onAssistantCheckpoint,
				getToolChoice,
				toolFreeResponse: options?.serverTools?.length ? undefined : options?.toolFreeResponse,
				getProseToolRecovery: this.#getProseToolRecovery,
				getPreparedToolCall: this.#getPreparedToolCall,
				getPreparedTool: options?.tools
					? name => options.tools?.find(tool => tool.name === name)
					: this.#getPreparedTool,
				renderPreparedAnswer: this.#renderPreparedAnswer,
				waitForSteeringMessages: signal => this.waitForSteering(signal),
				restoreSteeringMessages: messages => {
					this.#steeringQueue.unshift(...messages);
				},
				getSteeringMessages: async () => {
					if (skipInitialSteeringPoll) {
						skipInitialSteeringPoll = false;
						return [];
					}
					return this.#dequeueSteeringMessages();
				},
				getFollowUpMessages: async () => this.#dequeueFollowUpMessages(),
				prepareFollowUp: this.#applyFollowUpModelSelection
					? async () => {
							if (!(await this.#applyFollowUpModelSelection?.()) || !this.#state.model) return undefined;
							return {
								...this.#anthropicControls,
								model: this.#state.model,
								reasoning: this.#state.thinkingLevel,
							};
						}
					: undefined,
				runConversationTurn: this.#runConversationTurn,
			};

			return { context, config };
		});

		let partial: AgentMessage | null = null;

		try {
			const signal = options?.signal
				? AbortSignal.any([options.signal, this.#abortController.signal])
				: this.#abortController.signal;
			const stream = messages
				? agentLoop(messages, context, config, signal, this.streamFn)
				: agentLoopContinue(context, config, signal, this.streamFn);

			for await (const event of stream) {
				// Update internal state based on events
				switch (event.type) {
					case "message_start":
						partial = event.message;
						this.#state.streamMessage = event.message;
						break;

					case "message_update":
						partial = event.message;
						this.#state.streamMessage = event.message;
						break;

					case "assistant_checkpoint": {
						this.#checkpointTimestamps.add(event.message.timestamp);
						const index = this.#state.messages.findIndex(
							m => m.role === "assistant" && m.timestamp === event.message.timestamp,
						);
						if (index >= 0) this.#state.messages[index] = event.message;
						else this.appendMessage(event.message);
						break;
					}
					case "message_recovery": {
						partial = null;
						this.#state.streamMessage = null;
						const index = this.#state.messages.findIndex(
							m => m.role === "assistant" && m.timestamp === event.message.timestamp,
						);
						if (index >= 0) {
							if (event.message.content.length) this.#state.messages[index] = event.message;
							else this.#state.messages.splice(index, 1);
						} else if (event.message.content.length) this.appendMessage(event.message);
						break;
					}
					case "message_end":
						partial = null;
						// Check if this is an assistant message with buffered Cursor tool results.
						// If so, split the message to emit tool results at the correct position.
						if (event.message.role === "assistant" && this.#cursorToolResultBuffer.length > 0) {
							this.#emitCursorSplitAssistantMessage(event.message as AssistantMessage);
							continue; // Skip default emit - split method handles everything
						}
						this.#state.streamMessage = null;
						if (event.message.role === "assistant") {
							const index =
								this.#checkpointTimestamps.has(event.message.timestamp) || event.message.interruption
									? this.#state.messages.findIndex(
											m => m.role === "assistant" && m.timestamp === event.message.timestamp,
										)
									: -1;
							const message = event.message.interruption
								? {
										...event.message,
										content: event.message.content.filter(
											(_c, i) =>
												event.message.role === "assistant" &&
												event.message.interruption!.completedContentIndices.includes(i),
										),
									}
								: event.message;
							if (index >= 0) this.#state.messages[index] = message;
							else this.appendMessage(message);
						} else this.appendMessage(event.message);
						this.#checkpointTimestamps.delete(event.message.timestamp);
						break;

					case "tool_execution_start": {
						const s = new Set(this.#state.pendingToolCalls);
						s.add(event.toolCallId);
						this.#state.pendingToolCalls = s;
						break;
					}

					case "tool_execution_end": {
						const s = new Set(this.#state.pendingToolCalls);
						s.delete(event.toolCallId);
						this.#state.pendingToolCalls = s;
						break;
					}

					case "turn_end":
						if (event.message.role === "assistant" && (event.message as any).errorMessage) {
							this.#state.error = (event.message as any).errorMessage;
						}
						break;

					case "agent_end":
						this.#state.isStreaming = false;
						this.#state.streamMessage = null;
						break;
				}

				// Emit to listeners
				this.#emit(event);
			}

			// Handle any remaining partial message
			if (partial && partial.role === "assistant" && partial.content.length > 0) {
				const onlyEmpty = !partial.content.some(
					c =>
						(c.type === "thinking" && c.thinking.trim().length > 0) ||
						(c.type === "text" && c.text.trim().length > 0) ||
						(c.type === "toolCall" && c.name.trim().length > 0),
				);
				if (!onlyEmpty) {
					this.appendMessage(partial);
				} else {
					if (this.#abortController?.signal.aborted) {
						throw new Error("Request was aborted");
					}
				}
			}
		} catch (err: any) {
			const errorMsg: AgentMessage = {
				role: "assistant",
				content: [{ type: "text", text: "" }],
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
				stopReason: this.#abortController?.signal.aborted ? "aborted" : "error",
				errorMessage: err?.message || String(err),
				timestamp: Date.now(),
			} as AgentMessage;

			this.appendMessage(errorMsg);
			this.#state.error = err?.message || String(err);
			this.#emit({ type: "agent_end", messages: [errorMsg] });
		} finally {
			this.#state.isStreaming = false;
			this.#state.streamMessage = null;
			this.#state.pendingToolCalls = new Set<string>();
			this.#abortController = undefined;
			this.#resolveRunningPrompt?.();
			this.#runningPrompt = undefined;
			this.#resolveRunningPrompt = undefined;
		}
	}

	#emit(e: AgentEvent) {
		for (const listener of this.#listeners) {
			listener(e);
		}
	}

	/** Calculate total text length from an assistant message's content blocks */
	#getAssistantTextLength(message: AgentMessage | null): number {
		if (message?.role !== "assistant" || !Array.isArray(message.content)) {
			return 0;
		}
		let length = 0;
		for (const block of message.content) {
			if (block.type === "text") {
				length += (block as TextContent).text.length;
			}
		}
		return length;
	}

	/**
	 * Emit a Cursor assistant message split around tool results.
	 * This fixes the ordering issue where tool results appear after the full explanation.
	 *
	 * Output order: Assistant(preamble) -> ToolResults -> Assistant(continuation)
	 */
	#emitCursorSplitAssistantMessage(assistantMessage: AssistantMessage): void {
		const buffer = this.#cursorToolResultBuffer;
		this.#cursorToolResultBuffer = [];

		if (buffer.length === 0) {
			// No tool results, emit normally
			this.#state.streamMessage = null;
			this.appendMessage(assistantMessage);
			this.#emit({ type: "message_end", message: assistantMessage });
			return;
		}

		// Find the split point: minimum text length at first tool call
		const splitPoint = Math.min(...buffer.map(r => r.textLengthAtCall));

		// Extract text content from assistant message
		const content = assistantMessage.content;
		let fullText = "";
		for (const block of content) {
			if (block.type === "text") {
				fullText += block.text;
			}
		}

		// If no text or split point is 0 or at/past end, don't split
		if (fullText.length === 0 || splitPoint <= 0 || splitPoint >= fullText.length) {
			// Emit assistant message first, then tool results (original behavior but with buffered results)
			this.#state.streamMessage = null;
			this.appendMessage(assistantMessage);
			this.#emit({ type: "message_end", message: assistantMessage });

			// Emit buffered tool results
			for (const { toolResult } of buffer) {
				this.#emit({ type: "message_start", message: toolResult });
				this.appendMessage(toolResult);
				this.#emit({ type: "message_end", message: toolResult });
			}
			return;
		}

		// Split the text
		const preambleText = fullText.slice(0, splitPoint);
		const continuationText = fullText.slice(splitPoint);

		// Create preamble message (text before tools)
		const preambleContent = content.map(block => {
			if (block.type === "text") {
				return { ...block, text: preambleText };
			}
			return block;
		});
		const preambleMessage: AssistantMessage = {
			...assistantMessage,
			content: preambleContent,
		};

		// Emit preamble
		this.#state.streamMessage = null;
		this.appendMessage(preambleMessage);
		this.#emit({ type: "message_end", message: preambleMessage });

		// Emit buffered tool results
		for (const { toolResult } of buffer) {
			this.#emit({ type: "message_start", message: toolResult });
			this.appendMessage(toolResult);
			this.#emit({ type: "message_end", message: toolResult });
		}

		// Emit continuation message (text after tools) if non-empty
		const trimmedContinuation = continuationText.trim();
		if (trimmedContinuation.length > 0) {
			// Create continuation message with only text content (no thinking/toolCalls)
			const continuationContent: TextContent[] = [{ type: "text", text: continuationText }];
			const continuationMessage: AssistantMessage = {
				...assistantMessage,
				content: continuationContent,
				// Zero out usage for continuation since it's part of same response
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			this.#emit({ type: "message_start", message: continuationMessage });
			this.appendMessage(continuationMessage);
			this.#emit({ type: "message_end", message: continuationMessage });
		}
	}
}
