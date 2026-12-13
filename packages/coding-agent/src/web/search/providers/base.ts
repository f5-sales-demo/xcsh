import type { HostedSearchContext, SearchSessionContext } from "../context";
import type {
	AnthropicResponseInclusion,
	AnthropicToolVersion,
	OpenAISearchContentType,
	WebSearchUserLocation,
} from "../params";
import type { SearchMode, SearchProviderId, SearchResponse } from "../types";

/** Shared web search parameters passed to providers. */
export interface SearchParams {
	query: string;
	context?: HostedSearchContext;
	session?: SearchSessionContext;
	mode?: Exclude<SearchMode, "disabled">;
	limit?: number;
	recency?: "day" | "week" | "month" | "year";
	systemPrompt: string;
	signal?: AbortSignal;
	maxOutputTokens?: number;
	numSearchResults?: number;
	temperature?: number;
	allowedDomains?: string[];
	blockedDomains?: string[];
	maxUses?: number;
	userLocation?: WebSearchUserLocation;
	noLocationDefault?: boolean;
	searchContextSize?: "low" | "medium" | "high";
	returnTokenBudget?: "default" | "unlimited";
	searchContentTypes?: OpenAISearchContentType[];
	imageSettings?: { max_results?: number; caption?: boolean };
	anthropicToolVersion?: AnthropicToolVersion;
	anthropicDynamicFiltering?: boolean;
	anthropicResponseInclusion?: AnthropicResponseInclusion;
	googleSearch?: Record<string, unknown>;
	codeExecution?: Record<string, unknown>;
	urlContext?: Record<string, unknown>;
}

/** Base class for web search providers. */
export abstract class SearchProvider {
	abstract readonly id: SearchProviderId;
	abstract readonly label: string;

	abstract isAvailable(session?: SearchSessionContext): Promise<boolean> | boolean;
	abstract search(params: SearchParams): Promise<SearchResponse>;
}
