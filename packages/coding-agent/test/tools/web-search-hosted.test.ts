import { describe, expect, it, spyOn } from "bun:test";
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
	it("keeps literal site operators from expanding an explicit native allowlist", async () => {
		let body: any;
		using _hook = hookFetch((_url, init) => {
			body = JSON.parse(String(init?.body));
			return Response.json(anthropic([useBlock, { ...resultBlock, tool_use_id: "srv_test" }, textBlock]));
		});
		const result = await runSearchQuery(
			{ query: "Bun site:other.example", allowed_domains: ["bun.sh", "BUN.SH"] },
			undefined,
			context("anthropic"),
		);
		expect(result.isError).not.toBe(true);
		expect(body.tools[0].allowed_domains).toEqual(["bun.sh"]);
		expect(body.tools[0].max_uses).toBeUndefined();
		expect(body.messages[0].content).toBe("Bun site:other.example");
	});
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
	it("continues paused Anthropic search with unchanged encrypted blocks and tool choices", async () => {
		const pausedContent = [
			useBlock,
			{ ...resultBlock, content: [{ ...resultBlock.content[0], encrypted_content: "opaque-search" }] },
		];
		const requests: any[] = [];
		using _hook = hookFetch((_url, init) => {
			requests.push(JSON.parse(String(init?.body)));
			return Response.json(
				requests.length === 1
					? anthropic(pausedContent, { stop_reason: "pause_turn", container: { id: "container_test" } })
					: anthropic([
							useBlock,
							{ ...resultBlock, content: [{ ...resultBlock.content[0], url: "https://bun.sh/docs" }] },
							textBlock,
						]),
			);
		});
		const result = await runSearchQuery(
			{
				query: "Bun docs",
				anthropic_tool_version: "20260318",
				anthropic_dynamic_filtering: false,
				anthropic_response_inclusion: "full",
			},
			undefined,
			context("anthropic"),
		);
		expect(result.isError).not.toBe(true);
		expect(requests).toHaveLength(2);
		expect(requests[0].tools[0]).toMatchObject({
			type: "web_search_20260318",
			allowed_callers: ["direct"],
			response_inclusion: "full",
		});
		expect(requests[1].tools).toEqual(requests[0].tools);
		expect(requests[1].messages[1]).toEqual({ role: "assistant", content: pausedContent });
		expect(requests[1].container).toBe("container_test");
		expect(result.details.response.sources.map(source => source.url)).toEqual([
			"https://bun.sh",
			"https://bun.sh/docs",
		]);
	});
	for (const [version, dynamic, inclusion, caller] of [
		["20250305", false, undefined, undefined],
		["20260209", false, undefined, "direct"],
		["20260209", true, undefined, "code_execution_20260120"],
		["20260318", false, "full", "direct"],
		["20260318", true, "excluded", "code_execution_20260120"],
	] as const) {
		it(`sends Anthropic ${version} ${dynamic ? "dynamic" : "direct"} controls`, async () => {
			let tool: any;
			using _hook = hookFetch((_url, init) => {
				tool = JSON.parse(String(init?.body)).tools[0];
				return Response.json(anthropic([useBlock, resultBlock, textBlock]));
			});
			const result = await runSearchQuery(
				{
					query: "Bun",
					anthropic_tool_version: version,
					anthropic_dynamic_filtering: dynamic,
					anthropic_response_inclusion: inclusion,
				},
				undefined,
				context("anthropic"),
			);
			expect(result.isError).not.toBe(true);
			expect(tool.type).toBe(`web_search_${version}`);
			expect(tool.allowed_callers).toEqual(caller ? [caller] : undefined);
			expect(tool.response_inclusion).toBe(version === "20260318" ? inclusion : undefined);
		});
	}
	it("keeps site: literal with a native Anthropic blocklist", async () => {
		let body: any;
		using _hook = hookFetch((_url, init) => {
			body = JSON.parse(String(init?.body));
			return Response.json(anthropic([useBlock, resultBlock, textBlock]));
		});
		const result = await runSearchQuery(
			{ query: "site:docs.example Bun", blocked_domains: ["spam.example"] },
			undefined,
			context("anthropic"),
		);
		expect(result.isError).not.toBe(true);
		expect(body.messages[0].content).toBe("site:docs.example Bun");
		expect(body.tools[0].blocked_domains).toEqual(["spam.example"]);
		expect(body.tools[0].allowed_domains).toBeUndefined();
	});
	it("resolves Anthropic settings on each invocation and honors an explicit override", async () => {
		const selected = { version: "20260318", dynamic: true, inclusion: "excluded" };
		const ctx = context("anthropic");
		ctx.settings = {
			get: (key: string) =>
				(
					({
						"web_search.anthropic.tool_version": selected.version,
						"web_search.anthropic.dynamic_filtering": selected.dynamic,
						"web_search.anthropic.response_inclusion": selected.inclusion,
					}) as Record<string, unknown>
				)[key],
		} as any;
		const tools: any[] = [];
		using _hook = hookFetch((_url, init) => {
			tools.push(JSON.parse(String(init?.body)).tools[0]);
			return Response.json(anthropic([useBlock, resultBlock, textBlock]));
		});
		expect((await runSearchQuery({ query: "Bun" }, undefined, ctx)).isError).not.toBe(true);
		selected.dynamic = false;
		expect(
			(await runSearchQuery({ query: "Bun", anthropic_response_inclusion: "full" }, undefined, ctx)).isError,
		).not.toBe(true);
		expect(tools[0]).toMatchObject({
			type: "web_search_20260318",
			allowed_callers: ["code_execution_20260120"],
			response_inclusion: "excluded",
		});
		expect(tools[1]).toMatchObject({
			type: "web_search_20260318",
			allowed_callers: ["direct"],
			response_inclusion: "full",
		});
	});
	it("rejects incompatible Anthropic tool controls before transport", async () => {
		let calls = 0;
		using _hook = hookFetch(() => {
			calls++;
			throw new Error("must not dispatch");
		});
		for (const params of [
			{ anthropic_tool_version: "20250305", anthropic_dynamic_filtering: true },
			{ anthropic_tool_version: "20260209", anthropic_response_inclusion: "excluded" },
			{ allowed_domains: ["docs.example"], blocked_domains: ["spam.example"] },
			{ search_content_types: ["image"] },
		] as const) {
			const result = await runSearchQuery({ query: "Bun", ...params } as any, undefined, context("anthropic"));
			expect(result.isError).toBe(true);
		}
		expect(calls).toBe(0);
	});
	it("retains completed Anthropic evidence when a later continuation is rejected", async () => {
		let calls = 0;
		using _hook = hookFetch(() => {
			calls++;
			return calls === 1
				? Response.json(anthropic([useBlock, resultBlock], { stop_reason: "pause_turn" }), {
						headers: { "request-id": "req_first" },
					})
				: Response.json(
						{ error: { type: "invalid_request_error" } },
						{ status: 400, headers: { "request-id": "req_second" } },
					);
		});
		const result = await runSearchQuery({ query: "Bun" }, undefined, context("anthropic"));
		expect(result.isError).toBe(true);
		expect(result.details.response.sources[0]?.url).toBe("https://bun.sh");
		expect(result.details.response.httpRequestId).toBe("req_second");
		expect(calls).toBe(2);
	});
	it("surfaces a safe feature-specific Anthropic gateway rejection and nested request ID", async () => {
		const nested = {
			type: "error",
			error: { type: "invalid_request_error", message: "web_search_20260209 not supported in your workspace." },
			request_id: "req_fixture_nested",
		};
		using _hook = hookFetch(() =>
			Response.json(
				{
					error: {
						type: "invalid_request_error",
						message: `litellm.BadRequestError: Azure_aiException - ${JSON.stringify(nested)}\n\nLiteLLM: fallback details`,
					},
				},
				{ status: 400 },
			),
		);
		const result = await runSearchQuery(
			{ query: "Bun", anthropic_tool_version: "20260209" },
			undefined,
			context("anthropic"),
		);
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("web_search_20260209 not supported in your workspace");
		expect(result.details.error).not.toContain("LiteLLM");
		expect(result.details.response.httpRequestId).toBe("req_fixture_nested");
	});
	it("surfaces a safe Anthropic dynamic-filtering capability rejection", async () => {
		const nested = {
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "code_execution, web_search_20260209 not supported in your workspace.",
			},
			request_id: "req_dynamic_fixture",
		};
		using _hook = hookFetch(() =>
			Response.json(
				{
					error: {
						type: "invalid_request_error",
						message: `litellm.BadRequestError: Azure_aiException - ${JSON.stringify(nested)}`,
					},
				},
				{ status: 400 },
			),
		);
		const result = await runSearchQuery(
			{ query: "Bun", anthropic_tool_version: "20260209", anthropic_dynamic_filtering: true },
			undefined,
			context("anthropic"),
		);
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("code_execution, web_search_20260209 not supported in your workspace");
		expect(result.details.response.httpRequestId).toBe("req_dynamic_fixture");
	});
	it("does not echo untrusted gateway URLs or credentials from a rejected option", async () => {
		const nested = { error: { message: "web_search_20260209 rejected at https://private.example/key=sk-fixture" } };
		using _hook = hookFetch(() =>
			Response.json(
				{ error: { type: "invalid_request_error", message: `Gateway failure: ${JSON.stringify(nested)}` } },
				{ status: 400 },
			),
		);
		const result = await runSearchQuery(
			{ query: "Bun", anthropic_tool_version: "20260209" },
			undefined,
			context("anthropic"),
		);
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("400; invalid_request_error");
		expect(result.details.error).not.toContain("private.example");
		expect(result.details.error).not.toContain("sk-fixture");
	});
	for (const [name, failure] of [
		["transport", new Error("synthetic network failure")],
		["timeout", new DOMException("synthetic deadline", "TimeoutError")],
	] as const) {
		it(`retains completed Anthropic evidence after a continuation ${name}`, async () => {
			let calls = 0;
			using _hook = hookFetch(() => {
				calls++;
				if (calls === 1) return Response.json(anthropic([useBlock, resultBlock], { stop_reason: "pause_turn" }));
				throw failure;
			});
			const result = await runSearchQuery({ query: "Bun" }, undefined, context("anthropic"));
			expect(result.isError).toBe(true);
			expect(result.details.response.sources[0]?.url).toBe("https://bun.sh");
			expect(result.details.error).toContain(name);
			expect(result.details.error).not.toContain("synthetic");
			expect(calls).toBe(2);
		});
	}
	it("reports nested Anthropic code execution tool errors with completed evidence", async () => {
		using _hook = hookFetch(() =>
			Response.json(
				anthropic([
					useBlock,
					resultBlock,
					{
						type: "code_execution_tool_result",
						content: { type: "code_execution_tool_result_error", error_code: "execution_failed" },
					},
					textBlock,
				]),
			),
		);
		const result = await runSearchQuery(
			{ query: "Bun", anthropic_tool_version: "20260209", anthropic_dynamic_filtering: true },
			undefined,
			context("anthropic"),
		);
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("execution_failed");
		expect(result.details.response.sources[0]?.url).toBe("https://bun.sh");
	});
	it("matches an Anthropic result to a search started before pause_turn", async () => {
		let calls = 0;
		using _hook = hookFetch(() => {
			calls++;
			return Response.json(
				calls === 1
					? anthropic([useBlock], {
							stop_reason: "pause_turn",
							usage: {
								input_tokens: 10,
								output_tokens: 5,
								server_tool_use: { web_search_requests: 0 },
							},
						})
					: anthropic([{ ...resultBlock, tool_use_id: "srv_test" }, textBlock]),
			);
		});
		const result = await runSearchQuery({ query: "Bun" }, undefined, context("anthropic"));
		expect(result.isError).not.toBe(true);
		expect(result.details.response.sources.map(source => source.url)).toEqual(["https://bun.sh"]);
		expect(result.details.response.usage?.searchRequests).toBe(1);
		expect(calls).toBe(2);
	});
	it("rejects an unmatched Anthropic result without promoting its source", async () => {
		using _hook = hookFetch(() =>
			Response.json(anthropic([useBlock, { ...resultBlock, tool_use_id: "unknown_use" }, textBlock])),
		);
		const result = await runSearchQuery({ query: "Bun" }, undefined, context("anthropic"));
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("unmatched");
		expect(result.details.response.sources).toEqual([]);
	});
	it("does not promote an Anthropic result whose server call has no identity", async () => {
		using _hook = hookFetch(() =>
			Response.json(
				anthropic([
					{ type: "server_tool_use", name: "web_search", input: { query: "Bun" } },
					resultBlock,
					textBlock,
				]),
			),
		);
		const result = await runSearchQuery({ query: "Bun" }, undefined, context("anthropic"));
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("identity");
		expect(result.details.response.sources).toEqual([]);
	});
	it("does not count an incomplete Anthropic search attempt as completed", async () => {
		using _hook = hookFetch(() => Response.json(anthropic([useBlock, textBlock], { stop_reason: "max_tokens" })));
		const result = await runSearchQuery({ query: "Bun" }, undefined, context("anthropic"));
		expect(result.isError).toBe(true);
		expect(result.details.response.usage?.searchRequests).toBe(0);
		expect(result.details.response.searchQueries).toBeUndefined();
	});
	it("completes an Anthropic search after five pause turns", async () => {
		const urls = Array.from({ length: 6 }, (_, index) => `https://bun.sh/docs/${index}`);
		const parts = urls.map((url, index) => {
			const id = `srv_pause_${index}`;
			return [
				{ ...useBlock, id },
				{
					...resultBlock,
					tool_use_id: id,
					content: [{ ...resultBlock.content[0], url }],
				},
			];
		});
		const requests: any[] = [];
		const signals: (AbortSignal | null | undefined)[] = [];
		using _hook = hookFetch((_url, init) => {
			const index = requests.length;
			requests.push(JSON.parse(String(init?.body)));
			signals.push(init?.signal);
			return Response.json(
				anthropic(index === 5 ? [...parts[index], textBlock] : parts[index], {
					stop_reason: index === 5 ? "end_turn" : "pause_turn",
					container: { id: "container_test" },
				}),
			);
		});
		const result = await runSearchQuery(
			{ query: "Bun", max_tokens: 512, max_uses: 6 },
			undefined,
			context("anthropic"),
		);
		expect(result.isError).not.toBe(true);
		expect(result.details.response.usage?.searchRequests).toBe(6);
		expect(result.details.response.sources.slice(0, urls.length).map(source => source.url)).toEqual(urls);
		expect(result.details.response.citations?.[0]?.url).toBe("https://bun.sh");
		expect(requests).toHaveLength(6);
		expect(signals[0]).toBeInstanceOf(AbortSignal);
		for (const [index, request] of requests.entries()) {
			expect(request.max_tokens).toBe(512);
			expect(request.tools).toEqual(requests[0].tools);
			expect(request.tools[0].max_uses).toBe(6);
			expect(signals[index]).toBe(signals[0]);
			expect(request.messages.slice(1)).toEqual(
				parts.slice(0, index).map(content => ({ role: "assistant", content })),
			);
			if (index > 0) expect(request.container).toBe("container_test");
		}
	});
	it("stops at the shared search deadline and preserves completed Anthropic evidence", async () => {
		const deadline = new AbortController();
		const timeout = spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
		let calls = 0;
		using _hook = hookFetch(() => {
			calls++;
			deadline.abort(new DOMException("fixture timeout", "TimeoutError"));
			return Response.json(anthropic([useBlock, resultBlock], { stop_reason: "pause_turn" }), {
				headers: { "request-id": "req_paused" },
			});
		});
		try {
			const result = await runSearchQuery({ query: "Bun" }, undefined, context("anthropic"));
			expect(result.isError).toBe(true);
			expect(result.details.error).toBe("Web search timed out.");
			expect(result.details.status).toBe("partial");
			expect(result.details.response.sources[0]?.url).toBe("https://bun.sh");
			expect(result.details.response.httpRequestId).toBe("req_paused");
			expect(calls).toBe(1);
		} finally {
			timeout.mockRestore();
		}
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

it("enforces Anthropic 20250305 location boundaries before hosted dispatch", async () => {
	const ctx = context("anthropic");
	let requests = 0;
	using _hook = hookFetch(() => {
		requests++;
		return Response.json(anthropic([useBlock, { ...resultBlock, tool_use_id: "srv_test" }, textBlock]));
	});
	for (const field of ["city", "region"] as const) {
		const query = (value: string) =>
			runSearchQuery({ query: "Bun", user_location: { type: "approximate", [field]: value } }, undefined, ctx);
		expect((await query("a")).details.status).toBe("completed");
		expect((await query("a".repeat(255))).details.status).toBe("completed");
		const invalid = await query("a".repeat(256));
		expect(invalid.details.status).toBe("rejected");
		expect(invalid.details.error).toContain(`user_location.${field} accepts at most 255 characters`);
	}
	const badZone = await runSearchQuery(
		{ query: "Bun", user_location: { type: "approximate", timezone: "A".repeat(63) } },
		undefined,
		ctx,
	);
	expect(badZone.details.status).toBe("rejected");
	expect(badZone.details.error).toContain("IANA timezone");
	expect(requests).toBe(4);
});
