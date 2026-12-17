/**
 * Web Search TUI Rendering
 *
 * Tree-based rendering with collapsed/expanded states for web search results.
 */

import type { Component } from "@f5-sales-demo/pi-tui";
import { Markdown, Text, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { Settings } from "../../config/settings";
import type { RenderResultOptions } from "../../extensibility/custom-tools/types";
import { getMarkdownTheme, type Theme } from "../../modes/theme/theme";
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
import type { SearchCitation, SearchResponse, SearchSource } from "./types";
import { formatDateGuidance } from "./utils";

function getVerboseSetting(): boolean {
	try {
		return Settings.instance.get("web_search.verbose");
	} catch {
		return false;
	}
}

const MAX_SNIPPET_LINES = 2;
const MAX_COLLAPSED_ITEMS = PREVIEW_LIMITS.COLLAPSED_ITEMS;
const MAX_QUERY_PREVIEW = 2;

interface SourceGroup {
	title: string;
	url: string;
	source?: SearchSource;
	snippets: string[];
	citations: Array<{ reference: number; text: string }>;
}

/** Keep every distinct excerpt while displaying a repeated HTTP(S) URL once. */
function groupSources(sources: SearchSource[], citations: SearchCitation[]): SourceGroup[] {
	const groups: SourceGroup[] = [];
	const byUrl = new Map<string, SourceGroup>();
	const getGroup = (title: string, url: string): SourceGroup => {
		const displayUrl = typeof url === "string" ? cleanInline(url) : "";
		const key = safeRecoveryUrl(displayUrl);
		let group = key ? byUrl.get(key) : undefined;
		if (!group) {
			const displayTitle = typeof title === "string" && title.trim() ? title : displayUrl || "Untitled";
			group = { title: cleanInline(displayTitle), url: displayUrl, snippets: [], citations: [] };
			groups.push(group);
			if (key) byUrl.set(key, group);
		}
		return group;
	};
	for (const source of sources) {
		const group = getGroup(source.title, source.url);
		group.source ??= source;
		const snippet = typeof source.snippet === "string" ? cleanInline(source.snippet) : "";
		if (snippet && !group.snippets.includes(snippet)) group.snippets.push(snippet);
	}
	for (const [index, citation] of citations.entries()) {
		const group = getGroup(citation.title, citation.url);
		group.citations.push({
			reference: index + 1,
			text: typeof citation.citedText === "string" ? cleanInline(citation.citedText) : "",
		});
	}
	return groups;
}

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
			const displayLines = allLines.slice(0, maxLines).map(line => line.trim());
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
				const prefix = ` ${branch} `;
				const wrapped = wrapTextWithAnsi(
					theme.fg("dim", displayLines[i]),
					Math.max(1, width - visibleWidth(prefix)),
				);
				for (const [index, line] of wrapped.entries())
					result.push(`${index ? " ".repeat(visibleWidth(prefix)) : theme.fg("dim", prefix)}${line}`);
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
	status?: "completed" | "partial" | "rejected" | "failed";
	/** Requested cap for displayed text-source groups, including citation-derived groups. */
	sourceLimit?: number;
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
		const label = details.status === "partial" ? "Partial results" : undefined;
		const notice = !options.expanded ? details.response.parameterNotice : undefined;
		const summary = new Text(
			[label, notice]
				.filter(Boolean)
				.map(line => theme.fg("warning", line!))
				.join("\n"),
			0,
			0,
		);
		if (
			!options.expanded ||
			!(
				details.response.sources.length ||
				details.response.images?.length ||
				details.response.citations?.length ||
				details.response.answer
			)
		)
			return {
				render: width => [...errorText.render(width), ...(label || notice ? summary.render(width) : [])],
				invalidate() {},
			};
		const partial = renderSearchResult(
			{
				...result,
				content: details.response.answer ? [{ type: "text", text: details.response.answer }] : [],
				details: { response: details.response, sourceLimit: details.sourceLimit },
			},
			options,
			theme,
			args,
		);
		return {
			render: width => [
				...errorText.render(width),
				...(label ? summary.render(width) : []),
				...partial.render(width),
			],
			invalidate() {},
		};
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
				const notice = response.parameterNotice
					? wrapTextWithAnsi(theme.fg("warning", response.parameterNotice), width)
					: [];
				return [theme.fg("text", header), theme.fg("dim", summary), ...notice];
			},
			invalidate() {},
		};
	}

	const sources = Array.isArray(response.sources) ? response.sources : [];
	const citations = Array.isArray(response.citations) ? response.citations : [];
	const sourceGroups = groupSources(sources, citations).slice(0, details?.sourceLimit);
	const sourceCount = sourceGroups.length;
	const citationCount = citations.length;
	const images = Array.isArray(response.images) ? response.images : [];
	const imageCount = images.length;
	const provider = response.provider;

	// Get answer text
	const answerText = typeof response.answer === "string" ? response.answer.trim() : "";
	const contentText = answerText || rawText;

	const providerLabel = provider !== "none" ? getSearchProvider(provider).label : "None";
	const header = renderStatusLine(
		{
			title: "Web Search",
			description: `${providerLabel} · ${response.mode ?? "live"}`,
			meta: [
				formatCount("source", sourceCount),
				...(citationCount ? [formatCount("citation", citationCount)] : []),
				...(imageCount ? [formatCount("image", imageCount)] : []),
			],
		},
		theme,
	);

	const metaLines: string[] = [];
	if (response.parameterNotice)
		metaLines.push(`${theme.fg("muted", "Note:")} ${theme.fg("text", response.parameterNotice)}`);
	if (response.authMode)
		metaLines.push(
			`${theme.fg("muted", "Auth:")} ${theme.fg("text", response.authMode === "oauth" ? "OAuth" : response.authMode === "api_key" || response.authMode === "api-key" ? "API key" : response.authMode)}`,
		);
	if (response.model) metaLines.push(`${theme.fg("muted", "Model:")} ${theme.fg("text", response.model)}`);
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

			const answerLines = contentText.split("\n");
			const answerLimit = !expanded && args?.maxAnswerLines ? args.maxAnswerLines : answerLines.length;
			const answerPreview = answerLines.slice(0, answerLimit).join("\n");
			const remainingAnswer = Math.max(0, answerLines.length - answerLimit);

			const sourceTree = renderTreeList(
				{
					items: sourceGroups,
					viewportWidth: Math.max(1, width - 3),
					expanded,
					maxCollapsed: MAX_COLLAPSED_ITEMS,
					itemType: "source",
					renderItem: group => {
						const { url } = group;
						const src = group.source;
						const domain = url ? getDomain(url) : "";
						const title = group.title.trim() === url ? domain || "Source" : group.title;
						const ageValue =
							formatAge(src?.ageSeconds) ||
							src?.lastUpdated ||
							(typeof src?.publishedDate === "string" ? src.publishedDate : "");
						const age = src?.lastUpdated ? `Updated ${ageValue}` : ageValue;
						const metaParts: string[] = [];
						if (domain && title !== domain) metaParts.push(theme.fg("dim", `(${domain})`));
						if (typeof src?.author === "string" && src.author.trim())
							metaParts.push(
								theme.fg("muted", truncateToWidth(src.author.trim(), Math.max(15, Math.floor(width * 0.25)))),
							);
						if (age) metaParts.push(theme.fg("muted", age));
						const metaSep = theme.fg("dim", theme.sep.dot);
						const metaSuffix = metaParts.length > 0 ? ` ${metaParts.join(metaSep)}` : "";
						const srcLines: string[] = [`${theme.fg("contentAccent", title)}${metaSuffix}`];
						for (const snippetText of group.snippets) {
							const snippetLines = expanded
								? [snippetText]
								: getPreviewLines(snippetText, MAX_SNIPPET_LINES, width);
							for (const snippetLine of snippetLines) {
								srcLines.push(theme.fg("muted", `${theme.format.dash} ${snippetLine}`));
							}
						}
						for (const citation of group.citations)
							srcLines.push(
								theme.fg("muted", `Citation ${citation.reference}${citation.text ? `: ${citation.text}` : ""}`),
							);
						if (url) srcLines.push(webLink(url, theme));
						return srcLines;
					},
				},
				theme,
			);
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

			const answerState = sourceCount > 0 || imageCount > 0 ? "success" : "warning";
			const answerTree = new Markdown(
				answerPreview || "No answer text returned",
				0,
				0,
				getMarkdownTheme(theme),
				undefined,
				{
					blockStyle: "compact",
				},
			).render(Math.max(1, width - 3));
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
							structured: false,
						},
						{
							label: theme.fg("toolTitle", "Sources"),
							lines: sourceTree.length > 0 ? sourceTree : [theme.fg("muted", "No sources returned")],
							structured: true,
						},
						...(imageCount
							? [{ label: theme.fg("toolTitle", "Images"), lines: imageTree, structured: true }]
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
