/**
 * Web search CLI command handlers.
 *
 * Handles `xcsh q`/`xcsh web-search` subcommands for testing web search providers.
 */

import { completeSimple } from "@f5-sales-demo/pi-ai";
import { APP_NAME, prompt } from "@f5-sales-demo/pi-utils";
import chalk from "chalk";
import { initTheme, theme } from "../modes/theme/theme";
import searchSynthesisPrompt from "../prompts/system/web-search-synthesis.md" with { type: "text" };
import { isModelFamilyId, type ModelFamilyId } from "../routing/model-families";
import { createAgentSession } from "../sdk";
import { SessionManager } from "../session/session-manager";
import { parseThinkingLevel, toReasoningEffort } from "../thinking";
import type { SearchSessionContext } from "../web/search/context";
import { runSearchQuery, type SearchQueryParams } from "../web/search/index";
import type { AnthropicResponseInclusion, AnthropicToolVersion, OpenAISearchContentType } from "../web/search/params";
import { SEARCH_PROVIDER_ORDER } from "../web/search/provider";
import { renderSearchResult } from "../web/search/render";
import type { SearchMode, SearchProviderId, SearchResponse } from "../web/search/types";

export interface SearchCommandArgs {
	query: string;
	provider?: SearchProviderId | "auto";
	mode?: SearchMode;
	modelFamily?: ModelFamilyId;
	recency?: "day" | "week" | "month" | "year";
	limit?: number;
	maxUses?: number;
	maxOutputTokens?: number;
	temperature?: number;
	allowedDomains?: string[];
	blockedDomains?: string[];
	locationCity?: string;
	locationRegion?: string;
	locationCountry?: string;
	locationTimezone?: string;
	noLocationDefault?: boolean;
	searchContextSize?: "low" | "medium" | "high";
	returnTokenBudget?: "default" | "unlimited";
	searchContentTypes?: OpenAISearchContentType[];
	imageMaxResults?: number;
	imageCaption?: boolean;
	anthropicToolVersion?: AnthropicToolVersion;
	anthropicDynamicFiltering?: boolean;
	anthropicResponseInclusion?: AnthropicResponseInclusion;
	expanded: boolean;
	synthesize: boolean;
}

const PROVIDERS: Array<SearchProviderId | "auto"> = ["auto", ...SEARCH_PROVIDER_ORDER];

const RECENCY_OPTIONS: SearchCommandArgs["recency"][] = ["day", "week", "month", "year"];

/**
 * Parse web search subcommand arguments.
 * Returns undefined if not a web search command.
 */
export function parseSearchArgs(args: string[]): SearchCommandArgs | undefined {
	if (args.length === 0 || (args[0] !== "q" && args[0] !== "web-search")) {
		return undefined;
	}

	const result: SearchCommandArgs = {
		query: "",
		expanded: true,
		synthesize: true,
	};

	const positional: string[] = [];

	for (let i = 1; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--provider") {
			result.provider = args[++i] as SearchCommandArgs["provider"];
		} else if (arg === "--mode") {
			result.mode = args[++i] as SearchMode;
		} else if (arg === "--model-family") {
			const family = args[++i];
			if (!isModelFamilyId(family)) throw new Error("Choose a registered model family.");
			result.modelFamily = family;
		} else if (arg === "--recency") {
			result.recency = args[++i] as SearchCommandArgs["recency"];
		} else if (arg === "--limit" || arg === "-l") {
			result.limit = Number(args[++i]);
		} else if (arg === "--max-uses") {
			result.maxUses = Number(args[++i]);
		} else if (arg === "--max-output-tokens") {
			result.maxOutputTokens = Number(args[++i]);
		} else if (arg === "--temperature") {
			result.temperature = Number(args[++i]);
		} else if (arg === "--allow-domain") {
			result.allowedDomains ??= [];
			result.allowedDomains.push(args[++i]);
		} else if (arg === "--block-domain") {
			result.blockedDomains ??= [];
			result.blockedDomains.push(args[++i]);
		} else if (arg === "--location-city") {
			result.locationCity = args[++i];
		} else if (arg === "--location-region") {
			result.locationRegion = args[++i];
		} else if (arg === "--location-country") {
			result.locationCountry = args[++i];
		} else if (arg === "--location-timezone") {
			result.locationTimezone = args[++i];
		} else if (arg === "--no-location-default") {
			result.noLocationDefault = true;
		} else if (arg === "--search-context-size") {
			result.searchContextSize = args[++i] as SearchCommandArgs["searchContextSize"];
		} else if (arg === "--return-token-budget") {
			result.returnTokenBudget = args[++i] as SearchCommandArgs["returnTokenBudget"];
		} else if (arg === "--search-content-type") {
			result.searchContentTypes ??= [];
			result.searchContentTypes.push(args[++i] as OpenAISearchContentType);
		} else if (arg === "--image-max-results") {
			result.imageMaxResults = Number(args[++i]);
		} else if (arg === "--image-caption") {
			result.imageCaption = true;
		} else if (arg === "--no-image-caption") {
			result.imageCaption = false;
		} else if (arg === "--anthropic-tool-version") {
			result.anthropicToolVersion = args[++i] as AnthropicToolVersion;
		} else if (arg === "--anthropic-dynamic-filtering") {
			result.anthropicDynamicFiltering = true;
		} else if (arg === "--anthropic-response-inclusion") {
			result.anthropicResponseInclusion = args[++i] as AnthropicResponseInclusion;
		} else if (arg === "--compact") {
			result.expanded = false;
		} else if (arg === "--no-synthesize") {
			result.synthesize = false;
		} else if (arg === "--model" || arg === "--search-model") {
			throw new Error("Use --model-family to choose a registered model family.");
		} else if (!arg.startsWith("-")) {
			positional.push(arg);
		}
	}

	if (positional.length > 0) {
		result.query = positional.join(" ");
	}

	return result;
}

export async function synthesizeResponse(
	query: string,
	searchResponse: SearchResponse,
	session: SearchSessionContext,
): Promise<string | undefined> {
	const model = session.getModel?.();
	if (!model || !session.authorizeModel) throw new Error("Search synthesis requires an active model family.");
	const { apiKey } = await session.authorizeModel(model);
	const systemPrompt = prompt.render(searchSynthesisPrompt, {
		query,
		answer: searchResponse.answer,
		sources: searchResponse.sources.map((source, index) => ({ ...source, index: index + 1 })),
		citations: searchResponse.citations,
		images: searchResponse.images,
	});
	const result = await completeSimple(
		model,
		{ systemPrompt, messages: [{ role: "user", content: query, timestamp: Date.now() }] },
		{
			apiKey,
			maxTokens: 4096,
			reasoning: toReasoningEffort(parseThinkingLevel(session.getThinkingLevel?.())),
		},
	);
	if (result.stopReason !== "stop") throw new Error(result.errorMessage ?? "Synthesis did not complete.");
	return (
		result.content
			.filter(part => part.type === "text")
			.map(part => part.text)
			.join("\n\n") || undefined
	);
}

async function createSearchContext(
	modelFamily?: ModelFamilyId,
): Promise<SearchSessionContext & { close(): Promise<void> }> {
	const { session } = await createAgentSession({
		modelFamily,
		sessionManager: SessionManager.inMemory(process.cwd()),
		disableExtensionDiscovery: true,
		enableLsp: false,
	});
	return {
		settings: session.settings,
		modelRegistry: session.modelRegistry,
		getModel: () => session.model,
		getThinkingLevel: () => session.thinkingLevel,
		getSessionId: () => session.sessionId,
		authorizeModel: model => session.authorizeFamilyRequest(model),
		close: () => session.dispose(),
	};
}

export async function runSearchCommand(cmd: SearchCommandArgs): Promise<void> {
	if (!cmd.query) {
		process.stderr.write(`${chalk.red("Error: Query is required")}\n`);
		process.exit(1);
	}

	if (cmd.provider && !PROVIDERS.includes(cmd.provider)) {
		process.stderr.write(`${chalk.red(`Error: Unknown provider "${cmd.provider}"`)}\n`);
		process.stderr.write(`${chalk.dim(`Valid providers: ${PROVIDERS.join(", ")}`)}\n`);
		process.exit(1);
	}

	if (cmd.recency && !RECENCY_OPTIONS.includes(cmd.recency)) {
		process.stderr.write(`${chalk.red(`Error: Invalid recency "${cmd.recency}"`)}\n`);
		process.stderr.write(`${chalk.dim(`Valid recency values: ${RECENCY_OPTIONS.join(", ")}`)}\n`);
		process.exit(1);
	}

	if (cmd.limit !== undefined && Number.isNaN(cmd.limit)) {
		process.stderr.write(`${chalk.red("Error: --limit must be a number")}\n`);
		process.exit(1);
	}

	for (const [flag, value] of [
		["--location-city", cmd.locationCity],
		["--location-region", cmd.locationRegion],
		["--location-country", cmd.locationCountry],
		["--location-timezone", cmd.locationTimezone],
	] as const) {
		if (value !== undefined && !value.trim()) {
			process.stderr.write(`Error: ${flag} must be a non-empty string.\n`);
			process.exitCode = 1;
			return;
		}
	}

	await initTheme();

	const params: SearchQueryParams = {
		query: cmd.query,
		provider: cmd.provider,
		mode: cmd.mode,
		recency: cmd.recency,
		limit: cmd.limit,
		max_uses: cmd.maxUses,
		max_tokens: cmd.maxOutputTokens,
		temperature: cmd.temperature,
		allowed_domains: cmd.allowedDomains,
		blocked_domains: cmd.blockedDomains,
		user_location: [cmd.locationCity, cmd.locationRegion, cmd.locationCountry, cmd.locationTimezone].some(
			value => value !== undefined,
		)
			? {
					type: "approximate",
					city: cmd.locationCity,
					region: cmd.locationRegion,
					country: cmd.locationCountry,
					timezone: cmd.locationTimezone,
				}
			: undefined,
		no_location_default: cmd.noLocationDefault,
		search_context_size: cmd.searchContextSize,
		return_token_budget: cmd.returnTokenBudget,
		search_content_types: cmd.searchContentTypes,
		image_settings:
			cmd.imageMaxResults !== undefined || cmd.imageCaption !== undefined
				? { max_results: cmd.imageMaxResults, caption: cmd.imageCaption }
				: undefined,
		anthropic_tool_version: cmd.anthropicToolVersion,
		anthropic_dynamic_filtering: cmd.anthropicDynamicFiltering,
		anthropic_response_inclusion: cmd.anthropicResponseInclusion,
	};

	const session = await createSearchContext(cmd.modelFamily);
	try {
		const result = await runSearchQuery(params, undefined, session);
		const component = renderSearchResult(result, { expanded: cmd.expanded, isPartial: false }, theme, {
			query: cmd.query,
			allowLongAnswer: true,
			maxAnswerLines: cmd.expanded ? undefined : 6,
		});

		const width = Math.max(60, process.stdout.columns ?? 100);
		process.stdout.write(`${component.render(width).join("\n")}\n`);

		if (
			cmd.synthesize &&
			!result.isError &&
			result.details?.response &&
			(result.details.response.sources.length > 0 || result.details.response.images?.length)
		) {
			try {
				process.stderr.write(chalk.dim("\nSynthesizing response...\n"));
				const synthesized = await synthesizeResponse(cmd.query, result.details.response, session);
				if (synthesized) {
					process.stdout.write(`\n${chalk.bold("Synthesized Answer:")}\n\n${synthesized}\n`);
				}
			} catch {
				process.stderr.write(chalk.dim("Synthesis unavailable — showing raw search results only.\n"));
			}
		}

		if (result.details?.error) {
			process.exitCode = 1;
		}
	} finally {
		await session.close();
	}
}

export function printSearchHelp(): void {
	process.stdout.write(`${chalk.bold(`${APP_NAME} q`)} - Test web search providers

${chalk.bold("Usage:")}
  ${APP_NAME} q [options] <query>
  ${APP_NAME} web-search [options] <query>

${chalk.bold("Arguments:")}
  query      Search query text

${chalk.bold("Options:")}
  --provider <name>   Provider: ${PROVIDERS.join(", ")}
  --recency <value>   Recency filter (Brave/Perplexity): ${RECENCY_OPTIONS.join(", ")}
  -l, --limit <n>     Max results to return
  --compact           Render condensed output
  --no-synthesize     Skip synthesis step (raw search only)
  --mode <value>      Search access: disabled, cached, indexed, live
  --model-family <id> Choose a registered family for hosted search and synthesis
  --allow-domain <d>  Allow a result domain (repeatable)
  --block-domain <d>  Block a result domain (repeatable)
  --max-uses <n>      Hosted search tool-action cap
  --max-output-tokens <n>  Provider output-token cap
  --temperature <n>   Sampling temperature on compatible models
  --location-city/--location-region/--location-country/--location-timezone <value>
  --no-location-default  Suppress OpenAI's default approximate location
  --search-context-size <low|medium|high>
  --return-token-budget <default|unlimited>  Reasoning search only
  --search-content-type <text|image>  Repeatable
  --image-max-results <n>  --image-caption  --no-image-caption
  --anthropic-tool-version <20250305|20260209|20260318>
  --anthropic-dynamic-filtering  --anthropic-response-inclusion <full|excluded>
  -h, --help          Show this help

${chalk.bold("Examples:")}
  ${APP_NAME} q --provider=exa "what's the color of the sky"
  ${APP_NAME} q --provider=brave --recency=week "latest TypeScript 5.7 changes"
`);
}
