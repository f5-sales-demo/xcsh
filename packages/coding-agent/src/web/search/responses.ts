/**
 * Responses source/citation adaptation follows oh-my-pi a5979c0, with strict completion and search-activity checks.
 */
import { asRecord } from "@f5-sales-demo/pi-utils";
import type { SearchCitation, SearchImage, SearchProviderId, SearchResponse, SearchSource, SearchUsage } from "./types";
import { SearchProviderError } from "./types";

export function parseResponsesSearch(
	payload: unknown,
	provider: SearchProviderId,
	modelId: string,
	maxToolCalls?: number,
	maxOutputTokens?: number,
): SearchResponse {
	const response = asRecord(payload);
	if (!response || !Array.isArray(response.output))
		throw new SearchProviderError(provider, "Responses search returned malformed output.", 502);
	const output = response.output.map(asRecord);
	if (output.some(item => !item))
		throw new SearchProviderError(provider, "Responses search returned malformed output items.", 502);
	// Responses ignores further built-in tool attempts after max_tool_calls.
	// Diagnose only the exact completed cap followed by valid nonterminal attempts;
	// retain an error for the partial outcome, never promote it to complete search.
	const toolCalls = output.filter(item => item?.type === "web_search_call");
	const budgetReached =
		maxToolCalls !== undefined &&
		Number.isInteger(maxToolCalls) &&
		maxToolCalls > 0 &&
		response.status === "completed" &&
		typeof response.id === "string" &&
		response.id.length > 0 &&
		!response.error &&
		output.every(
			item =>
				item &&
				!item.error &&
				["web_search_call", "message", "reasoning"].includes(String(item.type)) &&
				(item.type !== "message" || (item.status === "completed" && Array.isArray(item.content))),
		) &&
		toolCalls.length > maxToolCalls &&
		toolCalls.every(
			item =>
				typeof item?.id === "string" &&
				item.id.length > 0 &&
				["search", "open_page", "find_in_page"].includes(String(asRecord(item.action)?.type)),
		) &&
		toolCalls.slice(0, maxToolCalls).every(item => item?.status === "completed") &&
		toolCalls.slice(maxToolCalls).every(item => ["searching", "in_progress"].includes(String(item?.status)));
	const sources: SearchSource[] = [];
	const images: SearchImage[] = [];
	const citations: SearchCitation[] = [];
	const searchQueries: string[] = [];
	const searchCallIds: string[] = [];
	const answerParts: string[] = [];
	const addSource = (url: unknown, title: unknown) => {
		if (typeof url !== "string" || !/^https?:\/\//.test(url)) return;
		const existing = sources.find(source => source.url === url);
		const safeTitle = typeof title === "string" && title.trim() ? title : url;
		if (!existing) sources.push({ url, title: safeTitle });
		else if (existing.title === url) existing.title = safeTitle;
	};
	const safeWebUrl = (value: unknown): string | undefined => {
		if (typeof value !== "string" || /[\u0000-\u001f]/u.test(value)) return undefined;
		try {
			const url = new URL(value);
			return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
		} catch {
			return undefined;
		}
	};
	const optionalDimension = (value: unknown): number | undefined =>
		typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
	let searchCalls = 0;
	let failedCall = false;
	let outputErrorCode: string | undefined;
	for (const item of output) {
		if (!item) continue;
		const itemError = asRecord(item.error);
		if (itemError) {
			failedCall = true;
			outputErrorCode = typeof itemError.code === "string" ? itemError.code : "search_error";
		}
		if (item.type === "web_search_call") {
			if (item.status !== "completed" || typeof item.id !== "string" || !item.id) failedCall = true;
			else {
				searchCalls++;
				searchCallIds.push(item.id);
			}
			if (item.status !== "completed" || typeof item.id !== "string" || !item.id) continue;
			const action = asRecord(item.action);
			if (!action || !["search", "open_page", "find_in_page"].includes(String(action.type))) failedCall = true;
			if (action?.type === "search") {
				if (typeof action.query === "string") searchQueries.push(action.query);
				if (Array.isArray(action.queries))
					searchQueries.push(...action.queries.filter((q): q is string => typeof q === "string"));
			}
			for (const candidate of Array.isArray(action?.sources) ? action.sources : []) {
				const source = asRecord(candidate);
				addSource(source?.url ?? source?.source_website_url, source?.title ?? source?.caption);
			}
			if (item.status === "completed")
				for (const candidate of Array.isArray(item.results) ? item.results : []) {
					const result = asRecord(candidate);
					if (result?.type === "text_result") addSource(result.url ?? result.source_website_url, result.title);
					if (result?.type !== "image_result") continue;
					const imageUrl = safeWebUrl(result.image_url);
					if (!imageUrl) continue;
					images.push({
						imageUrl,
						sourceUrl: safeWebUrl(result.source_website_url),
						thumbnailUrl: safeWebUrl(result.thumbnail_url),
						caption: typeof result.caption === "string" ? result.caption : undefined,
						width: optionalDimension(result.image_width),
						height: optionalDimension(result.image_height),
						thumbnailWidth: optionalDimension(result.thumbnail_width),
						thumbnailHeight: optionalDimension(result.thumbnail_height),
					});
				}
		}
		if (item.type !== "message") continue;
		if (item.status !== "completed" || !Array.isArray(item.content)) failedCall = true;
		for (const rawPart of Array.isArray(item.content) ? item.content : []) {
			const part = asRecord(rawPart);
			if (part?.type !== "output_text" || typeof part.text !== "string") continue;
			answerParts.push(part.text);
			for (const rawAnnotation of Array.isArray(part.annotations) ? part.annotations : []) {
				const annotation = asRecord(rawAnnotation);
				if (annotation?.type !== "url_citation" || typeof annotation.url !== "string") continue;
				addSource(annotation.url, annotation.title);
				const start = annotation.start_index;
				const end = annotation.end_index;
				const citedText =
					typeof start === "number" &&
					typeof end === "number" &&
					Number.isInteger(start) &&
					Number.isInteger(end) &&
					start >= 0 &&
					end > start &&
					end <= part.text.length
						? part.text.slice(start, end)
						: undefined;
				citations.push({
					url: annotation.url,
					title: typeof annotation.title === "string" ? annotation.title : annotation.url,
					citedText,
					startIndex: typeof start === "number" ? start : undefined,
					endIndex: typeof end === "number" ? end : undefined,
				});
			}
		}
	}
	const metrics = asRecord(response.usage);
	const usage: SearchUsage = {
		searchRequests: output.filter(
			item =>
				item?.type === "web_search_call" &&
				(!budgetReached || item.status === "completed") &&
				asRecord(item.action)?.type === "search",
		).length,
	};
	if (typeof metrics?.input_tokens === "number") usage.inputTokens = metrics.input_tokens;
	if (typeof metrics?.output_tokens === "number") usage.outputTokens = metrics.output_tokens;
	if (typeof metrics?.total_tokens === "number") usage.totalTokens = metrics.total_tokens;
	const result: SearchResponse = {
		provider,
		answer: answerParts.join("\n\n") || undefined,
		sources,
		images: images.length > 0 ? images : undefined,
		citations,
		searchQueries,
		searchCallIds,
		usage,
		model: typeof response.model === "string" ? response.model : modelId,
		requestId: typeof response.id === "string" ? response.id : undefined,
	};
	if (response.status !== "completed" || failedCall || response.error) {
		const error = asRecord(response.error);
		const reason = response.status === "incomplete" ? asRecord(response.incomplete_details)?.reason : undefined;
		const incompleteReason =
			reason === "max_output_tokens"
				? "output token limit reached"
				: reason === "content_filter"
					? "content filter ended the response"
					: undefined;
		const outputCap =
			response.status === "incomplete" && maxOutputTokens !== undefined
				? ` Requested max_output_tokens=${maxOutputTokens}.`
				: "";
		const code =
			typeof error?.code === "string" ? error.code : (outputErrorCode ?? incompleteReason ?? response.status);
		const message = budgetReached
			? `Responses search reached max_uses=${maxToolCalls}; uncompleted tool attempts remain after the requested cap. Partial evidence is retained.`
			: `Responses search did not complete (${String(code)}).${
					response.status === "incomplete" && (sources.length > 0 || images.length > 0 || citations.length > 0)
						? " Partial evidence is retained."
						: ""
				}`;
		throw new SearchProviderError(provider, message + outputCap, 502, result);
	}
	if (typeof response.id !== "string" || !response.id)
		throw new SearchProviderError(provider, "Responses search returned no response identity.", 502, result);
	if (searchCalls === 0)
		throw new SearchProviderError(
			provider,
			"The selected endpoint returned a completion without web_search_call activity. Verify hosted search support for this model and endpoint.",
			502,
			result,
		);
	if (!result.answer && sources.length === 0 && images.length === 0)
		throw new SearchProviderError(provider, "Hosted search returned no answer or sources.", 502, result);
	return result;
}
