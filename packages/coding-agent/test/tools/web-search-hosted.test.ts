import { describe, expect, it } from "bun:test";
import { createThinkingConfig, type Model } from "@f5-sales-demo/pi-ai";
import { hookFetch } from "@f5-sales-demo/pi-utils";
import { runSearchQuery } from "../../src/web/search";
import type { SearchSessionContext } from "../../src/web/search/context";

function context(provider: "anthropic" | "openai-codex"): SearchSessionContext {
	const model = {
		name: "Selected",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		id: provider === "anthropic" ? "claude-opus-5-5" : "gpt-6.2-sol",
		provider,
		api: provider === "anthropic" ? "anthropic-messages" : "openai-codex-responses",
		baseUrl: provider === "anthropic" ? "https://gateway.example/anthropic/v1" : "https://chatgpt.com/backend-api",
		headers: { "X-Selected": provider },
		reasoning: true,
		thinking: createThinkingConfig(["low", "medium", "high", "xhigh", "max"], "anthropic-adaptive"),
		maxTokens: 32768,
	} as Model;
	return {
		getModel: () => model,
		getThinkingLevel: () => "high",
		modelRegistry: {
			getApiKey: async () => (provider === "anthropic" ? "test-key" : "test-token"),
			authStorage: {
				listStoredCredentials: () =>
					provider === "anthropic"
						? []
						: [{ credential: { type: "oauth", access: "test-token", accountId: "<account-id>" } }],
			},
		} as any,
	};
}
function anthropic(content: unknown[], extra = {}) {
	return {
		id: "msg_test",
		model: "claude-opus-5-5",
		stop_reason: "end_turn",
		content,
		usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 1 } },
		...extra,
	};
}
const resultBlock = {
	type: "web_search_tool_result",
	content: [{ type: "web_search_result", title: "Official", url: "https://bun.sh", page_age: null }],
};
const useBlock = { type: "server_tool_use", id: "srv_test", name: "web_search", input: { query: "Bun 2021" } };
const textBlock = {
	type: "text",
	text: "Bun",
	citations: [{ type: "web_search_result_location", url: "https://bun.sh", title: "Bun", cited_text: "Bun" }],
};

describe("hosted search transports", () => {
	it("uses the exact Anthropic model, gateway, headers and effort", async () => {
		let request: any;
		using _hook = hookFetch((url, init) => {
			request = {
				url: String(url),
				headers: new Headers(init?.headers),
				body: JSON.parse(String(init?.body)),
				signal: init?.signal,
			};
			return Response.json(anthropic([useBlock, resultBlock, textBlock]));
		});
		const result = await runSearchQuery({ query: "Bun 2021", max_uses: 1 }, undefined, context("anthropic"));
		expect(result.isError).not.toBe(true);
		expect(request.url).toBe("https://gateway.example/anthropic/v1/messages?beta=true");
		expect(request.headers.get("X-Selected")).toBe("anthropic");
		expect(request.headers.get("Authorization")).toBe("Bearer test-key");
		expect(request.body.model).toBe("claude-opus-5-5");
		expect(request.body.messages[0].content).toBe("Bun 2021");
		expect(request.body.output_config.effort).toBe("high");
		expect(request.body.thinking.type).toBe("adaptive");
		expect(request.body.tools[0].max_uses).toBe(1);
		expect(request.signal).toBeInstanceOf(AbortSignal);
	});
	it("preserves partial results and reports max_uses_exceeded without retry", async () => {
		let requests = 0;
		using _hook = hookFetch(() => {
			requests++;
			return Response.json(
				anthropic([
					useBlock,
					resultBlock,
					{
						type: "web_search_tool_result",
						content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
					},
					textBlock,
				]),
			);
		});
		const result = await runSearchQuery({ query: "test", max_uses: 1 }, undefined, context("anthropic"));
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("max_uses_exceeded");
		expect(result.details.response.sources[0].url).toBe("https://bun.sh");
		expect(result.details.response.citations?.length).toBe(1);
		expect(requests).toBe(1);
	});
	it("rejects Anthropic ordinary and incomplete completions", async () => {
		for (const payload of [
			anthropic([textBlock], { usage: { input_tokens: 1, output_tokens: 1 } }),
			anthropic([useBlock, resultBlock], { stop_reason: "max_tokens" }),
		]) {
			using _hook = hookFetch(() => Response.json(payload));
			expect((await runSearchQuery({ query: "test" }, undefined, context("anthropic"))).isError).toBe(true);
		}
	});
	for (const mode of ["cached", "indexed", "live"] as const) {
		it(`uses documented Codex ${mode} wire format`, async () => {
			let request: any;
			using _hook = hookFetch((url, init) => {
				request = { url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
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
						content: [{ type: "output_text", text: "Bun", annotations: [] }],
					},
				];
				return new Response(
					"data: " +
						JSON.stringify({
							type: "response.completed",
							response: { status: "completed", id: "resp_test", model: "gpt-6.2-sol", output },
						}) +
						"\n\n",
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			});
			const result = await runSearchQuery({ query: "test", mode }, undefined, context("openai-codex"));
			expect(result.isError).not.toBe(true);
			expect(request.url).toBe("https://chatgpt.com/backend-api/codex/responses");
			expect(request.headers.get("chatgpt-account-id")).toBe("<account-id>");
			expect(request.headers.get("X-Selected")).toBe("openai-codex");
			expect(request.body.model).toBe("gpt-6.2-sol");
			expect(request.body.tools[0].external_web_access).toBe(mode !== "cached");
			expect(request.body.tools[0].indexed_web_access).toBe(mode === "indexed" ? true : undefined);
			expect(request.body.reasoning.effort).toBe("high");
			expect(result.details.response.requestId).toBe("resp_test");
		});
	}
	it("rejects Codex stream closure, failed response and ordinary completion", async () => {
		for (const event of [
			{ type: "response.output_text.delta", delta: "ordinary" },
			{ type: "response.failed", response: { status: "failed", error: { code: "search_rejected" } } },
			{ type: "response.completed", response: { status: "completed", output: [] } },
		]) {
			using _hook = hookFetch(
				() =>
					new Response(`data: ${JSON.stringify(event)}\n\n`, {
						headers: { "Content-Type": "text/event-stream" },
					}),
			);
			expect((await runSearchQuery({ query: "test" }, undefined, context("openai-codex"))).isError).toBe(true);
		}
	});
	it("rejects Anthropic cached and unsupported Codex budgets before requesting", async () => {
		let calls = 0;
		using _hook = hookFetch(() => {
			calls++;
			throw new Error("must not dispatch");
		});
		expect((await runSearchQuery({ query: "test", mode: "cached" }, undefined, context("anthropic"))).isError).toBe(
			true,
		);
		expect((await runSearchQuery({ query: "test", max_uses: 1 }, undefined, context("openai-codex"))).isError).toBe(
			true,
		);
		expect(calls).toBe(0);
	});
});

it("maps the selected Anthropic budget contract and refuses insufficient output budgets", async () => {
	const ctx = context("anthropic");
	const active = {
		...ctx.getModel!()!,
		thinking: createThinkingConfig(["low", "medium", "high"], "anthropic-budget-effort"),
	};
	ctx.getModel = () => active;
	ctx.settings = { get: () => undefined, getGroup: () => ({ high: 2048 }) } as any;
	let calls = 0;
	let body: any;
	using _hook = hookFetch((_url, init) => {
		calls++;
		body = JSON.parse(String(init?.body));
		return Response.json(anthropic([useBlock, resultBlock, textBlock]));
	});
	const result = await runSearchQuery({ query: "Bun 2021", max_tokens: 4096 }, undefined, ctx);
	expect(result.isError).not.toBe(true);
	expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
	expect(body.output_config.effort).toBe("high");
	expect((await runSearchQuery({ query: "Bun 2021", max_tokens: 1024 }, undefined, ctx)).isError).toBe(true);
	expect(calls).toBe(1);
});

it("keeps the Anthropic HTTP identity with partial budget errors", async () => {
	using _hook = hookFetch(() =>
		Response.json(
			anthropic([
				useBlock,
				resultBlock,
				{
					type: "web_search_tool_result",
					content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
				},
			]),
			{ headers: { "request-id": "req_anthropic_partial" } },
		),
	);
	const result = await runSearchQuery({ query: "test", max_uses: 1 }, undefined, context("anthropic"));
	expect(result.isError).toBe(true);
	expect(result.details.response.httpRequestId).toBe("req_anthropic_partial");
	expect(result.details.response.sources).toHaveLength(1);
});
it("rejects malformed Anthropic responses without response identity", async () => {
	using _hook = hookFetch(() => Response.json(anthropic([useBlock, resultBlock, textBlock], { id: undefined })));
	const result = await runSearchQuery({ query: "test" }, undefined, context("anthropic"));
	expect(result.isError).toBe(true);
});

it("rejects missing or null Anthropic completion markers while retaining partial sources", async () => {
	for (const stop_reason of [null, undefined]) {
		using _hook = hookFetch(() => Response.json(anthropic([useBlock, resultBlock, textBlock], { stop_reason })));
		const result = await runSearchQuery({ query: "test" }, undefined, context("anthropic"));
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("did not complete");
		expect(result.details.response.sources).toHaveLength(1);
	}
});
