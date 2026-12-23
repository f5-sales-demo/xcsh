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
import { effectiveMinimumOutputTokens, unsupportedSearchControls, validateSearchCapabilities } from "./capabilities";
import {
	authenticateSearchSelection,
	getSearchSelection,
	type SearchSelection,
	type SearchSessionContext,
} from "./context";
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
import { SearchProviderError, WEB_SEARCH_TIMEOUT_MS } from "./types";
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

type SearchToolSchema = typeof webSearchSchema;

function searchToolSchema(session: SearchSessionContext | undefined): SearchToolSchema {
	let selection: SearchSelection;
	try {
		selection = getSearchSelection(session);
	} catch {
		// The execution path reports unavailable or invalid search configuration.
		return Type.Pick(webSearchSchema, ["query", "limit"]) as SearchToolSchema;
	}
	const schema = Type.Omit(webSearchSchema, unsupportedSearchControls(selection, "tool")) as SearchToolSchema;
	const minimum = effectiveMinimumOutputTokens(selection);
	if (minimum !== undefined) {
		schema.properties = {
			...schema.properties,
			max_tokens: {
				...webSearchSchema.properties.max_tokens,
				description: `Explicit provider output budget. At least ${minimum} tokens on this route.`,
			},
		};
	}
	return schema;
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
function formatForLLM(response: SearchResponse, sourceLimit?: number): string {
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

	const sourceUrls = new Set([...response.sources, ...(response.citations ?? [])].map(item => item.url));
	const visibleUrls = new Set([...sourceUrls].slice(0, sourceLimit));
	const citations = response.citations?.filter(citation => visibleUrls.has(citation.url));
	if (citations?.length) {
		parts.push("\n## Citations");
		parts.push(formatCount("citation", citations.length));
		for (const [i, citation] of citations.entries()) {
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

	const actions = response.searchCallIds?.length ?? response.usage?.searchRequests;
	if (actions !== undefined) parts.push(`Completed provider search actions: ${actions}`);

	if (response.searchQueries && response.searchQueries.length > 0) {
		parts.push(
			`Search query strings: ${response.searchQueries.length} (one search action can submit multiple query strings)`,
		);
		for (const query of response.searchQueries.slice(0, 3)) {
			parts.push(`- ${truncateText(query, 120)}`);
		}
	}

	return parts.join("\n");
}

type SearchTurnManager = Pick<ReadonlySessionManager, "getBranch">;
type SearchTurn = { id: string; text: string; manager: SearchTurnManager };
type SearchRejection = { id: string; scope: string; request?: string; attemptedCorrection: boolean };
const searchRejections = new WeakMap<SearchTurnManager, SearchRejection>();

/** Read the active branch from newest to oldest without changing the returned entries. */
function latestUserRequest(manager?: SearchTurnManager): SearchTurn | undefined {
	if (!manager || typeof manager.getBranch !== "function") return undefined;
	const entry = manager.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "user");
	if (entry?.type !== "message" || entry.message.role !== "user") return undefined;
	const content = entry.message.content;
	const text =
		typeof content === "string"
			? content
			: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
	return { id: entry.id, text, manager };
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
		/\b(?:cap|limit|budget|at most|no more than|under)\b[^.?!\n]{0,40}\boutput tokens\b/i.test(request) ||
		(/\b(?:provider|search tool|backend)\b/i.test(request) && /\b(?:output |generation )?tokens?\b/i.test(request))
	);
}

function searchScope(params: SearchQueryParams): string {
	return JSON.stringify([
		typeof params.query === "string" ? params.query.trim() : params.query,
		params.provider,
		params.mode,
		params.searchModel,
		params.recency,
		params.limit,
		params.max_uses,
		params.max_tokens,
		Array.isArray(params.allowed_domains) ? params.allowed_domains.toSorted() : params.allowed_domains,
		Array.isArray(params.blocked_domains) ? params.blocked_domains.toSorted() : params.blocked_domains,
		params.user_location,
		params.no_location_default,
		params.search_content_types,
		params.image_settings?.max_results,
		params.image_settings?.caption,
		params.anthropic_tool_version,
		params.anthropic_dynamic_filtering,
		params.anthropic_response_inclusion,
	]);
}

function normalizeDomains(domains?: string[]): string[] | undefined {
	return domains?.length
		? [...new Set(domains.map(domain => domain.trim().replace(/^[^/]+/, host => host.toLowerCase())))]
		: undefined;
}

/** Execute web search using one session-selected adapter. */
async function executeSearch(
	origin: "tool" | "query",
	params: SearchQueryParams,
	signal?: AbortSignal,
	session?: SearchSessionContext,
	turn?: SearchTurn,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: SearchRenderDetails; isError?: boolean }> {
	signal?.throwIfAborted();
	const parameterNotices: string[] = [];
	const explicitEmptyLocation =
		origin === "query" &&
		params.user_location?.type === "approximate" &&
		Object.values(params.user_location).every(
			value => value === "approximate" || value === null || value === "" || value === undefined,
		);
	params = { ...params, user_location: normalizeUserLocation(params.user_location) };
	let selection: SearchSelection | undefined;
	let execution: Awaited<ReturnType<typeof authenticateSearchSelection>> | undefined;
	let searchStart: number | undefined;
	let requestSignal: AbortSignal | undefined;
	let dateGuidance: WebSearchRecency | undefined;
	let validationComplete = false;
	let request: string | undefined;
	try {
		const previous = turn?.id ? searchRejections.get(turn.manager) : undefined;
		const correcting = previous?.id === turn?.id ? previous : undefined;
		if (correcting) {
			if (correcting.attemptedCorrection)
				throw new Error(
					"Web search already rejected a correction this turn. Explain the limitation and wait for the user's direction.",
				);
			correcting.attemptedCorrection = true;
		}
		if (origin === "query") {
			const validation = validateWebSearchParams(params);
			if (!validation.valid) throw new Error(`web_search invalid parameter: ${validation.error}`);
		}
		selection = getSearchSelection(session, params.provider, params.searchModel, params.mode);
		if (origin === "tool") {
			const omit = (
				field:
					| "image_settings"
					| "max_uses"
					| "max_tokens"
					| "num_search_results"
					| "temperature"
					| "return_token_budget",
				reason: string,
			) => {
				parameterNotices.push(
					`Ignored ${field}${typeof params[field] === "number" ? `=${params[field]}` : ""}; ${reason}`,
				);
				delete params[field];
			};
			if (params.image_settings !== undefined && !params.search_content_types?.includes("image"))
				omit("image_settings", "image results were not selected.");
			if (params.max_uses !== undefined && (turn ? !userRequestedActionCap(turn.text) : params.max_uses === 0)) {
				if (params.max_uses > 0)
					parameterNotices.push(
						`Ignored model-supplied max_uses=${params.max_uses}; the user did not request a provider action cap.`,
					);
				else parameterNotices.push(`Ignored max_uses=${params.max_uses}; no provider action cap was applied.`);
				delete params.max_uses;
			}
			if (params.max_tokens !== undefined && turn && !userRequestedOutputCap(turn.text)) {
				parameterNotices.push(
					`Ignored model-supplied max_tokens=${params.max_tokens}; the user did not request an output cap.`,
				);
				delete params.max_tokens;
			}
			const unsupported = unsupportedSearchControls(selection, origin);
			if (params.num_search_results !== undefined && unsupported.includes("num_search_results"))
				omit("num_search_results", "use limit for the number of displayed sources.");
			if (
				params.temperature !== undefined &&
				unsupported.includes("temperature") &&
				!/\btemperature\b/i.test(turn?.text ?? "")
			)
				omit("temperature", "the selected search model does not support it.");
			if (params.return_token_budget === "default" && unsupported.includes("return_token_budget"))
				omit("return_token_budget", "the selected search model uses its default budget.");
		}
		if (selection.provider === "anthropic") {
			params.anthropic_tool_version ??= session?.settings?.get("web_search.anthropic.tool_version");
			params.anthropic_dynamic_filtering ??= session?.settings?.get("web_search.anthropic.dynamic_filtering");
			params.anthropic_response_inclusion ??= session?.settings?.get("web_search.anthropic.response_inclusion");
		}
		if (origin === "tool") {
			const validation = validateWebSearchParams(params);
			if (!validation.valid) throw new Error(`web_search invalid parameter: ${validation.error}`);
		}
		params.allowed_domains = normalizeDomains(params.allowed_domains);
		params.blocked_domains = normalizeDomains(params.blocked_domains);
		if (correcting && correcting.scope !== searchScope(params))
			throw new Error(
				"Web search correction changed the original search scope. Ask the user before changing the scope.",
			);
		validateSearchCapabilities(selection, params, origin);
		if (turn?.id) {
			request = JSON.stringify([
				selection.provider,
				selection.model?.id,
				params.temperature,
				params.search_context_size,
				params.return_token_budget,
				searchScope(params),
			]);
			if (correcting?.request === request)
				throw new Error(
					"Web search already rejected these parameters. Explain the limitation before trying a different search.",
				);
		}
		validationComplete = true;
		execution = await authenticateSearchSelection(session, selection);
		const provider = getSearchProvider(execution.provider);
		if (!execution.hosted && !(await provider.isAvailable(session)))
			throw new SearchProviderError(
				provider.id,
				`${provider.label} is not configured. Configure this adapter or choose another explicitly.`,
			);
		dateGuidance = origin === "tool" && provider.id === "openai" ? params.recency : undefined;
		const systemPrompt = dateGuidance
			? `${webSearchSystemPrompt.trimEnd()}\n\n${prompt.render(webSearchDateGuidance, {
					period: dateGuidance,
					today: new Date().toISOString().slice(0, 10),
				})}`
			: webSearchSystemPrompt;
		const timeout = AbortSignal.timeout(WEB_SEARCH_TIMEOUT_MS);
		requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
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
			noLocationDefault: params.no_location_default || (provider.id === "openai" && explicitEmptyLocation),
			searchContextSize: params.search_context_size,
			returnTokenBudget: params.return_token_budget,
			searchContentTypes: params.search_content_types,
			imageSettings: params.image_settings,
			anthropicToolVersion: params.anthropic_tool_version,
			anthropicDynamicFiltering: params.anthropic_dynamic_filtering,
			anthropicResponseInclusion: params.anthropic_response_inclusion,
			context: execution.hosted,
			session,
			mode: execution.mode,
		});
		requestSignal.throwIfAborted();
		if (params.search_content_types?.includes("image") && !response.images?.length)
			throw new SearchProviderError(
				provider.id,
				"Search returned no structured image results.",
				undefined,
				response,
			);
		if (correcting && turn && searchRejections.get(turn.manager) === correcting)
			searchRejections.delete(turn.manager);
		response.durationMs = performance.now() - searchStart;
		response.mode = execution.mode;
		if (parameterNotices.length) response.parameterNotice = parameterNotices.join(" ");
		if (dateGuidance) response.dateGuidance = dateGuidance;
		if (params.limit !== undefined) response.sources = response.sources.slice(0, params.limit);
		if (params.image_settings?.max_results !== undefined && response.images)
			response.images = response.images.slice(0, params.image_settings.max_results);
		return {
			content: [{ type: "text", text: formatForLLM(response, params.limit) }],
			details: { response, sourceLimit: params.limit, status: "completed" },
		};
	} catch (error) {
		signal?.throwIfAborted();
		const timedOut = requestSignal?.reason instanceof Error && requestSignal.reason.name === "TimeoutError";
		if (!timedOut && error instanceof Error && ["AbortError", "ToolAbortError"].includes(error.name)) throw error;
		const rejectedByProvider = error instanceof SearchProviderError && (error.status === 400 || error.status === 422);
		if ((!validationComplete || rejectedByProvider) && turn?.id && searchRejections.get(turn.manager)?.id !== turn.id)
			searchRejections.set(turn.manager, {
				id: turn.id,
				scope: searchScope(params),
				request: rejectedByProvider ? request : undefined,
				attemptedCorrection: false,
			});
		const message = timedOut
			? "Web search timed out."
			: error instanceof SearchProviderError
				? parseWebSearchError(error).userMessage
				: error instanceof Error
					? error.message
					: "Web search failed.";
		const response =
			error instanceof SearchProviderError && error.partialResponse
				? error.partialResponse
				: { provider: selection?.provider ?? ("none" as const), sources: [] };
		if (selection) {
			response.mode = selection.mode;
			response.model ??= selection.model?.id;
			response.authMode ??= execution?.hosted?.authMode;
		}
		if (searchStart !== undefined) response.durationMs = performance.now() - searchStart;
		if (parameterNotices.length) response.parameterNotice = parameterNotices.join(" ");
		if (params.limit !== undefined) response.sources = response.sources.slice(0, params.limit);
		if (params.image_settings?.max_results !== undefined && response.images)
			response.images = response.images.slice(0, params.image_settings.max_results);
		const hasPartial = response.sources.length > 0 || Boolean(response.images?.length || response.citations?.length);
		if (dateGuidance && hasPartial) response.dateGuidance = dateGuidance;
		const status = hasPartial ? "partial" : searchStart === undefined ? "rejected" : "failed";
		const evidence = hasPartial
			? `\n\nPartial results:\n${formatForLLM(response, params.limit)}`
			: status === "rejected"
				? "\nThe search was rejected before dispatch. No provider search ran."
				: "";
		return {
			content: [
				{
					type: "text",
					text: `Error: ${message}${evidence}`,
				},
			],
			isError: true,
			details: {
				response,
				error: message,
				sourceLimit: params.limit,
				status,
			},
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
				authorizeModel: _ctx.authorizeModel,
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
