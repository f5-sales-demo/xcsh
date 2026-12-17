import OpenAI from "openai";
import type { ResponseCreateParamsNonStreaming, WebSearchTool } from "openai/resources/responses/responses";
import { parseResponsesSearch } from "../responses";
import { SearchProviderError, type SearchResponse } from "../types";
import { type SearchParams, SearchProvider } from "./base";

export async function searchOpenAIResponses(params: SearchParams): Promise<SearchResponse> {
	const context = params.context;
	if (!context) throw new SearchProviderError("openai", "OpenAI search requires the session model registry.");
	const model = context.model;
	if (params.allowedDomains?.length && params.blockedDomains?.length)
		throw new SearchProviderError(
			"openai",
			"OpenAI supports either allowed_domains or blocked_domains in one request.",
		);
	const tool: WebSearchTool = { type: "web_search", external_web_access: params.mode !== "cached" };
	if (params.allowedDomains?.length || params.blockedDomains?.length) {
		tool.filters = { allowed_domains: params.allowedDomains };
		if (params.blockedDomains?.length) Object.assign(tool.filters, { blocked_domains: params.blockedDomains });
	}
	if (params.userLocation || params.noLocationDefault)
		tool.user_location = params.userLocation ?? { type: "approximate" };
	if (params.searchContextSize) tool.search_context_size = params.searchContextSize;
	if (params.returnTokenBudget) Object.assign(tool, { return_token_budget: params.returnTokenBudget });
	if (params.searchContentTypes) Object.assign(tool, { search_content_types: params.searchContentTypes });
	if (params.imageSettings) Object.assign(tool, { image_settings: params.imageSettings });
	const body: ResponseCreateParamsNonStreaming = {
		model: model.id,
		instructions: params.systemPrompt,
		input: params.query,
		tools: [tool],
		tool_choice: "required",
		include: (params.searchContentTypes?.includes("image")
			? ["web_search_call.action.sources", "web_search_call.results"]
			: ["web_search_call.action.sources"]) as ResponseCreateParamsNonStreaming["include"],
		store: false,
		reasoning: context.reasoning,
		max_output_tokens: params.maxOutputTokens,
		max_tool_calls: params.maxUses,
		temperature: params.temperature,
	};
	const client = new OpenAI({
		apiKey: context.apiKey,
		baseURL: model.baseUrl.replace(/\/responses\/?$/, ""),
		defaultHeaders: model.headers,
		timeout: 120000,
		maxRetries: 0,
	});
	let httpResponse: Response | undefined;
	try {
		const { data, response } = await client.responses.create(body, { signal: params.signal }).withResponse();
		httpResponse = response;
		const result = parseResponsesSearch(data, "openai", model.id, params.maxUses, params.maxOutputTokens);
		result.httpRequestId = response.headers.get("x-request-id") ?? undefined;
		result.authMode = context.authMode;
		return result;
	} catch (error) {
		if (error instanceof SearchProviderError && error.partialResponse) {
			error.partialResponse.httpRequestId = httpResponse?.headers.get("x-request-id") ?? undefined;
			error.partialResponse.authMode = context.authMode;
		}
		if (error instanceof OpenAI.APIError)
			throw new SearchProviderError(
				"openai",
				`OpenAI Responses search rejected the request (${error.status ?? "transport"}; ${error.code ?? error.type ?? "API error"}). Verify the selected model, endpoint and hosted search capability.`,
				error.status,
				{
					provider: "openai",
					sources: [],
					model: model.id,
					authMode: context.authMode,
					httpRequestId: error.requestID ?? undefined,
				},
			);
		throw error;
	}
}
export class OpenAIProvider extends SearchProvider {
	readonly id = "openai";
	readonly label = "OpenAI";
	isAvailable(): boolean {
		return true;
	}
	search(params: SearchParams): Promise<SearchResponse> {
		return searchOpenAIResponses(params);
	}
}
