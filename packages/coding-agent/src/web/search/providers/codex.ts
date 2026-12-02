/**
 * Codex OAuth transport adapted from oh-my-pi a5979c0.
 * Mode fields follow Codex 9a8b299 core/tests/suite/web_search.rs.
 */
import * as os from "node:os";
import { getCodexAccountId } from "@f5-sales-demo/pi-ai/providers/openai-codex/constants";
import { resolveCodexResponsesUrl } from "@f5-sales-demo/pi-ai/providers/openai-codex-responses";
import { asRecord, readSseJson } from "@f5-sales-demo/pi-utils";
import packageJson from "../../../../package.json" with { type: "json" };
import { parseResponsesSearch } from "../responses";
import { SearchProviderError, type SearchResponse } from "../types";
import { type SearchParams, SearchProvider } from "./base";

export async function searchCodex(params: SearchParams): Promise<SearchResponse> {
	const context = params.context;
	if (!context)
		throw new SearchProviderError("codex", "Codex search requires a registered session model and authentication.");
	const model = context.model;
	if (params.blockedDomains?.length) throw new SearchProviderError("codex", "Codex does not support blocked_domains.");
	const url = resolveCodexResponsesUrl(model.baseUrl);
	const headers = new Headers(model.headers);
	headers.set("Authorization", `Bearer ${context.apiKey}`);
	headers.set("Content-Type", "application/json");
	headers.set("Accept", "text/event-stream");
	if (context.authMode === "oauth") {
		const accountId = context.accountId ?? getCodexAccountId(context.apiKey);
		if (new URL(url).hostname === "chatgpt.com" && !accountId)
			throw new SearchProviderError(
				"codex",
				"The selected Codex OAuth credential has no account identity. Sign in again.",
			);
		if (accountId) headers.set("chatgpt-account-id", accountId);
		headers.set("OpenAI-Beta", "responses=experimental");
		headers.set("originator", "pi");
		headers.set("User-Agent", `pi/${packageJson.version} (${os.platform()} ${os.release()}; ${os.arch()})`);
	}
	const tool: Record<string, unknown> = { type: "web_search", external_web_access: params.mode !== "cached" };
	if (params.mode === "indexed") tool.indexed_web_access = true;
	if (params.allowedDomains?.length || params.blockedDomains?.length)
		tool.filters = { allowed_domains: params.allowedDomains };
	if (params.userLocation) tool.user_location = params.userLocation;
	const response = await fetch(url, {
		method: "POST",
		headers,
		signal: params.signal,
		body: JSON.stringify({
			model: model.id,
			stream: true,
			store: false,
			input: [{ type: "message", role: "user", content: [{ type: "input_text", text: params.query }] }],
			instructions: params.systemPrompt,
			tools: [tool],
			tool_choice: { type: "web_search" },
			include: ["web_search_call.action.sources"],
			reasoning: context.reasoning,
		}),
	});
	if (!response.ok)
		throw new SearchProviderError(
			"codex",
			`Codex search rejected the request (${response.status}). Verify the selected model, endpoint and search capability.`,
			response.status,
		);
	if (!response.body) throw new SearchProviderError("codex", "Codex search returned no stream.", 502);
	if (!response.headers.get("content-type")?.includes("text/event-stream"))
		throw new SearchProviderError("codex", "Codex search returned an unexpected response type.", 502);
	const items = new Map<string, Record<string, unknown>>();
	const withCollectedOutput = (payload: Record<string, unknown>): Record<string, unknown> => {
		if (payload.output !== undefined && !Array.isArray(payload.output)) return payload;
		const merged = new Map(items);
		for (const raw of (payload.output as unknown[] | undefined) ?? []) {
			const item = asRecord(raw);
			if (!item) return { ...payload, output: [...items.values(), ...((payload.output as unknown[]) ?? [])] };
			const id = typeof item.id === "string" ? item.id : `terminal-${merged.size}`;
			merged.set(id, { ...merged.get(id), ...item });
		}
		return { ...payload, output: [...merged.values()] };
	};
	const parseTerminal = (payload: Record<string, unknown>): SearchResponse => {
		try {
			const result = parseResponsesSearch(withCollectedOutput(payload), "codex", model.id);
			result.authMode = context.authMode;
			result.httpRequestId = response.headers.get("x-request-id") ?? undefined;
			return result;
		} catch (error) {
			if (error instanceof SearchProviderError) {
				const partial: SearchResponse = error.partialResponse ?? {
					provider: "codex" as const,
					model: model.id,
					sources: [],
				};
				partial.authMode = context.authMode;
				partial.httpRequestId = response.headers.get("x-request-id") ?? undefined;
				throw new SearchProviderError(error.provider, error.message, error.status, partial);
			}
			throw error;
		}
	};
	let completed: Record<string, unknown> | undefined;
	for await (const event of readSseJson<Record<string, unknown>>(response.body, params.signal)) {
		if (event.type === "response.output_item.done") {
			const item = asRecord(event.item);
			if (item) items.set(typeof item.id === "string" ? item.id : `item-${items.size}`, item);
		}
		if (["error", "response.failed", "response.incomplete"].includes(String(event.type))) {
			const failed = asRecord(event.response) ?? {};
			parseTerminal({
				...failed,
				status: event.type === "response.incomplete" ? "incomplete" : "failed",
				error: failed.error ?? asRecord(event.error) ?? event,
			});
			throw new SearchProviderError("codex", "Codex search stream failed.", 502);
		}
		if (event.type === "response.completed") {
			completed = asRecord(event.response) ?? undefined;
			if (!completed) throw new SearchProviderError("codex", "Malformed Codex completion event.", 502);
		}
	}
	if (!completed) throw new SearchProviderError("codex", "Codex stream ended before response.completed.", 502);
	return parseTerminal(completed);
}
export class CodexProvider extends SearchProvider {
	readonly id = "codex";
	readonly label = "Codex";
	isAvailable(): boolean {
		return true;
	}
	search(params: SearchParams): Promise<SearchResponse> {
		return searchCodex(params);
	}
}
