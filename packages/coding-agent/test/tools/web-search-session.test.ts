import { afterEach, describe, expect, it, vi } from "bun:test";
import { adaptSchemaForStrict, type Model, validateToolArguments } from "@f5-sales-demo/pi-ai";
import { hookFetch } from "@f5-sales-demo/pi-utils";
import type { CustomToolContext } from "../../src/extensibility/custom-tools/types";
import type { ToolSession } from "../../src/tools";
import { getSearchTools, runSearchQuery, SearchTool, webSearchCustomTool } from "../../src/web/search/index";
import { getSearchProvider } from "../../src/web/search/provider";

function model(provider = "litellm", api = "openai-responses"): Model {
	return {
		id: "active-model",
		name: "Active",
		provider,
		api,
		baseUrl: "https://gateway.example/openai/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	} as Model;
}
function session(initial = model(), config: Record<string, unknown> = {}): ToolSession {
	let active = initial;
	return {
		getModel: () => active,
		getThinkingLevel: () => "high",
		getSessionId: () => "test-session",
		modelRegistry: {
			getApiKey: async () => "test-key",
			find: (provider: string, id: string) =>
				provider === "anthropic" && id === "override-model" ? model("anthropic", "anthropic-messages") : undefined,
		},
		settings: {
			get: (key: string) =>
				config[key] ??
				{ "providers.webSearch": "auto", "web_search.enabled": true, "web_search.mode": "live" }[key],
		},
		setModel: (next: Model) => {
			active = next;
		},
	} as unknown as ToolSession;
}
function response(overrides: Record<string, unknown> = {}) {
	return {
		id: "resp_test",
		status: "completed",
		model: "active-model",
		usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
		output: [
			{
				type: "web_search_call",
				id: "ws_test",
				status: "completed",
				action: {
					type: "search",
					queries: ["Bun release"],
					sources: [{ type: "url", url: "https://bun.sh/blog", title: "Bun" }],
				},
			},
			{
				type: "message",
				status: "completed",
				content: [
					{
						type: "output_text",
						text: "Bun release",
						annotations: [
							{ type: "url_citation", url: "https://bun.sh/blog", title: "Bun", start_index: 0, end_index: 3 },
						],
					},
				],
			},
		],
		...overrides,
	};
}
afterEach(() => vi.restoreAllMocks());

describe("session-aware web search", () => {
	it("omits incidental invalid output and inactive image settings before validating a natural text search", async () => {
		const ctx = session();
		const manager = {
			getBranch: () => [
				{ id: "turn", type: "message", message: { role: "user", content: "Give me two official sources." } },
			],
		};
		(ctx as any).getSessionManager = () => manager;
		let body: any;
		using _hook = hookFetch((_url, init) => {
			body = JSON.parse(String(init?.body));
			return Response.json(response());
		});
		const result = await new SearchTool(ctx).execute("search", {
			query: "Bun releases",
			limit: 2,
			allowed_domains: ["bun.sh"],
			max_tokens: 0,
			image_settings: { max_results: 0, caption: false },
		});
		expect(body.max_output_tokens).toBeUndefined();
		expect(body.tools[0].image_settings).toBeUndefined();
		expect(body.tools[0].filters.allowed_domains).toEqual(["bun.sh"]);
		expect(result.details?.sourceLimit).toBe(2);
	});
	for (const entry of ["built-in", "SDK custom"] as const) {
		it(`advertises only supported OpenAI controls on the ${entry} tool after model changes`, () => {
			const ctx = session();
			const tool = entry === "built-in" ? new SearchTool(ctx) : getSearchTools(ctx)[0];
			const properties = () => adaptSchemaForStrict(tool.parameters, true).schema.properties;
			expect(properties()).toHaveProperty("recency");
			expect(properties()).toHaveProperty("max_uses");
			expect(properties()).not.toHaveProperty("num_search_results");
			expect(properties()).toHaveProperty("blocked_domains");
			expect(properties()).toHaveProperty("search_content_types");
			expect(properties()).toHaveProperty("return_token_budget");
			expect(properties()).not.toHaveProperty("temperature");
			const argumentsWithNull = { query: "Bun releases", recency: "year", limit: null };
			expect(
				validateToolArguments(tool, {
					type: "toolCall",
					id: "fixture",
					name: tool.name,
					arguments: argumentsWithNull,
				}),
			).toEqual({ query: "Bun releases", recency: "year" });
			(ctx as any).setModel({ ...model(), reasoning: false });
			expect(properties()).toHaveProperty("temperature");
			(ctx as any).setModel(model("anthropic", "anthropic-messages"));
			expect(properties()).toHaveProperty("blocked_domains");
			expect(properties()).toHaveProperty("anthropic_tool_version");
			expect(properties()).not.toHaveProperty("search_content_types");
		});
	}
	it("follows OpenAI with Anthropic credentials and domain/location/budget parameters", async () => {
		const ctx = session({ ...model(), headers: { "X-Gateway": "selected" } });
		let request: any;
		using _hook = hookFetch((url, init) => {
			request = { url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
			return Response.json(response());
		});
		const result = await runSearchQuery(
			{
				query: "Bun 2021 and 2024",
				allowed_domains: ["bun.sh"],
				user_location: { type: "approximate", country: "CA" },
				max_uses: 2,
			},
			undefined,
			ctx,
		);
		expect(result.isError).not.toBe(true);
		expect(result.details.response.provider).toBe("openai");
		expect(request.url).toBe("https://gateway.example/openai/v1/responses");
		expect(request.headers.get("X-Gateway")).toBe("selected");
		expect(request.headers.get("Authorization")).toBe("Bearer test-key");
		expect(request.body.model).toBe("active-model");
		expect(JSON.stringify(request.body.input)).toContain("Bun 2021 and 2024");
		expect(request.body.reasoning.effort).toBe("high");
		expect(request.body.max_tool_calls).toBe(2);
		expect(request.body.tools[0]).toMatchObject({
			type: "web_search",
			external_web_access: true,
			filters: { allowed_domains: ["bun.sh"] },
			user_location: { type: "approximate", country: "CA" },
		});
		expect(result.details.response.citations?.[0].url).toBe("https://bun.sh/blog");
		expect(result.details.response.requestId).toBe("resp_test");
	});
	it("keeps an agent text search when the model adds inactive image settings", async () => {
		let body: any;
		using _hook = hookFetch((_url, init) => {
			body = JSON.parse(String(init?.body));
			return Response.json(response());
		});
		const tool = new SearchTool(session());
		for (const max_results of [1, 0]) {
			const result = await tool.execute("tool-call", {
				query: "Log4Shell CVE-2021-44228",
				search_content_types: ["text"],
				image_settings: { max_results, caption: false },
			});
			expect(body.tools[0].search_content_types).toEqual(["text"]);
			expect(body.tools[0].image_settings).toBeUndefined();
			expect(result.details?.response.parameterNotice).toContain("image_settings");
			expect(String((result.content[0] as any).text)).toContain("image_settings");
		}
	});
	it("treats a model-supplied zero search cap as omitted while keeping CLI validation strict", async () => {
		let body: any;
		using _hook = hookFetch((_url, init) => {
			body = JSON.parse(String(init?.body));
			return Response.json(response());
		});
		const result = await new SearchTool(session()).execute("tool-call", { query: "Log4Shell", max_uses: 0 });
		expect(body.max_tool_calls).toBeUndefined();
		expect(result.details?.response.parameterNotice).toContain("max_uses=0");
		expect(String((result.content[0] as any).text)).toContain("max_uses=0");
		const cli = await runSearchQuery({ query: "Log4Shell", max_uses: 0 }, undefined, session());
		expect(cli.isError).toBe(true);
	});
	it("sends documented OpenAI image controls and preserves structured image results", async () => {
		let body: any;
		using _hook = hookFetch((_url, init) => {
			body = JSON.parse(String(init?.body));
			const payload = response();
			(payload.output[0] as any).results = [
				{
					type: "image_result",
					image_url: "https://images.example/photo.jpg",
					source_website_url: "https://example.com/gallery",
					thumbnail_url: "https://images.example/thumb.jpg",
					caption: "Bridge at dusk",
					image_width: 1200,
					image_height: 800,
				},
			];
			return Response.json(payload);
		});
		const result = await runSearchQuery(
			{
				query: "bridge photo",
				search_context_size: "high",
				return_token_budget: "unlimited",
				search_content_types: ["image", "text"],
				image_settings: { max_results: 3, caption: true },
				blocked_domains: ["spam.example"],
				no_location_default: true,
			},
			undefined,
			session(),
		);
		expect(result.isError).not.toBe(true);
		expect(body.tools[0]).toMatchObject({
			search_context_size: "high",
			return_token_budget: "unlimited",
			search_content_types: ["image", "text"],
			image_settings: { max_results: 3, caption: true },
			filters: { blocked_domains: ["spam.example"] },
			user_location: { type: "approximate" },
		});
		expect(body.include).toContain("web_search_call.results");
		expect(result.details.response.images?.[0]).toMatchObject({
			imageUrl: "https://images.example/photo.jpg",
			sourceUrl: "https://example.com/gallery",
			caption: "Bridge at dusk",
			width: 1200,
			height: 800,
		});
	});
	it("accepts image-only OpenAI results and keeps images outside the text-source limit", async () => {
		using _hook = hookFetch(() =>
			Response.json(
				response({
					output: [
						{
							type: "web_search_call",
							id: "ws_images",
							status: "completed",
							action: { type: "search", query: "bridge" },
							results: [
								{ type: "image_result", image_url: "https://images.example/one.jpg", image_height: 800 },
								{ type: "image_result", image_url: "https://images.example/two.jpg", caption: "Second" },
							],
						},
					],
				}),
			),
		);
		const result = await runSearchQuery(
			{ query: "bridge", search_content_types: ["image"], limit: 1 },
			undefined,
			session(),
		);
		expect(result.isError).not.toBe(true);
		expect(result.details.response.sources).toEqual([]);
		expect(result.details.response.images).toHaveLength(2);
		expect(result.details.response.images?.[0]).toMatchObject({
			imageUrl: "https://images.example/one.jpg",
			height: 800,
		});
		expect(result.content[0].text).toContain("## Images");
	});
	it("caps displayed images when the provider returns more than image_settings.max_results", async () => {
		let body: any;
		using _hook = hookFetch((_url, init) => {
			body = JSON.parse(String(init?.body));
			return Response.json(
				response({
					output: [
						{
							type: "web_search_call",
							id: "ws_images",
							status: "completed",
							action: { type: "search" },
							results: [
								{ type: "image_result", image_url: "https://images.example/one.jpg" },
								{ type: "image_result", image_url: "https://images.example/two.jpg" },
								{ type: "image_result", image_url: "https://images.example/three.jpg" },
							],
						},
					],
				}),
			);
		});
		const result = await runSearchQuery(
			{ query: "eclipse", search_content_types: ["image"], image_settings: { max_results: 2 } },
			undefined,
			session(),
		);
		expect(result.isError).not.toBe(true);
		expect(body.tools[0].image_settings).toEqual({ max_results: 2 });
		expect(result.details.response.images?.map(image => image.imageUrl)).toEqual([
			"https://images.example/one.jpg",
			"https://images.example/two.jpg",
		]);
		expect(result.content[0].text).not.toContain("three.jpg");
	});
	it("does not promote an OpenAI image call without a call identity", async () => {
		using _hook = hookFetch(() =>
			Response.json(
				response({
					output: [
						{
							type: "web_search_call",
							id: "",
							status: "completed",
							action: { type: "search" },
							results: [{ type: "image_result", image_url: "https://images.example/unbound.jpg" }],
						},
					],
				}),
			),
		);
		const result = await runSearchQuery({ query: "bridge", search_content_types: ["image"] }, undefined, session());
		expect(result.isError).toBe(true);
		expect(result.details.response.images).toBeUndefined();
	});
	it("keeps completed OpenAI image evidence in a later partial failure", async () => {
		using _hook = hookFetch(() =>
			Response.json(
				response({
					status: "incomplete",
					output: [
						{
							type: "web_search_call",
							id: "ws_partial_image",
							status: "completed",
							action: { type: "search" },
							results: [
								{ type: "image_result", image_url: "https://images.example/partial.jpg" },
								{ type: "image_result", image_url: "https://images.example/extra.jpg" },
							],
						},
					],
				}),
			),
		);
		const result = await runSearchQuery(
			{ query: "bridge", search_content_types: ["image"], image_settings: { max_results: 1 } },
			undefined,
			session(),
		);
		expect(result.isError).toBe(true);
		expect(result.details.response.images).toHaveLength(1);
		expect(result.content[0].text).not.toContain("extra.jpg");
		expect(result.content[0].text).toContain("Partial results:");
		expect(result.content[0].text).toContain("https://images.example/partial.jpg");
	});
	it("sends an explicit empty OpenAI location without changing a literal query", async () => {
		let body: any;
		using _hook = hookFetch((_url, init) => {
			body = JSON.parse(String(init?.body));
			return Response.json(response());
		});
		const result = await runSearchQuery(
			{ query: "Bun 2021", user_location: { type: "approximate" } },
			undefined,
			session(),
		);
		expect(result.isError).not.toBe(true);
		expect(body.tools[0].user_location).toEqual({ type: "approximate" });
		expect(body.input).toBe("Bun 2021");
	});
	it("validates OpenAI image, location and reasoning options before dispatch", async () => {
		let calls = 0;
		using _hook = hookFetch(() => {
			calls++;
			throw new Error("must not dispatch");
		});
		for (const params of [
			{ search_content_types: [] },
			{ search_content_types: ["text"], image_settings: { max_results: 2 } },
			{ search_content_types: ["image"], image_settings: { max_results: 0 } },
			{ allowed_domains: ["docs.example"], blocked_domains: ["spam.example"] },
			{ no_location_default: true, user_location: { type: "approximate", country: "CA" } },
		] as const) {
			const result = await runSearchQuery({ query: "Bun", ...params } as any, undefined, session());
			expect(result.isError).toBe(true);
		}
		const result = await runSearchQuery(
			{ query: "Bun", return_token_budget: "unlimited" },
			undefined,
			session({ ...model(), reasoning: false }),
		);
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("reasoning");
		expect(calls).toBe(0);
	});
	for (const config of [{ "web_search.enabled": false }, { "web_search.mode": "disabled" }]) {
		it(`makes no backend request when disabled ${JSON.stringify(config)}`, async () => {
			let calls = 0;
			using _hook = hookFetch(() => {
				calls++;
				throw new Error("must not dispatch");
			});
			const result = await runSearchQuery({ query: "test", mode: "live" }, undefined, session(model(), config));
			expect(result.isError).toBe(true);
			expect(calls).toBe(0);
		});
	}
	it("requires an active model in automatic mode", async () => {
		const result = await runSearchQuery({ query: "test" });
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("active model");
	});
	it("does not fall through an unavailable explicit adapter", async () => {
		const adapter = getSearchProvider("exa");
		vi.spyOn(adapter, "isAvailable").mockReturnValue(false);
		const other = vi.spyOn(getSearchProvider("anthropic"), "search");
		const result = await runSearchQuery({ query: "test", provider: "exa" }, undefined, session());
		expect(result.isError).toBe(true);
		expect(other).not.toHaveBeenCalled();
	});
	it("requires a qualified registered model for incompatible hosted overrides", async () => {
		const result = await runSearchQuery({ query: "test", provider: "anthropic" }, undefined, session());
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("web_search.model");
	});
	it("rejects unknown or unregistered overrides", async () => {
		const result = await runSearchQuery({ query: "test", searchModel: "anthropic/missing" }, undefined, session());
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("registered");
	});
	it("uses cache-only wire format", async () => {
		let body: any;
		using _hook = hookFetch((_url, init) => {
			body = JSON.parse(String(init?.body));
			return Response.json(response());
		});
		const result = await runSearchQuery({ query: "test", mode: "cached" }, undefined, session());
		expect(result.isError).not.toBe(true);
		expect(body.tools[0].external_web_access).toBe(false);
		expect(result.details.response.mode).toBe("cached");
	});
	for (const entry of ["built-in", "SDK custom"] as const) {
		it.each([
			["year", "  Official Bun releases  "],
			["day", "Bun updates"],
			["week", "Bun updates"],
			["month", "Bun history in September 2023"],
			["omitted", "Bun documentation"],
		] as const)(`${entry} OpenAI search with recency %s preserves the literal query %s`, async (period, query) => {
			const recency = period === "omitted" ? undefined : period;
			const ctx = session(model(), { "web_search.mode": "cached" });
			const customContext = {
				model: ctx.getModel?.(),
				modelRegistry: ctx.modelRegistry,
				settings: ctx.settings,
				sessionManager: { getSessionId: () => "test-session" },
			} as unknown as CustomToolContext;
			const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
			using _hook = hookFetch((url, init) => {
				requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
				return Response.json(response(), { headers: { "x-request-id": "req_test" } });
			});
			const args = { query, recency, allowed_domains: ["bun.sh"] };
			const pending =
				entry === "built-in"
					? new SearchTool(ctx).execute("search", args)
					: webSearchCustomTool.execute("search", args, undefined, customContext);
			const [outcome] = await Promise.allSettled([pending]);
			expect(requests).toHaveLength(1);
			if (outcome.status === "rejected") throw outcome.reason;
			const result = outcome.value;
			const { url, body } = requests[0];
			expect(url).toBe("https://gateway.example/openai/v1/responses");
			expect(body).toMatchObject({
				model: "active-model",
				input: query,
				tools: [{ type: "web_search", external_web_access: false, filters: { allowed_domains: ["bun.sh"] } }],
			});
			expect(body).not.toHaveProperty("recency");
			expect((body.tools as unknown[])[0]).not.toHaveProperty("recency");
			expect(result.details?.response.citations?.[0].url).toBe("https://bun.sh/blog");
			expect(result.details?.response.httpRequestId).toBe("req_test");
			const resultText = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
			expect(resultText).toContain("## Citations");
			if (recency) {
				expect(body.instructions).toContain(`past ${recency}`);
				expect(body.instructions).toContain("Explicit dates in the query take precedence");
				expect(body.instructions).toContain("verifiable");
				expect(body.instructions).toContain("older background");
				expect(resultText).toContain(`Date guidance · past ${recency} (best effort)`);
			} else {
				expect(body.instructions).not.toContain("Explicit dates in the query take precedence");
				expect(resultText).not.toContain("Date guidance");
			}
		});
	}
	it.each(["brave", "perplexity", "tavily"] as const)("forwards recency to the %s adapter", async provider => {
		const adapter = getSearchProvider(provider);
		vi.spyOn(adapter, "isAvailable").mockReturnValue(true);
		const search = vi.spyOn(adapter, "search").mockResolvedValue({ provider, sources: [] });
		const tool = new SearchTool(session(model(), { "providers.webSearch": provider }));
		const result = await tool.execute("search", { query: "Bun announcements", recency: "week" });
		expect(search).toHaveBeenCalledTimes(1);
		expect(search).toHaveBeenCalledWith(expect.objectContaining({ recency: "week" }));
		expect(result.details?.response.dateGuidance).toBeUndefined();
	});
	it("rejects indexed public Responses and strict query recency before dispatch", async () => {
		let calls = 0;
		using _hook = hookFetch(() => {
			calls++;
			throw new Error("must not dispatch");
		});
		const indexed = await runSearchQuery({ query: "test", mode: "indexed" }, undefined, session());
		expect(indexed.details.error).toContain("indexed");
		const query = await runSearchQuery({ query: "test", recency: "week" }, undefined, session());
		expect(query.details.error).toContain("OpenAI does not support the recency parameter");
		expect(calls).toBe(0);
	});
	it("rejects ordinary completions and incomplete search responses", async () => {
		for (const payload of [
			response({ output: [response().output[1]] }),
			response({ status: "incomplete" }),
			response({ status: "failed", error: { message: "capability rejected" } }),
			{ nonsense: true },
		]) {
			using _hook = hookFetch(() => Response.json(payload));
			const result = await runSearchQuery({ query: "test" }, undefined, session());
			expect(result.isError).toBe(true);
		}
	});
	it("resolves current model on every tool invocation", async () => {
		const ctx = session();
		const tool = new SearchTool(ctx);
		const seen: string[] = [];
		using _hook = hookFetch((_url, init) => {
			seen.push(JSON.parse(String(init?.body)).model);
			return Response.json(response());
		});
		await tool.execute("one", { query: "one" });
		(ctx as any).setModel({ ...model(), id: "next-model" });
		await tool.execute("two", { query: "two" });
		expect(seen).toEqual(["active-model", "next-model"]);
	});
	it("isolates simultaneous sessions", async () => {
		const seen: string[] = [];
		using _hook = hookFetch((_url, init) => {
			seen.push(JSON.parse(String(init?.body)).model);
			return Response.json(response());
		});
		await Promise.all(
			["first", "second"].map(id => runSearchQuery({ query: id }, undefined, session({ ...model(), id }))),
		);
		expect(seen.sort()).toEqual(["first", "second"]);
	});
	it("preserves cancellation", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(runSearchQuery({ query: "test" }, controller.signal, session())).rejects.toThrow();
	});
});

it("keeps mixed partial/budget errors as errors even when the response claims completion", async () => {
	using _hook = hookFetch(() => Response.json(response({ error: { code: "max_uses_exceeded" } })));
	const result = await runSearchQuery({ query: "test" }, undefined, session());
	expect(result.isError).toBe(true);
	expect(result.details.error).toContain("max_uses_exceeded");
	expect(result.details.response.sources).toHaveLength(1);
});
it("captures headers before an asynchronous credential lookup", async () => {
	const active = { ...model(), headers: { "X-Snapshot": "initial" } };
	const ctx = session(active);
	let release!: () => void;
	let started!: () => void;
	const barrier = new Promise<void>(resolve => {
		release = resolve;
	});
	const admission = new Promise<void>(resolve => {
		started = resolve;
	});
	ctx.modelRegistry!.getApiKey = async () => {
		started();
		await barrier;
		return "test-key";
	};
	const headers: Array<string | null> = [];
	using _hook = hookFetch((_url, init) => {
		headers.push(new Headers(init?.headers).get("X-Snapshot"));
		return Response.json(response());
	});
	const pending = runSearchQuery({ query: "test" }, undefined, ctx);
	await admission;
	active.headers["X-Snapshot"] = "changed";
	release();
	await pending;
	expect(headers).toEqual(["initial"]);
	await runSearchQuery({ query: "next" }, undefined, ctx);
	expect(headers).toEqual(["initial", "changed"]);
});

it("preserves the OpenAI HTTP request identity on provider errors without retry", async () => {
	let requests = 0;
	using _hook = hookFetch(() => {
		requests++;
		return Response.json(
			{ error: { message: "Search unavailable", code: "rate_limit_exceeded" } },
			{ status: 429, headers: { "x-request-id": "req_http_error" } },
		);
	});
	const result = await runSearchQuery({ query: "test" }, undefined, session());
	expect(result.isError).toBe(true);
	expect(result.details.response.httpRequestId).toBe("req_http_error");
	expect(requests).toBe(1);
});

it("sends documented OpenAI blocked domains without provider fallback", async () => {
	let calls = 0;
	let body: any;
	using _hook = hookFetch((_url, init) => {
		calls++;
		body = JSON.parse(String(init?.body));
		return Response.json(response());
	});
	const result = await runSearchQuery({ query: "test", blocked_domains: ["example.com"] }, undefined, session());
	expect(result.isError).not.toBe(true);
	expect(body.tools[0].filters).toEqual({ blocked_domains: ["example.com"] });
	expect(calls).toBe(1);
});

it("keeps the HTTP identity on incomplete OpenAI search responses", async () => {
	using _hook = hookFetch(() =>
		Response.json(response({ status: "incomplete" }), { headers: { "x-request-id": "req_partial" } }),
	);
	const result = await runSearchQuery({ query: "test" }, undefined, session());
	expect(result.isError).toBe(true);
	expect(result.details.response.httpRequestId).toBe("req_partial");
	expect(result.details.response.sources).toHaveLength(1);
});

it("describes why an OpenAI search ended and retains partial evidence", async () => {
	for (const [reason, label] of [
		["max_output_tokens", "output token limit reached"],
		["content_filter", "content filter ended the response"],
	] as const) {
		using _hook = hookFetch(() => Response.json(response({ status: "incomplete", incomplete_details: { reason } })));
		const result = await runSearchQuery({ query: "Bun" }, undefined, session());
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain(label);
		expect(result.details.error).toContain("Partial evidence is retained");
		expect(result.details.response.sources).toHaveLength(1);
	}
});

it("keeps explicit OpenAI output caps and omits unrequested tool caps", async () => {
	const budgets: (number | undefined)[] = [];
	using _hook = hookFetch((_url, init) => {
		budgets.push(JSON.parse(String(init?.body)).max_output_tokens);
		return Response.json(response());
	});
	const args = { query: "Bun release", max_tokens: 1600 };
	for (const content of [
		"Search for the current Bun release.",
		"Search for the current Bun release with at most 1600 output tokens.",
	]) {
		const ctx = session();
		ctx.getSessionManager = () =>
			({
				getBranch: () => [{ type: "message", message: { role: "user", content } }],
			}) as unknown as ReturnType<NonNullable<ToolSession["getSessionManager"]>>;
		const result = await new SearchTool(ctx).execute("tool-call", args);
		if (!content.includes("tokens"))
			expect(result.details?.response.parameterNotice).toContain("Ignored model-supplied max_tokens");
	}
	await runSearchQuery(args, undefined, session());
	expect(budgets).toEqual([undefined, 1600, 1600]);
});

it("reports the exhausted Responses tool cap and retains only completed evidence", async () => {
	let requests = 0;
	let body: any;
	using _hook = hookFetch((_url, init) => {
		requests++;
		body = JSON.parse(String(init?.body));
		const base = response();
		return Response.json(
			response({
				output: [
					base.output[0],
					{
						type: "web_search_call",
						id: "ws_ignored",
						status: "searching",
						action: {
							type: "open_page",
							url: "https://ignored.example",
							sources: [{ url: "https://ignored.example" }],
						},
					},
					base.output[1],
				],
			}),
			{ headers: { "x-request-id": "req_cap" } },
		);
	});
	const result = await runSearchQuery({ query: "Bun", max_uses: 1 }, undefined, session());
	expect(result.isError).toBe(true);
	expect(result.details.error).toContain("max_uses=1");
	expect(result.details.error).toContain("uncompleted tool attempt");
	expect(result.details.response.requestId).toBe("resp_test");
	expect(result.details.response.httpRequestId).toBe("req_cap");
	expect(result.details.response.searchCallIds).toEqual(["ws_test"]);
	expect(result.details.response.usage?.searchRequests).toBe(1);
	expect(result.details.response.searchQueries).toEqual(["Bun release"]);
	expect(result.details.response.sources.map(s => s.url)).toEqual(["https://bun.sh/blog"]);
	expect(result.content[0].text).toContain("Partial results:");
	expect(body.max_tool_calls).toBe(1);
	expect(requests).toBe(1);
});
it("does not diagnose a tool cap without the exact completed budget boundary", async () => {
	for (const [max_uses, top, pending] of [
		[undefined, "completed", "searching"],
		[2, "completed", "searching"],
		[1, "incomplete", "searching"],
		[1, "completed", "failed"],
	] as const) {
		using _hook = hookFetch(() => {
			const base = response();
			return Response.json(
				response({
					status: top,
					output: [
						base.output[0],
						{
							type: "web_search_call",
							id: "ws_pending",
							status: pending,
							action: { type: "open_page", url: "https://bun.sh" },
						},
						base.output[1],
					],
				}),
			);
		});
		const result = await runSearchQuery({ query: "Bun", max_uses }, undefined, session());
		expect(result.isError).toBe(true);
		expect(result.details.error).not.toContain("max_uses=");
	}
});
it("counts completed page opens against the Responses tool cap", async () => {
	using _hook = hookFetch(() => {
		const base = response();
		return Response.json(
			response({
				output: [
					base.output[0],
					{
						type: "web_search_call",
						id: "ws_page",
						status: "completed",
						action: { type: "open_page", url: "https://bun.sh" },
					},
					{
						type: "web_search_call",
						id: "ws_ignored",
						status: "in_progress",
						action: { type: "find_in_page", url: "https://bun.sh" },
					},
					base.output[1],
				],
			}),
		);
	});
	const result = await runSearchQuery({ query: "Bun", max_uses: 2 }, undefined, session());
	expect(result.isError).toBe(true);
	expect(result.details.error).toContain("max_uses=2");
	expect(result.details.response.searchCallIds).toEqual(["ws_test", "ws_page"]);
	expect(result.details.response.usage?.searchRequests).toBe(1);
});
it("does not diagnose malformed or explicitly failed trailing tool attempts as a cap", async () => {
	for (const pending of [
		{ type: "web_search_call", status: "searching", action: { type: "search" } },
		{ type: "web_search_call", id: "ws_pending", status: "searching", action: { type: "unknown" } },
		{
			type: "web_search_call",
			id: "ws_pending",
			status: "searching",
			error: { code: "search_error" },
			action: { type: "search" },
		},
	]) {
		using _hook = hookFetch(() => {
			const base = response();
			return Response.json(response({ output: [base.output[0], pending, base.output[1]] }));
		});
		const result = await runSearchQuery({ query: "Bun", max_uses: 1 }, undefined, session());
		expect(result.isError).toBe(true);
		expect(result.details.error).not.toContain("max_uses=");
	}
});

it("rejects a capped Responses envelope with no response identity", async () => {
	using _hook = hookFetch(() => {
		const base = response();
		return Response.json(
			response({
				id: null,
				output: [
					base.output[0],
					{ type: "web_search_call", id: "ws_pending", status: "searching", action: { type: "search" } },
					base.output[1],
				],
			}),
		);
	});
	const result = await runSearchQuery({ query: "Bun", max_uses: 1 }, undefined, session());
	expect(result.isError).toBe(true);
	expect(result.details.error).not.toContain("max_uses=");
});

it("trims partial OpenAI text sources to the requested limit", async () => {
	using _hook = hookFetch(() =>
		Response.json(
			response({
				status: "incomplete",
				output: [
					{
						type: "web_search_call",
						id: "ws_partial_sources",
						status: "completed",
						action: {
							type: "search",
							sources: [
								{ type: "url", url: "https://example.com/one", title: "One" },
								{ type: "url", url: "https://example.com/two", title: "Two" },
							],
						},
					},
				],
			}),
		),
	);
	const result = await runSearchQuery({ query: "test", limit: 1 }, undefined, session());
	expect(result.isError).toBe(true);
	expect(result.details.sourceLimit).toBe(1);
	expect(result.details.response.sources).toHaveLength(1);
	expect(result.content[0].text).toContain("https://example.com/one");
	expect(result.content[0].text).not.toContain("https://example.com/two");
});

for (const path of ["built-in", "SDK custom"] as const) {
	for (const explicit of [false, true]) {
		it(`${path} ${explicit ? "honors explicit" : "ignores incidental model"} action caps for ordinary one-sentence requests`, async () => {
			const userText = explicit
				? "Use web_search with at most one provider action for Log4Shell."
				: "Use web_search for Log4Shell sources from multiple sites; answer in one sentence.";
			const manager = {
				getSessionId: () => "test-session",
				getBranch: () => [
					{
						type: "message",
						message: { role: "user", content: [{ type: "text", text: "Earlier: max_uses=1." }] },
					},
					{ type: "message", message: { role: "assistant", content: [] } },
					{ type: "message", message: { role: "user", content: [{ type: "text", text: userText }] } },
					{ type: "message", message: { role: "assistant", content: [] } },
				],
			};
			const ctx = session();
			(ctx as any).getSessionManager = () => manager;
			const customContext = {
				model: ctx.getModel?.(),
				modelRegistry: ctx.modelRegistry,
				settings: ctx.settings,
				sessionManager: manager,
			} as unknown as CustomToolContext;
			let body: any;
			using _hook = hookFetch((_url, init) => {
				body = JSON.parse(String(init?.body));
				return Response.json(response());
			});
			const args = { query: "Log4Shell", max_uses: 1 };
			const result =
				path === "built-in"
					? await new SearchTool(ctx).execute("search", args)
					: await webSearchCustomTool.execute("search", args, undefined, customContext);
			expect(body.max_tool_calls).toBe(explicit ? 1 : undefined);
			if (explicit) expect(result.details?.response.parameterNotice ?? "").not.toContain("max_uses");
			else expect(result.details?.response.parameterNotice).toContain("Ignored model-supplied max_uses=1");
		});
	}
}

it("rejects an oversized distinct Responses domain list before authentication or dispatch", async () => {
	const ctx = session();
	const lookups = vi.spyOn(ctx.modelRegistry!, "getApiKey");
	let requests = 0;
	using _hook = hookFetch(() => {
		requests++;
		return Response.json(response());
	});
	const domains = Array.from({ length: 101 }, (_, index) => `site${index}.example`);
	const result = await runSearchQuery({ query: "test", allowed_domains: domains }, undefined, ctx);
	expect(result.details.status).toBe("rejected");
	expect(result.details.error).toContain("at most 100 distinct domains");
	expect(requests).toBe(0);
	expect(lookups).not.toHaveBeenCalled();
	expect(
		(
			await runSearchQuery(
				{ query: "test", allowed_domains: [...domains.slice(0, 100), "SITE0.EXAMPLE"] },
				undefined,
				ctx,
			)
		).isError,
	).toBeUndefined();
	expect(requests).toBe(1);
});

it("rejects scope-changing corrections and resets the rejection on the next user turn", async () => {
	const ctx = session(model("anthropic", "anthropic-messages"));
	let id = "turn-with-conflict";
	const manager = {
		getBranch: () => [{ id, type: "message", message: { role: "user", content: "Only Bun and exclude Wikipedia." } }],
	};
	(ctx as any).getSessionManager = () => manager;
	const tool = new SearchTool(ctx);
	let requests = 0;
	using _hook = hookFetch(() => {
		requests++;
		return Response.json(response());
	});
	const allowed = { query: "Bun", allowed_domains: ["bun.sh"] };
	await expect(tool.execute("first", { ...allowed, blocked_domains: ["wikipedia.org"] })).rejects.toThrow("either");
	await expect(tool.execute("correction", allowed)).rejects.toThrow("changed the original search scope");
	await expect(tool.execute("repeat", allowed)).rejects.toThrow("already rejected a correction");
	expect(requests).toBe(0);
	id = "next-user-turn";
	(ctx as any).setModel(model());
	expect((await tool.execute("next", allowed)).details?.status).toBe("completed");
	expect(requests).toBe(1);
});

it("reports a completed text search as partial when requested images are missing", async () => {
	using _hook = hookFetch(() => Response.json(response()));
	const result = await runSearchQuery(
		{ query: "Two pictures", search_content_types: ["image", "text"] },
		undefined,
		session(),
	);
	expect(result.details.status).toBe("partial");
	expect(result.details.error).toContain("no structured image results");
	expect(result.content[0].text).toContain("Partial results:");
});

it("reports throttling after one request and accepts the next valid search", async () => {
	let requests = 0;
	using _hook = hookFetch(() => {
		requests++;
		return requests === 1
			? Response.json({ error: { message: "quota", code: "rate_limit" } }, { status: 429 })
			: Response.json(response());
	});
	const ctx = session();
	const result = await runSearchQuery({ query: "Bun" }, undefined, ctx);
	expect(result.details.status).toBe("failed");
	expect(result.details.error).toContain("rate limited (429)");
	expect(requests).toBe(1);
	expect((await runSearchQuery({ query: "Bun" }, undefined, ctx)).details.status).toBe("completed");
	expect(requests).toBe(2);
});

it("does not dispatch a repeat of an upstream-invalid tool request in the same turn", async () => {
	const ctx = session();
	let id = "invalid-turn";
	const manager = {
		getBranch: () => [
			{ id, type: "message", message: { role: "user", content: "Find Bun releases only on bun.sh." } },
		],
	};
	(ctx as any).getSessionManager = () => manager;
	const tool = new SearchTool(ctx);
	let requests = 0;
	using _hook = hookFetch(() => {
		requests++;
		return requests === 1
			? Response.json({ error: { message: "invalid tool options", code: "invalid_request" } }, { status: 400 })
			: Response.json(response());
	});
	const args = { query: "Bun releases", allowed_domains: ["bun.sh"] };
	await expect(tool.execute("first", args)).rejects.toThrow("rejected the request");
	await expect(tool.execute("repeat", args)).rejects.toThrow("already rejected these parameters");
	expect(requests).toBe(1);
	id = "later-turn";
	expect((await tool.execute("later", args)).details?.status).toBe("completed");
	expect(requests).toBe(2);
});

it("reports the explicit output cap when an incomplete Responses envelope omits its stop reason", async () => {
	using _hook = hookFetch(() => Response.json(response({ status: "incomplete" })));
	const result = await runSearchQuery({ query: "Bun", max_tokens: 1 }, undefined, session());
	expect(result.details.status).toBe("partial");
	expect(result.details.error).toContain("did not complete (incomplete)");
	expect(result.details.error).toContain("Requested max_output_tokens=1");
	expect(result.details.error).not.toContain("output token limit reached");
});

it("distinguishes multiple query strings from one completed Responses action", async () => {
	using _hook = hookFetch(() => {
		const payload = response();
		payload.output[0].action!.queries = ["Bun release date", "Bun release notes", "Bun release status"];
		return Response.json(payload);
	});
	const result = await runSearchQuery({ query: "Bun", max_uses: 1 }, undefined, session());
	expect(result.details.status).toBe("completed");
	expect(result.content[0].text).toContain("Completed provider search actions: 1");
	expect(result.content[0].text).toContain("Search query strings: 3");
});

it("rejects an explicit budget below the effective LiteLLM Sol output floor", async () => {
	const ctx = session({ ...model(), id: "gpt-6.2-sol" });
	const tool = new SearchTool(ctx);
	expect(tool.parameters.properties.max_tokens.description).toContain("At least 16 tokens");
	const caps: number[] = [];
	using _hook = hookFetch((_url, init) => {
		caps.push(JSON.parse(String(init?.body)).max_output_tokens);
		return Response.json(response());
	});
	const rejected = await runSearchQuery({ query: "Bun", max_tokens: 15 }, undefined, ctx);
	expect(rejected.details.status).toBe("rejected");
	expect(rejected.details.error).toContain("at least 16 output tokens");
	expect(rejected.content[0].text).toContain("No provider search ran");
	expect(caps).toEqual([]);
	for (const max_tokens of [16, 17])
		expect((await runSearchQuery({ query: "Bun", max_tokens }, undefined, ctx)).details.status).toBe("completed");
	expect(caps).toEqual([16, 17]);
});
