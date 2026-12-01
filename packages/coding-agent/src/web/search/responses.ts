/**
 * Responses source/citation adaptation follows oh-my-pi a5979c0, with strict completion and search-activity checks.
 */
import { asRecord } from "@f5-sales-demo/pi-utils";
import type { SearchCitation, SearchProviderId, SearchResponse, SearchSource, SearchUsage } from "./types";
import { SearchProviderError } from "./types";

export function parseResponsesSearch(payload: unknown, provider: SearchProviderId, modelId: string): SearchResponse {
	const response = asRecord(payload);
	if (!response || !Array.isArray(response.output))
		throw new SearchProviderError(provider, "Responses search returned malformed output.", 502);
	const output = response.output.map(asRecord);
	if (output.some(item => !item))
		throw new SearchProviderError(provider, "Responses search returned malformed output items.", 502);
	const sources: SearchSource[] = [];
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
			if (item.status !== "completed" || typeof item.id !== "string") failedCall = true;
			else {
				searchCalls++;
				searchCallIds.push(item.id);
			}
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
			item => item?.type === "web_search_call" && asRecord(item.action)?.type === "search",
		).length,
	};
	if (typeof metrics?.input_tokens === "number") usage.inputTokens = metrics.input_tokens;
	if (typeof metrics?.output_tokens === "number") usage.outputTokens = metrics.output_tokens;
	if (typeof metrics?.total_tokens === "number") usage.totalTokens = metrics.total_tokens;
	const result: SearchResponse = {
		provider,
		answer: answerParts.join("\n\n") || undefined,
		sources,
		citations,
		searchQueries,
		searchCallIds,
		usage,
		model: typeof response.model === "string" ? response.model : modelId,
		requestId: typeof response.id === "string" ? response.id : undefined,
	};
	if (response.status !== "completed" || failedCall || response.error) {
		const error = asRecord(response.error);
		const code = typeof error?.code === "string" ? error.code : (outputErrorCode ?? response.status);
		throw new SearchProviderError(provider, `Responses search did not complete (${String(code)}).`, 502, result);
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
	if (!result.answer && sources.length === 0)
		throw new SearchProviderError(provider, "Hosted search returned no answer or sources.", 502, result);
	return result;
}
