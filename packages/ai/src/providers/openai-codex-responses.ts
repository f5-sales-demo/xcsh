import * as os from "node:os";
import {
	$env,
	$flag,
	abortableSleep,
	asRecord,
	logger,
	readSseJson,
	structuredCloneJSON,
} from "@f5-sales-demo/pi-utils";
import type OpenAI from "openai";
import type {
	ResponseFunctionToolCall,
	ResponseInput,
	ResponseInputContent,
	ResponseInputImage,
	ResponseInputText,
	ResponseOutputMessage,
	ResponseReasoningItem,
} from "openai/resources/responses/responses";
import packageJson from "../../package.json" with { type: "json" };
import type { ReasoningEffort } from "../model-thinking";
import { calculateCost } from "../models";
import { isUsageLimitError } from "../rate-limit-utils";
import { getEnvApiKey } from "../stream";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	isSpecialServiceTier,
	type Model,
	type ProviderSessionState,
	type ServiceTier,
	type StreamFunction,
	type StreamOptions,
	type TextContent,
	type ThinkingContent,
	type Tool,
	type ToolCall,
	type ToolChoice,
} from "../types";
import {
	createOpenAIResponsesHistoryPayload,
	getOpenAIResponsesHistoryItems,
	getOpenAIResponsesHistoryPayload,
	normalizeResponsesToolCallId,
} from "../utils";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { finalizeErrorMessage, type RawHttpRequestDump } from "../utils/http-inspector";
import { getOpenAIStreamIdleTimeoutMs } from "../utils/idle-iterator";
import { parseStreamingJson } from "../utils/json-parse";
import { retryProviderRequest } from "../utils/provider-retry";
import { attachRecoveryFailure, classifyRecoveryFailure, type RecoveryState } from "../utils/recovery";
import { isTransportClosureError } from "../utils/retry";
import { adaptSchemaForStrict, NO_STRICT } from "../utils/schema";
import {
	CODEX_BASE_URL,
	getCodexAccountId,
	OPENAI_HEADER_VALUES,
	OPENAI_HEADERS,
	URL_PATHS,
} from "./openai-codex/constants";
import {
	type CodexAcceptedSteer,
	type CodexSteerAck,
	CodexSteerPump,
	planSteeredRequest,
} from "./openai-codex/live-steering";
import {
	type CodexRequestOptions,
	type InputItem,
	type RequestBody,
	transformRequestBody,
} from "./openai-codex/request-transformer";
import { parseCodexError } from "./openai-codex/response-handler";
import { convertConversationMessages, convertTools as convertResponsesTools } from "./openai-responses";
import {
	convertResponsesInputContent,
	encodeTextSignatureV1,
	mapOpenAIResponsesStopReason,
	parseTextSignature,
	resolveAssistantMessagePhase,
} from "./openai-responses-shared";
import { validateFinalResponsesRequest } from "./sol-request-boundary";
import { transformMessages } from "./transform-messages";

export interface OpenAICodexResponsesOptions extends StreamOptions {
	reasoning?: ReasoningEffort;
	reasoningSummary?: "none" | "auto" | "concise" | "detailed" | null;
	textVerbosity?: "low" | "medium" | "high";
	include?: string[];
	codexMode?: boolean;
	toolChoice?: ToolChoice;
	preferWebsockets?: boolean;
	serviceTier?: ServiceTier;
}

export const CODEX_INSTRUCTIONS = `You are an expert coding assistant operating inside pi, a coding agent harness.`;

export interface CodexSystemPrompt {
	instructions: string;
	developerMessages: string[];
}

export function buildCodexSystemPrompt(args: { userSystemPrompt?: string }): CodexSystemPrompt {
	const { userSystemPrompt } = args;
	const developerMessages: string[] = [];

	if (userSystemPrompt && userSystemPrompt.trim().length > 0) {
		developerMessages.push(userSystemPrompt.trim());
	}

	return {
		instructions: CODEX_INSTRUCTIONS,
		developerMessages,
	};
}

const CODEX_DEBUG = $flag("PI_CODEX_DEBUG");
const CODEX_MAX_RETRIES = 5;
const CODEX_RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const CODEX_RETRY_DELAY_MS = 500;
const CODEX_WEBSOCKET_CONNECT_TIMEOUT_MS = 15000;
const CODEX_WEBSOCKET_IDLE_TIMEOUT_MS = 300000;
const CODEX_WEBSOCKET_FIRST_EVENT_TIMEOUT_MS = 15000;
const CODEX_WEBSOCKET_RETRY_BUDGET = CODEX_MAX_RETRIES;
const CODEX_WEBSOCKET_TRANSPORT_ERROR_PREFIX = "Codex websocket transport error";
const CODEX_RETRYABLE_EVENT_CODES = new Set(["model_error", "server_error", "internal_error"]);
const CODEX_RETRYABLE_EVENT_MESSAGE =
	/processing your request|retry your request|temporar(?:y|ily)|overloaded|service.?unavailable|internal error|server error/i;
const CODEX_PROVIDER_SESSION_STATE_KEY = "openai-codex-responses";
const X_CODEX_TURN_STATE_HEADER = "x-codex-turn-state";
const X_MODELS_ETAG_HEADER = "x-models-etag";
const X_REASONING_INCLUDED_HEADER = "x-reasoning-included";
/** Connection-level websocket failures that should immediately fall back to SSE without retrying. */
const CODEX_WEBSOCKET_FATAL_PATTERNS = ["websocket error:", "websocket closed before open", "connection timeout"];
/** Max total time to spend retrying 429s with server-provided delays (5 minutes). */
const CODEX_RATE_LIMIT_BUDGET_MS = 5 * 60 * 1000;

type CodexTransport = "sse" | "websocket";
type CodexCustomToolCall = {
	type: "custom_tool_call";
	id: string;
	call_id: string;
	name: string;
	input: string;
	namespace?: string;
};
type CodexEventItem = ResponseReasoningItem | ResponseOutputMessage | ResponseFunctionToolCall | CodexCustomToolCall;
type CodexOutputBlock = ThinkingContent | TextContent | (ToolCall & { partialJson: string });

type CodexWebSocketSessionState = {
	acceptedSteering?: CodexAcceptedSteer[];
	disableWebsocket: boolean;
	lastRequest?: RequestBody;
	lastResponseId?: string;
	lastResponseItems?: InputItem[];
	canAppend: boolean;
	turnState?: string;
	modelsEtag?: string;
	reasoningIncluded?: boolean;
	connection?: CodexWebSocketConnection;
	lastTransport?: CodexTransport;
	fallbackCount: number;
	lastFallbackAt?: number;
	prewarmed: boolean;
};

interface CodexProviderSessionState extends ProviderSessionState {
	webSocketSessions: Map<string, CodexWebSocketSessionState>;
	webSocketPublicToPrivate: Map<string, string>;
}

interface CodexRequestContext {
	model: Model<"openai-codex-responses">;
	grammarToolInputProperties?: Map<string, string>;
	apiKey: string;
	accountId: string;
	baseUrl: string;
	url: string;
	requestHeaders: Record<string, string>;
	providerSessionState?: CodexProviderSessionState;
	websocketState?: CodexWebSocketSessionState;
	transformedBody: RequestBody;
	rawRequestDump: RawHttpRequestDump;
}

interface CodexRequestSetup {
	requestSignal: AbortSignal;
	requestAbortController: AbortController;
}

interface CodexWebSocketRequestState {
	usedContinuation: boolean;
	connection?: CodexWebSocketConnection;
}

interface CodexStreamRuntime {
	stagedEvents: AssistantMessageEvent[];
	firstTransportFailure?: unknown;
	websocketRequestState?: CodexWebSocketRequestState;
	continuationRecoveryAttempt: number;
	sawResponseAccepted: boolean;
	sawOutputEvent: boolean;
	grammarToolInputProperties?: Map<string, string>;
	eventStream: AsyncGenerator<Record<string, unknown>>;
	requestBodyForState: RequestBody;
	transport: CodexTransport;
	websocketState?: CodexWebSocketSessionState;
	currentItem: CodexEventItem | null;
	outputSlots: Map<number, { item: CodexEventItem | null; block: CodexOutputBlock | null; index: number }>;
	currentIndex: number;
	completedItemIds: Set<string>;
	completedContentIndices: Set<number>;
	currentBlock: CodexOutputBlock | null;
	nativeOutputItems: Array<Record<string, unknown>>;
	websocketStreamRetries: number;
	providerRetryAttempt: number;
	transportRestartAttempt: number;
	sawReplayUnsafeActivity: boolean;
	sawUnconfirmedServerWork?: boolean;
	sawTerminalEvent: boolean;
	canSafelyReplayWebsocketOverSse: boolean;
}

interface CodexStreamProcessingContext {
	runtime?: CodexStreamRuntime;
	model: Model<"openai-codex-responses">;
	output: AssistantMessage;
	stream: AssistantMessageEventStream;
	options: OpenAICodexResponsesOptions | undefined;
	requestSetup: CodexRequestSetup;
	requestContext: CodexRequestContext;
	startTime: number;
	firstTokenTime?: number;
}

interface CodexStreamCompletion {
	firstTokenTime?: number;
}

function parseCodexNonNegativeInteger(value: string | undefined, fallback: number): number {
	if (!value) return fallback;
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed < 0) return fallback;
	return Math.trunc(parsed);
}

function parseCodexPositiveInteger(value: string | undefined, fallback: number): number {
	if (!value) return fallback;
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
	return Math.trunc(parsed);
}

function isCodexWebSocketEnvEnabled(): boolean {
	return $flag("PI_CODEX_WEBSOCKET");
}

function getCodexWebSocketRetryBudget(): number {
	return parseCodexNonNegativeInteger($env.PI_CODEX_WEBSOCKET_RETRY_BUDGET, CODEX_WEBSOCKET_RETRY_BUDGET);
}

function getCodexWebSocketRetryDelayMs(retry: number): number {
	const baseDelay = parseCodexPositiveInteger($env.PI_CODEX_WEBSOCKET_RETRY_DELAY_MS, CODEX_RETRY_DELAY_MS);
	return baseDelay * Math.max(1, retry);
}

function getCodexWebSocketIdleTimeoutMs(): number {
	return parseCodexPositiveInteger($env.PI_CODEX_WEBSOCKET_IDLE_TIMEOUT_MS, CODEX_WEBSOCKET_IDLE_TIMEOUT_MS);
}

function getCodexWebSocketFirstEventTimeoutMs(): number {
	return parseCodexPositiveInteger(
		$env.PI_CODEX_WEBSOCKET_FIRST_EVENT_TIMEOUT_MS,
		Math.min(CODEX_WEBSOCKET_FIRST_EVENT_TIMEOUT_MS, getCodexWebSocketIdleTimeoutMs()),
	);
}

function createCodexProviderSessionState(): CodexProviderSessionState {
	const state: CodexProviderSessionState = {
		webSocketSessions: new Map(),
		webSocketPublicToPrivate: new Map(),
		close: () => {
			for (const session of state.webSocketSessions.values()) {
				session.connection?.close("session_disposed");
			}
			state.webSocketSessions.clear();
			state.webSocketPublicToPrivate.clear();
		},
	};
	return state;
}

function getCodexProviderSessionState(
	providerSessionState: Map<string, ProviderSessionState> | undefined,
): CodexProviderSessionState | undefined {
	if (!providerSessionState) return undefined;
	const existing = providerSessionState.get(CODEX_PROVIDER_SESSION_STATE_KEY) as CodexProviderSessionState | undefined;
	if (existing) return existing;
	const created = createCodexProviderSessionState();
	providerSessionState.set(CODEX_PROVIDER_SESSION_STATE_KEY, created);
	return created;
}

function createCodexWebSocketTransportError(
	message: string,
	stage: "connection" | "stream" = "stream",
	cause?: unknown,
): Error {
	const error = Object.assign(new Error(`${CODEX_WEBSOCKET_TRANSPORT_ERROR_PREFIX}: ${message}`, { cause }), {
		transport: "websocket",
		codexTransportInterruption: message.startsWith("websocket closed")
			? "socket_closed"
			: message.includes("timeout waiting")
				? "idle_timeout"
				: undefined,
	});
	const failure = classifyRecoveryFailure(error, stage);
	const terminalCode =
		failure.providerCode &&
		classifyRecoveryFailure({ code: failure.providerCode, retryable: true }, stage).kind === "terminal";
	if (/request was aborted/i.test(message)) failure.kind = "interrupted";
	else if (
		failure.kind === "terminal" &&
		!terminalCode &&
		failure.status !== 401 &&
		failure.status !== 403 &&
		!/unauthorized|forbidden|credits_required|quota|spend/i.test(message)
	) {
		failure.kind = stage === "connection" && failure.status === undefined ? "connection" : "transient";
		failure.reason = stage === "connection" ? "Waiting for network" : "Response stream interrupted";
	}
	return Object.assign(error, { recoveryFailure: failure });
}

function isCodexWebSocketFatalError(error: Error): boolean {
	const msg = error.message.toLowerCase();
	return CODEX_WEBSOCKET_FATAL_PATTERNS.some(pattern => msg.includes(pattern.toLowerCase()));
}

function isCodexWebSocketTransportError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return error.message.startsWith(CODEX_WEBSOCKET_TRANSPORT_ERROR_PREFIX);
}

function isCodexWebSocketRetryableStreamError(error: unknown): boolean {
	if (!(error instanceof Error) || !isCodexWebSocketTransportError(error)) return false;
	const message = error.message.toLowerCase();
	return (
		message.includes("websocket closed (") ||
		message.includes("websocket closed before response completion") ||
		message.includes("websocket connection is unavailable") ||
		message.includes("idle timeout waiting for websocket") ||
		message.includes("timeout waiting for first websocket event") ||
		message.includes("syntaxerror") ||
		message.includes("json")
	);
}

function toCodexHeaderRecord(value: unknown): Record<string, string> | null {
	if (!value || typeof value !== "object") return null;
	const headers: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry === "string") {
			headers[key] = entry;
		} else if (Array.isArray(entry) && entry.every(item => typeof item === "string")) {
			headers[key] = entry.join(",");
		} else if (typeof entry === "number" || typeof entry === "boolean") {
			headers[key] = String(entry);
		}
	}
	return Object.keys(headers).length > 0 ? headers : null;
}

function toCodexHeaders(value: unknown): Headers | undefined {
	if (!value) return undefined;
	if (value instanceof Headers) return value;
	if (Array.isArray(value)) {
		try {
			return new Headers(value as Array<[string, string]>);
		} catch {
			return undefined;
		}
	}
	const record = toCodexHeaderRecord(value);
	if (!record) return undefined;
	return new Headers(record);
}

function updateCodexSessionMetadataFromHeaders(
	state: CodexWebSocketSessionState | undefined,
	headers: Headers | Record<string, string> | null | undefined,
): void {
	if (!state || !headers) return;
	const resolvedHeaders = headers instanceof Headers ? headers : new Headers(headers);
	const turnState = resolvedHeaders.get(X_CODEX_TURN_STATE_HEADER);
	if (turnState && turnState.length > 0) {
		state.turnState = turnState;
	}
	const modelsEtag = resolvedHeaders.get(X_MODELS_ETAG_HEADER);
	if (modelsEtag && modelsEtag.length > 0) {
		state.modelsEtag = modelsEtag;
	}
	const reasoningIncluded = resolvedHeaders.get(X_REASONING_INCLUDED_HEADER);
	if (reasoningIncluded !== null) {
		const normalized = reasoningIncluded.trim().toLowerCase();
		state.reasoningIncluded = normalized.length === 0 ? true : normalized !== "false";
	}
}

function extractCodexWebSocketHandshakeHeaders(socket: WebSocket, openEvent?: Event): Headers | undefined {
	const eventRecord = openEvent as Record<string, unknown> | undefined;
	const eventResponse = eventRecord?.response as Record<string, unknown> | undefined;
	const socketRecord = socket as unknown as Record<string, unknown>;
	const socketResponse = socketRecord.response as Record<string, unknown> | undefined;
	const socketHandshake = socketRecord.handshake as Record<string, unknown> | undefined;
	return (
		toCodexHeaders(eventRecord?.responseHeaders) ??
		toCodexHeaders(eventRecord?.headers) ??
		toCodexHeaders(eventResponse?.headers) ??
		toCodexHeaders(socketRecord.responseHeaders) ??
		toCodexHeaders(socketRecord.handshakeHeaders) ??
		toCodexHeaders(socketResponse?.headers) ??
		toCodexHeaders(socketHandshake?.headers)
	);
}

function normalizeCodexToolChoice(choice: ToolChoice | undefined): string | Record<string, unknown> | undefined {
	if (!choice) return undefined;
	if (typeof choice === "string") return choice;
	if (choice.type === "function") {
		if ("function" in choice && choice.function?.name) {
			return { type: "function", name: choice.function.name };
		}
		if ("name" in choice && choice.name) {
			return { type: "function", name: choice.name };
		}
	}
	if (choice.type === "tool" && choice.name) {
		return { type: "function", name: choice.name };
	}
	return undefined;
}

function createEmptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createAssistantOutput(model: Model<"openai-codex-responses">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-codex-responses" as Api,
		provider: model.provider,
		model: model.id,
		responseAttribution: { requestedModel: model.id },
		usage: createEmptyUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function resetOutputState(output: AssistantMessage): void {
	output.content.length = 0;
	output.usage = createEmptyUsage();
	output.stopReason = "stop";
	delete output.providerFailureCode;
}

function removeTransientBlockIndices(output: AssistantMessage): void {
	for (const block of output.content) {
		delete (block as { index?: number }).index;
	}
}

function createRequestSetup(options: OpenAICodexResponsesOptions | undefined): CodexRequestSetup {
	const requestAbortController = new AbortController();
	const requestSignal = options?.signal
		? AbortSignal.any([options.signal, requestAbortController.signal])
		: requestAbortController.signal;
	return { requestAbortController, requestSignal };
}

async function buildCodexRequestContext(
	model: Model<"openai-codex-responses">,
	context: Context,
	options: OpenAICodexResponsesOptions | undefined,
	output: AssistantMessage,
): Promise<CodexRequestContext> {
	const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
	if (!apiKey) {
		throw new Error(`No API key for provider: ${model.provider}`);
	}

	const accountId = getAccountId(apiKey);
	const baseUrl = model.baseUrl || CODEX_BASE_URL;
	const url = resolveCodexResponsesUrl(baseUrl);
	let transformedBody = await buildTransformedCodexRequestBody(model, context, options);
	const replacement = await options?.onPayload?.(transformedBody, model);
	if (replacement !== undefined) transformedBody = replacement as typeof transformedBody;
	validateFinalResponsesRequest(model, transformedBody);
	transformedBody = structuredCloneJSON(transformedBody);

	const requestHeaders = { ...(model.headers ?? {}), ...(options?.headers ?? {}) };
	const rawRequestDump: RawHttpRequestDump = {
		provider: model.provider,
		api: output.api,
		model: model.id,
		method: "POST",
		url,
		body: transformedBody,
	};

	const providerSessionState = getCodexProviderSessionState(options?.providerSessionState);
	const sessionKey = getCodexWebSocketSessionKey(options?.sessionId, model, accountId, baseUrl);
	const publicSessionKey = getCodexPublicSessionKey(options?.sessionId, model, baseUrl);
	if (sessionKey && publicSessionKey) {
		providerSessionState?.webSocketPublicToPrivate.set(publicSessionKey, sessionKey);
	}
	const websocketState =
		sessionKey && providerSessionState ? getCodexWebSocketSessionState(sessionKey, providerSessionState) : undefined;

	return {
		model,
		apiKey,
		grammarToolInputProperties: new Map(
			(context.tools ?? []).flatMap(tool =>
				tool.constrainedSampling && tool.constrainedSampling.type === "grammar"
					? [[tool.name, (tool.parameters as { required?: string[] }).required?.[0] ?? "input"]]
					: [],
			),
		),
		accountId,
		baseUrl,
		url,
		requestHeaders,
		providerSessionState,
		websocketState,
		transformedBody,
		rawRequestDump,
	};
}

function applyCodexCachedReasoning(
	model: Model<"openai-codex-responses">,
	transformedBody: RequestBody,
	websocketState: CodexWebSocketSessionState,
): void {
	if (
		model.compat?.supportsCachedReasoningUpdates &&
		websocketState?.lastRequest?.reasoning?.effort &&
		transformedBody.reasoning?.effort
	) {
		const previous = websocketState.lastRequest;
		const previousInput = previous.input ?? [];
		const prefix = previousInput.filter(item => item.type !== "configuration_update");
		const input = transformedBody.input ?? [];
		if (prefix.every((item, index) => canonicalInputItem(item) === canonicalInputItem(input[index]))) {
			const anchors: { position: number; item: InputItem }[] = [];
			let position = 0;
			for (const item of previousInput) {
				if (item.type === "configuration_update") anchors.push({ position, item });
				else position++;
			}
			const active =
				(anchors.at(-1)?.item as { reasoning?: { effort?: string } } | undefined)?.reasoning?.effort ??
				previous.reasoning!.effort;
			if (transformedBody.reasoning.effort !== active)
				anchors.push({
					position: input.length,
					item: {
						type: "configuration_update",
						reasoning: { effort: transformedBody.reasoning.effort },
					} as InputItem,
				});
			for (const [offset, anchor] of anchors.entries()) input.splice(anchor.position + offset, 0, anchor.item);
			transformedBody.reasoning.effort = previous.reasoning!.effort;
		}
	}
}

async function buildTransformedCodexRequestBody(
	model: Model<"openai-codex-responses">,
	context: Context,
	options: OpenAICodexResponsesOptions | undefined,
): Promise<RequestBody> {
	const declared = new Map((context.tools ?? []).map(tool => [tool.name, tool]));
	for (const message of context.messages) {
		if (message.role !== "developer") continue;
		for (const tool of message.toolsAdded ?? []) declared.set(tool.name, tool);
		for (const tool of message.toolsRemoved ?? []) declared.delete(tool.name);
	}
	const anchored = model.compat?.supportsAdditionalTools || model.compat?.supportsToolSearch;
	const params: RequestBody = {
		model: model.id,
		input: anchored
			? (convertConversationMessages(
					{ ...model, api: "openai-responses" },
					context,
					false,
					undefined,
				) as InputItem[])
			: [...convertMessages(model, context)],
		stream: true,
		prompt_cache_key: options?.sessionId,
	};

	if (options?.maxTokens) {
		params.max_output_tokens = options.maxTokens;
	}
	if (options?.temperature !== undefined) {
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
	if (declared.size > 0 || context.tools) {
		params.tools = model.compat?.supportsOpenAIGrammarTools
			? convertResponsesTools(anchored ? (context.tools ?? []) : [...declared.values()], true, true)
			: convertTools(anchored ? (context.tools ?? []) : [...declared.values()]);
		if (options?.toolChoice) {
			const toolChoice = normalizeCodexToolChoice(options.toolChoice);
			if (toolChoice) {
				params.tool_choice = toolChoice;
			}
		}
	}

	const systemPrompt = buildCodexSystemPrompt({ userSystemPrompt: context.systemPrompt });
	params.instructions = systemPrompt.instructions;

	const codexOptions: CodexRequestOptions = {
		reasoningEffort: options?.reasoning,
		reasoningSummary: options?.reasoningSummary,
		textVerbosity: options?.textVerbosity,
		include: options?.include,
		metadata: options?.metadata,
	};

	return transformRequestBody(params, model, codexOptions, systemPrompt);
}

async function openInitialCodexEventStream(
	model: Model<"openai-codex-responses">,
	options: OpenAICodexResponsesOptions | undefined,
	requestSetup: CodexRequestSetup,
	requestContext: CodexRequestContext,
): Promise<{
	eventStream: AsyncGenerator<Record<string, unknown>>;
	requestBodyForState: RequestBody;
	transport: CodexTransport;
	websocketRequestState?: CodexWebSocketRequestState;
}> {
	const { transformedBody, websocketState } = requestContext;
	if (websocketState && shouldUseCodexWebSocket(model, websocketState, options?.preferWebsockets)) {
		const websocketRetryBudget = getCodexWebSocketRetryBudget();
		let websocketRetries = 0;
		while (true) {
			try {
				return await openCodexWebSocketTransport(
					requestContext,
					requestSetup,
					options,
					websocketState,
					websocketRetries,
				);
			} catch (error) {
				if (requestSetup.requestSignal.aborted) throw error;
				if (options?.recovery) {
					if (!options.recovery.enabled) throw error;
					const failure = classifyRecoveryFailure(error, "connection");
					if (failure.kind === "terminal" || failure.kind === "interrupted") throw error;
					recordCodexWebSocketFailure(websocketState, true);
					await options.recovery.fallback({ ...failure, transport: "websocket" }, requestSetup.requestSignal);
					break;
				}
				const websocketError = error instanceof Error ? error : new Error(String(error));
				const isFatal = isCodexWebSocketFatalError(websocketError);
				const activateFallback = isFatal || websocketRetries >= websocketRetryBudget;
				recordCodexWebSocketFailure(websocketState, activateFallback);
				logCodexDebug("codex websocket fallback", {
					error: websocketError.message,
					retry: websocketRetries,
					retryBudget: websocketRetryBudget,
					activated: activateFallback,
					fatal: isFatal,
				});
				if (!activateFallback) {
					websocketRetries += 1;
					await abortableSleep(getCodexWebSocketRetryDelayMs(websocketRetries), requestSetup.requestSignal);
					continue;
				}
				break;
			}
		}
	}
	return openCodexSseTransport(requestContext, requestSetup, options, websocketState, transformedBody);
}
async function openCodexWebSocketTransport(
	requestContext: CodexRequestContext,
	requestSetup: CodexRequestSetup,
	options: OpenAICodexResponsesOptions | undefined,
	websocketState: CodexWebSocketSessionState,
	retry: number,
): Promise<{
	eventStream: AsyncGenerator<Record<string, unknown>>;
	requestBodyForState: RequestBody;
	transport: CodexTransport;
	websocketRequestState?: CodexWebSocketRequestState;
}> {
	const headers = () =>
		createCodexHeaders(
			requestContext.requestHeaders,
			requestContext.accountId,
			requestContext.apiKey,
			options?.sessionId,
			"websocket",
			websocketState,
		);
	let connection = await getOrCreateCodexWebSocketConnection(
		websocketState,
		toWebSocketUrl(requestContext.url),
		headers(),
		requestSetup.requestSignal,
	);
	// Divergent accepted steering belongs to the old socket; reconnect before preparing the request.
	if (websocketState.acceptedSteering?.length) {
		const preview = structuredCloneJSON(requestContext.transformedBody);
		applyCodexCachedReasoning(requestContext.model, preview, websocketState);
		const request = buildCodexWebSocketRequest(preview, { ...websocketState });
		const plan = planSteeredRequest(
			request.previous_response_id ? (request.input as InputItem[]) : undefined,
			websocketState.acceptedSteering.flatMap(steer => steer.items),
		);
		if (plan.kind === "discard") {
			connection.close("steering-diverged");
			connection = await getOrCreateCodexWebSocketConnection(
				websocketState,
				toWebSocketUrl(requestContext.url),
				headers(),
				requestSetup.requestSignal,
			);
		}
	}
	const requestBodyForState = structuredCloneJSON(requestContext.transformedBody);
	const websocketRequestState: CodexWebSocketRequestState = { usedContinuation: false, connection };
	const eventStream = connection.streamRequest(
		() => {
			applyCodexCachedReasoning(requestContext.model, requestBodyForState, websocketState);
			const request = buildCodexWebSocketRequest(requestBodyForState, websocketState);
			let attach = false;
			if (websocketState.acceptedSteering?.length) {
				const plan = planSteeredRequest(
					request.previous_response_id ? (request.input as InputItem[]) : undefined,
					websocketState.acceptedSteering.flatMap(steer => steer.items),
				);
				if (plan.kind === "attach") attach = true;
				else if (plan.kind === "create") request.input = plan.input;
				websocketState.acceptedSteering = undefined;
			}
			websocketRequestState.usedContinuation =
				typeof request.previous_response_id === "string" &&
				request.previous_response_id === websocketState.lastResponseId;
			logCodexDebug("codex websocket request", {
				retry,
				retryBudget: getCodexWebSocketRetryBudget(),
				requestType: request.type,
			});
			return { request, attach };
		},
		requestSetup.requestSignal,
		options?.liveSteering,
		websocketState,
	);
	return { eventStream, requestBodyForState, transport: "websocket", websocketRequestState };
}

class CodexSseIdleTimeoutError extends Error {
	constructor() {
		super("OpenAI Codex SSE stream stalled while waiting for the next event");
		this.name = "CodexSseIdleTimeoutError";
	}
}

async function* iterateCodexSseAttempt(
	source: AsyncGenerator<Record<string, unknown>>,
	attempt: AbortController,
	cleanup: () => void,
): AsyncGenerator<Record<string, unknown>> {
	const timeoutMs = getOpenAIStreamIdleTimeoutMs();
	try {
		while (true) {
			attempt.signal.throwIfAborted();
			let timer: NodeJS.Timeout | undefined;
			try {
				const next = source.next();
				const result =
					timeoutMs === undefined
						? await next
						: await Promise.race([
								next,
								new Promise<never>((_resolve, reject) => {
									timer = setTimeout(() => {
										const error = new CodexSseIdleTimeoutError();
										reject(error);
										attempt.abort(error);
									}, timeoutMs);
								}),
							]);
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
				attempt.signal.throwIfAborted();
				if (result.done) return;
				yield result.value;
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		}
	} finally {
		attempt.abort();
		cleanup();
		try {
			await source.return(undefined);
		} catch {
			/* Preserve the original stream failure. */
		}
	}
}

async function openCodexSseTransport(
	requestContext: CodexRequestContext,
	requestSetup: CodexRequestSetup,
	options: OpenAICodexResponsesOptions | undefined,
	state: CodexWebSocketSessionState | undefined,
	body = requestContext.transformedBody,
	retryFetch = true,
): Promise<{
	eventStream: AsyncGenerator<Record<string, unknown>>;
	requestBodyForState: RequestBody;
	transport: CodexTransport;
	websocketRequestState?: CodexWebSocketRequestState;
}> {
	const attempt = new AbortController();
	const signal = requestSetup.requestSignal;
	const onAbort = () => attempt.abort(signal.reason);
	const cleanup = () => signal.removeEventListener("abort", onAbort);
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) onAbort();
	let source: AsyncGenerator<Record<string, unknown>>;
	try {
		attempt.signal.throwIfAborted();
		source = await openCodexSseEventStream(
			requestContext.url,
			requestContext.requestHeaders,
			requestContext.accountId,
			requestContext.apiKey,
			options?.sessionId,
			body,
			state,
			attempt.signal,
			retryFetch,
			options?.recovery,
		);
	} catch (error) {
		attempt.abort();
		cleanup();
		throw error;
	}
	const eventStream = iterateCodexSseAttempt(source, attempt, cleanup);

	return { eventStream, requestBodyForState: structuredCloneJSON(body), transport: "sse" };
}

async function reopenCodexWebSocketRuntimeStream(
	context: CodexStreamProcessingContext,
	runtime: CodexStreamRuntime,
	state: CodexWebSocketSessionState,
): Promise<void> {
	const next = await openCodexWebSocketTransport(
		context.requestContext,
		context.requestSetup,
		context.options,
		state,
		runtime.websocketStreamRetries,
	);
	runtime.websocketRequestState = next.websocketRequestState;
	runtime.eventStream = next.eventStream;
	runtime.requestBodyForState = next.requestBodyForState;
	runtime.transport = next.transport;
	state.lastTransport = next.transport;
}

async function reopenCodexSseRuntimeStream(
	context: CodexStreamProcessingContext,
	runtime: CodexStreamRuntime,
	state: CodexWebSocketSessionState | undefined,
): Promise<void> {
	const next = await openCodexSseTransport(context.requestContext, context.requestSetup, context.options, state);
	runtime.websocketRequestState = next.websocketRequestState;
	runtime.eventStream = next.eventStream;
	runtime.requestBodyForState = next.requestBodyForState;
	runtime.transport = next.transport;
	if (state) {
		state.lastTransport = next.transport;
	}
}

function createCodexStreamRuntime(initial: {
	eventStream: AsyncGenerator<Record<string, unknown>>;
	requestBodyForState: RequestBody;
	transport: CodexTransport;
	websocketState?: CodexWebSocketSessionState;
	websocketRequestState?: CodexWebSocketRequestState;
}): CodexStreamRuntime {
	return {
		stagedEvents: [],
		websocketRequestState: initial.websocketRequestState,
		continuationRecoveryAttempt: 0,
		sawResponseAccepted: false,
		sawOutputEvent: false,
		eventStream: initial.eventStream,
		requestBodyForState: initial.requestBodyForState,
		transport: initial.transport,
		websocketState: initial.websocketState,
		currentItem: null,
		currentBlock: null,
		outputSlots: new Map(),
		currentIndex: -1,
		completedItemIds: new Set(),
		completedContentIndices: new Set(),
		nativeOutputItems: [],
		websocketStreamRetries: 0,
		providerRetryAttempt: 0,
		transportRestartAttempt: 0,
		sawReplayUnsafeActivity: false,
		sawTerminalEvent: false,
		canSafelyReplayWebsocketOverSse: true,
	};
}

// Empty normalized blocks belong to the attempt until replay becomes unsafe.
class CodexAttemptEventStream extends AssistantMessageEventStream {
	constructor(
		private readonly target: AssistantMessageEventStream,
		private readonly runtime: CodexStreamRuntime,
	) {
		super();
	}

	override push(event: AssistantMessageEvent): void {
		if (this.runtime.sawReplayUnsafeActivity || this.runtime.sawTerminalEvent) {
			this.flush();
			this.target.push(event);
		} else {
			this.runtime.stagedEvents.push(structuredCloneJSON(event));
		}
	}

	flush(): void {
		for (const event of this.runtime.stagedEvents) this.target.push(event);
		this.runtime.stagedEvents.length = 0;
	}
}

async function processCodexResponseStream(
	context: CodexStreamProcessingContext,
	runtime: CodexStreamRuntime,
): Promise<CodexStreamCompletion> {
	const { output, stream } = context;
	runtime.grammarToolInputProperties = context.requestContext.grammarToolInputProperties;
	stream.push({ type: "start", partial: output });
	const attemptStream = new CodexAttemptEventStream(stream, runtime);

	while (true) {
		try {
			let firstTokenTime = context.firstTokenTime;
			for await (const rawEvent of runtime.eventStream) {
				await context.options?.onProviderStreamEvent?.(rawEvent, context.model);
				firstTokenTime = handleCodexStreamEvent({
					...context,
					stream: attemptStream,
					runtime,
					rawEvent,
					firstTokenTime,
				});
				if (runtime.sawReplayUnsafeActivity || runtime.sawTerminalEvent) attemptStream.flush();
			}
			if (!runtime.sawTerminalEvent) {
				throw Object.assign(new Error("Codex stream ended before terminal completion event"), {
					code: "ERR_STREAM_PREMATURE_CLOSE",
				});
			}
			return { firstTokenTime };
		} catch (error) {
			const recovered = await recoverCodexStreamError(context, runtime, error);
			if (!recovered) {
				throw error;
			}
		}
	}
}

function handleCodexStreamEvent(args: {
	model: Model<"openai-codex-responses">;
	output: AssistantMessage;
	stream: AssistantMessageEventStream;
	runtime: CodexStreamRuntime;
	rawEvent: Record<string, unknown>;
	firstTokenTime?: number;
}): number | undefined {
	const { model, output, stream, runtime, rawEvent } = args;
	const eventType = typeof rawEvent.type === "string" ? rawEvent.type : "";
	if (!eventType) return args.firstTokenTime;
	if (/^response\.(?!function_call|custom_tool_call).*_call\./.test(eventType))
		runtime.sawUnconfirmedServerWork = true;
	// Tool activity is unsafe from its first event, even if no arguments or tool result exists yet.
	const item = asRecord(rawEvent.item);
	const part = asRecord(rawEvent.part);
	const hasText = (value: unknown): boolean => typeof value === "string" && value.length > 0;
	if (
		/^response\.(?:function_call|custom_tool_call|.*_call\.)/.test(eventType) ||
		(item && typeof item.type === "string" && item.type !== "message" && item.type !== "reasoning") ||
		hasText(rawEvent.delta) ||
		hasText(rawEvent.text) ||
		hasText(part?.text) ||
		hasText(part?.refusal) ||
		(item &&
			[item.content, item.summary].some(
				parts =>
					Array.isArray(parts) &&
					parts.some(value => hasText(asRecord(value)?.text) || hasText(asRecord(value)?.refusal)),
			))
	) {
		runtime.sawReplayUnsafeActivity = true;
	}

	if (
		eventType === "response.created" ||
		eventType === "response.in_progress" ||
		(eventType === "response.failed" && typeof asRecord(rawEvent.response)?.id === "string")
	)
		runtime.sawResponseAccepted = true;
	if (/^response\.(?:output|content|reasoning|function_call|custom_tool_call)/.test(eventType))
		runtime.sawOutputEvent = true;

	if (eventType !== "response.output_item.added" && typeof rawEvent.output_index === "number") {
		const slot = runtime.outputSlots.get(rawEvent.output_index);
		runtime.currentItem = slot?.item ?? null;
		runtime.currentBlock = slot?.block ?? null;
		runtime.currentIndex = slot?.index ?? -1;
	}
	const blockIndex = () => runtime.currentIndex;
	let firstTokenTime = args.firstTokenTime;

	if (eventType === "response.output_item.added") {
		if (!firstTokenTime) firstTokenTime = Date.now();
		const item = rawEvent.item as CodexEventItem;
		runtime.currentItem = item;
		runtime.currentBlock = createOutputBlockForItem(item);
		if (!runtime.currentBlock) return firstTokenTime;
		output.content.push(runtime.currentBlock);
		runtime.currentIndex = output.content.length - 1;
		runtime.outputSlots.set(
			typeof rawEvent.output_index === "number" ? rawEvent.output_index : runtime.currentIndex,
			{ item: runtime.currentItem, block: runtime.currentBlock, index: runtime.currentIndex },
		);
		if (runtime.currentBlock.type === "text") {
			stream.push({
				type: "text_start",
				contentIndex: blockIndex(),
				phase: runtime.currentBlock.phase ?? "final_answer",
				partial: output,
			});
		} else {
			const type = getOutputBlockStartEventType(runtime.currentBlock);
			if (type === "thinking_start") {
				stream.push({ type, contentIndex: blockIndex(), partial: output });
			} else {
				stream.push({ type: "toolcall_start", contentIndex: blockIndex(), partial: output });
			}
		}
		return firstTokenTime;
	}

	if (eventType === "response.reasoning_summary_part.added") {
		handleReasoningSummaryPartAdded(runtime.currentItem, rawEvent);
		return firstTokenTime;
	}

	if (eventType === "response.reasoning_summary_text.delta") {
		handleReasoningSummaryTextDelta(runtime.currentItem, runtime.currentBlock, rawEvent, stream, output, blockIndex);
		return firstTokenTime;
	}

	if (eventType === "response.reasoning_summary_part.done") {
		handleReasoningSummaryPartDone(runtime.currentItem, runtime.currentBlock, stream, output, blockIndex);
		return firstTokenTime;
	}

	if (eventType === "response.content_part.added") {
		handleContentPartAdded(runtime.currentItem, rawEvent);
		return firstTokenTime;
	}

	if (eventType === "response.output_text.delta") {
		handleMessageTextDelta(
			runtime.currentItem,
			runtime.currentBlock,
			rawEvent,
			stream,
			output,
			blockIndex,
			"output_text",
		);
		return firstTokenTime;
	}

	if (eventType === "response.refusal.delta") {
		handleMessageTextDelta(
			runtime.currentItem,
			runtime.currentBlock,
			rawEvent,
			stream,
			output,
			blockIndex,
			"refusal",
		);
		return firstTokenTime;
	}

	if (eventType === "response.function_call_arguments.delta") {
		handleToolCallArgumentsDelta(runtime.currentItem, runtime.currentBlock, rawEvent, stream, output, blockIndex);
		return firstTokenTime;
	}
	if (eventType === "response.custom_tool_call_input.delta" && runtime.currentBlock?.type === "toolCall") {
		runtime.currentBlock.arguments.input =
			String(runtime.currentBlock.arguments.input ?? "") + String(rawEvent.delta ?? "");
		stream.push({
			type: "toolcall_delta",
			contentIndex: blockIndex(),
			delta: String(rawEvent.delta ?? ""),
			partial: output,
		});
		return firstTokenTime;
	}

	if (eventType === "response.function_call_arguments.done") {
		handleToolCallArgumentsDone(runtime.currentItem, runtime.currentBlock, rawEvent);
		return firstTokenTime;
	}

	if (eventType === "response.output_item.done") {
		const itemId = (rawEvent.item as { id?: string })?.id;
		if (itemId && runtime.completedItemIds.has(itemId)) return firstTokenTime;
		if (itemId) runtime.completedItemIds.add(itemId);
		handleOutputItemDone(model, output, stream, runtime, rawEvent, blockIndex);
		if (runtime.currentIndex >= 0) runtime.completedContentIndices.add(runtime.currentIndex);
		runtime.outputSlots.delete(
			typeof rawEvent.output_index === "number" ? rawEvent.output_index : runtime.currentIndex,
		);
		return firstTokenTime;
	}

	if (eventType === "response.created") {
		handleResponseCreated(model, output, runtime, rawEvent);
		return firstTokenTime;
	}

	if (eventType === "response.completed" || eventType === "response.done" || eventType === "response.incomplete") {
		handleResponseCompleted(model, output, runtime, rawEvent);
		return firstTokenTime;
	}

	if (eventType === "error" || eventType === "response.failed") {
		throw createCodexProviderStreamError(rawEvent);
	}

	return firstTokenTime;
}

function createOutputBlockForItem(item: CodexEventItem): CodexOutputBlock | null {
	if (item.type === "custom_tool_call")
		return {
			type: "toolCall",
			id: `${item.call_id}|${item.id}`,
			name: item.name,
			namespace: item.namespace,
			customInputProperty: "input",
			arguments: { input: item.input ?? "" },
			partialJson: "",
		};
	if (item.type === "reasoning") {
		return { type: "thinking", thinking: "" };
	}
	if (item.type === "message") {
		return { type: "text", text: "", phase: resolveAssistantMessagePhase(item.phase) };
	}
	if (item.type === "function_call") {
		return {
			type: "toolCall",
			id: `${item.call_id}|${item.id}`,
			name: item.name,
			arguments: {},
			partialJson: item.arguments || "",
		};
	}
	return null;
}

function getOutputBlockStartEventType(block: CodexOutputBlock): "thinking_start" | "text_start" | "toolcall_start" {
	if (block.type === "thinking") return "thinking_start";
	if (block.type === "text") return "text_start";
	return "toolcall_start";
}

function handleReasoningSummaryPartAdded(currentItem: CodexEventItem | null, rawEvent: Record<string, unknown>): void {
	if (currentItem?.type !== "reasoning") return;
	currentItem.summary = currentItem.summary || [];
	currentItem.summary.push((rawEvent as { part: ResponseReasoningItem["summary"][number] }).part);
}

function handleReasoningSummaryTextDelta(
	currentItem: CodexEventItem | null,
	currentBlock: CodexOutputBlock | null,
	rawEvent: Record<string, unknown>,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	blockIndex: () => number,
): void {
	if (currentItem?.type !== "reasoning" || currentBlock?.type !== "thinking") return;
	currentItem.summary = currentItem.summary || [];
	const lastPart = currentItem.summary[currentItem.summary.length - 1];
	if (!lastPart) return;
	const delta = (rawEvent as { delta?: string }).delta || "";
	currentBlock.thinking += delta;
	lastPart.text += delta;
	stream.push({ type: "thinking_delta", contentIndex: blockIndex(), delta, partial: output });
}

function handleReasoningSummaryPartDone(
	currentItem: CodexEventItem | null,
	currentBlock: CodexOutputBlock | null,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	blockIndex: () => number,
): void {
	if (currentItem?.type !== "reasoning" || currentBlock?.type !== "thinking") return;
	currentItem.summary = currentItem.summary || [];
	const lastPart = currentItem.summary[currentItem.summary.length - 1];
	if (!lastPart) return;
	currentBlock.thinking += "\n\n";
	lastPart.text += "\n\n";
	stream.push({ type: "thinking_delta", contentIndex: blockIndex(), delta: "\n\n", partial: output });
}

function handleContentPartAdded(currentItem: CodexEventItem | null, rawEvent: Record<string, unknown>): void {
	if (currentItem?.type !== "message") return;
	currentItem.content = currentItem.content || [];
	const part = (rawEvent as { part?: ResponseOutputMessage["content"][number] }).part;
	if (part && (part.type === "output_text" || part.type === "refusal")) {
		currentItem.content.push(part);
	}
}

function handleMessageTextDelta(
	currentItem: CodexEventItem | null,
	currentBlock: CodexOutputBlock | null,
	rawEvent: Record<string, unknown>,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	blockIndex: () => number,
	partType: "output_text" | "refusal",
): void {
	if (currentItem?.type !== "message" || currentBlock?.type !== "text") return;
	if (!currentItem.content || currentItem.content.length === 0) return;
	const lastPart = currentItem.content[currentItem.content.length - 1];
	if (!lastPart || lastPart.type !== partType) return;
	const delta = (rawEvent as { delta?: string }).delta || "";
	currentBlock.text += delta;
	if (lastPart.type === "output_text") {
		lastPart.text += delta;
	} else {
		lastPart.refusal += delta;
	}
	stream.push({ type: "text_delta", contentIndex: blockIndex(), delta, partial: output });
}

function handleToolCallArgumentsDelta(
	currentItem: CodexEventItem | null,
	currentBlock: CodexOutputBlock | null,
	rawEvent: Record<string, unknown>,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	blockIndex: () => number,
): void {
	if (currentItem?.type !== "function_call" || currentBlock?.type !== "toolCall") return;
	const delta = (rawEvent as { delta?: string }).delta || "";
	currentBlock.partialJson += delta;
	currentBlock.arguments = parseStreamingJson(currentBlock.partialJson);
	stream.push({ type: "toolcall_delta", contentIndex: blockIndex(), delta, partial: output });
}

function handleToolCallArgumentsDone(
	currentItem: CodexEventItem | null,
	currentBlock: CodexOutputBlock | null,
	rawEvent: Record<string, unknown>,
): void {
	if (currentItem?.type !== "function_call" || currentBlock?.type !== "toolCall") return;
	const args = (rawEvent as { arguments?: string }).arguments;
	if (typeof args === "string") {
		currentBlock.partialJson = args;
		currentBlock.arguments = parseStreamingJson(currentBlock.partialJson);
	}
}

function handleOutputItemDone(
	model: Model<"openai-codex-responses">,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	runtime: CodexStreamRuntime,
	rawEvent: Record<string, unknown>,
	blockIndex: () => number,
): void {
	const item = structuredCloneJSON(rawEvent.item) as CodexEventItem;
	runtime.nativeOutputItems.push(item as unknown as Record<string, unknown>);
	output.providerPayload = createOpenAIResponsesHistoryPayload(model.provider, runtime.nativeOutputItems);
	if (item.type === "custom_tool_call" && runtime.currentBlock?.type === "toolCall") {
		const property = runtime.grammarToolInputProperties?.get(item.name) ?? "input";
		Object.assign(runtime.currentBlock, {
			arguments: { [property]: item.input },
			customInputProperty: property,
			namespace: item.namespace,
		});
		delete (runtime.currentBlock as { partialJson?: string }).partialJson;
		stream.push({
			type: "toolcall_end",
			contentIndex: blockIndex(),
			toolCall: runtime.currentBlock,
			partial: output,
		});
		runtime.currentBlock = null;
		runtime.canSafelyReplayWebsocketOverSse = false;
		return;
	}

	if (item.type === "reasoning" && runtime.currentBlock?.type === "thinking") {
		runtime.currentBlock.thinking = item.summary?.map(summary => summary.text).join("\n\n") || "";
		runtime.currentBlock.thinkingSignature = JSON.stringify(item);
		stream.push({
			type: "thinking_end",
			contentIndex: blockIndex(),
			content: runtime.currentBlock.thinking,
			partial: output,
		});
		runtime.currentBlock = null;
		return;
	}

	if (item.type === "message" && runtime.currentBlock?.type === "text") {
		runtime.currentBlock.text = item.content
			.map(content => (content.type === "output_text" ? content.text : content.refusal))
			.join("");
		const phase = resolveAssistantMessagePhase(item.phase);
		runtime.currentBlock.phase = phase;
		runtime.currentBlock.textSignature = encodeTextSignatureV1(item.id, phase);
		stream.push({
			type: "text_end",
			contentIndex: blockIndex(),
			content: runtime.currentBlock.text,
			phase,
			partial: output,
		});
		runtime.currentBlock = null;
		return;
	}

	if (item.type === "function_call") {
		const toolCall: ToolCall = {
			type: "toolCall",
			id: `${item.call_id}|${item.id}`,
			name: item.name,
			arguments: JSON.parse(item.arguments || "{}"),
		};
		if (runtime.currentBlock?.type === "toolCall") {
			Object.assign(runtime.currentBlock, toolCall);
			delete (runtime.currentBlock as { partialJson?: string }).partialJson;
		}
		runtime.currentBlock = null;
		runtime.canSafelyReplayWebsocketOverSse = false;
		stream.push({ type: "toolcall_end", contentIndex: blockIndex(), toolCall, partial: output });
		return;
	}

	void model;
}

function handleResponseCreated(
	model: Model<"openai-codex-responses">,
	output: AssistantMessage,
	runtime: CodexStreamRuntime,
	rawEvent: Record<string, unknown>,
): void {
	const response = (rawEvent as { response?: { id?: string; model?: string } }).response;
	if (typeof response?.id === "string" && response.id.length > 0) {
		output.responseId = response.id;
	}
	if (typeof response?.model === "string" && response.model.length > 0) {
		output.responseAttribution = {
			...(output.responseAttribution ?? { requestedModel: model.id }),
			responseModel: response.model,
			responseModelSource: "response-body",
		};
	}
	const state = runtime.websocketState;
	if (
		runtime.transport === "websocket" &&
		state &&
		state.connection === runtime.websocketRequestState?.connection &&
		state.connection?.isOpen() &&
		typeof response?.id === "string" &&
		response.id.length > 0
	) {
		state.lastResponseId = response.id;
	}
}

function handleResponseCompleted(
	model: Model<"openai-codex-responses">,
	output: AssistantMessage,
	runtime: CodexStreamRuntime,
	rawEvent: Record<string, unknown>,
): void {
	runtime.sawTerminalEvent = true;
	const response = (
		rawEvent as {
			response?: {
				id?: string;
				usage?: {
					input_tokens?: number;
					output_tokens?: number;
					total_tokens?: number;
					input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
					output_tokens_details?: { reasoning_tokens?: number };
				};
				status?: string;
				model?: string;
			};
		}
	).response;
	for (const item of (response as { output?: Record<string, unknown>[] } | undefined)?.output ?? []) {
		if (item.type !== "reasoning" || typeof item.encrypted_content !== "string") continue;
		for (const block of output.content) {
			if (block.type !== "thinking" || !block.thinkingSignature) continue;
			const signature = JSON.parse(block.thinkingSignature);
			if (signature.id === item.id)
				block.thinkingSignature = JSON.stringify({ ...signature, encrypted_content: item.encrypted_content });
		}
		const native = runtime.nativeOutputItems.find(candidate => candidate.id === item.id);
		if (native) native.encrypted_content = item.encrypted_content;
	}

	if (response?.usage) {
		const cachedTokens = response.usage.input_tokens_details?.cached_tokens || 0;
		const cacheWriteTokens = response.usage.input_tokens_details?.cache_write_tokens || 0;
		output.usage = {
			input: Math.max(0, (response.usage.input_tokens || 0) - cachedTokens - cacheWriteTokens),
			output: response.usage.output_tokens || 0,
			cacheRead: cachedTokens,
			cacheWrite: cacheWriteTokens,
			...(response.usage.input_tokens_details?.cache_write_tokens !== undefined ? { cacheWriteTokens } : {}),
			reasoningTokens: response.usage.output_tokens_details?.reasoning_tokens,
			totalTokens: response.usage.total_tokens || 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
	}
	if (typeof response?.id === "string" && response.id.length > 0) {
		output.responseId = response.id;
	}
	if (typeof response?.model === "string" && response.model.length > 0) {
		output.responseAttribution = {
			...(output.responseAttribution ?? { requestedModel: model.id }),
			responseModel: response.model,
			responseModelSource: "response-body",
		};
	}

	const state = runtime.websocketState;
	if (
		runtime.transport === "websocket" &&
		state &&
		state.connection === runtime.websocketRequestState?.connection &&
		state.connection?.isOpen()
	) {
		state.lastRequest = structuredCloneJSON(runtime.requestBodyForState);
		if (typeof response?.id === "string" && response.id.length > 0) {
			state.lastResponseId = response.id;
		}
		state.canAppend = true;
		state.lastResponseItems = runtime.nativeOutputItems.map(item => {
			const { id: _id, status: _status, ...rest } = item;
			return rest as InputItem;
		});
	}

	calculateCost(model, output.usage);
	const incompleteReason = (response as { incomplete_details?: { reason?: string } })?.incomplete_details?.reason;
	output.stopReason =
		incompleteReason === "steered"
			? "stop"
			: mapOpenAIResponsesStopReason(response?.status as OpenAI.Responses.ResponseStatus | undefined);
	if (output.content.some(block => block.type === "toolCall") && output.stopReason === "stop") {
		output.stopReason = "toolUse";
	}
}

async function recoverCodexStreamError(
	context: CodexStreamProcessingContext,
	runtime: CodexStreamRuntime,
	error: unknown,
): Promise<boolean> {
	if (context.options?.recovery) {
		const recovery = context.options.recovery;
		if (!recovery.enabled) return false;
		const websocketState = context.requestContext.websocketState;
		const rejectedContinuation =
			runtime.websocketRequestState?.usedContinuation &&
			isCodexRejectedContinuation(error) &&
			!runtime.sawResponseAccepted &&
			!runtime.sawOutputEvent &&
			!runtime.sawTerminalEvent;
		const connectionLimit =
			error instanceof CodexProviderStreamError && error.code === "websocket_connection_limit_reached";
		if (websocketState && (rejectedContinuation || connectionLimit)) {
			websocketState.connection?.close("recovery");
			websocketState.connection = undefined;
			resetCodexWebSocketAppendState(websocketState);
			if (error && typeof error === "object")
				Object.assign(error, {
					recoveryFailure: {
						...classifyRecoveryFailure(error, "stream"),
						kind: "transient",
						transport: "websocket",
					},
				});
		}
		const failure = classifyRecoveryFailure(error, "stream");
		if (
			runtime.transport === "websocket" &&
			websocketState &&
			failure.kind !== "terminal" &&
			!runtime.sawTerminalEvent &&
			!runtime.sawUnconfirmedServerWork &&
			(isCodexWebSocketFatalError(error instanceof Error ? error : new Error(String(error))) ||
				recovery.counters.stream >= recovery.options.maxRetries - 1)
		) {
			recordCodexWebSocketFailure(websocketState, true);
			await recovery.fallback({ ...failure, transport: "websocket" }, context.options.signal);
		}
		return false;
	}
	if (runtime.transport === "sse" && (error instanceof CodexSseIdleTimeoutError || isTransportClosureError(error))) {
		return tryRestartCodexSseTransport(context, runtime, error);
	}
	if (isCodexRejectedContinuation(error)) {
		return tryRecoverCodexContinuation(context, runtime);
	}
	if (await tryReconnectCodexWebSocketOnConnectionLimit(context, runtime, error)) {
		return true;
	}
	if (await tryReplayWebsocketFailureOverSse(context, runtime, error)) {
		return true;
	}
	if (await tryRetryCodexProviderError(context, runtime, error)) {
		return true;
	}
	return false;
}

async function sleepBeforeCodexSseRestart(delayMs: number, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const timer = setTimeout(resolve, delayMs);
	const onAbort = () => reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		await promise;
		signal.throwIfAborted();
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
	}
}

async function tryRestartCodexSseTransport(
	context: CodexStreamProcessingContext,
	runtime: CodexStreamRuntime,
	originalError: unknown,
): Promise<boolean> {
	runtime.firstTransportFailure ??= originalError;
	let error = originalError;
	while (true) {
		const replayEligible =
			!runtime.sawReplayUnsafeActivity &&
			!runtime.sawTerminalEvent &&
			!context.requestSetup.requestSignal.aborted &&
			context.output.content.every(
				block =>
					(block.type === "text" && block.text.length === 0) ||
					(block.type === "thinking" && block.thinking.length === 0),
			);
		logCodexDebug("codex SSE transport recovery", {
			transport: runtime.transport,
			model: context.model.id,
			elapsedMs: Date.now() - context.startTime,
			attempt: runtime.transportRestartAttempt,
			terminalEventSeen: runtime.sawTerminalEvent,
			replayEligible,
		});
		if (!replayEligible || !(error instanceof CodexSseIdleTimeoutError || isTransportClosureError(error))) {
			if (error !== originalError) throw error;
			return false;
		}
		if (runtime.transportRestartAttempt >= Math.max(0, context.options?.maxRetries ?? 2))
			throw runtime.firstTransportFailure;
		runtime.transportRestartAttempt += 1;
		try {
			await runtime.eventStream.return(undefined);
		} catch {
			/* Preserve the recovery failure. */
		}
		runtime.currentItem = null;
		runtime.currentBlock = null;
		runtime.currentIndex = -1;
		runtime.outputSlots.clear();
		runtime.completedItemIds.clear();
		runtime.completedContentIndices.clear();
		runtime.nativeOutputItems.length = 0;
		runtime.sawResponseAccepted = false;
		runtime.sawOutputEvent = false;
		runtime.sawTerminalEvent = false;
		runtime.stagedEvents.length = 0;
		resetOutputState(context.output);
		delete context.output.responseId;
		delete context.output.providerPayload;
		delete context.output.duration;
		delete context.output.ttft;
		delete context.output.errorMessage;
		context.output.responseAttribution = { requestedModel: context.model.id };
		context.firstTokenTime = undefined;
		const state = context.requestContext.websocketState;
		if (state) {
			resetCodexWebSocketAppendState(state);
			resetCodexSessionMetadata(state);
		}
		await sleepBeforeCodexSseRestart(
			500 * (runtime.transportRestartAttempt + Math.max(0, 2 - (context.options?.maxRetries ?? 2))),
			context.requestSetup.requestSignal,
		);
		try {
			const next = await openCodexSseTransport(
				context.requestContext,
				context.requestSetup,
				context.options,
				state,
				context.requestContext.transformedBody,
				false,
			);
			runtime.eventStream = next.eventStream;
			runtime.requestBodyForState = next.requestBodyForState;
			runtime.websocketRequestState = undefined;
			return true;
		} catch (reopenError) {
			if (context.requestSetup.requestSignal.aborted) throw reopenError;
			error = reopenError;
		}
	}
}

function isCodexRejectedContinuation(error: unknown): boolean {
	return (
		error instanceof CodexProviderStreamError &&
		(error.code === "previous_response_not_found" ||
			(error.code === "invalid_request_error" &&
				(error.param === "previous_response_id" || /\bprevious_response_id\b/i.test(error.providerMessage))))
	);
}

async function tryRecoverCodexContinuation(
	context: CodexStreamProcessingContext,
	runtime: CodexStreamRuntime,
): Promise<boolean> {
	const state = runtime.websocketState;
	if (!state || runtime.transport !== "websocket") return false;
	const eligible =
		runtime.websocketRequestState?.usedContinuation &&
		runtime.continuationRecoveryAttempt === 0 &&
		!runtime.sawResponseAccepted &&
		!runtime.sawOutputEvent &&
		!runtime.sawTerminalEvent &&
		context.output.content.length === 0 &&
		!context.requestSetup.requestSignal.aborted;
	state.connection?.close("continuation-rejected");
	state.connection = undefined;
	resetCodexWebSocketAppendState(state);
	resetCodexSessionMetadata(state);
	if (!eligible) return false;
	if (context.options?.maxRetries !== undefined) {
		if (runtime.transportRestartAttempt >= context.options.maxRetries) return false;
		runtime.transportRestartAttempt += 1;
		await sleepBeforeCodexSseRestart(
			500 * (runtime.transportRestartAttempt + Math.max(0, 2 - (context.options?.maxRetries ?? 2))),
			context.requestSetup.requestSignal,
		);
	}
	runtime.continuationRecoveryAttempt += 1;
	logCodexDebug("codex continuation recovery", {
		reason: "previous_response_unavailable",
		attempt: runtime.continuationRecoveryAttempt,
		transport: "websocket",
	});
	// Connection failures retain the normal WebSocket retry/SSE fallback policy, with full context.
	const next = await openInitialCodexEventStream(
		context.model,
		context.options,
		context.requestSetup,
		context.requestContext,
	);
	runtime.eventStream = next.eventStream;
	runtime.requestBodyForState = next.requestBodyForState;
	runtime.websocketRequestState = next.websocketRequestState;
	runtime.transport = next.transport;
	state.lastTransport = next.transport;
	return true;
}

/**
 * Handles `websocket_connection_limit_reached` errors by closing the stale connection
 * and opening a fresh websocket. If content has already been emitted to the caller,
 * falls back to SSE replay (same as other WS failures) since we cannot safely
 * continue a partial response on a new connection.
 */
async function tryReconnectCodexWebSocketOnConnectionLimit(
	context: CodexStreamProcessingContext,
	runtime: CodexStreamRuntime,
	error: unknown,
): Promise<boolean> {
	if (!(error instanceof CodexProviderStreamError) || error.code !== "websocket_connection_limit_reached") {
		return false;
	}
	const websocketState = context.requestContext.websocketState;
	if (!websocketState || runtime.transport !== "websocket" || context.options?.signal?.aborted) {
		return false;
	}

	// Close the stale connection so getOrCreateCodexWebSocketConnection creates a fresh one.
	if (context.options?.maxRetries !== undefined) {
		if (runtime.transportRestartAttempt >= context.options.maxRetries) return false;
		runtime.transportRestartAttempt += 1;
		await sleepBeforeCodexSseRestart(
			500 * (runtime.transportRestartAttempt + Math.max(0, 2 - (context.options?.maxRetries ?? 2))),
			context.requestSetup.requestSignal,
		);
	}
	websocketState.connection?.close("connection_limit");
	websocketState.connection = undefined;
	resetCodexWebSocketAppendState(websocketState);

	logCodexDebug("codex websocket connection limit reached, reconnecting", {
		hadContent: context.output.content.length > 0,
		retry: runtime.websocketStreamRetries,
	});

	if (context.output.content.length > 0) {
		if (!runtime.canSafelyReplayWebsocketOverSse) return false;
		// Content already emitted to the caller — cannot safely continue on a new WS.
		// Reset and replay the full request over SSE.
		runtime.canSafelyReplayWebsocketOverSse = true;
		runtime.currentItem = null;
		runtime.currentBlock = null;
		runtime.outputSlots.clear();
		runtime.completedItemIds.clear();
		runtime.completedContentIndices.clear();
		runtime.nativeOutputItems.length = 0;
		runtime.stagedEvents.length = 0;
		resetOutputState(context.output);
		context.firstTokenTime = undefined;
		recordCodexWebSocketFailure(websocketState, true);
		await reopenCodexSseRuntimeStream(context, runtime, websocketState);
		return true;
	}

	// No content emitted yet — reconnect over websocket.
	runtime.websocketStreamRetries += 1;
	await reopenCodexWebSocketRuntimeStream(context, runtime, websocketState);
	return true;
}

async function tryReplayWebsocketFailureOverSse(
	context: CodexStreamProcessingContext,
	runtime: CodexStreamRuntime,
	error: unknown,
): Promise<boolean> {
	const websocketState = context.requestContext.websocketState;
	const canReplay =
		runtime.transport === "websocket" &&
		websocketState &&
		isCodexWebSocketRetryableStreamError(error) &&
		runtime.canSafelyReplayWebsocketOverSse &&
		!runtime.sawTerminalEvent &&
		!context.options?.signal?.aborted;
	if (!canReplay) return false;
	if (context.options?.maxRetries !== undefined) {
		if (runtime.transportRestartAttempt >= context.options.maxRetries) return false;
		runtime.transportRestartAttempt += 1;
		await sleepBeforeCodexSseRestart(
			500 * (runtime.transportRestartAttempt + Math.max(0, 2 - (context.options?.maxRetries ?? 2))),
			context.requestSetup.requestSignal,
		);
	}

	const state = websocketState;
	const streamError = error instanceof Error ? error : new Error(String(error));
	const replayingBufferedOutputOverSse = context.output.content.length > 0;
	const isFatal = isCodexWebSocketFatalError(streamError);
	const activateFallback =
		replayingBufferedOutputOverSse || isFatal || runtime.websocketStreamRetries >= getCodexWebSocketRetryBudget();
	recordCodexWebSocketFailure(state, activateFallback);
	logCodexDebug("codex websocket stream fallback", {
		error: streamError.message,
		retry: runtime.websocketStreamRetries,
		retryBudget: getCodexWebSocketRetryBudget(),
		activated: activateFallback,
		fatal: isFatal,
		replayedBufferedOutput: replayingBufferedOutputOverSse,
	});

	if (!activateFallback) {
		runtime.websocketStreamRetries += 1;
		await abortableSleep(
			getCodexWebSocketRetryDelayMs(runtime.websocketStreamRetries),
			context.requestSetup.requestSignal,
		);
		await reopenCodexWebSocketRuntimeStream(context, runtime, state);
		return true;
	}

	if (replayingBufferedOutputOverSse) {
		runtime.canSafelyReplayWebsocketOverSse = true;
		runtime.currentItem = null;
		runtime.currentBlock = null;
		runtime.outputSlots.clear();
		runtime.completedItemIds.clear();
		runtime.completedContentIndices.clear();
		runtime.nativeOutputItems.length = 0;
		runtime.stagedEvents.length = 0;
		resetOutputState(context.output);
		context.firstTokenTime = undefined;
	}

	await reopenCodexSseRuntimeStream(context, runtime, state);
	return true;
}

async function tryRetryCodexProviderError(
	context: CodexStreamProcessingContext,
	runtime: CodexStreamRuntime,
	error: unknown,
): Promise<boolean> {
	if (
		!isRetryableCodexProviderError(error) ||
		context.output.content.length > 0 ||
		runtime.providerRetryAttempt >= CODEX_MAX_RETRIES ||
		context.options?.signal?.aborted
	) {
		return false;
	}

	runtime.providerRetryAttempt += 1;
	const websocketState = context.requestContext.websocketState;
	if (runtime.transport === "websocket" && websocketState) {
		resetCodexWebSocketAppendState(websocketState);
		resetCodexSessionMetadata(websocketState);
	}

	logCodexDebug("retrying codex provider stream error", {
		error: error instanceof Error ? error.message : String(error),
		retry: runtime.providerRetryAttempt,
		retryBudget: CODEX_MAX_RETRIES,
		transport: runtime.transport,
	});

	runtime.currentItem = null;
	runtime.currentBlock = null;
	runtime.outputSlots.clear();
	runtime.completedItemIds.clear();
	runtime.completedContentIndices.clear();
	runtime.sawTerminalEvent = false;
	runtime.stagedEvents.length = 0;
	resetOutputState(context.output);
	context.firstTokenTime = undefined;
	await abortableSleep(CODEX_RETRY_DELAY_MS * runtime.providerRetryAttempt, context.requestSetup.requestSignal);

	if (runtime.transport === "websocket" && websocketState) {
		await reopenCodexWebSocketRuntimeStream(context, runtime, websocketState);
		return true;
	}

	await reopenCodexSseRuntimeStream(context, runtime, websocketState);
	return true;
}

function finalizeCodexResponse(
	context: CodexStreamProcessingContext,
	runtime: CodexStreamRuntime,
	completion: CodexStreamCompletion,
): AssistantMessage {
	const { output } = context;
	if (context.options?.signal?.aborted) {
		throw new Error("Request was aborted");
	}
	if (!runtime.sawTerminalEvent) {
		if (runtime.transport === "websocket" && context.requestContext.websocketState) {
			resetCodexWebSocketAppendState(context.requestContext.websocketState);
			resetCodexSessionMetadata(context.requestContext.websocketState);
		}
		logCodexDebug("codex stream ended unexpectedly", {
			transport: runtime.transport,
			terminalEventSeen: runtime.sawTerminalEvent,
			unexpectedStreamEnd: true,
			sentTurnStateHeader: Boolean(context.requestContext.websocketState?.turnState),
			sentModelsEtagHeader: Boolean(context.requestContext.websocketState?.modelsEtag),
		});
		throw new Error("Codex stream ended before terminal completion event");
	}
	if (output.stopReason === "aborted" || output.stopReason === "error") {
		throw new Error("Codex response failed");
	}
	if (output.content.some(block => block.type === "toolCall" && "partialJson" in block)) {
		throw new Error("Codex completed with an unfinished tool call");
	}

	output.providerPayload = createOpenAIResponsesHistoryPayload(context.model.provider, runtime.nativeOutputItems);
	output.duration = Date.now() - context.startTime;
	if (completion.firstTokenTime) {
		output.ttft = completion.firstTokenTime - context.startTime;
	}
	return output;
}

async function handleCodexStreamFailure(
	context: CodexStreamProcessingContext,
	error: unknown,
): Promise<AssistantMessage> {
	const { output } = context;
	removeTransientBlockIndices(output);
	if (context.requestContext.websocketState) {
		resetCodexWebSocketAppendState(context.requestContext.websocketState);
		resetCodexSessionMetadata(context.requestContext.websocketState);
	}
	const runtime = context.runtime;
	if (runtime?.nativeOutputItems.length)
		output.providerPayload = createOpenAIResponsesHistoryPayload(context.model.provider, runtime.nativeOutputItems);
	const interrupted =
		!context.requestSetup.requestSignal.aborted &&
		runtime &&
		!runtime.sawTerminalEvent &&
		!(error instanceof CodexProviderStreamError) &&
		(error instanceof CodexSseIdleTimeoutError ||
			isTransportClosureError(error) ||
			(error as { codexTransportInterruption?: string })?.codexTransportInterruption);
	if (interrupted) {
		output.interruption = {
			transport: runtime.transport,
			classification:
				error instanceof CodexSseIdleTimeoutError ||
				(error as { codexTransportInterruption?: string }).codexTransportInterruption === "idle_timeout"
					? "idle_timeout"
					: (error as { code?: string }).code === "ERR_STREAM_PREMATURE_CLOSE"
						? "premature_eof"
						: "socket_closed",
			providerRetriesConsumed: runtime.transportRestartAttempt,
			completedContentIndices: [...runtime.completedContentIndices].sort((a, b) => a - b),
		};
		output.providerPayload = createOpenAIResponsesHistoryPayload(context.model.provider, runtime.nativeOutputItems);
	}
	if (runtime) {
		try {
			await runtime.eventStream.return(undefined);
		} catch {
			/* Preserve the original failure. */
		}
	}
	attachRecoveryFailure(output, error, runtime ? "stream" : "connection");
	if (output.recoveryFailure) {
		output.recoveryFailure.transport = runtime?.transport;
		if (runtime?.sawTerminalEvent && !(error instanceof CodexProviderStreamError && error.retryable))
			output.recoveryFailure.kind = "terminal";
		if (runtime?.sawUnconfirmedServerWork)
			output.recoveryFailure = {
				...output.recoveryFailure,
				kind: "blocked",
				reason: "Recovery blocked: provider tool outcome cannot be safely replayed",
			};
	}
	output.stopReason = context.options?.signal?.aborted ? "aborted" : "error";
	output.errorMessage = await finalizeErrorMessage(error, context.requestContext.rawRequestDump);
	output.providerFailureCode = sanitizeProviderFailureCode(
		error instanceof CodexProviderStreamError
			? error.code
			: (error as { providerFailureCode?: unknown } | null)?.providerFailureCode,
	);
	output.duration = Date.now() - context.startTime;
	if (context.firstTokenTime) {
		output.ttft = context.firstTokenTime - context.startTime;
	}
	return output;
}

export const streamOpenAICodexResponses: StreamFunction<"openai-codex-responses"> = (
	model: Model<"openai-codex-responses">,
	context: Context,
	options?: OpenAICodexResponsesOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const startTime = Date.now();
		const output = createAssistantOutput(model);
		const requestSetup = createRequestSetup(options);
		let processingContext: CodexStreamProcessingContext | undefined;

		try {
			const requestContext = await buildCodexRequestContext(model, context, options, output);
			const initialTransport = await openInitialCodexEventStream(model, options, requestSetup, requestContext);
			const runtime = createCodexStreamRuntime({
				...initialTransport,
				websocketState: requestContext.websocketState,
			});
			if (requestContext.websocketState) {
				requestContext.websocketState.lastTransport = initialTransport.transport;
			}

			processingContext = {
				runtime,
				model,
				output,
				stream,
				options,
				requestSetup,
				requestContext,
				startTime,
			};

			const completion = await processCodexResponseStream(processingContext, runtime);
			processingContext.firstTokenTime = completion.firstTokenTime;
			const message = finalizeCodexResponse(processingContext, runtime, completion);
			stream.push({ type: "done", reason: message.stopReason as "stop" | "length" | "toolUse", message });
			stream.end();
		} catch (error) {
			const failureContext =
				processingContext ??
				({
					model,
					output,
					stream,
					options,
					requestSetup,
					requestContext: {
						model,
						apiKey: "",
						accountId: "",
						baseUrl: model.baseUrl || CODEX_BASE_URL,
						url: "",
						requestHeaders: {},
						transformedBody: { model: model.id },
						rawRequestDump: {
							provider: model.provider,
							api: output.api,
							model: model.id,
							method: "POST",
							url: "",
							body: { model: model.id },
						},
					},
					startTime,
				} satisfies CodexStreamProcessingContext);
			const failure = await handleCodexStreamFailure(failureContext, error);
			stream.push({ type: "error", reason: failure.stopReason as "error" | "aborted", error: failure });
			stream.end();
		}
	})();

	return stream;
};

export async function prewarmOpenAICodexResponses(
	model: Model<"openai-codex-responses">,
	options?: Pick<
		OpenAICodexResponsesOptions,
		"apiKey" | "headers" | "sessionId" | "signal" | "preferWebsockets" | "providerSessionState"
	>,
): Promise<void> {
	const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
	if (!apiKey) return;
	const accountId = getAccountId(apiKey);
	const baseUrl = model.baseUrl || CODEX_BASE_URL;
	const url = resolveCodexResponsesUrl(baseUrl);
	const providerSessionState = getCodexProviderSessionState(options?.providerSessionState);
	const sessionKey = getCodexWebSocketSessionKey(options?.sessionId, model, accountId, baseUrl);
	const publicSessionKey = getCodexPublicSessionKey(options?.sessionId, model, baseUrl);
	if (publicSessionKey && sessionKey) {
		providerSessionState?.webSocketPublicToPrivate.set(publicSessionKey, sessionKey);
	}
	if (!sessionKey || !providerSessionState) return;
	const state = getCodexWebSocketSessionState(sessionKey, providerSessionState);
	if (!shouldUseCodexWebSocket(model, state, options?.preferWebsockets)) return;
	logger.time("prewarmCodex:createHeaders");
	const headers = createCodexHeaders(
		{ ...(model.headers ?? {}), ...(options?.headers ?? {}) },
		accountId,
		apiKey,
		options?.sessionId,
		"websocket",
		state,
	);
	logger.time("prewarmCodex:establishWs");
	await getOrCreateCodexWebSocketConnection(state, toWebSocketUrl(url), headers, options?.signal);
	state.prewarmed = true;
}

function getCodexWebSocketSessionKey(
	sessionId: string | undefined,
	model: Model<"openai-codex-responses">,
	accountId: string,
	baseUrl: string,
): string | undefined {
	if (!sessionId || sessionId.length === 0) return undefined;
	return `${accountId}:${baseUrl}:${model.id}:${sessionId}`;
}

function getCodexPublicSessionKey(
	sessionId: string | undefined,
	model: Model<"openai-codex-responses">,
	baseUrl: string,
): string | undefined {
	if (!sessionId || sessionId.length === 0) return undefined;
	return `${baseUrl}:${model.id}:${sessionId}`;
}

function getCodexWebSocketSessionState(
	sessionKey: string,
	providerSessionState: CodexProviderSessionState,
): CodexWebSocketSessionState {
	const existing = providerSessionState.webSocketSessions.get(sessionKey);
	if (existing) return existing;
	const created: CodexWebSocketSessionState = {
		disableWebsocket: false,
		canAppend: false,
		fallbackCount: 0,
		prewarmed: false,
	};
	providerSessionState.webSocketSessions.set(sessionKey, created);
	return created;
}

function resetCodexWebSocketAppendState(state: CodexWebSocketSessionState): void {
	state.acceptedSteering = undefined;
	state.canAppend = false;
	state.lastRequest = undefined;
	state.lastResponseItems = undefined;
	state.lastResponseId = undefined;
}

function resetCodexSessionMetadata(state: CodexWebSocketSessionState): void {
	state.turnState = undefined;
	state.modelsEtag = undefined;
	state.reasoningIncluded = undefined;
}

function recordCodexWebSocketFailure(state: CodexWebSocketSessionState, activateFallback: boolean): void {
	resetCodexWebSocketAppendState(state);
	resetCodexSessionMetadata(state);
	state.connection?.close("fallback");
	state.connection = undefined;
	state.lastFallbackAt = Date.now();
	if (activateFallback && !state.disableWebsocket) {
		state.disableWebsocket = true;
		state.fallbackCount += 1;
	}
}

function shouldUseCodexWebSocket(
	model: Model<"openai-codex-responses">,
	state: CodexWebSocketSessionState | undefined,
	preferWebsockets?: boolean,
): boolean {
	if (!state || state.disableWebsocket) return false;
	if (preferWebsockets === false) return false;
	return isCodexWebSocketEnvEnabled() || preferWebsockets === true || model.preferWebsockets === true;
}

export interface OpenAICodexTransportDetails {
	websocketPreferred: boolean;
	lastTransport?: CodexTransport;
	websocketDisabled: boolean;
	websocketConnected: boolean;
	fallbackCount: number;
	canAppend: boolean;
	prewarmed: boolean;
	hasSessionState: boolean;
	lastFallbackAt?: number;
}

export function getOpenAICodexTransportDetails(
	model: Model<"openai-codex-responses">,
	options?: {
		sessionId?: string;
		baseUrl?: string;
		preferWebsockets?: boolean;
		providerSessionState?: Map<string, ProviderSessionState>;
	},
): OpenAICodexTransportDetails {
	const baseUrl = options?.baseUrl || model.baseUrl || CODEX_BASE_URL;
	const websocketPreferred =
		options?.preferWebsockets === false
			? false
			: isCodexWebSocketEnvEnabled() || options?.preferWebsockets === true || model.preferWebsockets === true;
	const providerSessionState = getCodexProviderSessionState(options?.providerSessionState);
	const publicSessionKey = getCodexPublicSessionKey(options?.sessionId, model, baseUrl);
	const privateSessionKey = publicSessionKey
		? providerSessionState?.webSocketPublicToPrivate.get(publicSessionKey)
		: undefined;
	const state = privateSessionKey ? providerSessionState?.webSocketSessions.get(privateSessionKey) : undefined;

	return {
		websocketPreferred,
		lastTransport: state?.lastTransport,
		websocketDisabled: state?.disableWebsocket ?? false,
		websocketConnected: state?.connection?.isOpen() ?? false,
		fallbackCount: state?.fallbackCount ?? 0,
		canAppend: state?.canAppend ?? false,
		prewarmed: state?.prewarmed ?? false,
		hasSessionState: state !== undefined,
		lastFallbackAt: state?.lastFallbackAt,
	};
}

function buildAppendInput(previous: RequestBody | undefined, current: RequestBody): InputItem[] | null {
	if (!previous) return null;
	if (!Array.isArray(previous.input) || !Array.isArray(current.input)) return null;
	if (current.input.length <= previous.input.length) return null;
	const previousWithoutInput = { ...previous, input: undefined };
	const currentWithoutInput = { ...current, input: undefined };
	if (JSON.stringify(previousWithoutInput) !== JSON.stringify(currentWithoutInput)) {
		return null;
	}
	for (let index = 0; index < previous.input.length; index += 1) {
		if (canonicalInputItem(previous.input[index]) !== canonicalInputItem(current.input[index])) {
			return null;
		}
	}
	return current.input.slice(previous.input.length) as InputItem[];
}

function buildCodexWebSocketRequest(
	requestBody: RequestBody,
	state: CodexWebSocketSessionState | undefined,
): Record<string, unknown> {
	const appendInput = state?.canAppend
		? buildAppendInput(
				state.lastRequest && {
					...state.lastRequest,
					input: [...(state.lastRequest.input ?? []), ...(state.lastResponseItems ?? [])],
				},
				requestBody,
			)
		: null;
	if (appendInput && appendInput.length > 0) {
		if (state?.lastResponseId) {
			return {
				type: "response.create",
				...requestBody,
				previous_response_id: state.lastResponseId,
				input: appendInput,
			};
		}
		return {
			type: "response.append",
			input: appendInput,
		};
	}
	if (state?.canAppend) {
		logCodexDebug("codex websocket append reset", {
			hadTurnStateHeader: Boolean(state.turnState),
			hadModelsEtagHeader: Boolean(state.modelsEtag),
		});
		resetCodexWebSocketAppendState(state);
		resetCodexSessionMetadata(state);
	}
	return {
		type: "response.create",
		...requestBody,
	};
}

function toWebSocketUrl(url: string): string {
	const parsed = new URL(url);
	if (parsed.protocol === "https:") {
		parsed.protocol = "wss:";
	} else if (parsed.protocol === "http:") {
		parsed.protocol = "ws:";
	}
	return parsed.toString();
}

function headersToRecord(headers: Headers): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of headers.entries()) {
		result[key] = value;
	}
	return result;
}

interface CodexWebSocketConnectionOptions {
	idleTimeoutMs: number;
	firstEventTimeoutMs: number;
	onHandshakeHeaders?: (headers: Headers) => void;
	onClose?: () => void;
}

class CodexWebSocketConnection {
	#url: string;
	#headers: Record<string, string>;
	#idleTimeoutMs: number;
	#firstEventTimeoutMs: number;
	#onHandshakeHeaders?: (headers: Headers) => void;
	#onClose?: () => void;
	#socket: WebSocket | null = null;
	#queue: Array<Record<string, unknown> | Error | null> = [];
	#waiters: Array<() => void> = [];
	#connectPromise?: Promise<void>;
	#activeRequest = false;
	#steeringUnsupported = false;
	#steerWaiters = new Map<string, { resolve: (ack: CodexSteerAck) => void; reject: (error: Error) => void }>();

	constructor(url: string, headers: Record<string, string>, options: CodexWebSocketConnectionOptions) {
		this.#url = url;
		this.#headers = headers;
		this.#idleTimeoutMs = options.idleTimeoutMs;
		this.#firstEventTimeoutMs = options.firstEventTimeoutMs;
		this.#onHandshakeHeaders = options.onHandshakeHeaders;
		this.#onClose = options.onClose;
	}

	isOpen(): boolean {
		return this.#socket?.readyState === WebSocket.OPEN;
	}

	matchesAuth(headers: Record<string, string>): boolean {
		return this.#headers.authorization === headers.authorization;
	}

	close(reason = "done"): void {
		if (
			this.#socket &&
			(this.#socket.readyState === WebSocket.OPEN || this.#socket.readyState === WebSocket.CONNECTING)
		) {
			this.#socket.close(1000, reason);
		}
		this.#socket = null;
		this.#onClose?.();
		for (const waiter of this.#steerWaiters.values()) waiter.reject(new Error("Steering socket closed"));
		this.#steerWaiters.clear();
	}

	async connect(signal?: AbortSignal): Promise<void> {
		if (this.isOpen()) return;
		if (this.#connectPromise) {
			logger.time("codexWs:awaitSharedHandshake");
			await this.#connectPromise;
			return;
		}
		const WebSocketWithHeaders = WebSocket as unknown as {
			new (url: string, options?: { headers?: Record<string, string> }): WebSocket;
		};
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		this.#connectPromise = promise;
		const socket = new WebSocketWithHeaders(this.#url, { headers: this.#headers });
		this.#socket = socket;
		let settled = false;
		let timeout: NodeJS.Timeout | undefined;
		const onAbort = () => {
			socket.close(1000, "aborted");
			if (!settled) {
				settled = true;
				reject(createCodexWebSocketTransportError("request was aborted"));
			}
		};
		if (signal) {
			if (signal.aborted) {
				onAbort();
			} else {
				signal.addEventListener("abort", onAbort, { once: true });
			}
		}
		const clearPending = () => {
			if (timeout) clearTimeout(timeout);
			if (signal) signal.removeEventListener("abort", onAbort);
		};
		timeout = setTimeout(() => {
			socket.close(1000, "connect-timeout");
			if (!settled) {
				settled = true;
				reject(createCodexWebSocketTransportError("connection timeout", "connection"));
			}
		}, CODEX_WEBSOCKET_CONNECT_TIMEOUT_MS);

		socket.addEventListener("open", event => {
			if (this.#socket !== socket) return;
			if (!settled) {
				settled = true;
				clearPending();
				this.#captureHandshakeHeaders(socket, event);
				resolve();
			}
		});
		socket.addEventListener("error", event => {
			if (this.#socket !== socket) return;
			const eventRecord = event as unknown as Record<string, unknown>;
			const detail =
				(typeof eventRecord.message === "string" && eventRecord.message) ||
				(eventRecord.error instanceof Error && eventRecord.error.message) ||
				String(event.type);
			const error = createCodexWebSocketTransportError(
				`websocket error: ${detail}`,
				settled ? "stream" : "connection",
				eventRecord.error,
			);
			if (!settled) {
				settled = true;
				clearPending();
				reject(error);
				return;
			}
			this.#push(error);
		});
		socket.addEventListener("close", event => {
			if (this.#socket !== socket) return;
			this.close("closed");
			if (!settled) {
				settled = true;
				clearPending();
				reject(createCodexWebSocketTransportError(`websocket closed before open (${event.code})`, "connection"));
				return;
			}
			this.#push(createCodexWebSocketTransportError(`websocket closed (${event.code})`));
			this.#push(null);
		});
		socket.addEventListener("message", event => {
			if (this.#socket !== socket) return;
			if (typeof event.data !== "string") return;
			try {
				const parsed = JSON.parse(event.data) as Record<string, unknown>;
				if (parsed.type === "error" && typeof parsed.error === "object" && parsed.error) {
					const inner = parsed.error as Record<string, unknown>;
					if (typeof parsed.code !== "string" && typeof inner.code === "string") {
						parsed.code = inner.code;
					}
					if (typeof parsed.message !== "string" && typeof inner.message === "string") {
						parsed.message = inner.message;
					}
				}
				if (parsed.type === "response.steer.accepted" || parsed.type === "response.steer.failed") {
					const steer = parsed.steer as { id?: string; previous_response_id?: string } | undefined;
					const requestId = steer?.previous_response_id ?? "";
					const waiter = this.#steerWaiters.get(requestId);
					if (waiter) {
						this.#steerWaiters.delete(requestId);
						waiter.resolve(
							parsed.type === "response.steer.accepted" && steer?.id
								? { accepted: true, id: steer.id }
								: {
										accepted: false,
										code: typeof parsed.code === "string" ? parsed.code : undefined,
										message: typeof parsed.message === "string" ? parsed.message : undefined,
									},
						);
					} else if (parsed.type === "response.steer.failed" && steer?.id)
						this.#push(createCodexWebSocketTransportError("accepted steering was not committed"));
					return;
				}
				// This rejection belongs to the sole in-flight steering submission,
				// not to the independent response that is still streaming.
				if (
					parsed.type === "error" &&
					parsed.code === "unsupported_native_inflight_message" &&
					this.#steerWaiters.size === 1
				) {
					this.#steeringUnsupported = true;
					const waiter = this.#steerWaiters.values().next().value!;
					this.#steerWaiters.clear();
					waiter.resolve({
						accepted: false,
						code: parsed.code,
						message: typeof parsed.message === "string" ? parsed.message : undefined,
					});
					return;
				}
				this.#push(parsed);
			} catch (error) {
				this.#push(createCodexWebSocketTransportError(String(error)));
			}
		});

		logger.time("codexWs:awaitTcpHandshake");
		try {
			await promise;
		} finally {
			this.#connectPromise = undefined;
		}
	}

	async steer(
		previousResponseId: string,
		input: import("./openai-codex/request-transformer").InputItem[],
	): Promise<CodexSteerAck> {
		if (this.#steeringUnsupported) return { accepted: false, code: "unsupported_native_inflight_message" };
		if (!this.#socket || !this.isOpen()) throw new Error("Steering socket unavailable");
		const id = previousResponseId;
		const { promise, resolve, reject } = Promise.withResolvers<CodexSteerAck>();
		this.#steerWaiters.set(id, { resolve, reject });
		this.#socket.send(JSON.stringify({ type: "response.steer", previous_response_id: previousResponseId, input }));
		return promise;
	}
	async *streamRequest(
		prepare: () => { request: Record<string, unknown>; attach: boolean },
		signal?: AbortSignal,
		liveSteering?: import("../types").LiveSteering,
		state?: CodexWebSocketSessionState,
	): AsyncGenerator<Record<string, unknown>> {
		if (!this.#socket || this.#socket.readyState !== WebSocket.OPEN) {
			throw createCodexWebSocketTransportError("websocket connection is unavailable");
		}
		if (this.#activeRequest) {
			throw createCodexWebSocketTransportError("websocket request already in progress");
		}
		this.#activeRequest = true;
		const onAbort = () => {
			this.close("aborted");
			this.#push(createCodexWebSocketTransportError("request was aborted"));
		};
		if (signal) {
			if (signal.aborted) {
				onAbort();
			} else {
				signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		const pump = liveSteering
			? new CodexSteerPump(liveSteering, this, messages =>
					messages.map(message => ({
						role: "user",
						content: convertResponsesInputContent(message.content, true),
					})),
				)
			: undefined;
		try {
			if (signal?.aborted) throw createCodexWebSocketTransportError("request was aborted");
			const { request, attach } = prepare();
			if (!attach) this.#socket!.send(JSON.stringify(request));
			let sawFirstEvent = false;
			while (true) {
				const next = await this.#nextMessage(
					sawFirstEvent ? this.#idleTimeoutMs : this.#firstEventTimeoutMs,
					sawFirstEvent ? "idle timeout waiting for websocket" : "timeout waiting for first websocket event",
				);
				if (next instanceof Error) {
					throw next;
				}
				if (next === null) {
					throw createCodexWebSocketTransportError("websocket closed before response completion");
				}
				sawFirstEvent = true;
				if (next.type === "response.created") {
					const id = (next.response as { id?: string })?.id;
					if (id) pump?.start(id);
				}
				yield next;
				const eventType = typeof next.type === "string" ? next.type : "";
				if (
					eventType === "response.completed" ||
					eventType === "response.done" ||
					eventType === "response.incomplete" ||
					eventType === "response.failed" ||
					eventType === "error"
				) {
					if (pump) {
						const outcome = await pump.finish();
						if (state && state.connection === this && this.isOpen()) state.acceptedSteering = outcome.accepted;
						if (outcome.uncertain) {
							this.close("steering-uncertain");
							if (state) resetCodexWebSocketAppendState(state);
						}
					}
					break;
				}
			}
		} finally {
			await pump?.finish();
			this.#activeRequest = false;
			if (signal) {
				signal.removeEventListener("abort", onAbort);
			}
		}
	}

	#captureHandshakeHeaders(socket: WebSocket, openEvent?: Event): void {
		if (!this.#onHandshakeHeaders) return;
		const headers = extractCodexWebSocketHandshakeHeaders(socket, openEvent);
		if (!headers) return;
		this.#onHandshakeHeaders(headers);
	}

	#push(item: Record<string, unknown> | Error | null): void {
		this.#queue.push(item);
		const waiter = this.#waiters.shift();
		if (waiter) waiter();
	}

	async #nextMessage(timeoutMs: number, timeoutReason: string): Promise<Record<string, unknown> | Error | null> {
		while (this.#queue.length === 0) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#waiters.push(resolve);
			let timedOut = false;
			let timeout: NodeJS.Timeout | undefined;
			if (timeoutMs > 0) {
				timeout = setTimeout(() => {
					timedOut = true;
					const waiterIndex = this.#waiters.indexOf(resolve);
					if (waiterIndex >= 0) {
						this.#waiters.splice(waiterIndex, 1);
					}
					resolve();
				}, timeoutMs);
			}
			await promise;
			if (timeout) clearTimeout(timeout);
			if (timedOut && this.#queue.length === 0) {
				return createCodexWebSocketTransportError(timeoutReason);
			}
		}
		return this.#queue.shift() ?? null;
	}
}

async function getOrCreateCodexWebSocketConnection(
	state: CodexWebSocketSessionState,
	url: string,
	headers: Headers,
	signal?: AbortSignal,
): Promise<CodexWebSocketConnection> {
	const headerRecord = headersToRecord(headers);
	if (state.connection?.isOpen()) {
		if (state.connection.matchesAuth(headerRecord)) {
			logger.time("codexWs:reuseOpenSocket");
			return state.connection;
		}
		state.connection.close("token-refresh");
		resetCodexWebSocketAppendState(state);
	}
	state.connection?.close("reconnect");
	resetCodexWebSocketAppendState(state);
	resetCodexSessionMetadata(state);
	for (const name of [X_CODEX_TURN_STATE_HEADER, X_MODELS_ETAG_HEADER, X_REASONING_INCLUDED_HEADER])
		delete headerRecord[name];
	logger.time("codexWs:newSocket");
	const connection = new CodexWebSocketConnection(url, headerRecord, {
		idleTimeoutMs: getCodexWebSocketIdleTimeoutMs(),
		firstEventTimeoutMs: getCodexWebSocketFirstEventTimeoutMs(),
		onHandshakeHeaders: handshakeHeaders => {
			if (state.connection === connection) updateCodexSessionMetadataFromHeaders(state, handshakeHeaders);
		},
		onClose: () => {
			if (state.connection !== connection) return;
			resetCodexWebSocketAppendState(state);
			resetCodexSessionMetadata(state);
		},
	});
	state.connection = connection;
	await connection.connect(signal);
	return connection;
}

async function openCodexSseEventStream(
	url: string,
	requestHeaders: Record<string, string> | undefined,
	accountId: string,
	apiKey: string,
	sessionId: string | undefined,
	body: RequestBody,
	state: CodexWebSocketSessionState | undefined,
	signal?: AbortSignal,
	retryFetch = true,
	recovery?: RecoveryState,
): Promise<AsyncGenerator<Record<string, unknown>>> {
	const headers = createCodexHeaders(requestHeaders, accountId, apiKey, sessionId, "sse", state);
	logCodexDebug("codex request", {
		url,
		model: body.model,
		reasoningEffort: body.reasoning?.effort ?? null,
		headers: redactHeaders(headers),
		sentTurnStateHeader: headers.has(X_CODEX_TURN_STATE_HEADER),
		sentModelsEtagHeader: headers.has(X_MODELS_ETAG_HEADER),
	});
	const response = await fetchWithRetry(
		url,
		{
			method: "POST",
			headers,
			body: JSON.stringify(body),
		},
		signal,
		retryFetch,
		recovery,
	);
	logCodexDebug("codex response", {
		url: response.url,
		status: response.status,
		statusText: response.statusText,
		contentType: response.headers.get("content-type") || null,
		cfRay: response.headers.get("cf-ray") || null,
	});
	updateCodexSessionMetadataFromHeaders(state, response.headers);
	if (!response.ok) {
		const info = await parseCodexError(response);
		const error = new Error(info.friendlyMessage || info.message);
		const details = error as { headers?: Headers; status?: number; providerFailureCode?: string };
		details.headers = response.headers;
		details.status = response.status;
		details.providerFailureCode = sanitizeProviderFailureCode(info.code);
		throw error;
	}
	if (!response.body) {
		throw new Error("No response body");
	}
	signal?.throwIfAborted();
	const reader = response.body.getReader();
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		// Cancel settles pending reads synchronously; do not await an upstream cancel hook.
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	};
	const onAbort = () => close();
	signal?.addEventListener("abort", onAbort, { once: true });
	const owned = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const result = await reader.read();
				if (result.done) controller.close();
				else controller.enqueue(result.value);
			} catch (error) {
				controller.error(error);
			}
		},
		cancel: close,
	});
	async function* events(): AsyncGenerator<Record<string, unknown>> {
		try {
			yield* readSseJson<Record<string, unknown>>(owned);
		} finally {
			close();
			signal?.removeEventListener("abort", onAbort);
		}
	}
	return events();
}

function createCodexHeaders(
	initHeaders: Record<string, string> | undefined,
	accountId: string,
	accessToken: string,
	promptCacheKey?: string,
	transport: CodexTransport = "sse",
	state?: CodexWebSocketSessionState,
): Headers {
	const headers = new Headers(initHeaders ?? {});
	headers.delete("x-api-key");
	headers.set("Authorization", `Bearer ${accessToken}`);
	headers.set(OPENAI_HEADERS.ACCOUNT_ID_HEADER, accountId);
	const betaHeader =
		transport === "websocket"
			? OPENAI_HEADER_VALUES.BETA_RESPONSES_WEBSOCKETS_V2
			: OPENAI_HEADER_VALUES.BETA_RESPONSES;
	headers.set(OPENAI_HEADERS.BETA, betaHeader);
	headers.set(OPENAI_HEADERS.ORIGINATOR, OPENAI_HEADER_VALUES.ORIGINATOR_CODEX);
	headers.set("User-Agent", `pi/${packageJson.version} (${os.platform()} ${os.release()}; ${os.arch()})`);
	if (promptCacheKey) {
		headers.set(OPENAI_HEADERS.CONVERSATION_ID, promptCacheKey);
		headers.set(OPENAI_HEADERS.SESSION_ID, promptCacheKey);
	} else {
		headers.delete(OPENAI_HEADERS.CONVERSATION_ID);
		headers.delete(OPENAI_HEADERS.SESSION_ID);
	}
	if (state?.turnState) {
		headers.set(X_CODEX_TURN_STATE_HEADER, state.turnState);
	} else {
		headers.delete(X_CODEX_TURN_STATE_HEADER);
	}
	if (state?.modelsEtag) {
		headers.set(X_MODELS_ETAG_HEADER, state.modelsEtag);
	} else {
		headers.delete(X_MODELS_ETAG_HEADER);
	}
	if (transport === "sse") {
		headers.set("accept", "text/event-stream");
	} else {
		headers.delete("accept");
	}
	headers.set("content-type", "application/json");
	return headers;
}

function logCodexDebug(message: string, details?: Record<string, unknown>): void {
	if (!CODEX_DEBUG) return;
	logger.debug(`[codex] ${message}`, details ?? {});
}

function getRetryDelayMs(
	response: Response | null,
	attempt: number,
	errorBody?: string,
): { delay: number; serverProvided: boolean } {
	const retryAfter = response?.headers?.get("retry-after") || null;
	if (retryAfter) {
		const seconds = Number(retryAfter);
		if (Number.isFinite(seconds)) {
			return { delay: Math.max(0, seconds * 1000), serverProvided: true };
		}
		const parsedDate = Date.parse(retryAfter);
		if (!Number.isNaN(parsedDate)) {
			return { delay: Math.max(0, parsedDate - Date.now()), serverProvided: true };
		}
	}
	if (errorBody) {
		const msMatch = /try again in\s+(\d+(?:\.\d+)?)\s*ms/i.exec(errorBody);
		if (msMatch) {
			const ms = Number(msMatch[1]);
			if (Number.isFinite(ms)) return { delay: Math.max(ms, 100), serverProvided: true };
		}
		const sMatch = /try again in\s+(\d+(?:\.\d+)?)\s*s(?:ec)?/i.exec(errorBody);
		if (sMatch) {
			const seconds = Number(sMatch[1]);
			if (Number.isFinite(seconds)) return { delay: Math.max(seconds * 1000, 100), serverProvided: true };
		}
	}
	return { delay: CODEX_RETRY_DELAY_MS * (attempt + 1), serverProvided: false };
}

async function fetchWithRetry(
	url: string,
	init: RequestInit,
	signal?: AbortSignal,
	retry = true,
	recovery?: RecoveryState,
): Promise<Response> {
	if (recovery)
		return retryProviderRequest(
			async () => {
				const response = await fetch(url, { ...init, signal: signal ?? init.signal });
				if (response.ok) return response;
				const info = await parseCodexError(response);
				const error = Object.assign(new Error(info.friendlyMessage || info.message), {
					status: response.status,
					headers: response.headers,
					providerFailureCode: sanitizeProviderFailureCode(info.code),
				});
				void response.body?.cancel().catch(() => {});
				throw error;
			},
			{ recovery, signal },
		);
	let attempt = 0;
	let rateLimitTimeSpent = 0;
	while (true) {
		try {
			signal?.throwIfAborted();
			const response = await fetch(url, { ...init, signal: signal ?? init.signal });
			if (!retry || !CODEX_RETRYABLE_STATUS.has(response.status)) {
				return response;
			}
			if (signal?.aborted) return response;
			const errorBody = await response.clone().text();
			// Usage-limit errors are persistent (account allocation exhausted) — retrying with the
			// same credential is futile. Bail out immediately so the error propagates to the agent
			// session layer where credential switching happens.
			if (response.status === 429 && isUsageLimitError(errorBody)) {
				return response;
			}
			const { delay, serverProvided } = getRetryDelayMs(response, attempt, errorBody);
			if (response.status === 429 && serverProvided) {
				if (rateLimitTimeSpent + delay > CODEX_RATE_LIMIT_BUDGET_MS) {
					return response;
				}
				rateLimitTimeSpent += delay;
			} else if (attempt >= CODEX_MAX_RETRIES) {
				return response;
			}
			await abortableSleep(delay, signal);
		} catch (error) {
			if (!retry || attempt >= CODEX_MAX_RETRIES || signal?.aborted) {
				throw error;
			}
			const delay = CODEX_RETRY_DELAY_MS * (attempt + 1);
			await abortableSleep(delay, signal);
		}
		attempt += 1;
	}
}

function redactHeaders(headers: Headers): Record<string, string> {
	const redacted: Record<string, string> = {};
	for (const [key, value] of headers.entries()) {
		const lower = key.toLowerCase();
		if (lower === "authorization") {
			redacted[key] = "Bearer [redacted]";
			continue;
		}
		if (
			lower.includes("account") ||
			lower.includes("session") ||
			lower.includes("conversation") ||
			lower === "cookie"
		) {
			redacted[key] = "[redacted]";
			continue;
		}
		redacted[key] = value;
	}
	return redacted;
}

function rewriteUrlForCodex(url: string): string {
	return url.replace(URL_PATHS.RESPONSES, URL_PATHS.CODEX_RESPONSES);
}

function getAccountId(accessToken: string): string {
	const accountId = getCodexAccountId(accessToken);
	if (!accountId) {
		throw new Error("Failed to extract accountId from token");
	}
	return accountId;
}

function convertMessages(model: Model<"openai-codex-responses">, context: Context): ResponseInput {
	const messages: ResponseInput = [];

	const normalizeToolCallId = (id: string): string => {
		if (!id.includes("|")) return id;
		const [callId, itemId] = id.split("|");
		const sanitizedCallId = callId.replace(/[^a-zA-Z0-9_-]/g, "_");
		let sanitizedItemId = itemId.replace(/[^a-zA-Z0-9_-]/g, "_");
		if (!sanitizedItemId.startsWith("fc")) {
			sanitizedItemId = `fc_${sanitizedItemId}`;
		}
		let normalizedCallId = sanitizedCallId.length > 64 ? sanitizedCallId.slice(0, 64) : sanitizedCallId;
		let normalizedItemId = sanitizedItemId.length > 64 ? sanitizedItemId.slice(0, 64) : sanitizedItemId;
		normalizedCallId = normalizedCallId.replace(/_+$/, "");
		normalizedItemId = normalizedItemId.replace(/_+$/, "");
		return `${normalizedCallId}|${normalizedItemId}`;
	};

	const transformedMessages = transformMessages(context.messages, model, normalizeToolCallId);
	let msgIndex = 0;

	for (const msg of transformedMessages) {
		if (msg.role === "user" || msg.role === "developer") {
			const providerPayload = (msg as { providerPayload?: AssistantMessage["providerPayload"] }).providerPayload;
			const historyItems = getOpenAIResponsesHistoryItems(providerPayload, model.provider) as
				| Array<ResponseInput[number]>
				| undefined;
			if (historyItems) {
				messages.push(...historyItems);
				msgIndex += 1;
				continue;
			}

			const normalizedContent = normalizeInputMessageContent(model, msg.content);
			if (normalizedContent.length === 0) continue;
			messages.push({ role: msg.role, content: normalizedContent });
			msgIndex += 1;
			continue;
		}

		if (msg.role === "assistant") {
			const assistantMsg = msg as AssistantMessage;
			const providerPayload = getOpenAIResponsesHistoryPayload(
				assistantMsg.providerPayload,
				model.provider,
				assistantMsg.provider,
			);
			const historyItems = providerPayload?.items as Array<ResponseInput[number]> | undefined;
			if (historyItems) {
				if (providerPayload?.dt) {
					messages.push(...historyItems);
				} else {
					messages.splice(0, messages.length, ...historyItems);
				}
				msgIndex += 1;
				continue;
			}

			const outputItems: ResponseInput = [];
			for (const block of msg.content) {
				if (block.type === "thinking" && (msg.stopReason !== "error" || !!assistantMsg.interruption)) {
					if (block.thinkingSignature) {
						outputItems.push(JSON.parse(block.thinkingSignature) as ResponseReasoningItem);
					}
					continue;
				}
				if (block.type === "text") {
					const textBlock = block as TextContent;
					const parsedSignature = parseTextSignature(textBlock.textSignature);
					let msgId = parsedSignature?.id;
					if (!msgId) {
						msgId = `msg_${msgIndex}`;
					} else if (msgId.length > 64) {
						msgId = `msg_${Bun.hash(msgId).toString(36)}`;
					}
					outputItems.push({
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: textBlock.text.toWellFormed(), annotations: [] }],
						status: "completed",
						id: msgId,
						phase: parsedSignature?.phase ?? textBlock.phase,
					} satisfies ResponseOutputMessage);
					continue;
				}
				if (block.type === "toolCall") {
					const toolCall = block as ToolCall;
					const normalized = normalizeResponsesToolCallId(toolCall.id);
					outputItems.push({
						type: "function_call",
						id: normalized.itemId,
						call_id: normalized.callId,
						name: toolCall.name,
						arguments: JSON.stringify(toolCall.arguments),
					});
				}
			}
			if (outputItems.length > 0) {
				messages.push(...outputItems);
			}
			msgIndex += 1;
			continue;
		}

		if (msg.role === "toolResult") {
			const textResult = msg.content
				.filter(content => content.type === "text")
				.map(content => content.text)
				.join("\n");
			const hasImages = msg.content.some(content => content.type === "image");
			const normalized = normalizeResponsesToolCallId(msg.toolCallId);
			messages.push({
				type: msg.customTool ? "custom_tool_call_output" : "function_call_output",
				call_id: normalized.callId,
				output: (textResult.length > 0 ? textResult : "(see attached image)").toWellFormed(),
			} as ResponseInput[number]);
			if (hasImages && model.input.includes("image")) {
				const contentParts: ResponseInputContent[] = [
					{ type: "input_text", text: "Attached image(s) from tool result:" } satisfies ResponseInputText,
				];
				for (const block of msg.content) {
					if (block.type === "image") {
						contentParts.push({
							type: "input_image",
							detail: "auto",
							image_url: `data:${block.mimeType};base64,${block.data}`,
						} satisfies ResponseInputImage);
					}
				}
				messages.push({ role: "user", content: contentParts });
			}
		}

		msgIndex += 1;
	}

	return messages;
}

function normalizeInputMessageContent(
	model: Model<"openai-codex-responses">,
	content: string | Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>,
): ResponseInputContent[] {
	if (typeof content === "string") {
		if (!content || content.trim() === "") return [];
		return [{ type: "input_text", text: content.toWellFormed() }];
	}

	const normalizedContent: ResponseInputContent[] = content.map(item => {
		if (item.type === "text") {
			return { type: "input_text", text: item.text.toWellFormed() } satisfies ResponseInputText;
		}
		return {
			type: "input_image",
			detail: "auto",
			image_url: `data:${item.mimeType};base64,${item.data}`,
		} satisfies ResponseInputImage;
	});

	const maybeWithoutImages = model.input.includes("image")
		? normalizedContent
		: normalizedContent.filter(item => item.type !== "input_image");
	return maybeWithoutImages.filter(item => item.type !== "input_text" || item.text.trim().length > 0);
}

function convertTools(tools: Tool[]): Array<{
	type: "function";
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	strict?: boolean;
}> {
	return tools.map(tool => {
		const strict = !!(!NO_STRICT && tool.strict);
		const baseParameters = tool.parameters as unknown as Record<string, unknown>;
		const { schema: parameters, strict: effectiveStrict } = adaptSchemaForStrict(baseParameters, strict);
		return {
			type: "function",
			name: tool.name,
			description: tool.description || "",
			parameters,
			...(effectiveStrict ? { strict: true } : tool.strict === false ? { strict: false } : {}),
		};
	});
}

function getString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function sanitizeProviderFailureCode(value: unknown): string | undefined {
	return typeof value === "string" && value.length <= 128 && /^[A-Za-z0-9._-]+$/.test(value) ? value : undefined;
}

class CodexProviderStreamError extends Error {
	readonly retryable: boolean;
	readonly code?: string;
	readonly param?: string;
	readonly providerMessage: string;

	constructor(message: string, retryable: boolean, code?: string, param?: string, providerMessage = message) {
		super(message);
		this.name = "CodexProviderStreamError";
		this.retryable = retryable;
		this.code = sanitizeProviderFailureCode(code);
		this.param = param;
		this.providerMessage = providerMessage;
	}
}

function isRetryableCodexFailureEvent(rawEvent: Record<string, unknown>): boolean {
	const response = asRecord(rawEvent.response);
	const error = asRecord(rawEvent.error) ?? (response ? asRecord(response.error) : null);
	const code = getString(error?.code) ?? getString(error?.type) ?? getString(rawEvent.code);
	if (code && CODEX_RETRYABLE_EVENT_CODES.has(code.toLowerCase())) {
		return true;
	}
	if (code === "invalid_request_error" || code === "previous_response_not_found") return false;
	const message = getString(error?.message) ?? getString(rawEvent.message) ?? getString(response?.message);
	return !!message && CODEX_RETRYABLE_EVENT_MESSAGE.test(message);
}

function createCodexProviderStreamError(rawEvent: Record<string, unknown>): CodexProviderStreamError {
	const response = asRecord(rawEvent.response);
	const providerError = asRecord(rawEvent.error) ?? (response ? asRecord(response.error) : null);
	const code = getString(providerError?.code) ?? getString(providerError?.type) ?? getString(rawEvent.code) ?? "";
	const message = getString(providerError?.message) ?? getString(rawEvent.message) ?? "";
	const param = getString(providerError?.param) ?? getString(rawEvent.param);
	const formattedMessage =
		typeof rawEvent.type === "string" && rawEvent.type === "error"
			? formatCodexErrorEvent(rawEvent, code, message)
			: (formatCodexFailure(rawEvent) ?? "Codex response failed");
	return new CodexProviderStreamError(
		formattedMessage,
		isRetryableCodexFailureEvent(rawEvent),
		code || undefined,
		param,
		message,
	);
}

function isRetryableCodexProviderError(error: unknown): boolean {
	return error instanceof CodexProviderStreamError && error.retryable;
}

function truncate(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}…[truncated ${text.length - limit}]`;
}

function formatCodexFailure(rawEvent: Record<string, unknown>): string | null {
	const response = asRecord(rawEvent.response);
	const error = asRecord(rawEvent.error) ?? (response ? asRecord(response.error) : null);
	const message = getString(error?.message) ?? getString(rawEvent.message) ?? getString(response?.message);
	const code = getString(error?.code) ?? getString(error?.type) ?? getString(rawEvent.code);
	const status = getString(response?.status) ?? getString(rawEvent.status);

	const meta: string[] = [];
	if (code) meta.push(`code=${code}`);
	if (status) meta.push(`status=${status}`);

	if (message) {
		const metaText = meta.length ? ` (${meta.join(", ")})` : "";
		return `Codex response failed: ${message}${metaText}`;
	}
	if (meta.length) {
		return `Codex response failed (${meta.join(", ")})`;
	}
	try {
		return `Codex response failed: ${truncate(JSON.stringify(rawEvent), 800)}`;
	} catch {
		return "Codex response failed";
	}
}

function formatCodexErrorEvent(rawEvent: Record<string, unknown>, code: string, message: string): string {
	const detail = formatCodexFailure(rawEvent);
	if (detail) {
		return detail.replace("response failed", "error event");
	}
	const meta: string[] = [];
	if (code) meta.push(`code=${code}`);
	if (message) meta.push(`message=${message}`);
	if (meta.length > 0) {
		return `Codex error event (${meta.join(", ")})`;
	}
	try {
		return `Codex error event: ${truncate(JSON.stringify(rawEvent), 800)}`;
	} catch {
		return "Codex error event";
	}
}

function canonicalInputItem(item: InputItem): string {
	const { id: _id, status: _status, ...rest } = item as InputItem & { status?: unknown };
	return JSON.stringify(rest);
}

/** Shared Responses endpoint resolution for chat and hosted search transports. */
export function resolveCodexResponsesUrl(baseUrl: string): string {
	const normalized = baseUrl.replace(/\/+$/, "");
	if (normalized.endsWith("/responses")) return normalized;
	if (normalized.endsWith("/codex")) return `${normalized}/responses`;
	return rewriteUrlForCodex(`${normalized}/responses`);
}
