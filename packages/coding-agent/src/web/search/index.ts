/**
 * Unified Web Search Tool
 *
 * Single tool supporting Anthropic, Perplexity, Exa, Brave, Jina, Kimi, Gemini, Codex, Tavily, Kagi, and Synthetic
 * providers with provider-specific parameters exposed conditionally.
 *
 */

import {
	type AgentTool,
	type AgentToolContext,
	AgentToolError,
	type AgentToolResult,
	type AgentToolUpdateCallback,
} from "@f5-sales-demo/pi-agent-core";
import { StringEnum } from "@f5-sales-demo/pi-ai";
import { prompt } from "@f5-sales-demo/pi-utils";
import { Type } from "@sinclair/typebox";
import type { CustomTool, CustomToolContext, RenderResultOptions } from "../../extensibility/custom-tools/types";
import type { Theme } from "../../modes/theme/theme";
import webSearchSystemPrompt from "../../prompts/system/web-search.md" with { type: "text" };
import webSearchDateGuidance from "../../prompts/system/web-search-date-guidance.md" with { type: "text" };
import webSearchDescription from "../../prompts/tools/web-search.md" with { type: "text" };
import type { ReadonlySessionManager } from "../../session/session-manager";
import type { ToolSession } from "../../tools";
import { formatAge } from "../../tools/render-utils";
import { getSearchSelection, resolveSearchExecution, type SearchSessionContext } from "./context";
import { parseWebSearchError } from "./errors";
import {
	normalizeUserLocation,
	validateWebSearchParams,
	type WebSearchInputParams,
	type WebSearchRecency,
	type WebSearchUserLocation,
} from "./params";
import { getSearchProvider } from "./provider";
import { renderSearchCall, renderSearchResult, type SearchRenderDetails } from "./render";
import type { SearchMode, SearchProviderId, SearchResponse } from "./types";
import { SearchProviderError } from "./types";
import { formatDateGuidance } from "./utils";

function optionalLocationString(description: string) {
	return Type.Optional(
		Type.Union([Type.String(), Type.Null()], {
			description: `${description}. Omit or use null when unknown; empty strings are ignored.`,
		}),
	);
}

/** Web search tool parameters schema */
export const webSearchSchema = Type.Object({
	query: Type.String({ description: "Search query (non-empty, whitespace-only is rejected)" }),
	recency: Type.Optional(
		StringEnum(["day", "week", "month", "year"], {
			description:
				"Recency preference. OpenAI Responses uses best-effort date guidance. Other adapters may apply a native filter or reject unsupported recency.",
		}),
	),
	limit: Type.Optional(
		Type.Number({
			description: "Maximum number of sources displayed in the tool result. Positive integer.",
		}),
	),
	max_tokens: Type.Optional(Type.Number({ description: "Maximum output tokens. Positive integer." })),
	temperature: Type.Optional(
		Type.Number({ description: "Sampling temperature between 0 and 2. Omit for OpenAI Responses reasoning models." }),
	),
	num_search_results: Type.Optional(
		Type.Number({
			description:
				"Omit this field for OpenAI Responses or use null in a strict tool call. Use limit to cap displayed sources. For adapters with a native fetch count, supply a positive integer.",
		}),
	),
	allowed_domains: Type.Optional(
		Type.Array(Type.String(), {
			description: "Only return results from these domains. Entries must be non-empty strings.",
		}),
	),
	blocked_domains: Type.Optional(
		Type.Array(Type.String(), {
			description: "Exclude results from these domains. Entries must be non-empty strings.",
		}),
	),
	max_uses: Type.Optional(
		Type.Number({
			description:
				"Provider action cap, separate from image_settings.max_results. OpenAI counts searches, page opens, and find-in-page actions. Never copy an image result count or answer length here; omit or use null unless the user separately requests an action cap.",
		}),
	),
	search_context_size: Type.Optional(StringEnum(["low", "medium", "high"])),
	return_token_budget: Type.Optional(StringEnum(["default", "unlimited"])),
	search_content_types: Type.Optional(
		Type.Array(StringEnum(["text", "image"]), {
			minItems: 1,
			description: "Use text for text-only searches. Include image only when image results are requested.",
		}),
	),
	image_settings: Type.Optional(
		Type.Object(
			{
				max_results: Type.Optional(
					Type.Number({ description: "Maximum displayed images, separate from max_uses; never use zero" }),
				),
				caption: Type.Optional(Type.Boolean({ description: "Request image captions when available" })),
			},
			{ description: "Only set when search_content_types includes image. Omit for text-only searches." },
		),
	),
	no_location_default: Type.Optional(
		Type.Boolean({ description: "Send an explicit empty OpenAI approximate location" }),
	),
	anthropic_tool_version: Type.Optional(StringEnum(["20250305", "20260209", "20260318"])),
	anthropic_dynamic_filtering: Type.Optional(Type.Boolean()),
	anthropic_response_inclusion: Type.Optional(StringEnum(["full", "excluded"])),
	user_location: Type.Optional(
		Type.Union([
			Type.Object(
				{
					type: Type.Literal("approximate"),
					city: optionalLocationString("City"),
					region: optionalLocationString("Region"),
					country: optionalLocationString("ISO 3166-1 alpha-2 country code (e.g. US, JP, GB)"),
					timezone: optionalLocationString("IANA timezone"),
				},
				{
					description:
						"Approximate user location for localized results. Omit unknown fields or use null; empty fields are ignored.",
				},
			),
			Type.Null(),
		]),
	),
});

const openAIWebSearchSchema = Type.Omit(webSearchSchema, [
	"num_search_results",
	"anthropic_tool_version",
	"anthropic_dynamic_filtering",
	"anthropic_response_inclusion",
]);
const openAIReasoningWebSearchSchema = Type.Omit(openAIWebSearchSchema, ["temperature"]);
const openAINonReasoningWebSearchSchema = Type.Omit(openAIWebSearchSchema, ["return_token_budget"]);
const anthropicWebSearchSchema = Type.Omit(webSearchSchema, [
	"search_context_size",
	"return_token_budget",
	"search_content_types",
	"image_settings",
	"no_location_default",
]);
const genericWebSearchSchema = Type.Omit(webSearchSchema, [
	"search_context_size",
	"return_token_budget",
	"search_content_types",
	"image_settings",
	"no_location_default",
	"anthropic_tool_version",
	"anthropic_dynamic_filtering",
	"anthropic_response_inclusion",
]);

type SearchToolSchema =
	| typeof webSearchSchema
	| typeof openAIWebSearchSchema
	| typeof openAIReasoningWebSearchSchema
	| typeof openAINonReasoningWebSearchSchema
	| typeof anthropicWebSearchSchema
	| typeof genericWebSearchSchema;

function searchToolSchema(session: SearchSessionContext | undefined): SearchToolSchema {
	try {
		const selection = getSearchSelection(session);
		if (selection.provider === "openai") {
			return selection.model?.reasoning ? openAIReasoningWebSearchSchema : openAINonReasoningWebSearchSchema;
		}
		if (selection.provider === "anthropic") return anthropicWebSearchSchema;
	} catch {
		// The execution path reports unavailable or invalid search configuration.
	}
	return genericWebSearchSchema;
}

export type SearchToolParams = WebSearchInputParams;

export interface SearchQueryParams extends SearchToolParams {
	provider?: SearchProviderId | "auto";
	mode?: SearchMode;
	searchModel?: string;
}

/** Truncate text for tool output */
function truncateText(text: string, maxLen: number): string {
	if (text.length <= maxLen) return text;
	return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
}

function formatCount(label: string, count: number): string {
	return `${count} ${label}${count === 1 ? "" : "s"}`;
}

/** Format response for LLM consumption */
function formatForLLM(response: SearchResponse): string {
	const parts: string[] = [];
	if (response.parameterNotice) parts.push(response.parameterNotice);
	if (response.dateGuidance) parts.push(formatDateGuidance(response.dateGuidance));

	if (response.answer) {
		parts.push(response.answer);
		if (response.sources.length > 0) {
			parts.push("\n## Sources");
			parts.push(formatCount("source", response.sources.length));
		}
	}

	for (const [i, src] of response.sources.entries()) {
		const age = formatAge(src.ageSeconds) || src.lastUpdated || src.publishedDate;
		const agePart = age ? ` (${src.lastUpdated ? `last updated ${age}` : age})` : "";
		parts.push(`[${i + 1}] ${src.title}${agePart}\n    ${src.url}`);
		if (src.snippet) {
			parts.push(`    ${truncateText(src.snippet, 240)}`);
		}
	}
	if (response.images?.length) {
		parts.push("\n## Images");
		parts.push(formatCount("image", response.images.length));
		for (const [i, item] of response.images.entries()) {
			parts.push(`[${i + 1}] ${item.caption || "Image"}\n    ${item.imageUrl}`);
			if (item.sourceUrl) parts.push(`    Source: ${item.sourceUrl}`);
			if (item.thumbnailUrl) parts.push(`    Thumbnail: ${item.thumbnailUrl}`);
			if (item.width || item.height) parts.push(`    Dimensions: ${item.width ?? "?"} × ${item.height ?? "?"}`);
		}
	}

	if (response.citations && response.citations.length > 0) {
		parts.push("\n## Citations");
		parts.push(formatCount("citation", response.citations.length));
		for (const [i, citation] of response.citations.entries()) {
			const title = citation.title || citation.url;
			parts.push(`[${i + 1}] ${title}\n    ${citation.url}`);
			if (citation.citedText) {
				parts.push(`    ${truncateText(citation.citedText, 240)}`);
			}
		}
	}

	if (response.relatedQuestions && response.relatedQuestions.length > 0) {
		parts.push("\n## Related");
		parts.push(formatCount("question", response.relatedQuestions.length));
		for (const q of response.relatedQuestions) {
			parts.push(`- ${q}`);
		}
	}

	if (response.searchQueries && response.searchQueries.length > 0) {
		parts.push(`Search queries: ${response.searchQueries.length}`);
		for (const query of response.searchQueries.slice(0, 3)) {
			parts.push(`- ${truncateText(query, 120)}`);
		}
	}

	return parts.join("\n");
}

/** Use only the active branch's latest user request; never infer a budget from answer length. */
function latestUserRequest(manager?: Pick<ReadonlySessionManager, "getBranch">): string | undefined {
	if (!manager || typeof manager.getBranch !== "function") return undefined;
	for (const entry of manager.getBranch().reverse()) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const content = entry.message.content;
		return typeof content === "string"
			? content
			: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
	}
	return undefined;
}

function userRequestedActionCap(request: string): boolean {
	if (/\bmax_uses\b/i.test(request)) return true;
	return (
		/\b(?:provider|web[_ -]?search|search|tool)\s+(?:actions?|calls?)\b/i.test(request) &&
		/\b(?:cap|limit|budget|at most|no more than|only|[0-9]+)\b/i.test(request)
	);
}

function userRequestedOutputCap(request: string): boolean {
	return (
		/\bmax_(?:output_)?tokens\b/i.test(request) ||
		/\b(?:cap|limit|budget|at most|no more than|under)\b[^.?!\n]{0,70}\b(?:output |answer |response )?tokens\b/i.test(
			request,
		)
	);
}

/** Execute web search using one session-selected adapter. */
async function executeSearch(
	origin: "tool" | "query",
	params: SearchQueryParams,
	signal?: AbortSignal,
	session?: SearchSessionContext,
	userRequestText?: string,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: SearchRenderDetails; isError?: boolean }> {
	signal?.throwIfAborted();
	// A text-only tool call is authoritative when a model also fills inactive image options.
	// Keep the CLI validation strict, and disclose the ignored options to the model and user.
	const inactiveImageSettings =
		origin === "tool" &&
		params.search_content_types?.length === 1 &&
		params.search_content_types[0] === "text" &&
		params.image_settings !== undefined;
	const parameterNotices: string[] = [];
	if (inactiveImageSettings) {
		parameterNotices.push(
			"Ignored image_settings for a text-only search. Include image in search_content_types to request images.",
		);
		params = { ...params, image_settings: undefined };
	}
	if (origin === "tool" && params.max_uses === 0) {
		parameterNotices.push(
			"Ignored max_uses=0; no provider action cap was applied. Use a positive cap when requested.",
		);
		params = { ...params, max_uses: undefined };
	}
	if (
		origin === "tool" &&
		params.max_uses !== undefined &&
		params.max_uses > 0 &&
		userRequestText !== undefined &&
		!userRequestedActionCap(userRequestText)
	) {
		parameterNotices.push(
			`Ignored model-supplied max_uses=${params.max_uses}; the user did not request a provider action cap.`,
		);
		params = { ...params, max_uses: undefined };
	}
	let parameterNotice = parameterNotices.join(" ") || undefined;
	const explicitEmptyLocation =
		params.user_location?.type === "approximate" &&
		Object.values(params.user_location).every(
			value => value === "approximate" || value === null || value === "" || value === undefined,
		);
	params = { ...params, user_location: normalizeUserLocation(params.user_location) };
	const validation = validateWebSearchParams(params);
	let execution: Awaited<ReturnType<typeof resolveSearchExecution>> | undefined;
	let searchStart: number | undefined;
	let dateGuidance: WebSearchRecency | undefined;
	try {
		if (!validation.valid) throw new Error(`web_search invalid parameter: ${validation.error}`);
		execution = await resolveSearchExecution(session, params.provider, params.searchModel, params.mode);
		const provider = getSearchProvider(execution.provider);
		if (
			provider.id === "openai" &&
			origin === "tool" &&
			params.max_tokens !== undefined &&
			userRequestText !== undefined &&
			!userRequestedOutputCap(userRequestText)
		) {
			parameterNotices.push(
				`Ignored model-supplied max_tokens=${params.max_tokens}; the user did not request an output cap.`,
			);
			parameterNotice = parameterNotices.join(" ");
			params = { ...params, max_tokens: undefined };
		}
		if (!execution.hosted && !(await provider.isAvailable(session)))
			throw new SearchProviderError(
				provider.id,
				`${provider.label} is not configured. Configure this adapter or choose another explicitly.`,
			);
		dateGuidance = origin === "tool" && provider.id === "openai" ? params.recency : undefined;
		const openAIOptions =
			params.search_context_size !== undefined ||
			params.return_token_budget !== undefined ||
			params.search_content_types !== undefined ||
			params.image_settings !== undefined ||
			params.no_location_default === true ||
			(provider.id === "openai" && explicitEmptyLocation);
		const anthropicOptions =
			params.anthropic_tool_version !== undefined ||
			params.anthropic_dynamic_filtering !== undefined ||
			params.anthropic_response_inclusion !== undefined;
		if (execution.hosted) {
			if (
				provider.id !== "anthropic" &&
				provider.id !== "abliteration" &&
				provider.id !== "openai" &&
				params.blocked_domains?.length
			)
				throw new SearchProviderError(
					provider.id,
					`${provider.label} does not support blocked_domains. Use allowed_domains or include constraints in the query.`,
				);
			if (params.recency !== undefined && dateGuidance === undefined)
				throw new SearchProviderError(
					provider.id,
					`${provider.label} does not support the recency parameter. Include the desired dates in the literal query.`,
				);
			if (params.num_search_results !== undefined)
				throw new SearchProviderError(
					provider.id,
					`${provider.label} does not support num_search_results. Use limit to control displayed sources.`,
				);
			if (provider.id === "anthropic" && params.allowed_domains?.length && params.blocked_domains?.length)
				throw new SearchProviderError(
					provider.id,
					"Anthropic supports either allowed_domains or blocked_domains in one request.",
				);
			if (provider.id === "openai" && params.allowed_domains?.length && params.blocked_domains?.length)
				throw new SearchProviderError(
					provider.id,
					"OpenAI supports either allowed_domains or blocked_domains in one request.",
				);
			if (provider.id !== "openai" && openAIOptions)
				throw new SearchProviderError(
					provider.id,
					`${provider.label} does not support OpenAI image, context, token-budget or location-default controls.`,
				);
			if (provider.id !== "anthropic" && anthropicOptions)
				throw new SearchProviderError(
					provider.id,
					`${provider.label} does not support Anthropic tool-version controls.`,
				);
			if (provider.id === "openai" && params.return_token_budget !== undefined && !execution.hosted.model.reasoning)
				throw new SearchProviderError(
					provider.id,
					"return_token_budget requires an OpenAI reasoning search model.",
				);
			if (provider.id === "openai" && params.no_location_default && params.user_location)
				throw new SearchProviderError(
					provider.id,
					"no_location_default cannot be combined with a populated user_location.",
				);
			if (
				provider.id === "codex" &&
				(params.max_uses !== undefined || params.max_tokens !== undefined || params.temperature !== undefined)
			)
				throw new SearchProviderError(
					provider.id,
					"Codex search does not support these domain/location/budget/output constraints. Remove unsupported fields; the selected provider will remain Codex.",
				);
			if (provider.id === "openai" && execution.hosted.model.reasoning && params.temperature !== undefined)
				throw new SearchProviderError(
					provider.id,
					"The selected reasoning model does not support web search temperature.",
				);
		} else if (
			params.allowed_domains?.length ||
			params.blocked_domains?.length ||
			params.user_location ||
			params.max_uses !== undefined ||
			openAIOptions ||
			anthropicOptions
		) {
			throw new SearchProviderError(
				provider.id,
				`${provider.label} does not support these domain/location/budget constraints.`,
			);
		}
		const systemPrompt = dateGuidance
			? `${webSearchSystemPrompt.trimEnd()}\n\n${prompt.render(webSearchDateGuidance, {
					period: dateGuidance,
					today: new Date().toISOString().slice(0, 10),
				})}`
			: webSearchSystemPrompt;
		const timeout = AbortSignal.timeout(120000);
		const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
		searchStart = performance.now();
		const response = await provider.search({
			signal: requestSignal,
			query: params.query,
			limit: params.limit,
			recency: dateGuidance ? undefined : params.recency,
			systemPrompt,
			maxOutputTokens: params.max_tokens,
			numSearchResults: params.num_search_results,
			temperature: params.temperature,
			allowedDomains: params.allowed_domains,
			blockedDomains: params.blocked_domains,
			maxUses: params.max_uses,
			userLocation: params.user_location as WebSearchUserLocation | undefined,
			noLocationDefault: params.no_location_default || explicitEmptyLocation,
			searchContextSize: params.search_context_size,
			returnTokenBudget: params.return_token_budget,
			searchContentTypes: params.search_content_types,
			imageSettings: params.image_settings,
			anthropicToolVersion:
				params.anthropic_tool_version ?? session?.settings?.get("web_search.anthropic.tool_version"),
			anthropicDynamicFiltering:
				params.anthropic_dynamic_filtering ?? session?.settings?.get("web_search.anthropic.dynamic_filtering"),
			anthropicResponseInclusion:
				params.anthropic_response_inclusion ?? session?.settings?.get("web_search.anthropic.response_inclusion"),
			context: execution.hosted,
			session,
			mode: execution.mode,
		});
		requestSignal.throwIfAborted();
		response.durationMs = performance.now() - searchStart;
		response.mode = execution.mode;
		if (parameterNotice) response.parameterNotice = parameterNotice;
		if (dateGuidance) response.dateGuidance = dateGuidance;
		if (params.limit !== undefined) response.sources = response.sources.slice(0, params.limit);
		if (params.image_settings?.max_results !== undefined && response.images)
			response.images = response.images.slice(0, params.image_settings.max_results);
		return {
			content: [{ type: "text", text: formatForLLM(response) }],
			details: { response, sourceLimit: params.limit },
		};
	} catch (error) {
		if (signal?.aborted || (error instanceof Error && ["AbortError", "ToolAbortError"].includes(error.name)))
			throw error;
		const message =
			error instanceof SearchProviderError
				? parseWebSearchError(error).userMessage
				: error instanceof Error
					? error.message
					: "Web search failed.";
		const response =
			error instanceof SearchProviderError && error.partialResponse
				? error.partialResponse
				: { provider: execution?.provider ?? ("none" as const), sources: [] };
		if (execution) {
			response.mode = execution.mode;
			response.model ??= execution.hosted?.model.id;
			response.authMode ??= execution.hosted?.authMode;
		}
		if (searchStart !== undefined) response.durationMs = performance.now() - searchStart;
		if (parameterNotice) response.parameterNotice = parameterNotice;
		if (params.limit !== undefined) response.sources = response.sources.slice(0, params.limit);
		if (params.image_settings?.max_results !== undefined && response.images)
			response.images = response.images.slice(0, params.image_settings.max_results);
		const hasPartial = response.sources.length > 0 || Boolean(response.images?.length || response.citations?.length);
		if (dateGuidance && hasPartial) response.dateGuidance = dateGuidance;
		return {
			content: [
				{
					type: "text",
					text: `Error: ${message}${hasPartial ? `\n\nPartial results:\n${formatForLLM(response)}` : ""}`,
				},
			],
			isError: true,
			details: { response, error: message, sourceLimit: params.limit },
		};
	}
}

/**
 * Execute a web search query for CLI/testing workflows.
 */
export async function runSearchQuery(
	params: SearchQueryParams,
	signal?: AbortSignal,
	session?: SearchSessionContext,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: SearchRenderDetails; isError?: boolean }> {
	return executeSearch("query", params, signal, session);
}

/**
 * Web search tool implementation.
 *
 * Supports Anthropic, Perplexity, Exa, Brave, Jina, Kimi, Gemini, Codex, and Synthetic providers with selection from the current session model.
 */
export class SearchTool implements AgentTool<SearchToolSchema, SearchRenderDetails> {
	readonly name = "web_search";
	readonly label = "Web Search";
	readonly description: string;
	declare readonly parameters: SearchToolSchema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(webSearchDescription);
		Object.defineProperty(this, "parameters", {
			enumerable: true,
			get: () => searchToolSchema(this.session),
		});
	}

	async execute(
		_toolCallId: string,
		params: SearchToolParams,
		_signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<SearchRenderDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<SearchRenderDetails>> {
		const result = await executeSearch(
			"tool",
			params,
			_signal,
			this.session,
			latestUserRequest(_context?.sessionManager ?? this.session.getSessionManager?.()),
		);
		if (result.isError) throw new AgentToolError(result.details.error ?? "Web search failed", result);
		return result;
	}
}

/** Web search tool as CustomTool (for TUI rendering support) */
export const webSearchCustomTool: CustomTool<typeof webSearchSchema, SearchRenderDetails> = {
	name: "web_search",
	label: "Web Search",
	description: prompt.render(webSearchDescription),
	parameters: webSearchSchema,

	async execute(
		_toolCallId: string,
		params: SearchToolParams,
		_onUpdate,
		_ctx: CustomToolContext,
		_signal?: AbortSignal,
	) {
		const result = await executeSearch(
			"tool",
			params,
			_signal,
			{
				getModel: () => _ctx.model,
				getThinkingLevel: () => _ctx.thinkingLevel,
				modelRegistry: _ctx.modelRegistry,
				settings: _ctx.settings,
				getSessionId: () => _ctx.sessionManager.getSessionId(),
			},
			latestUserRequest(_ctx.sessionManager),
		);
		if (result.isError) throw new AgentToolError(result.details.error ?? "Web search failed", result);
		return result;
	},

	renderCall(args: SearchToolParams, options: RenderResultOptions, theme: Theme) {
		return renderSearchCall(args, options, theme);
	},

	renderResult(result, options: RenderResultOptions, theme: Theme) {
		return renderSearchResult(result, options, theme);
	},

	mergeCallAndResult: true as const,
} as CustomTool<typeof webSearchSchema, SearchRenderDetails> & { mergeCallAndResult: true };

export function getSearchTools(session?: SearchSessionContext): CustomTool<any, any>[] {
	return [
		{
			...webSearchCustomTool,
			get parameters() {
				return searchToolSchema(session);
			},
		},
	];
}

export { getSearchProvider } from "./provider";
export type { SearchProviderId as SearchProvider, SearchResponse } from "./types";
export { isSearchProviderPreference } from "./types";
