import type { SearchSelection } from "./context";
import type { WebSearchInputParams } from "./params";
import { SearchProviderError } from "./types";

const openAIControls = [
	"search_context_size",
	"return_token_budget",
	"search_content_types",
	"image_settings",
	"no_location_default",
] as const;
const anthropicControls = [
	"anthropic_tool_version",
	"anthropic_dynamic_filtering",
	"anthropic_response_inclusion",
] as const;
const nativeScope = ["allowed_domains", "blocked_domains", "user_location", "max_uses"] as const;

export function unsupportedSearchControls(
	selection: SearchSelection,
	origin: "tool" | "query",
): ReadonlyArray<keyof WebSearchInputParams> {
	const { provider, model } = selection;
	if (provider === "openai")
		return [
			...anthropicControls,
			"num_search_results",
			model?.reasoning ? "temperature" : "return_token_budget",
			...(origin === "query" ? (["recency"] as const) : []),
		];
	if (provider === "anthropic") return [...openAIControls, "recency", "num_search_results"];
	if (provider === "codex")
		return [
			...openAIControls,
			...anthropicControls,
			"recency",
			"num_search_results",
			"blocked_domains",
			"max_uses",
			"max_tokens",
			"temperature",
		];
	if (provider === "abliteration") return [...openAIControls, ...anthropicControls, "recency", "num_search_results"];
	return [...openAIControls, ...anthropicControls, ...nativeScope];
}

/** The qualified gateway raises Sol requests below this output budget. */
export function effectiveMinimumOutputTokens(selection: SearchSelection): number | undefined {
	const { provider, model } = selection;
	return provider === "openai" && model?.provider === "litellm" && model.id === "gpt-6.2-sol" ? 16 : undefined;
}

export function validateSearchCapabilities(
	selection: SearchSelection,
	params: WebSearchInputParams,
	origin: "tool" | "query",
): void {
	const { provider } = selection;
	const label = provider === "openai" ? "OpenAI" : provider === "anthropic" ? "Anthropic" : provider;
	const fail = (message: string): never => {
		throw new SearchProviderError(provider, message);
	};
	for (const field of unsupportedSearchControls(selection, origin)) {
		const value = params[field];
		if (value === undefined || value === false || (Array.isArray(value) && value.length === 0)) continue;
		if (field === "recency")
			fail(`${label} does not support the recency parameter. Include the dates in the literal query.`);
		if (field === "num_search_results")
			fail(`${label} does not support num_search_results. Use limit to control displayed sources.`);
		if (field === "temperature" && provider === "openai")
			fail("The selected reasoning model does not support web search temperature.");
		if (field === "return_token_budget" && provider === "openai")
			fail("return_token_budget requires an OpenAI reasoning search model.");
		fail(`${label} does not support ${field} for web search.`);
	}
	if (
		(provider === "openai" || provider === "anthropic") &&
		params.allowed_domains?.length &&
		params.blocked_domains?.length
	)
		fail(`${label} supports either allowed_domains or blocked_domains in one request.`);
	if (provider === "openai") {
		const minimum = effectiveMinimumOutputTokens(selection);
		if (minimum !== undefined && params.max_tokens !== undefined && params.max_tokens < minimum)
			fail(
				`The selected OpenAI Responses search requires at least ${minimum} output tokens. Its gateway raises smaller budgets.`,
			);
		if (params.no_location_default && params.user_location)
			fail("no_location_default cannot be combined with a populated user_location.");
		for (const field of ["allowed_domains", "blocked_domains"] as const) {
			// The Responses API documents this ceiling. The LiteLLM Sol route
			// also accepts 100 entries and rejects 101 before searching.
			if ((params[field]?.length ?? 0) > 100)
				fail(`${field} accepts at most 100 distinct domains on OpenAI Responses.`);
		}
	}
	if (provider === "anthropic") {
		const version = params.anthropic_tool_version ?? "20250305";
		if (version === "20250305" && params.user_location) {
			for (const field of ["city", "region", "timezone"] as const) {
				const value = params.user_location[field];
				if (value && Array.from(value).length > 255)
					fail(`user_location.${field} accepts at most 255 characters on Anthropic web_search_20250305.`);
			}
			const timezone = params.user_location.timezone;
			if (timezone) {
				try {
					new Intl.DateTimeFormat("en", { timeZone: timezone });
				} catch {
					fail("user_location.timezone must be a valid IANA timezone on Anthropic web_search_20250305.");
				}
			}
		}
		if (params.anthropic_dynamic_filtering && version === "20250305")
			fail("Anthropic dynamic filtering requires web_search_20260209 or later.");
		if (params.anthropic_response_inclusion !== undefined && version !== "20260318")
			fail("Anthropic response_inclusion requires web_search_20260318.");
	}
}
