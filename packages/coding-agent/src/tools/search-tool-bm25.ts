import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@f5-sales-demo/pi-agent-core";
import { type Component, Text, TruncatedText, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { prompt } from "@f5-sales-demo/pi-utils";
import { type Static, Type } from "@sinclair/typebox";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import type { Theme } from "../modes/theme/theme";
import searchToolBm25ProgressiveDescription from "../prompts/tools/search-tool-bm25-progressive.md" with {
	type: "text",
};
import { renderStatusLine, renderTreeList, truncateToWidth } from "../tui";
import type { ToolSession } from ".";
import {
	buildDiscoverableToolSearchIndex,
	type DiscoverableTool,
	type DiscoverableToolMatchKind,
	type DiscoverableToolSearchIndex,
	selectDiscoverableTools,
} from "./discoverable-tool-metadata";
import { formatCount, replaceTabs } from "./render-utils";
import { ToolError } from "./tool-errors";

const DEFAULT_LIMIT = 8;
const TOOL_DISCOVERY_TITLE = "Tool Discovery";
const MATCH_LABEL_LEN = 72;
const MATCH_DESCRIPTION_LEN = 96;

const searchToolBm25Schema = Type.Object({
	query: Type.String({ description: "Search query for deferred tool metadata" }),
	limit: Type.Optional(
		Type.Integer({ description: "Max matching tools to activate and return (default 8)", minimum: 1 }),
	),
});

type SearchToolBm25Params = Static<typeof searchToolBm25Schema>;

type SearchToolBm25Outcome = "activated" | "activation_incomplete" | "already_active" | "no_match";

interface SearchToolBm25Match {
	name: string;
	match_kind: DiscoverableToolMatchKind;
	activated: boolean;
	label: string;
	description: string;
	schema_keys: string[];
	score: number;
}

export interface SearchToolBm25Details {
	query: string;
	limit: number;
	total_tools: number;
	activated_tools: string[];
	outcome: SearchToolBm25Outcome;
	already_active_tools: string[];
	active_selected_tools: string[];
	tools: SearchToolBm25Match[];
}

function formatMatch(
	tool: DiscoverableTool,
	score: number,
	match_kind: DiscoverableToolMatchKind,
	activated: boolean,
): SearchToolBm25Match {
	return {
		name: tool.name,
		match_kind,
		activated,
		label: tool.label,
		description: tool.description,
		schema_keys: tool.schemaKeys,
		score: Number(score.toFixed(6)),
	};
}

function buildSearchToolBm25Content(details: SearchToolBm25Details): string {
	return JSON.stringify({
		query: details.query,
		activated_tools: details.activated_tools,
		match_count: details.tools.length,
		total_tools: details.total_tools,
		outcome: details.outcome,
		matches: details.tools.map(({ name, match_kind, activated }) => ({ name, match_kind, activated })),
		already_active_tools: details.already_active_tools,
		...(details.outcome === "no_match"
			? { message: "No matching tools. You can retry with a more specific capability or tool name." }
			: {}),
	});
}

function getDiscoverableToolsForDescription(session: ToolSession): DiscoverableTool[] {
	try {
		return session.getDiscoverableTools?.() ?? [];
	} catch {
		return [];
	}
}

function getDiscoverableToolSearchIndexForExecution(session: ToolSession): DiscoverableToolSearchIndex {
	try {
		const cached = session.getDiscoverableToolSearchIndex?.();
		if (cached) return cached;
	} catch {}
	return buildDiscoverableToolSearchIndex(session.getDiscoverableTools?.() ?? []);
}

type ToolDiscoveryExecutionSession = ToolSession & {
	getActiveTools?: () => string[];
	activateDiscoveredTools?: (toolNames: string[]) => Promise<string[]>;
};

function supportsToolDiscoveryExecution(session: ToolSession): session is ToolDiscoveryExecutionSession {
	return typeof session.getActiveTools === "function" && typeof session.activateDiscoveredTools === "function";
}

export function renderSearchToolBm25Description(discoverableTools: DiscoverableTool[] = []): string {
	return prompt.render(searchToolBm25ProgressiveDescription, { discoverableToolCount: discoverableTools.length });
}

function renderMatchLines(match: SearchToolBm25Match, theme: Theme): string[] {
	const safeLabel = replaceTabs(match.label);
	const safeDescription = replaceTabs(match.description.trim());
	const metaParts: string[] = [];
	metaParts.push(theme.fg("dim", `score ${match.score.toFixed(3)}`));
	if (match.activated === false) metaParts.push(theme.fg("warning", "Activation failed"));
	const metaSep = theme.fg("dim", theme.sep.dot);
	const metaSuffix = metaParts.length > 0 ? ` ${metaParts.join(metaSep)}` : "";
	const lines = [`${theme.fg("contentAccent", truncateToWidth(safeLabel, MATCH_LABEL_LEN))}${metaSuffix}`];
	if (safeDescription) {
		lines.push(theme.fg("muted", truncateToWidth(safeDescription, MATCH_DESCRIPTION_LEN)));
	}
	return lines;
}

function renderSearchArgs(args: SearchToolBm25Params | undefined, theme: Theme): string {
	if (!args) return "";
	const query = typeof args.query === "string" ? replaceTabs(args.query.trim()) : "";
	const limit = args.limit ? ` ${theme.fg("dim", `limit:${args.limit}`)}` : "";
	return `${theme.fg("muted", query || "(empty query)")}${limit}`;
}

export class SearchToolBm25Tool implements AgentTool<typeof searchToolBm25Schema, SearchToolBm25Details> {
	readonly name = "search_tool_bm25";
	readonly label = "SearchToolBm25";
	get description(): string {
		return renderSearchToolBm25Description(getDiscoverableToolsForDescription(this.session));
	}
	readonly parameters = searchToolBm25Schema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): SearchToolBm25Tool | null {
		if (session.settings.get("context.loadingMode") !== "progressive") return null;
		return supportsToolDiscoveryExecution(session) ? new SearchToolBm25Tool(session) : null;
	}

	async execute(
		_toolCallId: string,
		params: SearchToolBm25Params,
		_signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<SearchToolBm25Details>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<SearchToolBm25Details>> {
		if (!supportsToolDiscoveryExecution(this.session)) {
			throw new ToolError("Tool discovery is unavailable in this session.");
		}
		const query = params.query.trim();
		if (query.length === 0) {
			throw new ToolError("Query is required and must not be empty.");
		}
		const limit = params.limit ?? DEFAULT_LIMIT;
		if (!Number.isInteger(limit) || limit <= 0) {
			throw new ToolError("Limit must be a positive integer.");
		}

		const searchIndex = getDiscoverableToolSearchIndexForExecution(this.session);
		let selection: ReturnType<typeof selectDiscoverableTools>;
		try {
			selection = selectDiscoverableTools(searchIndex, query, limit, this.session.getActiveTools?.(), name =>
				Boolean(this.session.getToolDefinition?.(name)),
			);
		} catch (error) {
			if (error instanceof Error) {
				throw new ToolError(error.message);
			}
			throw error;
		}
		const { deferred, alreadyActive } = selection;
		const selectedNames = deferred.map(result => result.tool.name);
		let activeNames: string[] = [];
		if (selectedNames.length > 0) {
			try {
				activeNames = await this.session.activateDiscoveredTools!(selectedNames);
			} catch {
				// Activation can be interrupted by a session or tool-set change.
				activeNames = this.session.getActiveTools?.() ?? [];
			}
		}
		const activatedSet = new Set(activeNames);
		const activated = selectedNames.filter(name => activatedSet.has(name));
		let outcome: SearchToolBm25Outcome;
		if (selectedNames.length > 0) {
			outcome = activated.length === selectedNames.length ? "activated" : "activation_incomplete";
		} else {
			outcome = alreadyActive.length > 0 ? "already_active" : "no_match";
		}

		const details: SearchToolBm25Details = {
			query,
			limit,
			total_tools: searchIndex.documents.length,
			activated_tools: activated,
			outcome,
			already_active_tools: alreadyActive,
			active_selected_tools: this.session.getActiveTools?.() ?? [],
			tools: deferred.map(({ tool, score, matchKind }) =>
				formatMatch(tool, score, matchKind, activatedSet.has(tool.name)),
			),
		};

		return {
			content: [{ type: "text", text: buildSearchToolBm25Content(details) }],
			tools: activated.flatMap(name => {
				const tool = this.session.getToolDefinition?.(name);
				return tool
					? [
							{
								name: tool.name,
								description: tool.description,
								parameters: tool.parameters,
								strict: tool.strict,
								constrainedSampling: tool.constrainedSampling,
							},
						]
					: [];
			}),
			details,
			...(outcome === "no_match" || outcome === "activation_incomplete" ? { isWarning: true } : {}),
		};
	}
}

export const searchToolBm25Renderer = {
	renderCall(args: SearchToolBm25Params | undefined, options: RenderResultOptions, uiTheme: Theme): Component {
		const header = renderStatusLine(
			{ icon: "pending", title: TOOL_DISCOVERY_TITLE, description: "Searching for tools…" },
			uiTheme,
		);
		return options.expanded
			? new Text(`${header}\n${renderSearchArgs(args, uiTheme)}`, 0, 0)
			: new TruncatedText(header);
	},

	renderResult(
		result: { content: Array<{ type: string; text?: string }>; details?: SearchToolBm25Details; isError?: boolean },
		options: RenderResultOptions,
		uiTheme: Theme,
		args?: SearchToolBm25Params,
	): Component {
		if (options.isPartial) return searchToolBm25Renderer.renderCall(args, options, uiTheme);

		const { details } = result;
		if (result.isError || !details) {
			const description = result.isError ? "Search failed" : "Search complete";
			const header = renderStatusLine({ title: TOOL_DISCOVERY_TITLE, description }, uiTheme);
			if (!options.expanded) return new TruncatedText(header);

			const fallbackText = result.content
				.filter(part => part.type === "text")
				.map(part => part.text)
				.filter((text): text is string => typeof text === "string" && text.length > 0)
				.join("\n");
			const query = renderSearchArgs(args, uiTheme);
			return new Text(
				[header, query, uiTheme.fg("dim", replaceTabs(fallbackText))].filter(Boolean).join("\n"),
				0,
				0,
			);
		}

		if (!options.expanded) {
			const activatedCount = details.activated_tools.length;
			let description = "No tools activated";
			if (details.outcome === "activation_incomplete") {
				description = `Activation incomplete (${activatedCount}/${details.tools.length} activated)`;
			} else if (details.outcome === "already_active") {
				description = `${formatCount("matching tool", details.already_active_tools.length)} already active`;
			} else if (activatedCount > 0) {
				description = `${formatCount("tool", activatedCount)} activated`;
			} else if (details.tools.length === 0) {
				description = "No matching tools";
			}
			return new TruncatedText(renderStatusLine({ title: TOOL_DISCOVERY_TITLE, description }, uiTheme));
		}

		const meta = [
			formatCount("match", details.tools.length),
			`${details.active_selected_tools.length} active`,
			`${details.total_tools} total`,
			`limit:${details.limit}`,
		];
		const header = renderStatusLine(
			{
				title: TOOL_DISCOVERY_TITLE,
				description: replaceTabs(details.query),
				meta,
			},
			uiTheme,
		);
		const alreadyActive = details.already_active_tools ?? [];
		const activeLine =
			alreadyActive.length > 0 ? uiTheme.fg("muted", `Already active: ${alreadyActive.join(", ")}`) : "";
		if (details.outcome === "already_active") return new Text(`${header}\n${activeLine}`, 0, 0);
		if (details.tools.length === 0) {
			const emptyMessage =
				details.total_tools === 0 ? "No discoverable tools are currently loaded." : "No matching tools found.";
			return new Text(`${header}\n${uiTheme.fg("muted", emptyMessage)}`, 0, 0);
		}

		return {
			render(width) {
				const treeLines = renderTreeList(
					{
						items: details.tools,
						viewportWidth: width,
						expanded: true,
						renderItem: match => renderMatchLines(match, uiTheme),
					},
					uiTheme,
				);
				return [
					...wrapTextWithAnsi(header, width),
					...treeLines,
					...wrapTextWithAnsi(activeLine, width).filter(Boolean),
				];
			},
			invalidate() {},
		};
	},

	mergeCallAndResult: true,
	inline: true,
};
