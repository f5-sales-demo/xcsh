import { resolveSearchExecution, type SearchSessionContext } from "./context";
import { AbliterationSearchProvider } from "./providers/abliteration";
import { AnthropicProvider } from "./providers/anthropic";
import type { SearchProvider } from "./providers/base";
import { BraveProvider } from "./providers/brave";
import { CodexProvider } from "./providers/codex";
import { ExaProvider } from "./providers/exa";
import { FirecrawlProvider } from "./providers/firecrawl";
import { GeminiProvider } from "./providers/gemini";
import { JinaProvider } from "./providers/jina";
import { KagiProvider } from "./providers/kagi";
import { KimiProvider } from "./providers/kimi";
import { OpenAIProvider } from "./providers/openai";
import { ParallelProvider } from "./providers/parallel";
import { PerplexityProvider } from "./providers/perplexity";
import { SyntheticProvider } from "./providers/synthetic";
import { TavilyProvider } from "./providers/tavily";
import type { SearchProviderId } from "./types";
import { SearchProviderError } from "./types";

export type { SearchParams } from "./providers/base";
export { SearchProvider } from "./providers/base";

const SEARCH_PROVIDERS: Record<SearchProviderId, SearchProvider> = {
	openai: new OpenAIProvider(),
	abliteration: new AbliterationSearchProvider(),
	exa: new ExaProvider(),
	brave: new BraveProvider(),
	jina: new JinaProvider(),
	perplexity: new PerplexityProvider(),
	kimi: new KimiProvider(),
	anthropic: new AnthropicProvider(),
	gemini: new GeminiProvider(),
	codex: new CodexProvider(),
	tavily: new TavilyProvider(),
	parallel: new ParallelProvider(),
	kagi: new KagiProvider(),
	firecrawl: new FirecrawlProvider(),
	synthetic: new SyntheticProvider(),
} as const;

/** Adapter IDs for discovery and CLI help; automatic selection does not use this order. */
export const SEARCH_PROVIDER_ORDER: SearchProviderId[] = [
	"abliteration",
	"openai",
	"firecrawl",
	"tavily",
	"perplexity",
	"brave",
	"jina",
	"kimi",
	"anthropic",
	"gemini",
	"codex",
	"exa",
	"parallel",
	"kagi",
	"synthetic",
];

export function getSearchProvider(provider: SearchProviderId): SearchProvider {
	return SEARCH_PROVIDERS[provider];
}

/** Compatibility API: returns a single session-selected adapter, without fallback. */
export async function resolveProviderChain(
	preference: SearchProviderId | "auto" = "auto",
	session?: SearchSessionContext,
): Promise<SearchProvider[]> {
	const execution = await resolveSearchExecution(session, preference);
	const provider = getSearchProvider(execution.provider);
	if (!execution.hosted && !(await provider.isAvailable(session)))
		throw new SearchProviderError(provider.id, `${provider.label} is not configured.`);
	return [provider];
}
