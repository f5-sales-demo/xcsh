import * as nodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as tls from "node:tls";
import Anthropic, { type ClientOptions as AnthropicSdkClientOptions } from "@anthropic-ai/sdk";
import type {
	CitationsDelta,
	ContentBlockParam,
	MessageCreateParamsStreaming,
	MessageParam,
} from "@anthropic-ai/sdk/resources/messages";
import { $env, abortableSleep, isEnoent } from "@f5-sales-demo/pi-utils";
import {
	type AnthropicAdaptiveEffort,
	Effort,
	isAnthropicAlwaysThinkingModel,
	mapEffortToAnthropicAdaptiveEffort,
} from "../model-thinking";
import { calculateCost } from "../models";
import { getEnvApiKey, OUTPUT_FALLBACK_BUFFER } from "../stream";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	CacheRetention,
	Context,
	ImageContent,
	Message,
	Model,
	ProviderSessionState,
	RedactedThinkingContent,
	SimpleStreamOptions,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolResultMessage,
	Usage,
	WebCitation,
} from "../types";
import { isAnthropicOAuthToken, isRecord, normalizeToolCallId, resolveCacheRetention } from "../utils";
import { createAbortSourceTracker } from "../utils/abort";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { finalizeErrorMessage, type RawHttpRequestDump, rewriteCopilotAuthError } from "../utils/http-inspector";
import { createFirstEventWatchdog, getStreamFirstEventTimeoutMs, markFirstStreamEvent } from "../utils/idle-iterator";
import { parseStreamingJson } from "../utils/json-parse";
import { parseGitHubCopilotApiKey } from "../utils/oauth/github-copilot";
import { retryProviderRequest } from "../utils/provider-retry";
import { attachRecoveryFailure } from "../utils/recovery";
import { adaptSchemaForStrict } from "../utils/schema";
import { ToolCallArgumentsStream } from "../utils/streaming-json";
import {
	abliterationError,
	abliterationFailure,
	abliterationFetch,
	abliterationReasoning,
	abliterationSessionHeaders,
	assertAbliterationModel,
	isAbliterationRoute,
} from "./abliteration";
import { type AnthropicAuthentication, resolveAnthropicAuthentication } from "./anthropic-authentication";
import {
	applyAnthropicControls,
	getAnthropicContextBetas,
	getAnthropicControlBetas,
	normalizeAnthropicCompactionParams,
	validateAnthropicControls,
} from "./anthropic-controls";
import {
	AnthropicNativeHistory,
	applyAnthropicCacheCreation,
	applyAnthropicIterationUsage,
} from "./anthropic-native-history";
import {
	getAnthropicThreadState,
	isAnthropicThreadReplayError,
	markAnthropicRequestTelemetry,
} from "./anthropic-threads";
import { cloudflareGatewayHeaders, resolveCloudflareEndpoint } from "./cloudflare-route";
import {
	buildCopilotDynamicHeaders,
	hasCopilotVisionInput,
	resolveGitHubCopilotBaseUrl,
} from "./github-copilot-headers";
import { transformMessages } from "./transform-messages";

export type AnthropicHeaderOptions = {
	apiKey: string;
	baseUrl?: string;
	isOAuth?: boolean;
	extraBetas?: string[];
	stream?: boolean;
	modelHeaders?: Record<string, string>;
};

export function normalizeAnthropicBaseUrl(baseUrl?: string): string | undefined {
	const trimmed = baseUrl?.trim();
	if (!trimmed) {
		return undefined;
	}
	const withoutTrailingSlashes = trimmed.replace(/\/+$/, "");
	return withoutTrailingSlashes.endsWith("/v1") ? withoutTrailingSlashes.slice(0, -3) : withoutTrailingSlashes;
}

// Build deduplicated beta header string
export function buildBetaHeader(baseBetas: string[], extraBetas: string[]): string {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const beta of [...baseBetas, ...extraBetas]) {
		const trimmed = beta.trim();
		if (trimmed && !seen.has(trimmed)) {
			seen.add(trimmed);
			result.push(trimmed);
		}
	}
	return result.join(",");
}

const claudeCodeProtocolBeta = ["oauth", "2025", "04", "20"].join("-");
const claudeCodeBetaDefaults = [
	"claude-code-20250219",
	claudeCodeProtocolBeta,
	"interleaved-thinking-2025-05-14",
	"context-management-2025-06-27",
	"prompt-caching-scope-2026-01-05",
];
function getHeaderCaseInsensitive(headers: Record<string, string> | undefined, headerName: string): string | undefined {
	if (!headers) return undefined;
	const normalizedName = headerName.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === normalizedName) return value;
	}
	return undefined;
}

function isClaudeCodeClientUserAgent(userAgent: string | undefined): userAgent is string {
	if (!userAgent) return false;
	return userAgent.toLowerCase().startsWith("claude-cli");
}

function isAnthropicApiBaseUrl(baseUrl?: string): boolean {
	if (!baseUrl) return true;
	try {
		const url = new URL(baseUrl);
		return url.protocol.toLowerCase() === "https:" && url.hostname.toLowerCase() === "api.anthropic.com";
	} catch {
		return false;
	}
}

const sharedHeaders = {
	"Accept-Encoding": "gzip, deflate, br, zstd",
	Connection: "keep-alive",
	"Content-Type": "application/json",
	"Anthropic-Version": "2023-06-01",
	"Anthropic-Dangerous-Direct-Browser-Access": "true",
	"X-App": "cli",
};

export function buildAnthropicHeaders(options: AnthropicHeaderOptions): Record<string, string> {
	const oauthToken = options.isOAuth ?? isAnthropicOAuthToken(options.apiKey);
	const extraBetas = options.extraBetas ?? [];
	const stream = options.stream ?? false;
	const betaHeader = buildBetaHeader(claudeCodeBetaDefaults, extraBetas);
	const acceptHeader = stream ? "text/event-stream" : "application/json";
	const modelHeaders = Object.fromEntries(
		Object.entries(options.modelHeaders ?? {}).filter(([key]) => !enforcedHeaderKeys.has(key.toLowerCase())),
	);

	if (oauthToken) {
		const incomingUserAgent = getHeaderCaseInsensitive(options.modelHeaders, "User-Agent");
		const userAgent = isClaudeCodeClientUserAgent(incomingUserAgent)
			? incomingUserAgent
			: `claude-cli/${claudeCodeVersion} (external, cli)`;
		return {
			...modelHeaders,
			...claudeCodeHeaders,
			Accept: acceptHeader,
			Authorization: `Bearer ${options.apiKey}`,
			...sharedHeaders,
			"Anthropic-Beta": betaHeader,
			"User-Agent": userAgent,
		};
	} else if (!isAnthropicApiBaseUrl(options.baseUrl)) {
		return {
			...modelHeaders,
			Accept: acceptHeader,
			Authorization: `Bearer ${options.apiKey}`,
			...sharedHeaders,
			"Anthropic-Beta": betaHeader,
		};
	} else {
		return {
			...modelHeaders,
			Accept: acceptHeader,
			...sharedHeaders,
			"Anthropic-Beta": betaHeader,
			"X-Api-Key": options.apiKey,
		};
	}
}

type AnthropicCacheControl = { type: "ephemeral"; ttl?: "1h" | "5m" };

function getCacheControl(
	_baseUrl: string,
	cacheRetention?: CacheRetention,
): { retention: CacheRetention; cacheControl?: AnthropicCacheControl } {
	const retention = resolveCacheRetention(cacheRetention);
	if (retention === "none") {
		return { retention };
	}
	const ttl = retention === "long" ? "1h" : undefined;
	return {
		retention,
		cacheControl: { type: "ephemeral", ...(ttl && { ttl }) },
	};
}

// Stealth mode: Mimic Claude Code headers and tool prefixing.
export const claudeCodeVersion = "2.1.341";
export const claudeToolPrefix: string = "proxy_";
export const claudeCodeSystemInstruction = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

export function mapStainlessOs(platform: string): "MacOS" | "Windows" | "Linux" | "FreeBSD" | `Other::${string}` {
	switch (platform.toLowerCase()) {
		case "darwin":
			return "MacOS";
		case "windows":
		case "win32":
			return "Windows";
		case "linux":
			return "Linux";
		case "freebsd":
			return "FreeBSD";
		default:
			return `Other::${platform.toLowerCase()}`;
	}
}

export function mapStainlessArch(arch: string): "x64" | "arm64" | "x86" | `other::${string}` {
	switch (arch.toLowerCase()) {
		case "amd64":
		case "x64":
			return "x64";
		case "arm64":
		case "aarch64":
			return "arm64";
		case "386":
		case "x86":
		case "ia32":
			return "x86";
		default:
			return `other::${arch.toLowerCase()}`;
	}
}

export const claudeCodeHeaders = {
	"X-Stainless-Retry-Count": "0",
	"X-Stainless-Runtime-Version": "v24.3.0",
	"X-Stainless-Package-Version": "0.74.0",
	"X-Stainless-Runtime": "node",
	"X-Stainless-Lang": "js",
	"X-Stainless-Arch": mapStainlessArch(process.arch),
	"X-Stainless-Os": mapStainlessOs(process.platform),
	"X-Stainless-Timeout": "600",
} as const;

const enforcedHeaderKeys = new Set(
	[
		...Object.keys(claudeCodeHeaders),
		"Accept",
		"Accept-Encoding",
		"Connection",
		"Content-Type",
		"Anthropic-Version",
		"Anthropic-Dangerous-Direct-Browser-Access",
		"Anthropic-Beta",
		"User-Agent",
		"X-App",
		"Authorization",
		"X-Api-Key",
	].map(key => key.toLowerCase()),
);

const CLAUDE_BILLING_HEADER_PREFIX = "x-anthropic-billing-header:";

function createClaudeBillingHeader(payload: unknown): string {
	const payloadJson = JSON.stringify(payload) ?? "";
	const cch = nodeCrypto.createHash("sha256").update(payloadJson).digest("hex").slice(0, 5);
	const randomBytes = new Uint8Array(2);
	crypto.getRandomValues(randomBytes);
	const buildHash = Array.from(randomBytes, byte => byte.toString(16).padStart(2, "0"))
		.join("")
		.slice(0, 3);
	return `${CLAUDE_BILLING_HEADER_PREFIX} cc_version=${claudeCodeVersion}.${buildHash}; cc_entrypoint=cli; cch=${cch};`;
}

const CLAUDE_CLOAKING_USER_ID_REGEX =
	/^user_[0-9a-fA-F]{64}_account_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_session_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isClaudeCloakingUserId(userId: string): boolean {
	return CLAUDE_CLOAKING_USER_ID_REGEX.test(userId);
}

export function generateClaudeCloakingUserId(): string {
	const userHash = nodeCrypto.randomBytes(32).toString("hex");
	const accountId = nodeCrypto.randomUUID().toLowerCase();
	const sessionId = nodeCrypto.randomUUID().toLowerCase();
	return `user_${userHash}_account_${accountId}_session_${sessionId}`;
}

function resolveAnthropicMetadataUserId(userId: unknown, isOAuthToken: boolean): string | undefined {
	if (typeof userId === "string") {
		if (!isOAuthToken || isClaudeCloakingUserId(userId)) {
			return userId;
		}
	}

	if (!isOAuthToken) return undefined;
	return generateClaudeCloakingUserId();
}
const ANTHROPIC_BUILTIN_TOOL_NAMES = new Set(["web_search", "code_execution", "text_editor", "computer"]);
export const applyClaudeToolPrefix = (name: string, prefixOverride: string = claudeToolPrefix) => {
	if (!prefixOverride) return name;
	if (ANTHROPIC_BUILTIN_TOOL_NAMES.has(name.toLowerCase())) return name;
	const prefix = prefixOverride.toLowerCase();
	if (name.toLowerCase().startsWith(prefix)) return name;
	return `${prefixOverride}${name}`;
};

export const stripClaudeToolPrefix = (name: string, prefixOverride: string = claudeToolPrefix) => {
	if (!prefixOverride) return name;
	const prefix = prefixOverride.toLowerCase();
	if (!name.toLowerCase().startsWith(prefix)) return name;
	return name.slice(prefixOverride.length);
};

/**
 * Convert content blocks to Anthropic API format
 */
function convertContentBlocks(content: (TextContent | ImageContent)[]):
	| string
	| Array<
			| { type: "text"; text: string }
			| {
					type: "image";
					source: {
						type: "base64";
						media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
						data: string;
					};
			  }
	  > {
	// If only text blocks, return as concatenated string for simplicity
	const hasImages = content.some(c => c.type === "image");
	if (!hasImages) {
		return content
			.map(c => (c as TextContent).text)
			.join("\n")
			.toWellFormed();
	}

	// If we have images, convert to content block array
	const blocks = content.map(block => {
		if (block.type === "text") {
			return {
				type: "text" as const,
				text: block.text.toWellFormed(),
			};
		}
		return {
			type: "image" as const,
			source: {
				type: "base64" as const,
				media_type: block.mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
				data: block.data,
			},
		};
	});

	// If only images (no text), add placeholder text block
	const hasText = blocks.some(b => b.type === "text");
	if (!hasText) {
		blocks.unshift({
			type: "text" as const,
			text: "(see attached image)",
		});
	}

	return blocks;
}

/**
 * Anthropic's `output_config.effort` enum. Single source of truth lives in
 * model-thinking so the mapper and this raw-passthrough path cannot drift.
 */
export type AnthropicEffort = AnthropicAdaptiveEffort;

export interface AnthropicOptions extends StreamOptions {
	serviceTier?: SimpleStreamOptions["serviceTier"];
	/**
	 * Enable extended thinking.
	 * For Opus 4.6+: uses adaptive thinking (Claude decides when/how much to think).
	 * For older models: uses budget-based thinking with thinkingBudgetTokens.
	 */
	thinkingEnabled?: boolean;
	/**
	 * Token budget for extended thinking (older models only).
	 * Ignored for Opus 4.6+ which uses adaptive thinking.
	 */
	thinkingBudgetTokens?: number;
	/**
	 * Effort level for adaptive thinking (Opus 4.6+ only).
	 * Controls how much thinking Claude allocates:
	 * - "max": Always thinks with no constraints
	 * - "high": Always thinks, deep reasoning (default)
	 * - "medium": Moderate thinking, may skip for simple queries
	 * - "low": Minimal thinking, skips for simple tasks
	 * Ignored for older models.
	 */
	effort?: AnthropicEffort;
	/**
	 * Optional reasoning level fallback for direct Anthropic provider usage.
	 * Converted to adaptive effort when effort is not explicitly provided.
	 */
	reasoning?: SimpleStreamOptions["reasoning"];
	interleavedThinking?: boolean;
	toolChoice?: "auto" | "any" | "none" | { type: "tool"; name: string };
	betas?: string[] | string;
	/** Force OAuth bearer auth mode for proxy tokens that don't match Anthropic token prefixes. */
	isOAuth?: boolean;
	/**
	 * Pre-built Anthropic client instance. When provided, skips internal client
	 * construction entirely. Use this to inject alternative SDK clients such as
	 * `AnthropicVertex` that shares the same messaging API.
	 */
	client?: Anthropic;
}

export type AnthropicClientOptionsArgs = {
	providerSessionState?: Map<string, ProviderSessionState>;
	authentication?: AnthropicAuthentication;
	fetch?: AnthropicSdkClientOptions["fetch"];
	model: Model<"anthropic-messages">;
	apiKey: string;
	extraBetas?: string[];
	stream?: boolean;
	interleavedThinking?: boolean;
	headers?: Record<string, string>;
	dynamicHeaders?: Record<string, string>;
	isOAuth?: boolean;
};

export type AnthropicClientOptionsResult = {
	isOAuthToken: boolean;
	apiKey: string | null;
	authToken?: string;
	baseURL?: string;
	maxRetries: number;
	dangerouslyAllowBrowser: boolean;
	defaultHeaders: Record<string, string>;
	logLevel: AnthropicSdkClientOptions["logLevel"];
	fetchOptions?: AnthropicSdkClientOptions["fetchOptions"];
};

const CLAUDE_CODE_TLS_CIPHERS = tls.DEFAULT_CIPHERS;

type FoundryTlsOptions = {
	ca?: string | string[];
	cert?: string;
	key?: string;
};

function isFoundryEnabled(): boolean {
	const value = $env.CLAUDE_CODE_USE_FOUNDRY;
	if (!value) return false;
	const normalized = value.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function resolveAnthropicBaseUrl(model: Model<"anthropic-messages">, apiKey?: string): string | undefined {
	if (model.provider === "github-copilot") {
		return normalizeAnthropicBaseUrl(resolveGitHubCopilotBaseUrl(model.baseUrl, apiKey) ?? model.baseUrl);
	}
	if (model.provider === "anthropic" && isFoundryEnabled()) {
		const foundryBaseUrl = normalizeAnthropicBaseUrl($env.FOUNDRY_BASE_URL);
		if (foundryBaseUrl) {
			return foundryBaseUrl;
		}
	}
	if (model.provider === "anthropic") {
		return normalizeAnthropicBaseUrl(model.baseUrl) ?? "https://api.anthropic.com";
	}
	return normalizeAnthropicBaseUrl(model.baseUrl);
}

function parseAnthropicCustomHeaders(rawHeaders: string | undefined): Record<string, string> | undefined {
	const source = rawHeaders?.trim();
	if (!source) return undefined;

	const parsed: Record<string, string> = {};
	for (const token of source.split(/\r?\n|,/)) {
		const entry = token.trim();
		if (!entry) continue;
		const separatorIndex = entry.indexOf(":");
		if (separatorIndex <= 0) continue;
		const key = entry.slice(0, separatorIndex).trim();
		const value = entry.slice(separatorIndex + 1).trim();
		if (!key || !value) continue;
		parsed[key] = value;
	}

	return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function resolveAnthropicCustomHeaders(model: Model<"anthropic-messages">): Record<string, string> | undefined {
	if (model.provider !== "anthropic") return undefined;
	if (!isFoundryEnabled()) return undefined;
	return parseAnthropicCustomHeaders($env.ANTHROPIC_CUSTOM_HEADERS);
}

function looksLikeFilePath(value: string): boolean {
	return value.includes("/") || value.includes("\\") || /\.(pem|crt|cer|key)$/i.test(value);
}

function resolvePemValue(value: string | undefined, name: string): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;

	const inline = trimmed.replace(/\\n/g, "\n");
	if (inline.includes("-----BEGIN")) {
		return inline;
	}

	if (looksLikeFilePath(trimmed)) {
		try {
			return fs.readFileSync(trimmed, "utf8");
		} catch (error) {
			if (isEnoent(error)) {
				throw new Error(`${name} path does not exist: ${trimmed}`);
			}
			throw error;
		}
	}

	return inline;
}

function resolveFoundryTlsOptions(model: Model<"anthropic-messages">): FoundryTlsOptions | undefined {
	if (model.provider !== "anthropic") return undefined;
	if (!isFoundryEnabled()) return undefined;

	const ca = resolvePemValue($env.NODE_EXTRA_CA_CERTS, "NODE_EXTRA_CA_CERTS");
	const cert = resolvePemValue($env.CLAUDE_CODE_CLIENT_CERT, "CLAUDE_CODE_CLIENT_CERT");
	const key = resolvePemValue($env.CLAUDE_CODE_CLIENT_KEY, "CLAUDE_CODE_CLIENT_KEY");

	if ((cert && !key) || (!cert && key)) {
		throw new Error("Both CLAUDE_CODE_CLIENT_CERT and CLAUDE_CODE_CLIENT_KEY must be set for mTLS.");
	}

	const options: FoundryTlsOptions = {};
	if (ca) options.ca = [...tls.rootCertificates, ca];
	if (cert) options.cert = cert;
	if (key) options.key = key;
	return Object.keys(options).length > 0 ? options : undefined;
}

function buildClaudeCodeTlsFetchOptions(
	model: Model<"anthropic-messages">,
	baseUrl: string | undefined,
): AnthropicSdkClientOptions["fetchOptions"] | undefined {
	if (model.provider !== "anthropic") return undefined;
	if (!baseUrl) return undefined;

	let serverName: string;
	try {
		serverName = new URL(baseUrl).hostname;
	} catch {
		return undefined;
	}

	if (!serverName) return undefined;

	const foundryTlsOptions = resolveFoundryTlsOptions(model);

	return {
		tls: {
			rejectUnauthorized: true,
			serverName,
			...(CLAUDE_CODE_TLS_CIPHERS ? { ciphers: CLAUDE_CODE_TLS_CIPHERS } : {}),
			...(foundryTlsOptions ?? {}),
		},
	};
}
function mergeHeaders(...headerSources: (Record<string, string> | undefined)[]): Record<string, string> {
	const merged: Record<string, string> = {};
	for (const headers of headerSources) {
		if (headers) {
			Object.assign(merged, headers);
		}
	}
	return merged;
}

// The Anthropic SDK logs malformed SSE frames directly before rethrowing them.
// We surface the resulting provider error ourselves, so keep the SDK quiet.
const ANTHROPIC_SDK_LOG_LEVEL = "off" as const;

const PROVIDER_MAX_RETRIES = 3;
const PROVIDER_BASE_DELAY_MS = 2000;

/**
 * Check if an error from the Anthropic SDK is a rate-limit/transient error that
 * should be retried before any content has been emitted.
 *
 * Includes malformed JSON stream-envelope parse errors seen from some
 * Anthropic-compatible proxy endpoints.
 */
/** Transient stream corruption errors where the response was truncated mid-JSON. */
function isTransientStreamParseError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return /json parse error|unterminated string|unexpected end of json input/i.test(error.message);
}

const ANTHROPIC_STREAM_ENVELOPE_ERROR_PREFIX = "Anthropic stream envelope error:";

function createAnthropicStreamEnvelopeError(message: string): Error {
	return new Error(`${ANTHROPIC_STREAM_ENVELOPE_ERROR_PREFIX} ${message}`);
}

const ANTHROPIC_PRE_MESSAGE_START_EVENT_TYPES = new Set([
	"content_block_start",
	"content_block_delta",
	"content_block_stop",
	"message_delta",
	"message_stop",
	"message_start",
]);

function shouldIgnoreAnthropicPreambleEvent(eventType: unknown): boolean {
	if (typeof eventType !== "string") return false;
	if (eventType === "ping") return true;
	return !ANTHROPIC_PRE_MESSAGE_START_EVENT_TYPES.has(eventType);
}

function isTransientStreamEnvelopeError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return (
		error.message.includes(ANTHROPIC_STREAM_ENVELOPE_ERROR_PREFIX) ||
		/stream event order|before message_start|before terminal stop signal/i.test(error.message)
	);
}

function isProviderRetryableStreamEnvelopeError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return /stream event order|before message_start/i.test(error.message);
}

export function isProviderRetryableError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const msg = error.message.toLowerCase();
	if (isAnthropicPermanentErrorMessage(msg)) return false;
	return (
		/rate.?limit|too many requests|overloaded|service.?unavailable|internal_error|stream error.*received from peer|1302|timed?\s*out while waiting for the first event|timeout waiting for first/i.test(
			msg,
		) ||
		isTransientStreamParseError(error) ||
		isProviderRetryableStreamEnvelopeError(error)
	);
}

export function isAnthropicPermanentErrorMessage(message: string): boolean {
	return /fast_mode_not_honored|inference_speed_not_honored|credits_required|obsolete[_ -]?client|client[_ -]?(?:is[_ -]?)?too[_ -]?old|version of (?:claude code|the client) is no longer supported/i.test(
		message,
	);
}

export function rewriteAnthropicPermanentError(errorMessage: string): string {
	if (/credits_required/i.test(errorMessage)) {
		return "Anthropic access requires credits for this model. Check the account's Claude subscription or API billing entitlement, then retry.";
	}
	if (
		/obsolete[_ -]?client|client[_ -]?(?:is[_ -]?)?too[_ -]?old|version of (?:claude code|the client) is no longer supported/i.test(
			errorMessage,
		)
	) {
		return "Anthropic rejected this xcsh client version. Upgrade xcsh to the latest release, then retry.";
	}
	return errorMessage;
}

/**
 * Map an Anthropic `citations_delta` citation to a `WebCitation`.
 *
 * Only web-search citations are carried: the char/page/content-block locations belong to the
 * document-citations API, which cites user-supplied documents rather than search results and has
 * no source URL to render as a chip.
 */
function mapAnthropicWebCitation(citation: CitationsDelta["citation"]): WebCitation | undefined {
	if (citation.type !== "web_search_result_location") return undefined;
	return {
		type: "web_search_result_location",
		url: citation.url,
		...(citation.title ? { title: citation.title } : {}),
		...(citation.cited_text ? { citedText: citation.cited_text } : {}),
		...(citation.encrypted_index ? { encryptedIndex: citation.encrypted_index } : {}),
	};
}

function createEmptyUsage(premiumRequests?: number): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		...(premiumRequests === undefined ? {} : { premiumRequests }),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export const streamAnthropic: StreamFunction<"anthropic-messages"> = (
	model: Model<"anthropic-messages">,
	context: Context,
	options?: AnthropicOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	model = { ...model, baseUrl: resolveCloudflareEndpoint(model.provider, model.baseUrl, options) };
	if (model.compat?.sendSessionAffinityHeaders && options?.sessionId)
		options = {
			...options,
			headers: {
				...options.headers,
				[model.provider === "openrouter" ? "x-session-id" : "x-session-affinity"]: options.sessionId,
			},
		};

	(async () => {
		const startTime = Date.now();
		let firstTokenTime: number | undefined;

		const copilotDynamicHeaders =
			model.provider === "github-copilot"
				? buildCopilotDynamicHeaders({
						messages: context.messages,
						hasImages: hasCopilotVisionInput(context.messages),
						premiumMultiplier: model.premiumMultiplier,
						headers: { ...(model.headers ?? {}), ...(options?.headers ?? {}) },
						initiatorOverride: options?.initiatorOverride,
					})
				: undefined;
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api as Api,
			provider: model.provider,
			model: model.id,
			responseAttribution: { requestedModel: model.id },
			usage: createEmptyUsage(copilotDynamicHeaders?.premiumRequests),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		let rawRequestDump: RawHttpRequestDump | undefined;
		let activeAbortTracker = createAbortSourceTracker(options?.signal);

		const abliteration = isAbliterationRoute(model.provider);
		try {
			if (abliteration) assertAbliterationModel(model);
			validateAnthropicControls(options ?? {});
			let client: Anthropic;
			let isOAuthToken: boolean;

			if (options?.client && !abliteration) {
				client = options.client;
				isOAuthToken = false;
			} else {
				const apiKey =
					options?.apiKey ??
					(abliteration || !options?.authentication ? getEnvApiKey(model.provider) : undefined) ??
					"";
				if (abliteration && !apiKey) throw new Error("Abliteration requires reauthentication.");

				const created = createClient(model, {
					model,
					apiKey,
					extraBetas: [
						...normalizeExtraBetas(options?.betas),
						...(!(options?.isOAuth ?? isAnthropicOAuthToken(apiKey)) &&
						resolveCacheRetention(options?.cacheRetention) === "long" &&
						model.compat?.extendedCacheTtlBeta !== false
							? ["extended-cache-ttl-2025-04-11"]
							: []),
						...getAnthropicControlBetas(options ?? {}, model),
						...getAnthropicContextBetas(context, model),
						...(context.messages.some(
							message =>
								(message.role === "user" || message.role === "assistant") &&
								message.providerPayload?.type === "anthropicHistory" &&
								message.providerPayload.blocks.some(block => block.type === "compaction" && block.signature),
						)
							? ["compact-2026-09-04"]
							: []),
						...(model.compat?.supportsMidConvoToolChanges ? ["mid-conversation-tool-changes-2026-07-01"] : []),
					],
					stream: true,
					interleavedThinking: abliteration ? false : (options?.interleavedThinking ?? true),
					headers: abliteration ? abliterationSessionHeaders(options) : options?.headers,
					dynamicHeaders: copilotDynamicHeaders?.headers,
					isOAuth: abliteration ? false : options?.isOAuth,
					authentication: abliteration ? undefined : options?.authentication,
					fetch: abliteration ? abliterationFetch(options?.fetch) : options?.fetch,
					providerSessionState: abliteration ? undefined : options?.providerSessionState,
				});
				client = created.client;
				isOAuthToken = created.isOAuthToken;
			}
			if (isOAuthToken) output.usage.billing = "subscription";
			const baseUrl =
				resolveAnthropicBaseUrl(model, options?.apiKey ?? getEnvApiKey(model.provider) ?? "") ??
				"https://api.anthropic.com";
			let params = buildParams(model, baseUrl, context, isOAuthToken, options);
			const replacementPayload = await options?.onPayload?.(params, model);
			if (replacementPayload !== undefined) {
				params = replacementPayload as typeof params;
			}
			normalizeAnthropicCompactionParams(params);
			const threadState = abliteration ? undefined : getAnthropicThreadState(model, baseUrl, options ?? {});
			let requestParams = threadState?.prepare(params) ?? params;
			rawRequestDump = {
				provider: model.provider,
				api: output.api,
				model: model.id,
				method: "POST",
				url: `${baseUrl}/v1/messages`,
				body: params,
			};

			type Block = (
				| ThinkingContent
				| RedactedThinkingContent
				| TextContent
				| (ToolCall & { partialJson: string; hasJsonDeltas: boolean })
			) & { index: number };
			const blocks = output.content as Block[];
			const firstEventTimeoutMs = options?.streamFirstEventTimeoutMs ?? getStreamFirstEventTimeoutMs();
			stream.push({ type: "start", partial: output });
			// Retry loop for transient errors from the stream.
			// Provider-level transport/rate-limit failures: only before any streamed content starts.
			// Malformed envelopes/JSON: only before replay-unsafe text/tool events are visible on this stream.
			let providerRetryAttempt = 0;
			let threadReplayAttempted = false;
			const bufferedTools: AssistantMessageEvent[] = [];
			const emit = (event: AssistantMessageEvent) => {
				if (options?.fallbacks?.length && event.type.startsWith("toolcall_")) bufferedTools.push(event);
				else stream.push(event);
			};
			while (true) {
				let usageSnapshot: Record<string, any> = {};
				const nativeHistory = new AnthropicNativeHistory(baseUrl);
				const argumentStreams = new Map<number, ToolCallArgumentsStream>();
				activeAbortTracker = createAbortSourceTracker(options?.signal);
				const firstEventTimeoutAbortError = new Error(
					"Anthropic stream timed out while waiting for the first event",
				);
				const { requestSignal } = activeAbortTracker;
				const anthropicRequest = () =>
					client.messages.create({ ...requestParams, stream: true }, { signal: requestSignal, maxRetries: 0 });
				let streamedReplayUnsafeContent = false;

				// SERVER-SIDE tools (Anthropic's built-in web search) are executed by the provider,
				// so their blocks are deliberately NOT pushed into `output.content`: there is nothing
				// for the agent loop to dispatch, and keeping their `encrypted_content` out of history
				// avoids the byte-exact echo requirement that would 400 a follow-up turn. They are
				// tracked here only long enough to report progress — keyed by the stream's block index
				// (to accumulate the query) and by tool id (to name the matching result block).
				// Declared inside the retry loop so a replayed attempt starts clean.
				const serverToolUses = new Map<
					number,
					{ id: string; name: string; partialJson: string; inlineInput: unknown }
				>();
				const serverToolNames = new Map<string, string>();

				try {
					const { data: anthropicStream, response } = await retryProviderRequest(
						() => anthropicRequest().withResponse(),
						{
							recovery: options?.recovery,
							signal: requestSignal,
							...(abliteration
								? { maxRetries: options?.maxRetries, maxRetryDelayMs: options?.maxRetryDelayMs }
								: {}),
						},
					);
					await options?.onResponse?.(
						{ status: response.status, headers: Object.fromEntries(response.headers.entries()) },
						model,
					);
					const firstEventWatchdog = createFirstEventWatchdog(firstEventTimeoutMs, () =>
						activeAbortTracker.abortLocally(firstEventTimeoutAbortError),
					);
					let sawEvent = false;
					let sawMessageStart = false;
					let sawTerminalEnvelope = false;
					let lastEnvelopeEvent = "none";

					for await (const event of markFirstStreamEvent(anthropicStream, firstEventWatchdog)) {
						await options?.onProviderStreamEvent?.(event, model);
						nativeHistory.consume(event);
						sawEvent = true;
						lastEnvelopeEvent = event.type;

						if (event.type === "message_start") {
							if (sawMessageStart) {
								continue;
							}
							sawMessageStart = true;
							output.responseId = event.message.id;
							if (event.message.model) {
								output.responseAttribution = {
									...(output.responseAttribution ?? { requestedModel: model.id }),
									responseModel: event.message.model,
									responseModelSource: "response-body",
								};
							}
							output.usage.input = event.message.usage.input_tokens || 0;
							output.usage.output = event.message.usage.output_tokens || 0;
							output.usage.cacheRead = event.message.usage.cache_read_input_tokens || 0;
							output.usage.cacheWrite = event.message.usage.cache_creation_input_tokens || 0;
							output.usage.totalTokens =
								output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
							calculateCost(model, output.usage);
							usageSnapshot = structuredClone(event.message.usage);
							applyAnthropicCacheCreation(usageSnapshot, output.usage, model.cost);
							const startServedModel = applyAnthropicIterationUsage(
								usageSnapshot,
								output.usage,
								model,
								options?.fallbacks,
							);
							if (startServedModel)
								output.responseAttribution = {
									requestedModel: model.id,
									responseModel: startServedModel,
									responseModelSource: "response-body",
								};
							const wireUsage = event.message.usage as unknown as {
								speed?: "standard" | "fast";
								service_tier?: string;
							};
							output.usage.inferenceSpeed = wireUsage.speed;
							output.usage.processingTier = wireUsage.service_tier;
							if (
								options?.serviceTier === "priority" &&
								wireUsage.speed === "standard" &&
								!options.fallbacks?.some(target => target.speed === "standard")
							) {
								output.providerFailureCode = "fast_mode_not_honored";
								throw new Error(
									"Anthropic fast mode was requested, but the provider reported standard speed (fast_mode_not_honored)",
								);
							}
							continue;
						}

						if (!sawMessageStart) {
							if (shouldIgnoreAnthropicPreambleEvent(event.type)) {
								continue;
							}
							throw createAnthropicStreamEnvelopeError(`received ${event.type} before message_start`);
						}

						if (event.type === "content_block_start") {
							const nativeBlock = event.content_block as unknown as Record<string, any>;
							if (nativeBlock.type === "fallback") {
								bufferedTools.length = 0;
								output.content.length = 0;
								continue;
							}
							if (nativeBlock.type === "compaction") {
								blocks.push({ type: "text", text: nativeBlock.content ?? "", index: event.index });
								continue;
							}
							if (nativeBlock.type === "web_fetch_tool_result") {
								stream.push({
									type: "server_tool_end",
									toolName: "web_fetch",
									toolId: nativeBlock.tool_use_id,
									partial: output,
								});
								continue;
							}
							if (!firstTokenTime) firstTokenTime = Date.now();
							if (event.content_block.type === "text") {
								streamedReplayUnsafeContent = true;
								const block: Block = {
									type: "text",
									text: "",
									index: event.index,
								};
								output.content.push(block);
								stream.push({
									type: "text_start",
									contentIndex: output.content.length - 1,
									partial: output,
								});
							} else if (event.content_block.type === "thinking") {
								if (
									abliteration &&
									abliterationReasoning(
										model.id,
										options?.thinkingEnabled === false ? "none" : (options?.reasoning ?? options?.effort),
										model.api,
									).hidden
								)
									continue;
								const block: Block = {
									type: "thinking",
									thinking: "",
									thinkingSignature: "",
									index: event.index,
								};
								output.content.push(block);
								stream.push({
									type: "thinking_start",
									contentIndex: output.content.length - 1,
									partial: output,
								});
							} else if (event.content_block.type === "redacted_thinking") {
								const block: Block = {
									type: "redactedThinking",
									data: event.content_block.data,
									index: event.index,
								};
								output.content.push(block);
							} else if (event.content_block.type === "tool_use") {
								argumentStreams.set(event.index, new ToolCallArgumentsStream());
								streamedReplayUnsafeContent = true;
								const block: Block = {
									type: "toolCall",
									id: event.content_block.id,
									name: isOAuthToken
										? stripClaudeToolPrefix(event.content_block.name)
										: event.content_block.name,
									arguments: (event.content_block.input as Record<string, unknown>) ?? {},
									partialJson: "",
									hasJsonDeltas: false,
									index: event.index,
								};
								output.content.push(block);
								emit({
									type: "toolcall_start",
									contentIndex: output.content.length - 1,
									partial: output,
								});
							} else if (event.content_block.type === "server_tool_use") {
								// Progress-only: remember the call so its query can be reported once the
								// input JSON has finished streaming (see content_block_stop).
								serverToolUses.set(event.index, {
									id: event.content_block.id,
									name: event.content_block.name,
									partialJson: "",
									// Nothing obliges the provider to stream the input as deltas — it may
									// arrive whole right here. Kept as the fallback for the query.
									inlineInput: event.content_block.input,
								});
								serverToolNames.set(event.content_block.id, event.content_block.name);
							} else if (event.content_block.type === "web_search_tool_result") {
								const toolId = event.content_block.tool_use_id;
								const content = event.content_block.content;
								stream.push({
									type: "server_tool_end",
									toolName: serverToolNames.get(toolId) ?? "web_search",
									toolId,
									...(Array.isArray(content)
										? { resultCount: content.length }
										: { errorCode: content.error_code }),
									partial: output,
								});
							}
						} else if (event.type === "content_block_delta") {
							if (event.delta.type === "text_delta") {
								const index = blocks.findIndex(b => b.index === event.index);
								const block = blocks[index];
								if (block && block.type === "text") {
									block.text += event.delta.text;
									stream.push({
										type: "text_delta",
										contentIndex: index,
										delta: event.delta.text,
										partial: output,
									});
								}
							} else if (event.delta.type === "thinking_delta") {
								const index = blocks.findIndex(b => b.index === event.index);
								const block = blocks[index];
								if (block && block.type === "thinking") {
									block.thinking += event.delta.thinking;
									stream.push({
										type: "thinking_delta",
										contentIndex: index,
										delta: event.delta.thinking,
										partial: output,
									});
								}
							} else if (event.delta.type === "input_json_delta") {
								const serverToolUse = serverToolUses.get(event.index);
								if (serverToolUse) {
									// A server-side tool's input (the search query). Accumulated but not
									// streamed as a toolcall_delta — there is no toolCall block to attach to.
									serverToolUse.partialJson += event.delta.partial_json;
								} else {
									const index = blocks.findIndex(b => b.index === event.index);
									const block = blocks[index];
									if (block && block.type === "toolCall") {
										block.hasJsonDeltas = true;
										block.partialJson += event.delta.partial_json;
										const argumentsStream = argumentStreams.get(event.index);
										const partial = argumentsStream?.append(event.delta.partial_json);
										if (block.partialJson.trim())
											block.arguments = partial ?? parseStreamingJson(block.partialJson);
										emit({
											type: "toolcall_delta",
											contentIndex: index,
											delta: event.delta.partial_json,
											partial: output,
										});
									}
								}
							} else if (event.delta.type === "citations_delta") {
								const index = blocks.findIndex(b => b.index === event.index);
								const block = blocks[index];
								const citation = mapAnthropicWebCitation(event.delta.citation);
								if (block && block.type === "text" && citation) {
									block.citations = [...(block.citations ?? []), citation];
								}
							} else if (event.delta.type === "signature_delta") {
								const index = blocks.findIndex(b => b.index === event.index);
								const block = blocks[index];
								if (block && block.type === "thinking") {
									block.thinkingSignature = block.thinkingSignature || "";
									block.thinkingSignature += event.delta.signature;
								}
							}
						} else if (event.type === "content_block_stop") {
							const serverToolUse = serverToolUses.get(event.index);
							if (serverToolUse) {
								// The query has finished streaming, so the activity row can name what is
								// being searched for. Reported here rather than at content_block_start
								// because that is the first moment the query is known — and it still lands
								// well before the provider's search completes.
								serverToolUses.delete(event.index);
								const streamed = parseStreamingJson(serverToolUse.partialJson) as
									| { query?: unknown }
									| undefined;
								const inline = serverToolUse.inlineInput as { query?: unknown } | undefined;
								const rawQuery = typeof streamed?.query === "string" ? streamed.query : inline?.query;
								const query = typeof rawQuery === "string" && rawQuery.length > 0 ? rawQuery : undefined;
								stream.push({
									type: "server_tool_start",
									toolName: serverToolUse.name,
									toolId: serverToolUse.id,
									...(query === undefined ? {} : { query }),
									partial: output,
								});
								continue;
							}
							const index = blocks.findIndex(b => b.index === event.index);
							const block = blocks[index];
							if (block) {
								delete (block as { index?: number }).index;
								if (block.type === "text") {
									stream.push({
										type: "text_end",
										contentIndex: index,
										content: block.text,
										partial: output,
									});
								} else if (block.type === "thinking") {
									stream.push({
										type: "thinking_end",
										contentIndex: index,
										content: block.thinking,
										partial: output,
									});
								} else if (block.type === "toolCall") {
									if (block.hasJsonDeltas && block.partialJson.trim().length > 0) {
										try {
											block.arguments =
												argumentStreams.get(event.index)?.finish().arguments ??
												(JSON.parse(block.partialJson) as Record<string, unknown>);
										} catch (error) {
											throw new Error(
												`Anthropic returned malformed completed tool input JSON for "${block.name}"`,
												{ cause: error },
											);
										}
									}
									delete (block as { partialJson?: string }).partialJson;
									delete (block as { hasJsonDeltas?: boolean }).hasJsonDeltas;
									emit({
										type: "toolcall_end",
										contentIndex: index,
										toolCall: block,
										partial: output,
									});
								}
							}
						} else if (event.type === "message_delta") {
							if (event.delta.stop_reason) {
								output.rawStopReason = event.delta.stop_reason;
								output.stopReason = mapStopReason(event.delta.stop_reason);
								sawTerminalEnvelope = true;
							}
							if (event.usage.input_tokens != null) {
								output.usage.input = event.usage.input_tokens;
							}
							if (event.usage.output_tokens != null) {
								output.usage.output = event.usage.output_tokens;
							}
							if (event.usage.cache_read_input_tokens != null) {
								output.usage.cacheRead = event.usage.cache_read_input_tokens;
							}
							if (event.usage.cache_creation_input_tokens != null) {
								output.usage.cacheWrite = event.usage.cache_creation_input_tokens;
							}
							output.usage.totalTokens =
								output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
							calculateCost(model, output.usage);
							if (
								usageSnapshot.iterations?.length &&
								!(event.usage as unknown as Record<string, unknown>).iterations &&
								event.usage.output_tokens != null
							) {
								const iterations = usageSnapshot.iterations;
								iterations[iterations.length - 1].output_tokens = Math.max(
									0,
									event.usage.output_tokens -
										iterations
											.slice(0, -1)
											.reduce((sum: number, iteration: any) => sum + (iteration.output_tokens ?? 0), 0),
								);
							}
							Object.assign(usageSnapshot, structuredClone(event.usage));
							const finalService = event.usage as unknown as {
								speed?: "standard" | "fast";
								service_tier?: string;
							};
							if (finalService.speed) output.usage.inferenceSpeed = finalService.speed;
							if (finalService.service_tier) output.usage.processingTier = finalService.service_tier;
							applyAnthropicCacheCreation(usageSnapshot, output.usage, model.cost);
							const servedModel = applyAnthropicIterationUsage(
								usageSnapshot,
								output.usage,
								model,
								options?.fallbacks,
							);
							if (servedModel)
								output.responseAttribution = {
									requestedModel: model.id,
									responseModel: servedModel,
									responseModelSource: "response-body",
								};
						} else if (event.type === "message_stop") {
							sawTerminalEnvelope = true;
						}
					}

					const firstEventTimeoutError = activeAbortTracker.getLocalAbortReason();
					if (firstEventTimeoutError) {
						throw firstEventTimeoutError;
					}
					if (activeAbortTracker.wasCallerAbort()) {
						throw new Error("Request was aborted");
					}
					if (!sawEvent || !sawMessageStart) {
						throw createAnthropicStreamEnvelopeError("stream ended before message_start");
					}
					if (!sawTerminalEnvelope) {
						throw createAnthropicStreamEnvelopeError(
							"stream ended before terminal stop signal (provider=" +
								model.provider +
								", model=" +
								model.id +
								", api=" +
								output.api +
								", responseId=" +
								(output.responseId ?? "unavailable") +
								", lastEvent=" +
								lastEnvelopeEvent +
								")",
						);
					}

					if (output.stopReason === "aborted" || output.stopReason === "error") {
						throw new Error(
							output.rawStopReason === "refusal"
								? "Anthropic returned a provider refusal"
								: "An unknown error occurred",
						);
					}
					nativeHistory.attach(output);
					let expectedSpeed: "standard" | "fast" | undefined =
						options?.serviceTier === "priority" ? "fast" : undefined;
					const servedModel = output.responseAttribution?.responseModel;
					const verifiedFallback =
						output.providerPayload?.type === "anthropicHistory" &&
						output.providerPayload.blocks.some(
							block => block.type === "fallback" && (block.to?.model ?? block.model) === servedModel,
						);
					if (verifiedFallback) {
						const target = options?.fallbacks?.find(fallback => fallback.model === servedModel);
						if (target?.speed) expectedSpeed = target.speed;
					}
					if (expectedSpeed && output.usage.inferenceSpeed && output.usage.inferenceSpeed !== expectedSpeed) {
						output.providerFailureCode =
							expectedSpeed === "fast" ? "fast_mode_not_honored" : "inference_speed_not_honored";
						throw new Error(
							`Anthropic ${expectedSpeed === "fast" ? "fast mode" : "standard mode"} was requested, but the provider reported ${output.usage.inferenceSpeed} speed (${output.providerFailureCode})`,
						);
					}
					break;
				} catch (streamError) {
					const streamFailure = activeAbortTracker.getLocalAbortReason() ?? streamError;
					const canReplayThread =
						threadState &&
						!threadReplayAttempted &&
						!streamedReplayUnsafeContent &&
						firstTokenTime === undefined &&
						isAnthropicThreadReplayError(streamFailure);
					const isTransientEnvelopeFailure =
						isTransientStreamParseError(streamFailure) || isTransientStreamEnvelopeError(streamFailure);
					const canRetryTransientEnvelopeFailure = isTransientEnvelopeFailure && !streamedReplayUnsafeContent;
					const canRetryProviderFailure = firstTokenTime === undefined && isProviderRetryableError(streamFailure);
					if (
						options?.recovery ||
						activeAbortTracker.wasCallerAbort() ||
						providerRetryAttempt >= (abliteration ? (options?.maxRetries ?? 0) : PROVIDER_MAX_RETRIES) ||
						(!canReplayThread && !canRetryTransientEnvelopeFailure && !canRetryProviderFailure)
					) {
						throw streamFailure;
					}
					providerRetryAttempt++;
					if (canReplayThread) threadReplayAttempted = true;
					threadState?.close();
					requestParams = threadState?.prepare(params) ?? params;
					const delayMs = PROVIDER_BASE_DELAY_MS * 2 ** (providerRetryAttempt - 1);
					await abortableSleep(delayMs, options?.signal);
					output.content.length = 0;
					bufferedTools.length = 0;
					output.responseId = undefined;
					output.errorMessage = undefined;
					output.providerPayload = undefined;
					output.usage = createEmptyUsage(copilotDynamicHeaders?.premiumRequests);
					if (isOAuthToken) output.usage.billing = "subscription";
					output.stopReason = "stop";
					firstTokenTime = undefined;
				}
			}

			for (const event of bufferedTools) stream.push(event);
			if (threadState && output.responseId && output.responseAttribution?.responseModel === model.id) {
				const reply = convertAnthropicMessages([output], model, isOAuthToken)[0];
				if (reply) threadState.commit(params, output.responseId, reply);
			}
			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			for (const block of output.content) {
				delete (block as { index?: number }).index;
				delete (block as { partialJson?: string }).partialJson;
				delete (block as { hasJsonDeltas?: boolean }).hasJsonDeltas;
			}
			const firstEventTimeoutError = activeAbortTracker.getLocalAbortReason();
			attachRecoveryFailure(output, firstEventTimeoutError ?? error);
			output.stopReason = activeAbortTracker.wasCallerAbort() ? "aborted" : "error";
			output.errorMessage =
				firstEventTimeoutError?.message ?? (abliteration ? "" : await finalizeErrorMessage(error, rawRequestDump));
			output.errorMessage = rewriteCopilotAuthError(output.errorMessage, error, model.provider);
			if (abliteration) {
				const failure = abliterationError(error);
				output.providerFailureCode = failure.code;
				output.errorMessage =
					firstEventTimeoutError?.message ??
					(output.stopReason === "aborted" ? "Request was aborted" : failure.message);
			}
			if (model.provider === "anthropic") {
				output.errorMessage = rewriteAnthropicPermanentError(output.errorMessage);
			}
			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

export type AnthropicSystemBlock = {
	type: "text";
	text: string;
	cache_control?: AnthropicCacheControl;
};
type SystemBlockOptions = {
	includeClaudeCodeInstruction?: boolean;
	extraInstructions?: string[];
	billingPayload?: unknown;
	cacheControl?: AnthropicCacheControl;
};

export function buildAnthropicSystemBlocks(
	systemPrompt: string | undefined,
	options: SystemBlockOptions = {},
): AnthropicSystemBlock[] | undefined {
	const { includeClaudeCodeInstruction = false, extraInstructions = [], billingPayload, cacheControl } = options;
	const blocks: AnthropicSystemBlock[] = [];
	const sanitizedPrompt = systemPrompt ? systemPrompt.toWellFormed() : "";
	const trimmedInstructions = extraInstructions.map(instruction => instruction.trim()).filter(Boolean);
	const hasBillingHeader = sanitizedPrompt.includes(CLAUDE_BILLING_HEADER_PREFIX);

	if (includeClaudeCodeInstruction && !hasBillingHeader) {
		const payloadSeed = billingPayload ?? {
			system: sanitizedPrompt,
			extraInstructions: trimmedInstructions,
		};
		blocks.push(
			markAnthropicRequestTelemetry({ type: "text", text: createClaudeBillingHeader(payloadSeed) } as const),
			{
				type: "text",
				text: claudeCodeSystemInstruction,
			},
		);
	}

	for (const instruction of trimmedInstructions) {
		blocks.push({
			type: "text",
			text: instruction,
			...(cacheControl ? { cache_control: cacheControl } : {}),
		});
	}

	if (systemPrompt) {
		blocks.push({
			type: "text",
			text: sanitizedPrompt,
			...(cacheControl ? { cache_control: cacheControl } : {}),
		});
	}

	return blocks.length > 0 ? blocks : undefined;
}

export function normalizeExtraBetas(betas?: string[] | string): string[] {
	if (!betas) return [];
	const raw = Array.isArray(betas) ? betas : betas.split(",");
	return raw.map(beta => beta.trim()).filter(beta => beta.length > 0);
}

export function buildAnthropicClientOptions(args: AnthropicClientOptionsArgs): AnthropicClientOptionsResult {
	const {
		model,
		apiKey,
		extraBetas = [],
		stream = true,
		interleavedThinking = true,
		headers,
		dynamicHeaders,
		isOAuth,
	} = args;
	const oauthToken = isOAuth ?? isAnthropicOAuthToken(apiKey);
	const baseUrl = resolveAnthropicBaseUrl(model, apiKey);
	const foundryCustomHeaders = resolveAnthropicCustomHeaders(model);
	const tlsFetchOptions = buildClaudeCodeTlsFetchOptions(model, baseUrl);
	if (model.provider === "github-copilot") {
		const copilotApiKey = parseGitHubCopilotApiKey(apiKey).accessToken;
		const betaFeatures = [...extraBetas, ...(model.betas ?? [])];
		if (interleavedThinking) {
			betaFeatures.push("interleaved-thinking-2025-05-14");
		}
		const defaultHeaders = mergeHeaders(
			{
				Accept: stream ? "text/event-stream" : "application/json",
				"Anthropic-Dangerous-Direct-Browser-Access": "true",
				Authorization: `Bearer ${copilotApiKey}`,
				...(betaFeatures.length > 0 ? { "anthropic-beta": buildBetaHeader([], betaFeatures) } : {}),
			},
			model.headers,
			dynamicHeaders,
			headers,
		);

		return {
			isOAuthToken: false,
			apiKey: null,
			authToken: copilotApiKey,
			baseURL: baseUrl,
			maxRetries: 5,
			dangerouslyAllowBrowser: true,
			defaultHeaders,
			logLevel: ANTHROPIC_SDK_LOG_LEVEL,
			...(tlsFetchOptions ? { fetchOptions: tlsFetchOptions } : {}),
		};
	}

	const betaFeatures = [...extraBetas, ...(model.betas ?? [])];
	if (interleavedThinking) {
		betaFeatures.push("interleaved-thinking-2025-05-14");
	}

	const defaultHeaders = buildAnthropicHeaders({
		apiKey,
		baseUrl,
		isOAuth: oauthToken,
		extraBetas: betaFeatures,
		stream,
		modelHeaders: mergeHeaders(model.headers, foundryCustomHeaders, headers, dynamicHeaders),
	});

	return {
		isOAuthToken: oauthToken,
		apiKey: oauthToken ? null : apiKey,
		authToken: oauthToken ? apiKey : undefined,
		baseURL: baseUrl,
		maxRetries: 0,
		dangerouslyAllowBrowser: true,
		defaultHeaders: cloudflareGatewayHeaders(baseUrl ?? model.baseUrl, apiKey, defaultHeaders),
		logLevel: ANTHROPIC_SDK_LOG_LEVEL,
		...(tlsFetchOptions ? { fetchOptions: tlsFetchOptions } : {}),
	};
}

class AnthropicSdkAuthenticationState implements ProviderSessionState {
	constructor(
		readonly authentication: AnthropicAuthentication,
		public client?: Anthropic,
	) {}
	close(): void {
		this.client = undefined;
	}
}

function createClient(
	model: Model<"anthropic-messages">,
	args: AnthropicClientOptionsArgs,
): { client: Anthropic; isOAuthToken: boolean } {
	const { isOAuthToken: oauthToken, ...clientOptions } = buildAnthropicClientOptions({ ...args, model });
	const authentication = resolveAnthropicAuthentication(model, args.authentication, args.apiKey);
	if (authentication) {
		delete (clientOptions as Partial<AnthropicSdkClientOptions>).apiKey;
		delete clientOptions.authToken;
		clientOptions.defaultHeaders = Object.fromEntries(
			Object.entries(clientOptions.defaultHeaders).filter(
				([key]) => !["authorization", "x-api-key"].includes(key.toLowerCase()),
			),
		);
	}
	const requestFetch = globalThis.fetch;
	const sdkOptions: AnthropicSdkClientOptions = {
		...clientOptions,
		...authentication,
		...(args.fetch ? { fetch: args.fetch } : {}),
		...(model.provider === "cloudflare-ai-gateway"
			? {
					fetch: (async (input, init) => {
						const headers = new Headers(init?.headers);
						headers.delete("authorization");
						headers.delete("x-api-key");
						return requestFetch(input, { ...init, headers });
					}) as typeof globalThis.fetch,
				}
			: {}),
	};
	let client: Anthropic;
	const key = `anthropic-authentication:${clientOptions.baseURL}`;
	const state = args.providerSessionState?.get(key);
	if (
		authentication &&
		state instanceof AnthropicSdkAuthenticationState &&
		state.client &&
		state.authentication.credentials === authentication.credentials &&
		JSON.stringify(state.authentication) === JSON.stringify(authentication)
	) {
		const {
			authToken: _token,
			credentials: _credentials,
			config: _config,
			profile: _profile,
			...perRequest
		} = sdkOptions;
		client = state.client.withOptions(perRequest);
	} else {
		client = new Anthropic(sdkOptions);
		if (authentication)
			args.providerSessionState?.set(key, new AnthropicSdkAuthenticationState(authentication, client));
	}
	return { client, isOAuthToken: oauthToken };
}

function disableThinkingIfToolChoiceForced(params: MessageCreateParamsStreaming): void {
	const toolChoice = params.tool_choice;
	if (!toolChoice) return;
	if (toolChoice.type === "any" || toolChoice.type === "tool") {
		delete params.thinking;
		delete params.output_config;
	}
}

function ensureMaxTokensForThinking(params: MessageCreateParamsStreaming, model: Model<"anthropic-messages">): void {
	const thinking = params.thinking;
	if (thinking?.type !== "enabled") return;

	const budgetTokens = thinking.budget_tokens ?? 0;
	if (budgetTokens <= 0) return;

	const maxTokens = params.max_tokens ?? 0;
	const requiredMaxTokens = budgetTokens + OUTPUT_FALLBACK_BUFFER;
	if (maxTokens < requiredMaxTokens) {
		params.max_tokens = Math.min(requiredMaxTokens, model.maxTokens);
	}
}

type CacheControlBlock = {
	cache_control?: AnthropicCacheControl | null;
};

function applyCacheControlToLastBlock<T extends CacheControlBlock>(
	blocks: T[],
	cacheControl: AnthropicCacheControl,
): void {
	if (blocks.length === 0) return;
	const lastIndex = blocks.length - 1;
	blocks[lastIndex] = { ...blocks[lastIndex], cache_control: cacheControl };
}

function applyCacheControlToLastTextBlock(
	blocks: Array<ContentBlockParam & CacheControlBlock>,
	cacheControl: AnthropicCacheControl,
): void {
	if (blocks.length === 0) return;
	for (let i = blocks.length - 1; i >= 0; i--) {
		if (blocks[i].type === "text") {
			blocks[i] = { ...blocks[i], cache_control: cacheControl };
			return;
		}
	}
	applyCacheControlToLastBlock(blocks, cacheControl);
}

function applyPromptCaching(params: MessageCreateParamsStreaming, cacheControl?: AnthropicCacheControl): void {
	if (!cacheControl) return;

	// Skip if cache_control breakpoints were already placed externally on messages.
	for (const message of params.messages) {
		if (Array.isArray(message.content)) {
			if ((message.content as Array<ContentBlockParam & CacheControlBlock>).some(b => b.cache_control != null))
				return;
		}
	}

	const MAX_CACHE_BREAKPOINTS = 4;
	let cacheBreakpointsUsed = 0;

	if (params.tools && params.tools.length > 0) {
		applyCacheControlToLastBlock(params.tools as Array<CacheControlBlock>, cacheControl);
		cacheBreakpointsUsed++;
	}

	if (cacheBreakpointsUsed >= MAX_CACHE_BREAKPOINTS) return;

	if (params.system && Array.isArray(params.system) && params.system.length > 0) {
		applyCacheControlToLastBlock(params.system, cacheControl);
		cacheBreakpointsUsed++;
	}

	if (cacheBreakpointsUsed >= MAX_CACHE_BREAKPOINTS) return;

	const userIndexes = params.messages
		.map((message, index) => (message.role === "user" ? index : -1))
		.filter(index => index >= 0);

	if (userIndexes.length >= 2) {
		const penultimateUserIndex = userIndexes[userIndexes.length - 2];
		const penultimateUser = params.messages[penultimateUserIndex];
		if (penultimateUser) {
			if (typeof penultimateUser.content === "string") {
				const contentBlock: ContentBlockParam & CacheControlBlock = {
					type: "text",
					text: penultimateUser.content,
					cache_control: cacheControl,
				};
				penultimateUser.content = [contentBlock];
				cacheBreakpointsUsed++;
			} else if (Array.isArray(penultimateUser.content) && penultimateUser.content.length > 0) {
				applyCacheControlToLastTextBlock(
					penultimateUser.content as Array<ContentBlockParam & CacheControlBlock>,
					cacheControl,
				);
				cacheBreakpointsUsed++;
			}
		}
	}

	if (cacheBreakpointsUsed >= MAX_CACHE_BREAKPOINTS) return;

	if (userIndexes.length >= 1) {
		const lastUserIndex = userIndexes[userIndexes.length - 1];
		const lastUser = params.messages[lastUserIndex];
		if (lastUser) {
			if (typeof lastUser.content === "string") {
				const contentBlock: ContentBlockParam & CacheControlBlock = {
					type: "text",
					text: lastUser.content,
					cache_control: cacheControl,
				};
				lastUser.content = [contentBlock];
			} else if (Array.isArray(lastUser.content) && lastUser.content.length > 0) {
				applyCacheControlToLastTextBlock(
					lastUser.content as Array<ContentBlockParam & CacheControlBlock>,
					cacheControl,
				);
			}
		}
	}
}

function normalizeCacheControlBlockTtl(block: CacheControlBlock, seenFiveMinute: { value: boolean }): void {
	const cacheControl = block.cache_control;
	if (!cacheControl) return;
	if (cacheControl.ttl !== "1h") {
		seenFiveMinute.value = true;
		return;
	}
	if (seenFiveMinute.value) {
		delete cacheControl.ttl;
	}
}

function normalizeCacheControlTtlOrdering(params: MessageCreateParamsStreaming): void {
	const seenFiveMinute = { value: false };
	if (params.tools) {
		for (const tool of params.tools as Array<Anthropic.Messages.Tool & CacheControlBlock>) {
			normalizeCacheControlBlockTtl(tool, seenFiveMinute);
		}
	}
	if (params.system && Array.isArray(params.system)) {
		for (const block of params.system as Array<AnthropicSystemBlock & CacheControlBlock>) {
			normalizeCacheControlBlockTtl(block, seenFiveMinute);
		}
	}
	for (const message of params.messages) {
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content as Array<ContentBlockParam & CacheControlBlock>) {
			normalizeCacheControlBlockTtl(block, seenFiveMinute);
		}
	}
}

function findLastCacheControlIndex<T extends CacheControlBlock>(blocks: T[]): number {
	for (let index = blocks.length - 1; index >= 0; index--) {
		if (blocks[index]?.cache_control != null) return index;
	}
	return -1;
}

function stripCacheControlExceptIndex<T extends CacheControlBlock>(
	blocks: T[],
	preserveIndex: number,
	excessCounter: { value: number },
): void {
	for (let index = 0; index < blocks.length && excessCounter.value > 0; index++) {
		if (index === preserveIndex) continue;
		if (!blocks[index]?.cache_control) continue;
		delete blocks[index].cache_control;
		excessCounter.value--;
	}
}

function stripAllCacheControl<T extends CacheControlBlock>(blocks: T[], excessCounter: { value: number }): void {
	for (const block of blocks) {
		if (excessCounter.value <= 0) return;
		if (!block.cache_control) continue;
		delete block.cache_control;
		excessCounter.value--;
	}
}

function stripMessageCacheControl(
	messages: MessageCreateParamsStreaming["messages"],
	excessCounter: { value: number },
): void {
	for (const message of messages) {
		if (excessCounter.value <= 0) return;
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content as Array<ContentBlockParam & CacheControlBlock>) {
			if (excessCounter.value <= 0) return;
			if (!block.cache_control) continue;
			delete block.cache_control;
			excessCounter.value--;
		}
	}
}

function countCacheControlBreakpoints(params: MessageCreateParamsStreaming): number {
	let total = 0;
	if (params.tools) {
		for (const tool of params.tools as Array<Anthropic.Messages.Tool & CacheControlBlock>) {
			if (tool.cache_control) total++;
		}
	}
	if (params.system && Array.isArray(params.system)) {
		for (const block of params.system as Array<AnthropicSystemBlock & CacheControlBlock>) {
			if (block.cache_control) total++;
		}
	}
	for (const message of params.messages) {
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content as Array<ContentBlockParam & CacheControlBlock>) {
			if (block.cache_control) total++;
		}
	}
	return total;
}

function enforceCacheControlLimit(params: MessageCreateParamsStreaming, maxBreakpoints: number): void {
	const total = countCacheControlBreakpoints(params);
	if (total <= maxBreakpoints) return;
	const excessCounter = { value: total - maxBreakpoints };
	const systemBlocks =
		params.system && Array.isArray(params.system)
			? (params.system as Array<AnthropicSystemBlock & CacheControlBlock>)
			: [];
	const toolBlocks = (params.tools ?? []) as Array<Anthropic.Messages.Tool & CacheControlBlock>;
	const lastSystemIndex = findLastCacheControlIndex(systemBlocks);
	const lastToolIndex = findLastCacheControlIndex(toolBlocks);
	if (systemBlocks.length > 0) {
		stripCacheControlExceptIndex(systemBlocks, lastSystemIndex, excessCounter);
	}
	if (excessCounter.value <= 0) return;
	if (toolBlocks.length > 0) {
		stripCacheControlExceptIndex(toolBlocks, lastToolIndex, excessCounter);
	}
	if (excessCounter.value <= 0) return;
	stripMessageCacheControl(params.messages, excessCounter);
	if (excessCounter.value <= 0) return;
	if (systemBlocks.length > 0) {
		stripAllCacheControl(systemBlocks, excessCounter);
	}
	if (excessCounter.value <= 0) return;
	if (toolBlocks.length > 0) {
		stripAllCacheControl(toolBlocks, excessCounter);
	}
}
function buildParams(
	model: Model<"anthropic-messages">,
	baseUrl: string,
	context: Context,
	isOAuthToken: boolean,
	options?: AnthropicOptions,
): MessageCreateParamsStreaming {
	const abliteration = isAbliterationRoute(model.provider);
	const initialTools = [...(context.tools ?? [])];
	if (options?.cacheRetention === "long" && model.compat?.supportsLongCacheRetention === false)
		throw new Error("Anthropic one-hour cache retention is unsupported by this route");
	const nativeToolChanges = model.compat?.supportsMidConvoSystemMessages && model.compat?.supportsMidConvoToolChanges;
	const declared = new Map(initialTools.map(tool => [tool.name, tool]));
	const current = new Map(declared);
	const updates: string[] = [];
	for (const message of context.messages) {
		if (message.role !== "developer") continue;
		for (const tool of message.toolsAdded ?? []) {
			if (!declared.has(tool.name)) declared.set(tool.name, tool);
			current.set(tool.name, tool);
		}
		for (const name of message.toolsRemoved ?? []) current.delete(typeof name === "string" ? name : name.name);
		if (!model.compat?.supportsMidConvoSystemMessages)
			updates.push(
				typeof message.content === "string"
					? message.content
					: message.content
							.filter(block => block.type === "text")
							.map(block => block.text)
							.join("\n"),
			);
	}
	context = {
		...context,
		tools: [...(nativeToolChanges ? declared : current).values()],
		systemPrompt: [context.systemPrompt, ...updates].filter(Boolean).join("\n\n"),
		messages: model.compat?.supportsMidConvoSystemMessages
			? context.messages
			: context.messages.filter(message => message.role !== "developer"),
	};
	const { cacheControl } = getCacheControl(baseUrl, abliteration ? "none" : options?.cacheRetention);
	const alwaysThinking = isAnthropicAlwaysThinkingModel(model);
	const requestedToolChoice = model.compat?.supportsToolChoice === false ? undefined : options?.toolChoice;
	const forcedToolChoice =
		options?.toolChoice === "any" || (typeof options?.toolChoice === "object" && options.toolChoice.type === "tool");
	if (
		!options?.anthropicCompaction &&
		forcedToolChoice &&
		(alwaysThinking || model.compat?.supportsForcedToolChoice === false)
	)
		throw new Error(`Anthropic model ${model.id} does not support forced tool choice`);
	const toolChoice = requestedToolChoice;
	const params: MessageCreateParamsStreaming = {
		model: model.id,
		messages: convertAnthropicMessages(
			context.messages,
			nativeToolChanges
				? { ...model, baseUrl }
				: { ...model, baseUrl, compat: { ...model.compat, supportsMidConvoToolChanges: false } },
			isOAuthToken,
			initialTools,
		),
		max_tokens: options?.maxTokens ?? (options?.anthropicCompaction ? model.maxTokens : (model.maxTokens / 3) | 0),
		stream: true,
	};

	if (context.tools) {
		const forcedToolName =
			model.provider === "anthropic" &&
			supportsAnthropicStrictToolUse(model.id) &&
			typeof requestedToolChoice === "object" &&
			requestedToolChoice.type === "tool"
				? requestedToolChoice.name
				: undefined;
		params.tools = convertTools(context.tools, isOAuthToken, forcedToolName, model.compat);
		if (nativeToolChanges) {
			const initial = new Set(initialTools.map(tool => tool.name));
			params.tools = params.tools.map(tool => ({
				...tool,
				...(!initial.has(
					isOAuthToken ? stripClaudeToolPrefix((tool as { name: string }).name) : (tool as { name: string }).name,
				)
					? { defer_loading: true }
					: {}),
			}));
		}
	}

	if (!abliteration && (options?.thinkingEnabled || alwaysThinking) && model.reasoning) {
		const mode = model.thinking?.mode;
		const requestedEffort = options?.reasoning;
		const effort =
			options?.effort ??
			(requestedEffort
				? mapEffortToAnthropicAdaptiveEffort(model, requestedEffort)
				: alwaysThinking
					? mapEffortToAnthropicAdaptiveEffort(model, Effort.High)
					: undefined);

		if (mode === "anthropic-adaptive") {
			params.thinking = { type: "adaptive" };
			if (effort) {
				params.output_config = { effort };
			}
		} else {
			params.thinking = {
				type: "enabled",
				budget_tokens: options?.thinkingBudgetTokens || 1024,
			};
			if (mode === "anthropic-budget-effort" && effort) {
				params.output_config = { effort };
			}
		}
	}

	if (!abliteration && options?.thinkingEnabled === false && model.reasoning && !alwaysThinking)
		params.thinking = { type: "disabled" };
	const metadataUserId = resolveAnthropicMetadataUserId(options?.metadata?.user_id, isOAuthToken);
	if (metadataUserId) {
		params.metadata = { user_id: metadataUserId };
		if (
			isOAuthToken &&
			!(typeof options?.metadata?.user_id === "string" && isClaudeCloakingUserId(options.metadata.user_id))
		)
			markAnthropicRequestTelemetry(params.metadata);
	}

	if (toolChoice) {
		if (typeof toolChoice === "string") {
			params.tool_choice = { type: toolChoice };
		} else if (isOAuthToken && toolChoice.name) {
			params.tool_choice = {
				...toolChoice,
				name: applyClaudeToolPrefix(toolChoice.name),
			};
		} else {
			params.tool_choice = toolChoice;
		}
	}

	const shouldInjectClaudeCodeInstruction = isOAuthToken && !model.id.startsWith("claude-3-5-haiku");
	const billingPayload = shouldInjectClaudeCodeInstruction
		? {
				...params,
				...(context.systemPrompt ? { system: context.systemPrompt.toWellFormed() } : {}),
			}
		: undefined;
	const systemBlocks = buildAnthropicSystemBlocks(context.systemPrompt, {
		includeClaudeCodeInstruction: shouldInjectClaudeCodeInstruction,
		billingPayload,
	});
	if (systemBlocks) {
		params.system = systemBlocks;
	}
	if (!options?.anthropicCompaction) disableThinkingIfToolChoiceForced(params);
	applyAnthropicControls(params, options ?? {}, model);
	ensureMaxTokensForThinking(params, model);
	applyPromptCaching(params, cacheControl);
	if (model.compat?.supportsCacheControlOnTools === false)
		for (const tool of params.tools ?? [])
			delete (tool as Anthropic.Messages.Tool & { cache_control?: unknown }).cache_control;
	enforceCacheControlLimit(params, 4);
	normalizeCacheControlTtlOrdering(params);
	if (abliteration) {
		const requested = options?.thinkingEnabled === false ? "none" : (options?.reasoning ?? options?.effort);
		const { effort, hidden } = abliterationReasoning(model.id, requested, model.api);
		if (effort === "none") params.thinking = { type: "disabled" };
		else if (effort) {
			Object.assign(params, { output_config: { ...params.output_config, effort } });
			if (hidden || options?.thinkingDisplay === "omitted")
				params.thinking = { type: "adaptive", display: "omitted" };
		}
		if (options?.abliterationWebFetch) {
			const maxUses = options.abliterationWebFetch.maxUses;
			if (maxUses !== undefined && (!Number.isSafeInteger(maxUses) || maxUses < 1))
				throw new Error("Abliteration web fetch maxUses must be a positive integer.");
			// The vendor uses a dated tool ID outside the Anthropic SDK's union.
			const tool = { type: "web_fetch_2025_03_05", name: "web_fetch", max_uses: maxUses };
			Object.assign(params, { tools: [...(params.tools ?? []), tool] });
		}
	}
	return params;
}

/** Count input tokens using the same Messages conversion as generation. */
export async function countAbliterationMessageTokens(
	model: Model<"anthropic-messages">,
	context: Context,
	options?: AnthropicOptions,
): Promise<number> {
	assertAbliterationModel(model);
	const apiKey = options?.apiKey ?? getEnvApiKey(model.provider);
	if (!apiKey) throw new Error("Abliteration requires reauthentication. Run /login abliteration.");
	const {
		model: id,
		messages,
		system,
		tools,
		tool_choice,
		thinking,
		output_config,
	} = buildParams(model, model.baseUrl, context, false, options);
	const timeout = AbortSignal.timeout(options?.timeoutMs ?? 30_000);
	const response = await abliterationFetch(options?.fetch)(
		`${model.baseUrl.replace(/\/$/, "")}/v1/messages/count_tokens`,
		{
			method: "POST",
			headers: {
				...abliterationSessionHeaders(options),
				"x-api-key": apiKey,
				"anthropic-version": "2023-06-01",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: id,
				messages,
				system,
				tools,
				tool_choice,
				thinking,
				output_config,
				context_management: options?.contextManagement,
			}),
			signal: options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
		},
	);
	const result = await response.json().catch(() => undefined);
	if (!response.ok) throw new Error(abliterationFailure(response.status, result).message);
	const count = isRecord(result) ? result.input_tokens : undefined;
	if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
		throw new Error("Invalid Abliteration input token count.");
	return count;
}

export function convertAnthropicMessages(
	messages: Message[],
	model: Model<"anthropic-messages">,
	isOAuthToken: boolean,
	initialTools: Tool[] = [],
): MessageParam[] {
	const params: MessageParam[] = [];
	const definedTools = new Set(initialTools.map(tool => tool.name));

	const transformedMessages = transformMessages(messages, model, normalizeToolCallId);
	const pending: MessageParam[] = [];
	const flushPending = () => {
		params.push(...pending);
		pending.length = 0;
	};

	let pendingFiles: { text: string; after: number } | undefined;
	for (let i = 0; i < transformedMessages.length; i++) {
		const msg = transformedMessages[i];
		if (pendingFiles && msg.timestamp > pendingFiles.after) {
			flushPending();
			params.push({ role: "user", content: [{ type: "text", text: pendingFiles.text }] });
			pendingFiles = undefined;
		}
		const payload = msg.role === "assistant" || msg.role === "user" ? msg.providerPayload : undefined;
		const compaction =
			payload?.type === "anthropicHistory" &&
			payload.blocks.some(block => block.type === "compaction") &&
			payload.blocks.every(block => block.type === "compaction");
		if (
			payload?.type === "anthropicHistory" &&
			payload.provider === model.provider &&
			(!payload.endpoint ||
				normalizeAnthropicBaseUrl(payload.endpoint) === normalizeAnthropicBaseUrl(model.baseUrl)) &&
			(payload.model === model.id || (compaction && model.compat?.supportsServerCompaction === true)) &&
			((msg.role === "user" && compaction) ||
				(msg.role === "assistant" && msg.stopReason !== "error" && msg.stopReason !== "aborted"))
		) {
			flushPending();
			params.push({ role: "assistant", content: structuredClone(payload.blocks) } as MessageParam);
			if (payload.filesText) pendingFiles = { text: payload.filesText, after: msg.timestamp };
			continue;
		}
		if (msg.role === "developer" && model.compat?.supportsMidConvoSystemMessages) {
			const text =
				typeof msg.content === "string"
					? msg.content
					: msg.content
							.filter(block => block.type === "text")
							.map(block => block.text)
							.join("\n");
			const content: unknown[] = text ? [{ type: "text", text }] : [];
			if (model.compat.supportsMidConvoToolChanges) {
				const name = (value: string) => (isOAuthToken ? applyClaudeToolPrefix(value) : value);
				for (const tool of msg.toolsRemoved ?? [])
					content.push({
						type: "tool_removal",
						tool: { type: "tool_reference", name: name(typeof tool === "string" ? tool : tool.name) },
					});
				for (const tool of msg.toolsAdded ?? []) {
					const definition = definedTools.has(tool.name)
						? {
								type: "tool_definition",
								definition: convertTools([tool], isOAuthToken, undefined, model.compat)[0],
							}
						: { type: "tool_reference", name: name(tool.name) };
					content.push({ type: "tool_addition", tool: definition });
					definedTools.add(tool.name);
				}
			}
			if (msg.effort !== undefined) {
				validateAnthropicControls({ effort: msg.effort });
				if (!model.compat.supportsMidConvoEffort)
					throw new Error("Anthropic per-message effort is unsupported by this model route");
			}
			if (content.length || msg.effort)
				params.push({
					role: "system",
					content,
					...(msg.effort ? { output_config: { effort: msg.effort } } : {}),
				} as unknown as MessageParam);
			continue;
		}
		if (msg.role === "assistant") flushPending();

		if (msg.role === "user" || msg.role === "developer") {
			if (!msg.content) continue;

			if (typeof msg.content === "string") {
				if (msg.content.trim().length > 0) {
					params.push({
						role: "user",
						content: msg.content.toWellFormed(),
					});
				}
			} else {
				const blocks: ContentBlockParam[] = msg.content.map(item => {
					if (item.type === "text") {
						return {
							type: "text",
							text: item.text.toWellFormed(),
						};
					}
					return {
						type: "image",
						source: {
							type: "base64",
							media_type: item.mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
							data: item.data,
						},
					};
				});
				let filteredBlocks = !model?.input.includes("image") ? blocks.filter(b => b.type !== "image") : blocks;
				filteredBlocks = filteredBlocks.filter(b => {
					if (b.type === "text") {
						return b.text.trim().length > 0;
					}
					return true;
				});
				if (filteredBlocks.length === 0) continue;
				params.push({
					role: "user",
					content: filteredBlocks,
				});
			}
		} else if (msg.role === "assistant") {
			const blocks: ContentBlockParam[] = [];
			const hasSignedThinking = msg.content.some(
				block =>
					block.type === "thinking" && !!block.thinkingSignature && block.thinkingSignature.trim().length > 0,
			);

			for (const block of msg.content) {
				if (block.type === "text") {
					if (block.text.trim().length === 0) continue;
					blocks.push({
						type: "text",
						text: block.text.toWellFormed(),
					});
				} else if (block.type === "thinking") {
					if (model.compat?.allowEmptySignature && block.thinkingSignature === "") {
						blocks.push({ type: "thinking", thinking: block.thinking, signature: "" });
						continue;
					}
					if (hasSignedThinking) {
						if (!block.thinkingSignature || block.thinkingSignature.trim().length === 0) {
							if (block.thinking.trim().length === 0) continue;
							blocks.push({
								type: "text",
								text: block.thinking.toWellFormed(),
							});
							continue;
						}
						blocks.push({
							type: "thinking",
							thinking: block.thinking,
							signature: block.thinkingSignature,
						});
						continue;
					}
					if (block.thinking.trim().length === 0) continue;
					if (!block.thinkingSignature || block.thinkingSignature.trim().length === 0) {
						blocks.push({
							type: "text",
							text: block.thinking.toWellFormed(),
						});
					} else {
						blocks.push({
							type: "thinking",
							thinking: block.thinking.toWellFormed(),
							signature: block.thinkingSignature,
						});
					}
				} else if (block.type === "redactedThinking") {
					if (block.data.trim().length === 0) continue;
					blocks.push({
						type: "redacted_thinking",
						data: block.data,
					});
				} else if (block.type === "toolCall") {
					blocks.push({
						type: "tool_use",
						id: block.id,
						name: isOAuthToken ? applyClaudeToolPrefix(block.name) : block.name,
						input: block.arguments ?? {},
					});
				}
			}
			if (blocks.length === 0) continue;
			params.push({
				role: "assistant",
				content: blocks,
			});
		} else if (msg.role === "toolResult") {
			// Collect all consecutive toolResult messages, needed for z.ai Anthropic endpoint
			const toolResults: ContentBlockParam[] = [];

			// Add the current tool result
			toolResults.push({
				type: "tool_result",
				tool_use_id: msg.toolCallId,
				content: convertContentBlocks(msg.content),
				is_error: msg.isError,
			});

			// Look ahead for consecutive toolResult messages
			let j = i + 1;
			while (j < transformedMessages.length && transformedMessages[j].role === "toolResult") {
				const nextMsg = transformedMessages[j] as ToolResultMessage; // We know it's a toolResult
				toolResults.push({
					type: "tool_result",
					tool_use_id: nextMsg.toolCallId,
					content: convertContentBlocks(nextMsg.content),
					is_error: nextMsg.isError,
				});
				j++;
			}

			// Skip the messages we've already processed
			i = j - 1;

			// Add a single user message with all tool results
			params.push({
				role: "user",
				content: toolResults,
			});
		}
	}

	flushPending();
	// Text-bearing system messages must follow a user and precede an assistant
	// (or end the history). Keep instructions at their original position when
	// that placement is unavailable; pure native controls remain system messages.
	for (let index = 0; index < params.length; index++) {
		const native = params[index] as unknown as {
			role: string;
			content: Record<string, unknown>[];
			output_config?: unknown;
		};
		if (native.role !== "system" || !Array.isArray(native.content)) continue;
		const text = native.content.filter(block => block.type === "text");
		if (
			!text.length ||
			(params[index - 1]?.role === "user" &&
				(index === params.length - 1 || params[index + 1]?.role === "assistant"))
		)
			continue;
		const controls = native.content.filter(block => block.type !== "text");
		if (controls.length || native.output_config) {
			params.splice(
				index,
				1,
				{ role: "user", content: text } as unknown as MessageParam,
				{ ...native, content: controls } as unknown as MessageParam,
			);
			index++;
		} else native.role = "user";
	}
	if (params.length > 0 && params[params.length - 1]?.role === "assistant") {
		params.push({ role: "user", content: "Continue." });
	}

	if (pendingFiles) params.push({ role: "user", content: [{ type: "text", text: pendingFiles.text }] });
	return params;
}

const ANTHROPIC_STRICT_TOOL_MODEL_IDS = new Set([
	"claude-fable-5-1",
	"claude-mythos-5-1",
	"claude-fable-5",
	"claude-mythos-5",
	"claude-mythos-preview",
	"claude-opus-5",
	"claude-opus-4-8",
	"claude-opus-4-7",
	"claude-opus-4-6",
	"claude-sonnet-5",
	"claude-sonnet-4-6",
	"claude-sonnet-4-5",
	"claude-sonnet-4-5-20250929",
	"claude-opus-4-5",
	"claude-opus-4-5-20251101",
	"claude-haiku-4-5",
	"claude-haiku-4-5-20251001",
]);

function supportsAnthropicStrictToolUse(modelId: string): boolean {
	return ANTHROPIC_STRICT_TOOL_MODEL_IDS.has(modelId);
}

function countAnthropicStrictSchemaParameters(schema: Record<string, unknown>): {
	optional: number;
	unions: number;
} {
	const counts = { optional: 0, unions: 0 };
	const seen = new WeakSet<object>();
	const visit = (node: unknown, isParameter: boolean): void => {
		if (node === null || typeof node !== "object" || seen.has(node)) return;
		seen.add(node);
		if (Array.isArray(node)) {
			for (const child of node) visit(child, false);
			seen.delete(node);
			return;
		}
		const record = node as Record<string, unknown>;
		if (isParameter && (Array.isArray(record.anyOf) || Array.isArray(record.type))) counts.unions++;
		if (record.type === "object" && record.properties && typeof record.properties === "object") {
			const required = new Set(Array.isArray(record.required) ? record.required : []);
			for (const [name, child] of Object.entries(record.properties as Record<string, unknown>)) {
				if (!required.has(name)) counts.optional++;
				visit(child, true);
			}
		}
		for (const [key, child] of Object.entries(record)) {
			if (key !== "properties") visit(child, false);
		}
		seen.delete(node);
	};
	visit(schema, false);
	return counts;
}

function isWithinAnthropicStrictSchemaLimits(schema: Record<string, unknown>): boolean {
	const counts = countAnthropicStrictSchemaParameters(schema);
	return counts.optional <= 24 && counts.unions <= 16;
}

function convertTools(
	tools: Tool[],
	isOAuthToken: boolean,
	forcedStrictToolName?: string,
	policy?: import("../types").AnthropicCompat,
): Anthropic.Messages.Tool[] {
	if (!tools) return [];
	const budget = { tools: 0, optional: 0, unions: 0 };

	return tools.map(tool => {
		const jsonSchema = tool.parameters as Record<string, unknown>;
		const sampling = tool.constrainedSampling;
		const requested = sampling && sampling.type === "json_schema" ? sampling.strict : undefined;
		if (requested === "require" && policy?.supportsStrictTools !== true)
			throw new Error("Anthropic strict schema sampling is unsupported by this model route");
		const wantsStrict =
			(policy?.supportsStrictTools === true && !!requested) ||
			(tool.name === forcedStrictToolName && tool.strict === true);
		const adapted = adaptSchemaForStrict(jsonSchema, wantsStrict);
		const counts = countAnthropicStrictSchemaParameters(adapted.schema);
		const original = countAnthropicStrictSchemaParameters(jsonSchema);
		const fits =
			budget.tools < 20 && budget.optional + original.optional <= 24 && budget.unions + counts.unions <= 16;
		const useStrict = adapted.strict && isWithinAnthropicStrictSchemaLimits(adapted.schema) && fits;
		if (requested === "require" && !useStrict)
			throw new Error("Anthropic strict schema request exceeds tool or schema limits");
		if (useStrict) {
			budget.tools++;
			budget.optional += original.optional;
			budget.unions += counts.unions;
		}
		const inputSchema = useStrict ? adapted.schema : jsonSchema;
		const anthropicInputSchema: Anthropic.Messages.Tool.InputSchema = {
			...inputSchema,
			type: "object",
			properties: (inputSchema.properties as Record<string, unknown> | undefined) ?? {},
			required: Array.isArray(inputSchema.required) ? (inputSchema.required as string[]) : [],
		};

		return {
			name: isOAuthToken ? applyClaudeToolPrefix(tool.name) : tool.name,
			description: tool.description || "",
			input_schema: anthropicInputSchema,
			...(useStrict ? { strict: true } : {}),
			...(policy?.supportsEagerToolInputStreaming ? { eager_input_streaming: tool.name !== "yield" } : {}),
		};
	});
}

function mapStopReason(reason: Anthropic.Messages.StopReason | string): StopReason {
	switch (reason) {
		case "end_turn":
			return "stop";
		case "max_tokens":
			return "length";
		case "tool_use":
			return "toolUse";
		case "refusal":
			return "error";
		case "compaction":
		case "pause_turn": // Stop is good enough -> resubmit
			return "stop";
		case "stop_sequence":
			return "stop"; // We don't supply stop sequences, so this should never happen
		case "sensitive": // Content flagged by safety filters (not yet in SDK types)
			return "error";
		default:
			// Handle unknown stop reasons gracefully (API may add new values)
			throw new Error(`Unhandled stop reason: ${reason}`);
	}
}
