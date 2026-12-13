/**
 * Web Search TUI Rendering
 *
 * Tree-based rendering with collapsed/expanded states for web search results.
 */

import type { Component } from "@f5-sales-demo/pi-tui";
import { Text, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { Settings } from "../../config/settings";
import type { RenderResultOptions } from "../../extensibility/custom-tools/types";
import type { Theme } from "../../modes/theme/theme";
import {
	formatAge,
	formatCount,
	formatExpandHint,
	formatMoreItems,
	getDomain,
	getPreviewLines,
	PREVIEW_LIMITS,
	truncateToWidth,
} from "../../tools/render-utils";
import { renderStatusLine, renderTreeList } from "../../tui";
import { safeRecoveryUrl, urlHyperlink } from "../../tui/hyperlink";
import { CachedOutputBlock } from "../../tui/output-block";
import { getSearchProvider } from "./provider";
import type { SearchResponse } from "./types";
import { formatDateGuidance } from "./utils";

function getVerboseSetting(): boolean {
	try {
		return Settings.instance.get("web_search.verbose");
	} catch {
		return false;
	}
}

const MAX_COLLAPSED_ANSWER_LINES = PREVIEW_LIMITS.COLLAPSED_LINES;
const MAX_EXPANDED_ANSWER_LINES = PREVIEW_LIMITS.EXPANDED_LINES;
const MAX_SNIPPET_LINES = 2;
const MAX_COLLAPSED_ITEMS = PREVIEW_LIMITS.COLLAPSED_ITEMS;
const MAX_QUERY_PREVIEW = 2;

function cleanInline(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim();
}

function webLink(url: string, theme: Theme): string {
	const display = theme.fg("mdLinkUrl", cleanInline(url));
	const safe = safeRecoveryUrl(url);
	return safe ? urlHyperlink(safe, display) : display;
}

function renderFallbackText(contentText: string, expanded: boolean, theme: Theme): Component {
	return {
		render(width: number): string[] {
			const allLines = contentText.split("\n").filter(line => line.trim());
			const maxLines = expanded ? allLines.length : 6;
			const displayLines = allLines.slice(0, maxLines).map(line => truncateToWidth(line.trim(), width));
			const remaining = allLines.length - displayLines.length;

			const expandHint = formatExpandHint(theme, expanded, remaining > 0);
			const result: string[] = [`${theme.fg("dim", "Response")}${expandHint}`];

			if (displayLines.length === 0) {
				result.push(` ${theme.fg("dim", theme.tree.last)} ${theme.fg("muted", "No response data")}`);
				return result;
			}

			for (let i = 0; i < displayLines.length; i++) {
				const isLast = i === displayLines.length - 1 && remaining === 0;
				const branch = isLast ? theme.tree.last : theme.tree.branch;
				result.push(` ${theme.fg("dim", branch)} ${theme.fg("dim", displayLines[i])}`);
			}

			if (!expanded && remaining > 0) {
				result.push(
					` ${theme.fg("dim", theme.tree.last)} ${theme.fg("muted", formatMoreItems(remaining, "line"))}`,
				);
			}

			return result;
		},
		invalidate() {},
	};
}

export interface SearchRenderDetails {
	response: SearchResponse;
	error?: string;
}

/** Render web search result with tree-based layout */
export function renderSearchResult(
	result: { content: Array<{ type: string; text?: string }>; details?: SearchRenderDetails },
	options: RenderResultOptions,
	theme: Theme,
	args?: {
		query?: string;
		allowLongAnswer?: boolean;
		maxAnswerLines?: number;
	},
): Component {
	const details = result.details;

	// Handle error case
	if (details?.error) {
		const errorText = new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
		if (
			!options.expanded ||
			!(details.response.sources.length || details.response.images?.length || details.response.citations?.length)
		)
			return errorText;
		const partial = renderSearchResult(
			{
				...result,
				content: details.response.answer ? [{ type: "text", text: details.response.answer }] : [],
				details: { response: details.response },
			},
			options,
			theme,
			args,
		);
		return { render: (width: number) => [...errorText.render(width), ...partial.render(width)], invalidate() {} };
	}

	const rawText = result.content?.find(block => block.type === "text")?.text?.trim() ?? "";
	const response = details?.response;
	if (!response) {
		return renderFallbackText(rawText, options.expanded, theme);
	}

	const searchQueries = Array.isArray(response.searchQueries)
		? response.searchQueries.filter(item => typeof item === "string")
		: [];

	const verbose = getVerboseSetting();
	if (!verbose && !options.expanded) {
		const searches = response.usage?.searchRequests ?? 1;
		const plural = searches !== 1 ? "es" : "";
		const dur =
			response.durationMs !== undefined
				? response.durationMs >= 1000
					? `${Math.round(response.durationMs / 1000)}s`
					: `${Math.round(response.durationMs)}ms`
				: "";
		return {
			render(width: number): string[] {
				if (options.expanded) return renderSearchResult(result, options, theme, args).render(width);
				const queryPreview = args?.query
					? truncateToWidth(args.query, Math.max(20, width - 15))
					: searchQueries[0]
						? truncateToWidth(searchQueries[0], Math.max(20, width - 15))
						: undefined;
				const header = queryPreview ? `Web Search("${queryPreview}")` : "Web Search";
				const provider = response.provider !== "none" ? getSearchProvider(response.provider).label : "None";
				const summary = `  \u23BF  Did ${searches} search${plural}${dur ? ` in ${dur}` : ""} (${provider} · ${response.mode ?? "live"})`;
				return [theme.fg("text", header), theme.fg("dim", summary)];
			},
			invalidate() {},
		};
	}

	const sources = Array.isArray(response.sources) ? response.sources : [];
	const sourceCount = sources.length;
	const citations = Array.isArray(response.citations) ? response.citations : [];
	const citationCount = citations.length;
	const images = Array.isArray(response.images) ? response.images : [];
	const imageCount = images.length;
	const provider = response.provider;

	// Get answer text
	const answerText = typeof response.answer === "string" ? response.answer.trim() : "";
	const contentText = answerText || rawText;
	const answerLines = contentText
		? contentText
				.split("\n")
				.filter(l => l.trim())
				.map(l => l.trim())
		: [];
	const totalAnswerLines = answerLines.length;

	const providerLabel = provider !== "none" ? getSearchProvider(provider).label : "None";
	const header = renderStatusLine(
		{
			title: "Web Search",
			description: `${providerLabel} · ${response.mode ?? "live"}`,
			meta: [formatCount("source", sourceCount), ...(imageCount ? [formatCount("image", imageCount)] : [])],
		},
		theme,
	);

	const metaLines: string[] = [];
	metaLines.push(`${theme.fg("muted", "Provider:")} ${theme.fg("text", providerLabel)}`);
	metaLines.push(`${theme.fg("muted", "Mode:")} ${theme.fg("text", response.mode ?? "live")}`);
	if (response.authMode)
		metaLines.push(
			`${theme.fg("muted", "Auth:")} ${theme.fg("text", response.authMode === "oauth" ? "OAuth" : response.authMode === "api_key" || response.authMode === "api-key" ? "API key" : response.authMode)}`,
		);
	if (response.model) metaLines.push(`${theme.fg("muted", "Model:")} ${theme.fg("text", response.model)}`);
	metaLines.push(`${theme.fg("muted", "Sources:")} ${theme.fg("text", String(sourceCount))}`);
	if (imageCount > 0) metaLines.push(`${theme.fg("muted", "Images:")} ${theme.fg("text", String(imageCount))}`);
	if (citationCount > 0)
		metaLines.push(`${theme.fg("muted", "Citations:")} ${theme.fg("text", String(citationCount))}`);
	if (response.usage) {
		const usageParts: string[] = [];
		if (response.usage.inputTokens !== undefined) usageParts.push(`in ${response.usage.inputTokens}`);
		if (response.usage.outputTokens !== undefined) usageParts.push(`out ${response.usage.outputTokens}`);
		if (response.usage.totalTokens !== undefined) usageParts.push(`total ${response.usage.totalTokens}`);
		if (response.usage.searchRequests !== undefined) usageParts.push(`search ${response.usage.searchRequests}`);
		if (usageParts.length > 0)
			metaLines.push(`${theme.fg("muted", "Usage:")} ${theme.fg("text", usageParts.join(theme.sep.dot))}`);
	}
	if (response.requestId) {
		metaLines.push(`${theme.fg("muted", "Request:")} ${theme.fg("text", response.requestId)}`);
	}
	const outputBlock = new CachedOutputBlock();

	return {
		render(width: number): string[] {
			// Read mutable state at render time
			const { expanded } = options;

			const queryPreview = args?.query
				? truncateToWidth(args.query, Math.max(20, width - 20))
				: searchQueries[0]
					? truncateToWidth(searchQueries[0], Math.max(20, width - 20))
					: undefined;

			// Build metadata with width-aware query truncation
			const allMetaLines = [...metaLines];
			if (expanded && response.dateGuidance)
				allMetaLines.push(theme.fg("text", formatDateGuidance(response.dateGuidance)));
			if (searchQueries.length > 0) {
				const queriesPreview = searchQueries.slice(0, MAX_QUERY_PREVIEW);
				const queryList = queriesPreview.map(q => truncateToWidth(q, Math.max(20, width - 20)));
				const suffix = searchQueries.length > queriesPreview.length ? "…" : "";
				allMetaLines.push(`${theme.fg("muted", "Queries:")} ${theme.fg("text", queryList.join("; "))}${suffix}`);
			}

			// Expanded-dependent computations
			const answerLimit = expanded ? MAX_EXPANDED_ANSWER_LINES : MAX_COLLAPSED_ANSWER_LINES;
			const answerPreview = contentText
				? args?.allowLongAnswer
					? answerLines.slice(0, args.maxAnswerLines ?? answerLines.length)
					: getPreviewLines(contentText, answerLimit, width)
				: [];
			const remainingAnswer = totalAnswerLines - answerPreview.length;

			const sourceTree = renderTreeList(
				{
					items: sources,
					viewportWidth: Math.max(1, width - 3),
					expanded,
					maxCollapsed: MAX_COLLAPSED_ITEMS,
					itemType: "source",
					renderItem: src => {
						const titleText =
							typeof src.title === "string" && src.title.trim()
								? src.title
								: typeof src.url === "string" && src.url.trim()
									? src.url
									: "Untitled";
						const title = titleText;
						const url = typeof src.url === "string" ? src.url : "";
						const domain = url ? getDomain(url) : "";
						const ageValue =
							formatAge(src.ageSeconds) ||
							src.lastUpdated ||
							(typeof src.publishedDate === "string" ? src.publishedDate : "");
						const age = src.lastUpdated ? `Updated ${ageValue}` : ageValue;
						const metaParts: string[] = [];
						if (domain) metaParts.push(theme.fg("dim", `(${domain})`));
						if (typeof src.author === "string" && src.author.trim())
							metaParts.push(
								theme.fg("muted", truncateToWidth(src.author.trim(), Math.max(15, Math.floor(width * 0.25)))),
							);
						if (age) metaParts.push(theme.fg("muted", age));
						const metaSep = theme.fg("dim", theme.sep.dot);
						const metaSuffix = metaParts.length > 0 ? ` ${metaParts.join(metaSep)}` : "";
						const srcLines: string[] = [`${theme.fg("contentAccent", title)}${metaSuffix}`];
						const snippetText = typeof src.snippet === "string" ? src.snippet : "";
						if (snippetText.trim()) {
							const snippetLines = getPreviewLines(snippetText, MAX_SNIPPET_LINES, width);
							for (const snippetLine of snippetLines) {
								srcLines.push(theme.fg("muted", `${theme.format.dash} ${snippetLine}`));
							}
						}
						if (url) srcLines.push(webLink(url, theme));
						return srcLines;
					},
				},
				theme,
			);
			const citationTree = expanded
				? renderTreeList(
						{
							items: citations,
							viewportWidth: Math.max(1, width - 3),
							expanded: true,
							maxCollapsed: citations.length,
							itemType: "citation",
							renderItem: citation => [
								theme.fg("contentAccent", cleanInline(citation.title || citation.url)),
								webLink(citation.url, theme),
								...(citation.citedText ? [theme.fg("muted", cleanInline(citation.citedText))] : []),
							],
						},
						theme,
					)
				: [];
			const imageTree = expanded
				? renderTreeList(
						{
							items: images,
							viewportWidth: Math.max(1, width - 3),
							expanded: true,
							maxCollapsed: images.length,
							itemType: "image",
							renderItem: item => {
								const dimensions =
									item.width && item.height
										? `${item.width} × ${item.height}`
										: item.width
											? `width ${item.width}`
											: item.height
												? `height ${item.height}`
												: "";
								return [
									theme.fg("contentAccent", cleanInline(item.caption || "Image result")) +
										(dimensions ? ` ${theme.fg("muted", dimensions)}` : ""),
									webLink(item.imageUrl, theme),
									...(item.sourceUrl
										? [`${theme.fg("muted", "Source:")} ${webLink(item.sourceUrl, theme)}`]
										: []),
									...(item.thumbnailUrl
										? [`${theme.fg("muted", "Thumbnail:")} ${webLink(item.thumbnailUrl, theme)}`]
										: []),
								];
							},
						},
						theme,
					)
				: [];

			// Build answer section
			const answerState = sourceCount > 0 || imageCount > 0 ? "success" : "warning";
			const borderColor: "warning" | "dim" = answerState === "warning" ? "warning" : "dim";
			const border = (t: string) => theme.fg(borderColor, t);
			const contentPrefix = border(`${theme.boxSharp.vertical} `);
			const contentSuffix = border(theme.boxSharp.vertical);
			const contentWidth = Math.max(0, width - visibleWidth(contentPrefix) - visibleWidth(contentSuffix));
			const answerTreeLines = answerPreview.length > 0 ? answerPreview : ["No answer text returned"];
			const answerTree = renderTreeList(
				{
					items: answerTreeLines,
					viewportWidth: Math.max(1, contentWidth),
					expanded: true,
					maxCollapsed: answerTreeLines.length,
					itemType: "line",
					renderItem: (line, context) => {
						const coloredLine =
							line === "No answer text returned" ? theme.fg("muted", line) : theme.fg("dim", line);
						if (!args?.allowLongAnswer) {
							return coloredLine;
						}
						const prefixWidth = visibleWidth(context.continuePrefix);
						const wrapWidth = Math.max(10, contentWidth - prefixWidth);
						return wrapTextWithAnsi(coloredLine, wrapWidth);
					},
				},
				theme,
			);
			if (remainingAnswer > 0) {
				answerTree.push(theme.fg("muted", formatMoreItems(remainingAnswer, "line")));
			}

			return outputBlock.render(
				{
					header,
					state: answerState,
					sections: [
						...(queryPreview
							? [
									{
										lines: [`${theme.fg("muted", "Query:")} ${theme.fg("text", queryPreview)}`],
									},
								]
							: []),
						{
							label: theme.fg("toolTitle", "Answer"),
							lines: answerTree,
							structured: true,
						},
						{
							label: theme.fg("toolTitle", "Sources"),
							lines: sourceTree.length > 0 ? sourceTree : [theme.fg("muted", "No sources returned")],
							structured: true,
						},
						...(imageCount
							? [{ label: theme.fg("toolTitle", "Images"), lines: imageTree, structured: true }]
							: []),
						...(citationCount && expanded
							? [{ label: theme.fg("toolTitle", "Citations"), lines: citationTree, structured: true }]
							: []),
						{ label: theme.fg("toolTitle", "Metadata"), lines: allMetaLines },
					],
					width,
				},
				theme,
			);
		},
		invalidate() {
			outputBlock.invalidate();
		},
	};
}

/** Render web search call (query preview) */
export function renderSearchCall(
	args: { query?: string; [key: string]: unknown },
	_options: RenderResultOptions,
	theme: Theme,
): Component {
	return {
		render(width: number): string[] {
			const query = truncateToWidth(args.query ?? "", Math.max(20, width - 15));
			const verbose = getVerboseSetting();
			if (!verbose) {
				return [theme.fg("text", `Web Search("${query}")`)];
			}
			const text = renderStatusLine({ icon: "pending", title: "Web Search", description: query }, theme);
			return [truncateToWidth(text, width)];
		},
		invalidate() {},
	};
}

export const webSearchToolRenderer = {
	renderCall: renderSearchCall,
	renderResult: renderSearchResult,
	mergeCallAndResult: true,
};
