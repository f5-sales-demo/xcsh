/**
 * Web search CLI command handlers.
 *
 * Handles `xcsh q`/`xcsh web-search` subcommands for testing web search providers.
 */

import { AuthStorage, completeSimple } from "@f5-sales-demo/pi-ai";
import { APP_NAME, getAgentDbPath, prompt } from "@f5-sales-demo/pi-utils";
import chalk from "chalk";
import { ModelRegistry } from "../config/model-registry";
import { getDefaultModelRefreshProvider, parseModelString, resolveModelRoleValue } from "../config/model-resolver";
import { resolveConfigValue } from "../config/resolve-config-value";
import { Settings } from "../config/settings";
import { initTheme, theme } from "../modes/theme/theme";
import searchSynthesisPrompt from "../prompts/system/web-search-synthesis.md" with { type: "text" };
import { parseThinkingLevel, toReasoningEffort } from "../thinking";
import type { SearchSessionContext } from "../web/search/context";
import { runSearchQuery, type SearchQueryParams } from "../web/search/index";
import { SEARCH_PROVIDER_ORDER } from "../web/search/provider";
import { renderSearchResult } from "../web/search/render";
import type { SearchMode, SearchProviderId, SearchResponse } from "../web/search/types";

export interface SearchCommandArgs {
	query: string;
	provider?: SearchProviderId | "auto";
	mode?: SearchMode;
	searchModel?: string;
	recency?: "day" | "week" | "month" | "year";
	limit?: number;
	expanded: boolean;
	synthesize: boolean;
	synthesizeModel?: string;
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
		} else if (arg === "--search-model") {
			result.searchModel = args[++i];
		} else if (arg === "--recency") {
			result.recency = args[++i] as SearchCommandArgs["recency"];
		} else if (arg === "--limit" || arg === "-l") {
			result.limit = Number.parseInt(args[++i], 10);
		} else if (arg === "--compact") {
			result.expanded = false;
		} else if (arg === "--no-synthesize") {
			result.synthesize = false;
		} else if (arg === "--model") {
			result.synthesizeModel = args[++i];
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
	modelReference: string | undefined,
	session: SearchSessionContext,
): Promise<string | undefined> {
	const registry = session.modelRegistry;
	if (!registry) throw new Error("Search synthesis requires the session model registry.");
	let model = session.getModel?.();
	if (modelReference) {
		const parsed = parseModelString(modelReference);
		if (parsed) model = registry.find(parsed.provider, parsed.id);
		else {
			const matches = registry.getAvailable().filter(candidate => candidate.id === modelReference);
			model = matches.length === 1 ? matches[0] : undefined;
		}
		if (!model) throw new Error(`Synthesis model "${modelReference}" is not a unique registered model.`);
	}
	if (!model) throw new Error("Search synthesis requires an active model configuration.");
	const apiKey = await registry.getApiKey(model, session.getSessionId?.() ?? undefined);
	if (!apiKey) throw new Error(`No synthesis credentials for ${model.provider}/${model.id}.`);
	const systemPrompt = prompt.render(searchSynthesisPrompt, {
		query,
		answer: searchResponse.answer,
		sources: searchResponse.sources.map((source, index) => ({ ...source, index: index + 1 })),
		citations: searchResponse.citations,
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

async function createSearchContext(searchModel?: string): Promise<SearchSessionContext & { close(): void }> {
	const settings = await Settings.init({ cwd: process.cwd() });
	const authStorage = await AuthStorage.create(getAgentDbPath(), { configValueResolver: resolveConfigValue });
	try {
		await authStorage.reload();
		const modelRegistry = new ModelRegistry(authStorage, undefined, {
			getProviderOrder: () => settings.get("modelProviderOrder"),
			getOpenAIContextTier: () => settings.get("providers.openaiContextTier"),
			getLiteLLMContextTier: () => settings.get("providers.litellmContextTier"),
		});
		await modelRegistry.refresh("offline");
		const defaultRole = settings.getModelRole("default");
		const requestedModel = searchModel ?? settings.get("web_search.model") ?? defaultRole;
		const refreshProvider = getDefaultModelRefreshProvider(requestedModel, modelRegistry);
		if (refreshProvider) await modelRegistry.refreshProvider(refreshProvider, "online-if-uncached");
		const selected = resolveModelRoleValue(defaultRole, modelRegistry.getAvailable(), {
			settings,
			modelRegistry,
		});
		const model = selected.model;
		const thinkingLevel = selected.thinkingLevel ?? settings.get("defaultThinkingLevel");
		return {
			settings,
			modelRegistry,
			getModel: () => model,
			getThinkingLevel: () => thinkingLevel,
			close: () => authStorage.close(),
		};
	} catch (error) {
		authStorage.close();
		throw error;
	}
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

	await initTheme();

	const params: SearchQueryParams = {
		query: cmd.query,
		provider: cmd.provider,
		mode: cmd.mode,
		searchModel: cmd.searchModel,
		recency: cmd.recency,
		limit: cmd.limit,
	};

	const session = await createSearchContext(cmd.searchModel);
	try {
		const result = await runSearchQuery(params, undefined, session);
		const component = renderSearchResult(result, { expanded: cmd.expanded, isPartial: false }, theme, {
			query: cmd.query,
			allowLongAnswer: true,
			maxAnswerLines: cmd.expanded ? undefined : 6,
		});

		const width = Math.max(60, process.stdout.columns ?? 100);
		process.stdout.write(`${component.render(width).join("\n")}\n`);

		if (cmd.synthesize && result.details?.response && result.details.response.sources.length > 0) {
			try {
				process.stderr.write(chalk.dim("\nSynthesizing response...\n"));
				const synthesized = await synthesizeResponse(
					cmd.query,
					result.details.response,
					cmd.synthesizeModel,
					session,
				);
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
		session.close();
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
  --search-model <id> Registered provider/model for search
  --model <name>      Model for synthesis (default: active model configuration)
  -h, --help          Show this help

${chalk.bold("Examples:")}
  ${APP_NAME} q --provider=exa "what's the color of the sky"
  ${APP_NAME} q --provider=brave --recency=week "latest TypeScript 5.7 changes"
`);
}
