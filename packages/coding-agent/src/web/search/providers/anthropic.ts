/**
 * Anthropic Web Search Provider
 *
 * Uses Claude's built-in web_search_20250305 tool to search the web.
 * Returns synthesized answers with citations and source metadata.
 */
import {
	type AnthropicAuthConfig,
	buildAnthropicSearchHeaders,
	buildAnthropicSystemBlocks,
	buildAnthropicUrl,
	type Effort,
	findAnthropicAuth,
	mapEffortToAnthropicAdaptiveEffort,
} from "@f5-sales-demo/pi-ai";
import { $env, asRecord } from "@f5-sales-demo/pi-utils";
import type {
	AnthropicApiResponse,
	AnthropicCitation,
	SearchCitation,
	SearchResponse,
	SearchSource,
} from "../../../web/search/types";
import { SearchProviderError } from "../../../web/search/types";
import type { HostedSearchContext } from "../context";
import type { AnthropicResponseInclusion, AnthropicToolVersion } from "../params";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";

const DEFAULT_MODEL = "claude-haiku-5-5";
const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_MAX_USES = 8;
const WEB_SEARCH_TOOL_NAME = "web_search";
const DEFAULT_TOOL_VERSION: AnthropicToolVersion = "20250305";

export interface AnthropicUserLocation {
	type: "approximate";
	city?: string;
	region?: string;
	country?: string;
	timezone?: string;
}

export interface AnthropicSearchParams {
	query: string;
	context?: HostedSearchContext;
	signal?: AbortSignal;
	system_prompt?: string;
	num_results?: number;
	/** Maximum output tokens. Defaults to 4096. */
	max_tokens?: number;
	/** Sampling temperature (0–1). Lower = more focused/factual. */
	temperature?: number;
	allowed_domains?: string[];
	blocked_domains?: string[];
	max_uses?: number;
	user_location?: AnthropicUserLocation;
	tool_version?: AnthropicToolVersion;
	dynamic_filtering?: boolean;
	response_inclusion?: AnthropicResponseInclusion;
}

interface WebSearchToolConfig {
	allowed_domains?: string[];
	blocked_domains?: string[];
	max_uses?: number;
	user_location?: AnthropicUserLocation;
	tool_version?: AnthropicToolVersion;
	dynamic_filtering?: boolean;
	response_inclusion?: AnthropicResponseInclusion;
}

type AnthropicMessage = { role: "user" | "assistant"; content: string | AnthropicApiResponse["content"] };

/** Retain only a bounded, field-specific gateway explanation from an untrusted error body. */
function safeGatewayErrorDetail(raw: unknown): { hint?: string; requestId?: string } {
	if (typeof raw !== "string") return {};
	let nested: Record<string, unknown> | undefined;
	const start = raw.indexOf("{");
	if (start >= 0) {
		let depth = 0;
		let quoted = false;
		let escaped = false;
		for (let index = start; index < raw.length; index++) {
			const char = raw[index];
			if (escaped) escaped = false;
			else if (char === "\\" && quoted) escaped = true;
			else if (char === '"') quoted = !quoted;
			else if (!quoted && char === "{") depth++;
			else if (!quoted && char === "}") {
				depth--;
				if (depth === 0) {
					try {
						nested = asRecord(JSON.parse(raw.slice(start, index + 1))) ?? undefined;
					} catch {
						/* Invalid nested body. */
					}
					break;
				}
			}
		}
	}
	const nestedError = asRecord(nested?.error);
	const candidate = typeof nestedError?.message === "string" ? nestedError.message : raw;
	const safe =
		candidate.length <= 240 &&
		/^(?:(?:code_execution, )?web_search_\d{8}|tools\.\d+\.web_search_\d{8}|allowed_callers|response_inclusion)\b/u.test(
			candidate,
		) &&
		!/https?:|sk-|bearer|[\u0000-\u001f<>]/iu.test(candidate);
	const requestId = nested?.request_id;
	return {
		hint: safe ? candidate : undefined,
		requestId: typeof requestId === "string" && /^req_[A-Za-z0-9_-]+$/u.test(requestId) ? requestId : undefined,
	};
}

export function extractSiteOperators(query: string): { cleanQuery: string; domains: string[] } {
	const sitePattern = /\bsite:(\S+)/gi;
	const domains: string[] = [];
	const cleanQuery = query
		.replace(sitePattern, (_, domain) => {
			domains.push(domain);
			return "";
		})
		.replace(/\s{2,}/g, " ")
		.trim();
	const fallback = domains.length > 0 ? domains.join(" ") : query;
	return { cleanQuery: cleanQuery || fallback, domains };
}

/**
 * Gets the model to use for web search from environment or default.
 * @returns Model identifier string
 */
function getModel(): string {
	return $env.ANTHROPIC_SEARCH_MODEL ?? DEFAULT_MODEL;
}

/**
 * Calls the Anthropic API with web search tool enabled.
 * @param auth - Authentication configuration (API key)
 * @param model - Model identifier to use
 * @param query - Search query from the user
 * @param systemPrompt - Optional system prompt for guiding response style
 * @returns Raw API response from Anthropic
 * @throws {SearchProviderError} If the API request fails
 */
async function callSearch(
	auth: AnthropicAuthConfig,
	model: string,
	query: string,
	systemPrompt?: string,
	maxTokens?: number,
	temperature?: number,
	toolConfig?: WebSearchToolConfig,
	context?: HostedSearchContext,
	signal?: AbortSignal,
	messages?: AnthropicMessage[],
	containerId?: string,
): Promise<{ payload: AnthropicApiResponse; httpRequestId?: string }> {
	const url = buildAnthropicUrl(auth);
	const headers = { ...buildAnthropicSearchHeaders(auth), ...context?.model.headers };

	const systemBlocks = buildAnthropicSystemBlocks(systemPrompt, { cacheControl: { type: "ephemeral" } });

	const tool: Record<string, unknown> = {
		type: `web_search_${toolConfig?.tool_version ?? DEFAULT_TOOL_VERSION}`,
		name: WEB_SEARCH_TOOL_NAME,
	};
	if (toolConfig?.tool_version && toolConfig.tool_version !== "20250305")
		tool.allowed_callers = [toolConfig.dynamic_filtering ? "code_execution_20260120" : "direct"];
	if (toolConfig?.tool_version === "20260318") tool.response_inclusion = toolConfig.response_inclusion ?? "full";
	if (toolConfig?.allowed_domains?.length) tool.allowed_domains = toolConfig.allowed_domains;
	if (toolConfig?.blocked_domains?.length) tool.blocked_domains = toolConfig.blocked_domains;
	const maxUses = toolConfig?.max_uses ?? (context ? undefined : DEFAULT_MAX_USES);
	if (maxUses !== undefined) tool.max_uses = maxUses;
	if (toolConfig?.user_location) tool.user_location = toolConfig.user_location;

	const body: Record<string, unknown> = {
		model,
		max_tokens: maxTokens ?? context?.model.maxTokens ?? DEFAULT_MAX_TOKENS,
		messages: messages ?? [{ role: "user", content: query }],
		tools: [tool],
	};
	if (containerId) body.container = containerId;

	if (context?.reasoning?.effort) {
		const effort = context.reasoning.effort;
		if (effort === "none") body.thinking = { type: "disabled" };
		else if (context.model.thinking?.mode === "anthropic-adaptive") {
			body.thinking = { type: "adaptive" };
			body.output_config = { effort: mapEffortToAnthropicAdaptiveEffort(context.model, effort as Effort) };
		} else {
			const budget = context.thinkingBudgetTokens;
			if (!budget || budget >= Number(body.max_tokens))
				throw new SearchProviderError(
					"anthropic",
					"The selected thinking budget requires max_tokens greater than the configured thinking budget. The requested budget will not be increased automatically.",
				);
			body.thinking = { type: "enabled", budget_tokens: budget };
			if (context.model.thinking?.mode === "anthropic-budget-effort")
				body.output_config = { effort: mapEffortToAnthropicAdaptiveEffort(context.model, effort as Effort) };
		}
	}

	if (temperature !== undefined) {
		body.temperature = temperature;
	}

	if (systemBlocks && systemBlocks.length > 0) {
		body.system = systemBlocks;
	}

	const response = await fetch(url, {
		method: "POST",
		signal,
		headers,
		body: JSON.stringify(body),
	});

	if (!response.ok) {
		const errorText = await response.text();
		let errorCode = "API error";
		let safeDetail: ReturnType<typeof safeGatewayErrorDetail> = {};
		try {
			const envelope = asRecord(JSON.parse(errorText));
			const detail = asRecord(envelope?.error);
			const code = detail?.code ?? detail?.type ?? envelope?.type;
			if (typeof code === "string" && /^[A-Za-z0-9_.-]+$/u.test(code)) errorCode = code;
			safeDetail = safeGatewayErrorDetail(detail?.message);
		} catch {
			// Keep malformed transport bodies private.
		}
		throw new SearchProviderError(
			"anthropic",
			`Anthropic API error (${response.status}; ${errorCode})${safeDetail.hint ? `: ${safeDetail.hint}` : "."}`,
			response.status,
			{
				provider: "anthropic",
				sources: [],
				model,
				httpRequestId:
					response.headers.get("request-id") ?? response.headers.get("x-request-id") ?? safeDetail.requestId,
			},
		);
	}

	return {
		payload: (await response.json()) as AnthropicApiResponse,
		httpRequestId: response.headers.get("request-id") ?? response.headers.get("x-request-id") ?? undefined,
	};
}

/**
 * Parses a human-readable page age string into seconds.
 * @param pageAge - Age string like "2 days ago", "3h ago", "1 week ago"
 * @returns Age in seconds, or undefined if parsing fails
 */
function parsePageAge(pageAge: string | null | undefined): number | undefined {
	if (!pageAge) return undefined;

	const match = pageAge.match(/^(\d+)\s*(s|sec|second|m|min|minute|h|hour|d|day|w|week|mo|month|y|year)s?\s*(ago)?$/i);
	if (!match) return undefined;

	const value = parseInt(match[1], 10);
	const unit = match[2].toLowerCase();

	const multipliers: Record<string, number> = {
		s: 1,
		sec: 1,
		second: 1,
		m: 60,
		min: 60,
		minute: 60,
		h: 3600,
		hour: 3600,
		d: 86400,
		day: 86400,
		w: 604800,
		week: 604800,
		mo: 2592000,
		month: 2592000,
		y: 31536000,
		year: 31536000,
	};

	return value * (multipliers[unit] ?? 86400);
}

/**
 * Parses the Anthropic API response into a unified SearchResponse.
 * @param response - Raw API response containing content blocks
 * @returns Normalized response with answer, sources, citations, and usage
 */
export function parseAnthropicSearchResponse(
	response: AnthropicApiResponse,
	provider: "anthropic" | "abliteration" = "anthropic",
	label = "Anthropic",
): SearchResponse {
	if (
		!response ||
		!Array.isArray(response.content) ||
		!response.usage ||
		typeof response.id !== "string" ||
		!response.id
	)
		throw new SearchProviderError(
			provider,
			`${label} search returned malformed output or no response identity.`,
			502,
		);
	const answerParts: string[] = [];
	const searchQueries: string[] = [];
	const sources: SearchSource[] = [];
	const citations: SearchCitation[] = [];
	let failure: string | undefined;
	let visibleUses = 0;
	let completedSearches = 0;
	const pending = new Map<string, string | undefined>();

	for (const [index, block] of response.content.entries()) {
		if (block.type === "server_tool_use" && block.name && block.name === WEB_SEARCH_TOOL_NAME) {
			visibleUses++;
			if (provider === "anthropic" && !block.id) {
				failure ??= "missing web search call identity";
				continue;
			}
			pending.set(block.id ?? `anonymous-${index}`, block.input?.query);
		} else if (block.type === "web_search_tool_result" && block.content) {
			if (!Array.isArray(block.content)) {
				failure ??= block.content.error_code;
				continue;
			}
			const matchedId = block.tool_use_id ?? pending.keys().next().value;
			if (block.tool_use_id && !pending.has(block.tool_use_id)) {
				failure ??= `unmatched web search result for ${block.tool_use_id}`;
				continue;
			}
			if (visibleUses > 0 && !matchedId) {
				failure ??= "unmatched web search result";
				continue;
			}
			if (matchedId) {
				const query = pending.get(matchedId);
				if (query) searchQueries.push(query);
				pending.delete(matchedId);
			}
			completedSearches++;
			// Search results
			for (const result of block.content) {
				if (result.type === "web_search_result") {
					sources.push({
						title: result.title,
						url: result.url,
						snippet: undefined,
						lastUpdated: result.page_age ?? undefined,
						ageSeconds: parsePageAge(result.page_age),
					});
				}
			}
		} else if (block.type === "code_execution_tool_result") {
			const content = block.content;
			if (!Array.isArray(content)) {
				const detail = asRecord(content);
				if (typeof detail?.error_code === "string") failure = detail.error_code;
			} else {
				for (const raw of content) {
					const detail = asRecord(raw);
					if (detail?.is_error === true || String(detail?.type).endsWith("_error"))
						failure = typeof detail?.error_code === "string" ? detail.error_code : "code_execution_failed";
				}
			}
		} else if (block.type === "text" && block.text) {
			// Synthesized answer with citations
			answerParts.push(block.text);
			if (block.citations) {
				for (const c of block.citations as AnthropicCitation[]) {
					citations.push({
						url: c.url,
						title: c.title,
						citedText: c.cited_text,
					});
				}
			}
		}
	}
	if (response.stop_reason === "end_turn" && pending.size > 0) failure ??= "uncompleted web search call";

	const result: SearchResponse = {
		provider,
		answer: answerParts.join("\n\n") || undefined,
		sources,
		citations: citations.length > 0 ? citations : undefined,
		searchQueries: searchQueries.length > 0 ? searchQueries : undefined,
		usage: {
			inputTokens: response.usage.input_tokens,
			outputTokens: response.usage.output_tokens,
			searchRequests:
				visibleUses > 0
					? completedSearches
					: (response.usage.server_tool_use?.web_search_requests ?? completedSearches),
		},
		model: response.model,
		requestId: response.id,
	};
	if (failure) throw new SearchProviderError(provider, `${label} web search failed: ${failure}`, undefined, result);
	if (response.stop_reason !== "end_turn")
		throw new SearchProviderError(
			provider,
			`${label} search did not complete (${response.stop_reason}).`,
			502,
			result,
		);
	if (completedSearches === 0 && !result.usage?.searchRequests)
		throw new SearchProviderError(
			provider,
			`${label} returned a completion without hosted web search activity.`,
			502,
			result,
		);
	return result;
}

/**
 * Executes a web search using Anthropic's Claude with built-in web search tool.
 * @param params - Search parameters including query and optional settings
 * @returns Search response with synthesized answer, sources, and citations
 * @throws {Error} If no Anthropic credentials are configured
 */
export async function searchAnthropic(params: AnthropicSearchParams): Promise<SearchResponse> {
	const version = params.tool_version ?? DEFAULT_TOOL_VERSION;
	if (!["20250305", "20260209", "20260318"].includes(version))
		throw new SearchProviderError("anthropic", `Unsupported Anthropic web search tool version: ${version}`);
	if (params.dynamic_filtering && version === "20250305")
		throw new SearchProviderError("anthropic", "Anthropic dynamic filtering requires web_search_20260209 or later.");
	if (params.response_inclusion !== undefined && version !== "20260318")
		throw new SearchProviderError("anthropic", "Anthropic response_inclusion requires web_search_20260318.");
	if (params.allowed_domains?.length && params.blocked_domains?.length)
		throw new SearchProviderError(
			"anthropic",
			"Anthropic supports either allowed_domains or blocked_domains in one request.",
		);
	const auth = params.context
		? {
				apiKey: params.context.apiKey,
				baseUrl: params.context.model.baseUrl,
			}
		: await findAnthropicAuth();
	if (!auth) {
		throw new Error(
			"No Anthropic credentials found. Set ANTHROPIC_API_KEY or configure OAuth in ~/.xcsh/agent/agent.db",
		);
	}

	const model = params.context?.model.id ?? getModel();

	const { cleanQuery, domains: siteDomains } =
		params.context || params.allowed_domains?.length || params.blocked_domains?.length
			? { cleanQuery: params.query, domains: [] }
			: extractSiteOperators(params.query);
	const allAllowedDomains = params.allowed_domains?.length ? params.allowed_domains : [...new Set(siteDomains)];
	const query = cleanQuery;
	const messages: AnthropicMessage[] = [{ role: "user", content: query }];
	const toolConfig: WebSearchToolConfig = {
		allowed_domains: allAllowedDomains.length > 0 ? allAllowedDomains : undefined,
		blocked_domains: params.blocked_domains,
		max_uses: params.max_uses,
		user_location: params.user_location,
		tool_version: version,
		dynamic_filtering: params.dynamic_filtering,
		response_inclusion: params.response_inclusion,
	};
	const responses: AnthropicApiResponse[] = [];
	let containerId: string | undefined;
	let httpRequestId: string | undefined;
	const aggregate = (stop_reason: string): AnthropicApiResponse => {
		const last = responses.at(-1)!;
		return {
			...last,
			stop_reason,
			content: responses.flatMap(response => response.content),
			usage: {
				input_tokens: responses.reduce((sum, response) => sum + response.usage.input_tokens, 0),
				output_tokens: responses.reduce((sum, response) => sum + response.usage.output_tokens, 0),
				server_tool_use: {
					web_search_requests: responses.reduce(
						(sum, response) => sum + (response.usage.server_tool_use?.web_search_requests ?? 0),
						0,
					),
				},
			},
		};
	};
	const partialResponse = (): SearchResponse => {
		if (!responses.length) return { provider: "anthropic", sources: [], model };
		try {
			return parseAnthropicSearchResponse(aggregate("end_turn"));
		} catch (error) {
			if (error instanceof SearchProviderError && error.partialResponse) return error.partialResponse;
			return { provider: "anthropic", sources: [], model };
		}
	};
	for (let continuation = 0; ; continuation++) {
		let response: AnthropicApiResponse;
		try {
			const result = await callSearch(
				auth,
				model,
				query,
				params.system_prompt,
				params.max_tokens,
				params.temperature,
				toolConfig,
				params.context,
				params.signal,
				messages,
				containerId,
			);
			response = result.payload;
			httpRequestId = result.httpRequestId;
		} catch (error) {
			const callerAbort =
				error instanceof Error &&
				error.name === "AbortError" &&
				!(params.signal?.reason instanceof Error && params.signal.reason.name === "TimeoutError");
			if (responses.length && !callerAbort) {
				const partial = partialResponse();
				partial.httpRequestId =
					error instanceof SearchProviderError
						? (error.partialResponse?.httpRequestId ?? httpRequestId)
						: httpRequestId;
				partial.authMode = params.context?.authMode ?? "api-key";
				const message =
					error instanceof SearchProviderError
						? error.message
						: error instanceof Error && error.name === "TimeoutError"
							? "Anthropic search continuation timeout."
							: "Anthropic search continuation transport error.";
				throw new SearchProviderError(
					"anthropic",
					message,
					error instanceof SearchProviderError ? error.status : undefined,
					partial,
				);
			}
			throw error;
		}
		if (
			!response ||
			typeof response.id !== "string" ||
			!response.id ||
			!Array.isArray(response.content) ||
			!response.usage
		)
			throw new SearchProviderError(
				"anthropic",
				"Anthropic search returned malformed output or no response identity.",
				502,
				partialResponse(),
			);
		responses.push(response);
		if (response.stop_reason !== "pause_turn") break;
		if (continuation >= 3)
			throw new SearchProviderError(
				"anthropic",
				"Anthropic search exceeded three pause_turn continuations.",
				502,
				partialResponse(),
			);
		messages.push({ role: "assistant", content: response.content });
		containerId = response.container?.id ?? containerId;
	}

	let result: SearchResponse;
	try {
		result = parseAnthropicSearchResponse(aggregate(responses.at(-1)!.stop_reason ?? ""));
	} catch (error) {
		if (error instanceof SearchProviderError && error.partialResponse) {
			error.partialResponse.httpRequestId = httpRequestId;
			error.partialResponse.authMode = params.context?.authMode ?? "api-key";
		}
		throw error;
	}
	result.httpRequestId = httpRequestId;
	result.authMode = params.context?.authMode ?? "api-key";

	// Apply num_results limit if specified
	if (params.num_results && result.sources.length > params.num_results) {
		result.sources = result.sources.slice(0, params.num_results);
	}

	return result;
}

/** Search provider for Anthropic Claude web search. */
export class AnthropicProvider extends SearchProvider {
	readonly id = "anthropic";
	readonly label = "Anthropic";

	isAvailable() {
		return findAnthropicAuth().then(Boolean);
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchAnthropic({
			query: params.query,
			context: params.context,
			signal: params.signal,
			system_prompt: params.systemPrompt,
			num_results: params.numSearchResults ?? params.limit,
			max_tokens: params.maxOutputTokens,
			temperature: params.temperature,
			allowed_domains: params.allowedDomains,
			blocked_domains: params.blockedDomains,
			max_uses: params.maxUses,
			user_location: params.userLocation,
			tool_version: params.anthropicToolVersion,
			dynamic_filtering: params.anthropicDynamicFiltering,
			response_inclusion: params.anthropicResponseInclusion,
		});
	}
}
