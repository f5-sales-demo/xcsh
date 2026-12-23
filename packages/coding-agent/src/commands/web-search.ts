/**
 * Test web search providers.
 */
import { Args, CliUsageError, Command, Flags } from "@f5-sales-demo/pi-utils/cli";
import { runSearchCommand, type SearchCommandArgs } from "../cli/web-search-cli";
import { isModelFamilyId, MODEL_FAMILY_IDS } from "../routing/model-families";
import { SEARCH_PROVIDER_ORDER } from "../web/search/provider";

const PROVIDERS: Array<string> = ["auto", ...SEARCH_PROVIDER_ORDER];

const RECENCY: NonNullable<SearchCommandArgs["recency"]>[] = ["day", "week", "month", "year"];

export default class Search extends Command {
	static description = "Test web search providers";

	static aliases = ["q", "web-search"];

	static args = {
		query: Args.string({ description: "Search query text", required: false, multiple: true }),
	};

	static flags = {
		provider: Flags.string({ description: "Search provider", options: PROVIDERS }),
		recency: Flags.string({ description: "Recency filter", options: RECENCY }),
		limit: Flags.integer({ char: "l", description: "Max results to return" }),
		compact: Flags.boolean({ description: "Render condensed output" }),
		"no-synthesize": Flags.boolean({ description: "Skip synthesis step (raw search only)" }),
		mode: Flags.string({ description: "Search access mode", options: ["disabled", "cached", "indexed", "live"] }),
		"model-family": Flags.string({
			description: "Model family for hosted search and synthesis",
			options: [...MODEL_FAMILY_IDS],
		}),
		"allow-domain": Flags.string({ description: "Allow search results from a domain", multiple: true }),
		"block-domain": Flags.string({ description: "Block search results from a domain", multiple: true }),
		"max-uses": Flags.string({ description: "Maximum hosted search tool actions" }),
		"max-output-tokens": Flags.integer({ description: "Maximum provider output tokens" }),
		temperature: Flags.string({ description: "Sampling temperature on compatible search models" }),
		"location-city": Flags.string({ description: "Approximate search city" }),
		"location-region": Flags.string({ description: "Approximate search region" }),
		"location-country": Flags.string({ description: "Approximate search country (ISO alpha-2)" }),
		"location-timezone": Flags.string({ description: "Approximate search timezone" }),
		"no-location-default": Flags.boolean({ description: "Suppress OpenAI's default approximate location" }),
		"search-context-size": Flags.string({
			description: "OpenAI search context size",
			options: ["low", "medium", "high"],
		}),
		"return-token-budget": Flags.string({
			description: "OpenAI reasoning search returned-token budget",
			options: ["default", "unlimited"],
		}),
		"search-content-type": Flags.string({
			description: "OpenAI search content type",
			options: ["text", "image"],
			multiple: true,
		}),
		"image-max-results": Flags.string({ description: "Maximum OpenAI image results" }),
		"image-caption": Flags.boolean({ description: "Request OpenAI image captions" }),
		"no-image-caption": Flags.boolean({ description: "Do not request OpenAI image captions" }),
		"anthropic-tool-version": Flags.string({
			description: "Anthropic web search tool version",
			options: ["20250305", "20260209", "20260318"],
		}),
		"anthropic-dynamic-filtering": Flags.boolean({
			description: "Enable Anthropic code-execution dynamic filtering",
		}),
		"anthropic-response-inclusion": Flags.string({
			description: "Anthropic 20260318 result inclusion",
			options: ["full", "excluded"],
		}),
	};

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Search);
		const query = Array.isArray(args.query) ? args.query.join(" ") : (args.query ?? "");
		if (flags["image-caption"] && flags["no-image-caption"])
			throw new CliUsageError("Choose either --image-caption or --no-image-caption.");

		const family = flags["model-family"];
		if (family !== undefined && !isModelFamilyId(family))
			throw new CliUsageError("Choose a registered model family.");

		const cmd: SearchCommandArgs = {
			query,
			provider: flags.provider as SearchCommandArgs["provider"],
			mode: flags.mode as SearchCommandArgs["mode"],
			modelFamily: family,
			recency: flags.recency as SearchCommandArgs["recency"],
			limit: flags.limit,
			maxUses: flags["max-uses"] === undefined ? undefined : Number(flags["max-uses"]),
			maxOutputTokens: flags["max-output-tokens"],
			temperature:
				flags.temperature === undefined ? undefined : flags.temperature.trim() ? Number(flags.temperature) : NaN,
			allowedDomains: flags["allow-domain"],
			blockedDomains: flags["block-domain"],
			locationCity: flags["location-city"],
			locationRegion: flags["location-region"],
			locationCountry: flags["location-country"],
			locationTimezone: flags["location-timezone"],
			noLocationDefault: flags["no-location-default"],
			searchContextSize: flags["search-context-size"] as SearchCommandArgs["searchContextSize"],
			returnTokenBudget: flags["return-token-budget"] as SearchCommandArgs["returnTokenBudget"],
			searchContentTypes: flags["search-content-type"] as SearchCommandArgs["searchContentTypes"],
			imageMaxResults: flags["image-max-results"] === undefined ? undefined : Number(flags["image-max-results"]),
			imageCaption: flags["no-image-caption"] ? false : flags["image-caption"] ? true : undefined,
			anthropicToolVersion: flags["anthropic-tool-version"] as SearchCommandArgs["anthropicToolVersion"],
			anthropicDynamicFiltering: flags["anthropic-dynamic-filtering"],
			anthropicResponseInclusion: flags[
				"anthropic-response-inclusion"
			] as SearchCommandArgs["anthropicResponseInclusion"],
			expanded: !flags.compact,
			synthesize: !flags["no-synthesize"],
		};

		await runSearchCommand(cmd);
	}
}
