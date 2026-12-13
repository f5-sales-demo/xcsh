import {
	ABLITERATION_ORIGIN,
	abliterationFailure,
	abliterationFetch,
	abliterationReasoning,
	abliterationSessionHeaders,
	assertAbliterationModel,
} from "@f5-sales-demo/pi-ai";
import { asRecord } from "@f5-sales-demo/pi-utils";
import { parseResponsesSearch } from "../responses";
import type { AnthropicApiResponse } from "../types";
import { type SearchCitation, SearchProviderError, type SearchResponse } from "../types";
import { parseAnthropicSearchResponse } from "./anthropic";
import { type SearchParams, SearchProvider } from "./base";

const PROVIDER = "abliteration";

function validDomain(domain: string): boolean {
	return (
		domain.length <= 253 &&
		/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain)
	);
}

function parseChatSearch(payload: unknown, modelId: string): SearchResponse {
	const response = asRecord(payload);
	const choice = asRecord(Array.isArray(response?.choices) ? response.choices[0] : undefined);
	const message = asRecord(choice?.message);
	const answer = typeof message?.content === "string" ? message.content : undefined;
	const citations: SearchCitation[] = [];
	for (const value of Array.isArray(message?.annotations) ? message.annotations : []) {
		const annotation = asRecord(value);
		const citation = asRecord(annotation?.url_citation);
		if (
			annotation?.type !== "url_citation" ||
			typeof citation?.url !== "string" ||
			!/^https?:\/\//.test(citation.url)
		)
			continue;
		const startIndex = typeof citation.start_index === "number" ? citation.start_index : undefined;
		const endIndex = typeof citation.end_index === "number" ? citation.end_index : undefined;
		citations.push({
			url: citation.url,
			title: typeof citation.title === "string" ? citation.title : citation.url,
			startIndex,
			endIndex,
			citedText:
				startIndex !== undefined && endIndex !== undefined ? answer?.slice(startIndex, endIndex) : undefined,
		});
	}
	const usage = asRecord(response?.usage);
	const searched = asRecord(usage?.server_tool_use)?.web_search_requests;
	const sources = [...new Map(citations.map(({ title, url }) => [url, { title, url }])).values()];
	const result: SearchResponse = {
		provider: PROVIDER,
		model: modelId,
		requestId: typeof response?.id === "string" ? response.id : undefined,
		answer,
		sources,
		citations,
		usage: {
			inputTokens: typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : undefined,
			outputTokens: typeof usage?.completion_tokens === "number" ? usage.completion_tokens : undefined,
			totalTokens: typeof usage?.total_tokens === "number" ? usage.total_tokens : undefined,
			searchRequests: typeof searched === "number" ? searched : undefined,
		},
	};
	if (choice?.finish_reason !== "stop" || !answer || (citations.length === 0 && !searched))
		throw new SearchProviderError(
			PROVIDER,
			"Abliteration Chat Completions did not return a complete search answer with search activity.",
			502,
			result,
		);
	return result;
}

export class AbliterationSearchProvider extends SearchProvider {
	readonly id = PROVIDER;
	readonly label = "Abliteration";

	isAvailable(): boolean {
		return true;
	}

	async search(params: SearchParams): Promise<SearchResponse> {
		const context = params.context;
		if (!context) throw new SearchProviderError(PROVIDER, "Abliteration search requires an active model.");
		const { model, apiKey, sessionId } = context;
		assertAbliterationModel(model);
		if (params.mode && params.mode !== "live")
			throw new SearchProviderError(PROVIDER, "Abliteration only supports live search.");
		const allowed = params.allowedDomains;
		const blocked = params.blockedDomains;
		if ([...(allowed ?? []), ...(blocked ?? [])].some(domain => !validDomain(domain)))
			throw new SearchProviderError(PROVIDER, "Abliteration search domain filters require bare DNS names.");
		const { effort, hidden } = abliterationReasoning(model.id, context.reasoning?.effort ?? undefined, model.api);
		const reasoningVisibility = hidden ? { include_reasoning: false } : {};
		const headers = {
			...abliterationSessionHeaders({ headers: model.headers, sessionId }),
			"content-type": "application/json",
		};
		const common = { model: model.id, temperature: params.temperature, stream: false, ...reasoningVisibility };
		const location = params.userLocation;
		let path: string;
		let body: object;

		if (model.api === "openai-completions") {
			if (allowed?.length || blocked?.length || params.maxUses !== undefined)
				throw new SearchProviderError(
					PROVIDER,
					"Abliteration Chat Completions uses project domain filters and does not support max_uses.",
				);
			path = "/v1/chat/completions";
			body = {
				...common,
				messages: [
					{ role: "system", content: params.systemPrompt },
					{ role: "user", content: params.query },
				],
				web_search_options: { user_location: location },
				reasoning_effort: effort,
				max_tokens: params.maxOutputTokens,
			};
		} else if (model.api === "openai-responses") {
			if (blocked?.length)
				throw new SearchProviderError(
					PROVIDER,
					"Abliteration Responses only supports allowed_domains in the request.",
				);
			path = "/v1/responses";
			body = {
				...common,
				instructions: params.systemPrompt,
				input: params.query,
				tools: [
					{
						type: "web_search",
						filters: allowed?.length ? { allowed_domains: allowed } : undefined,
						user_location: location,
					},
				],
				tool_choice: "required",
				store: false,
				reasoning: effort ? { effort } : undefined,
				max_tool_calls: params.maxUses,
				max_output_tokens: params.maxOutputTokens,
			};
		} else {
			path = "/v1/messages";
			body = {
				...common,
				system: params.systemPrompt,
				messages: [{ role: "user", content: params.query }],
				tools: [
					{
						type: "web_search_2025_03_05",
						name: "web_search",
						max_uses: params.maxUses,
						allowed_domains: allowed?.length ? allowed : undefined,
						blocked_domains: blocked?.length ? blocked : undefined,
						user_location: location,
					},
				],
				...(effort === "none"
					? { thinking: { type: "disabled" } }
					: {
							...(effort ? { output_config: { effort } } : {}),
							...(hidden ? { thinking: { type: "adaptive", display: "omitted" } } : {}),
						}),
				max_tokens: params.maxOutputTokens ?? Math.min(8192, model.maxTokens),
			};
		}

		const messages = model.api === "anthropic-messages";
		const response = await abliterationFetch()(`${ABLITERATION_ORIGIN}${path}`, {
			method: "POST",
			headers: {
				...headers,
				...(messages
					? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
					: { Authorization: `Bearer ${apiKey}` }),
			},
			body: JSON.stringify(body),
			signal: params.signal,
		});
		const payload = await response.json().catch(() => undefined);
		if (!response.ok)
			throw new SearchProviderError(
				PROVIDER,
				abliterationFailure(response.status, payload).message,
				response.status,
			);
		if (asRecord(payload)?.error)
			throw new SearchProviderError(PROVIDER, abliterationFailure(undefined, payload).message, 502);
		const result = messages
			? parseAnthropicSearchResponse(payload as AnthropicApiResponse, PROVIDER, this.label)
			: model.api === "openai-responses"
				? parseResponsesSearch(payload, PROVIDER, model.id, params.maxUses)
				: parseChatSearch(payload, model.id);
		result.httpRequestId = response.headers.get("x-request-id") ?? undefined;
		result.authMode = context.authMode;
		return result;
	}
}
