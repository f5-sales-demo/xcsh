import { describe, expect, it } from "bun:test";
import type { Model } from "@f5-sales-demo/pi-ai";
import { hookFetch } from "@f5-sales-demo/pi-utils";
import type { HostedSearchContext } from "../../src/web/search/context";
import { searchCodex } from "../../src/web/search/providers/codex";

const context: HostedSearchContext = {
	model: {
		id: "gpt-6.2-sol",
		provider: "openai-codex",
		api: "openai-codex-responses",
		baseUrl: "https://chatgpt.com/backend-api",
		name: "Selected",
		reasoning: true,
		input: ["text"],
		contextWindow: 128000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} as Model,
	apiKey: "test-access",
	authMode: "oauth",
	accountId: "<account-id>",
	reasoning: { effort: "high" },
};
const output = [
	{
		id: "ws_test",
		type: "web_search_call",
		status: "completed",
		action: { type: "search", sources: [{ url: "https://bun.sh", title: "Bun" }] },
	},
	{
		id: "msg_test",
		type: "message",
		status: "completed",
		content: [
			{
				type: "output_text",
				text: "Bun answer",
				annotations: [{ type: "url_citation", url: "https://bun.sh", title: "Bun", start_index: 0, end_index: 3 }],
			},
		],
	},
];
function sse(events: unknown[], contentType = "text/event-stream"): Response {
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "Content-Type": contentType },
	});
}
describe("Codex selected transport", () => {
	it("requires a registered session context instead of discovering a default", async () => {
		await expect(searchCodex({ query: "test", systemPrompt: "Search" })).rejects.toThrow("registered session");
	});
	it("collects completed stream items and citations from the selected model", async () => {
		let body: any;
		using _hook = hookFetch((_url, init) => {
			body = JSON.parse(String(init?.body));
			return sse([
				...output.map(item => ({ type: "response.output_item.done", item })),
				{
					type: "response.completed",
					response: { id: "resp_test", model: "gpt-6.2-sol", status: "completed", output: [] },
				},
			]);
		});
		const result = await searchCodex({ query: "Bun 2021", systemPrompt: "Search", context });
		expect(body.model).toBe(context.model.id);
		expect(body.input).toEqual([
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Bun 2021" }] },
		]);
		expect(result.requestId).toBe("resp_test");
		expect(result.citations?.[0].citedText).toBe("Bun");
		expect(result.sources).toEqual([{ title: "Bun", url: "https://bun.sh" }]);
	});
	it("parses a valid SSE body when a gateway labels it as JSON", async () => {
		using _hook = hookFetch(() =>
			sse(
				[
					...output.map(item => ({ type: "response.output_item.done", item })),
					{ type: "response.completed", response: { id: "resp_mislabeled", status: "completed", output: [] } },
				],
				"application/json",
			),
		);
		const result = await searchCodex({ query: "Bun", systemPrompt: "Search", context });
		expect(result.requestId).toBe("resp_mislabeled");
		expect(result.sources).toEqual([{ title: "Bun", url: "https://bun.sh" }]);
	});
	it("uses the configured API-key transport and headers", async () => {
		let request: any;
		using _hook = hookFetch((url, init) => {
			request = { url: String(url), headers: new Headers(init?.headers) };
			return sse([
				{
					type: "response.completed",
					response: { id: "resp_test", model: "custom-codex", status: "completed", output },
				},
			]);
		});
		await searchCodex({
			query: "test",
			systemPrompt: "Search",
			context: {
				...context,
				authMode: "api-key",
				accountId: undefined,
				model: {
					...context.model,
					id: "custom-codex",
					baseUrl: "https://gateway.example/backend-api/codex",
					headers: { "X-Selected": "custom" },
				},
			},
		});
		expect(request.url).toBe("https://gateway.example/backend-api/codex/responses");
		expect(request.headers.get("X-Selected")).toBe("custom");
		expect(request.headers.get("Authorization")).toBe("Bearer test-access");
		expect(request.headers.get("chatgpt-account-id")).toBeNull();
	});
	it("retains sources when the backend fails after partial search output", async () => {
		using _hook = hookFetch(() =>
			sse([
				{ type: "response.output_item.done", item: output[0] },
				{
					type: "response.failed",
					response: { id: "failed", status: "failed", output: [], error: { code: "max_uses_exceeded" } },
				},
			]),
		);
		try {
			await searchCodex({ query: "test", systemPrompt: "Search", context });
			throw new Error("expected a search error");
		} catch (error) {
			expect((error as any).message).toContain("max_uses_exceeded");
			expect((error as any).partialResponse.sources[0].url).toBe("https://bun.sh");
		}
	});
});

it("preserves diagnostics and collected sources for raw Codex error envelopes", async () => {
	for (const event of [
		{ type: "error", code: "max_uses_exceeded" },
		{ type: "error", error: { code: "max_uses_exceeded" } },
	]) {
		using _hook = hookFetch(() => sse([{ type: "response.output_item.done", item: output[0] }, event]));
		try {
			await searchCodex({ query: "test", systemPrompt: "Search", context });
			throw new Error("expected a search error");
		} catch (error) {
			expect((error as any).message).toContain("max_uses_exceeded");
			expect((error as any).partialResponse.sources).toHaveLength(1);
		}
	}
});
