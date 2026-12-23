import { describe, expect, test, vi } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ABLITERATION_DEFAULT_MODEL,
	ABLITERATION_ROUTE_IDS,
	ABLITERATION_ROUTES,
	type AbliterationRoute,
	AuthStorage,
	abliterationFetch,
	abliterationModelManagerOptions,
	abliterationReasoning,
	type Context,
	completeSimple,
	countAbliterationMessageTokens,
	type Effort,
	type Model,
	ReasoningEffort,
	resolveProviderModels,
	type ToolCall,
	Type,
	writeModelCache,
} from "../src";
import { canonicalizeOAuthProviderId } from "../src/utils/oauth/types";

test("a rejected Abliteration replacement key leaves the stored project key intact", async () => {
	const dir = mkdtempSync(join(tmpdir(), "xcsh-abliteration-login-"));
	const auth = await AuthStorage.create(join(dir, "auth.db"));
	const fetchMock = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(Response.json({ error: { code: "invalid_api_key" } }, { status: 401 }));
	try {
		await auth.set("abliteration", { type: "api_key", key: "synthetic-stored" });
		await expect(
			auth.login("abliteration", {
				onAuth: () => {},
				onPrompt: async () => "synthetic-replacement",
			}),
		).rejects.toMatchObject({ status: 401, code: "invalid_api_key" });
		expect(await auth.getApiKey("abliteration")).toBe("synthetic-stored");
	} finally {
		fetchMock.mockRestore();
		auth.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("Abliteration provider", () => {
	test("keeps three model routes and one credential identity", () => {
		expect(Object.keys(ABLITERATION_ROUTES)).toEqual([
			"abliteration",
			"abliteration-responses",
			"abliteration-messages",
		]);
		for (const route of Object.keys(ABLITERATION_ROUTES) as Array<keyof typeof ABLITERATION_ROUTES>) {
			expect(canonicalizeOAuthProviderId(route)).toBe("abliteration");
			const options = abliterationModelManagerOptions(route, "synthetic-key");
			expect(options.providerId).toBe(route);
			expect(options.cacheNamespace).not.toContain("synthetic-key");
			expect(options.cacheNamespace).not.toBe(abliterationModelManagerOptions(route, "rotated-key").cacheNamespace);
			expect(options.staticModels).toEqual([]);
		}
	});
	test("maps reasoning to the selected model's supported wire effort", () => {
		expect(abliterationReasoning("abliterated-model-large-v2", "none")).toEqual({ effort: "low", hidden: true });
		expect(abliterationReasoning("abliterated-model", "max", "openai-responses")).toEqual({
			effort: "xhigh",
			hidden: false,
		});
		expect(abliterationReasoning("abliterated-model", "max", "openai-completions")).toEqual({
			effort: "max",
			hidden: false,
		});
		for (const { api } of Object.values(ABLITERATION_ROUTES)) {
			for (const [requested, effort] of [
				["none", "none"],
				["minimal", "low"],
				["medium", "high"],
				["xhigh", "high"],
				["max", "max"],
			] as const) {
				expect(abliterationReasoning("abliterated-model-large-flash-v2", requested, api)).toEqual({
					effort,
					hidden: requested === "none",
				});
			}
		}
		expect(abliterationReasoning("abliterated-model-large-flash", "xhigh")).toEqual({
			effort: "high",
			hidden: false,
		});
	});
});

const syntheticKey = "ak_fixture_do_not_display";
const text = "fixture answer";
const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" } as const;
const context: Context = {
	messages: [{ role: "user", content: [{ type: "text", text: "Call the echo tool." }, image], timestamp: 1 }],
	tools: [
		{
			name: "echo",
			description: "Echo a fixture value.",
			parameters: Type.Object({ value: Type.String() }, { additionalProperties: false }),
		},
	],
};
const schema = { type: "json_schema", schema: { type: "object", properties: { ok: { type: "boolean" } } } } as const;

function modelFor(route: AbliterationRoute) {
	const model: Model = {
		id: ABLITERATION_DEFAULT_MODEL,
		name: "Fixture Model",
		provider: route,
		...ABLITERATION_ROUTES[route],
		input: ["text", "image"],
		reasoning: true,
		contextWindow: 200_000,
		maxTokens: 8192,
		cost: { input: 2, output: 3, cacheRead: 0.2, cacheWrite: 2 },
	};
	return model;
}

test("excludes retired Abliterated Large from all live project catalogs", async () => {
	const activeIds = [
		"abliterated-model",
		"abliterated-model-large-flash",
		"abliterated-model-large-flash-v2",
		ABLITERATION_DEFAULT_MODEL,
	];
	const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async () =>
				Response.json({
					data: [...activeIds, "abliterated-model-large"].map(id => ({
						id,
						display_name: id,
						input_modalities: ["text"],
						context_length: 100_000,
						max_output_length: 4_000,
						is_ready: true,
						access: { available: true, locked: false },
					})),
				}),
			{ preconnect: fetch.preconnect },
		),
	);
	try {
		for (const route of ABLITERATION_ROUTE_IDS) {
			const catalog = await abliterationModelManagerOptions(route, syntheticKey).fetchDynamicModels?.();
			expect(catalog?.map(model => model.id)).toEqual(activeIds);
			const flashV2 = catalog?.find(model => model.id === "abliterated-model-large-flash-v2");
			expect(flashV2?.thinking).toMatchObject({ defaultLevel: "high" });
			expect(flashV2?.thinking?.supportedLevels).toContainEqual({
				effort: "medium",
				description: "Uses high reasoning",
			});
			const largeV2 = catalog?.find(model => model.id === ABLITERATION_DEFAULT_MODEL);
			expect(largeV2?.thinking?.supportedLevels).toContainEqual({
				effort: "xhigh",
				description: "Uses max reasoning",
			});
		}
	} finally {
		fetchMock.mockRestore();
	}
});

test("discards retired Abliteration entries from an older project cache on every route", async () => {
	const dir = mkdtempSync(join(tmpdir(), "xcsh-retired-abliteration-"));
	try {
		const cacheDbPath = join(dir, "models.db");
		for (const route of ABLITERATION_ROUTE_IDS) {
			const options = abliterationModelManagerOptions(route, syntheticKey);
			const supported = modelFor(route);
			writeModelCache(
				options.cacheNamespace!,
				Date.now(),
				[{ ...supported, id: "abliterated-model-large" }, supported],
				true,
				cacheDbPath,
			);
			const cached = await resolveProviderModels({ ...options, cacheDbPath }, "offline");
			expect(cached.models.map(model => model.id)).toEqual([ABLITERATION_DEFAULT_MODEL]);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("rejects direct requests for retired Abliterated Large before network access", async () => {
	let requests = 0;
	for (const route of ABLITERATION_ROUTE_IDS) {
		await expect(
			completeSimple({ ...modelFor(route), id: "abliterated-model-large" }, context, {
				apiKey: syntheticKey,
				fetch: async () => {
					requests++;
					return new Response(null, { status: 404 });
				},
			}),
		).rejects.toThrow(/retired/i);
	}
	expect(requests).toBe(0);
});

function sse(frames: Array<Record<string, unknown>>, eventNames: boolean, done = false): Response {
	const body = frames
		.map(frame => `${eventNames ? `event: ${frame.type}\n` : ""}data: ${JSON.stringify(frame)}\n\n`)
		.join("");
	return new Response(body + (done ? "data: [DONE]\n\n" : ""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function generation(route: AbliterationRoute, withTool: boolean): Response {
	if (route === "abliteration") {
		const delta = withTool
			? {
					tool_calls: [
						{
							index: 0,
							id: "call_echo",
							type: "function",
							function: { name: "echo", arguments: '{"value":"ok"}' },
						},
					],
				}
			: { content: text, reasoning_content: "synthetic hidden trace" };
		return sse(
			[
				{ id: "chat", choices: [{ index: 0, delta, finish_reason: null }] },
				{ id: "chat", choices: [{ index: 0, delta: {}, finish_reason: withTool ? "tool_calls" : "stop" }] },
				{
					id: "chat",
					choices: [],
					usage: {
						prompt_tokens: 10,
						completion_tokens: 3,
						total_tokens: 13,
						prompt_tokens_details: { cached_tokens: 4 },
					},
				},
			],
			false,
			true,
		);
	}
	if (route === "abliteration-responses") {
		const item = withTool
			? { id: "fc_echo", type: "function_call", call_id: "call_echo", name: "echo", arguments: "" }
			: { id: "msg_res", type: "message", role: "assistant", content: [] };
		const delta = withTool
			? { type: "response.function_call_arguments.delta", delta: '{"value":"ok"}' }
			: { type: "response.output_text.delta", delta: text };
		const complete = withTool
			? { ...item, arguments: '{"value":"ok"}' }
			: { ...item, content: [{ type: "output_text", text }] };
		return sse(
			[
				{ type: "response.output_item.added", output_index: 0, item },
				...(!withTool
					? [
							{
								type: "response.content_part.added",
								output_index: 0,
								content_index: 0,
								part: { type: "output_text", text: "" },
							},
						]
					: []),
				{ ...delta, output_index: 0, content_index: 0 },
				{ type: "response.output_item.done", output_index: 0, item: complete },
				{
					type: "response.completed",
					response: {
						id: "resp_synthetic",
						status: "completed",
						output: [complete],
						usage: {
							input_tokens: 10,
							output_tokens: 3,
							total_tokens: 13,
							input_tokens_details: { cached_tokens: 4 },
						},
					},
				},
			],
			true,
		);
	}
	const content = withTool
		? { type: "tool_use", id: "call_echo", name: "echo", input: {} }
		: { type: "text", text: "" };
	const delta = withTool ? { type: "input_json_delta", partial_json: '{"value":"ok"}' } : { type: "text_delta", text };
	return sse(
		[
			{
				type: "message_start",
				message: {
					id: "msg_ablit",
					model: ABLITERATION_DEFAULT_MODEL,
					usage: { input_tokens: 6, output_tokens: 0, cache_read_input_tokens: 4 },
				},
			},
			{ type: "content_block_start", index: 0, content_block: content },
			{ type: "content_block_delta", index: 0, delta },
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: withTool ? "tool_use" : "end_turn" },
				usage: { output_tokens: 3 },
			},
			{ type: "message_stop" },
		],
		true,
	);
}

for (const route of ABLITERATION_ROUTE_IDS) {
	test(`${route} streams a tool round trip, with image input and cache billing`, async () => {
		const model = modelFor(route);
		const requests: Record<string, any>[] = [];
		const fetcher = async (target: string | URL | Request, init?: RequestInit) => {
			const url = new URL(target instanceof Request ? target.url : target);
			const headers = new Headers(init?.headers);
			expect(url.origin).toBe("https://api.abliteration.ai");
			expect(headers.get("x-abliteration-session-id")).toBe("fixture-session");
			expect(headers.get("authorization") ?? headers.get("x-api-key")).toContain(syntheticKey);
			expect(init?.redirect).toBe("error");
			requests.push(JSON.parse(String(init?.body)));
			return generation(route, requests.length === 1);
		};
		const options = {
			apiKey: syntheticKey,
			sessionId: "fixture-session",
			fetch: fetcher,
			reasoning: ReasoningEffort.None as Effort,
		};
		const first = await completeSimple(model, context, options);
		expect(first).toMatchObject({
			provider: route,
			stopReason: "toolUse",
			usage: { input: 6, output: 3, cacheRead: 4, totalTokens: 13 },
		});
		const call = first.content.find((block): block is ToolCall => block.type === "toolCall");
		expect(call).toMatchObject({ name: "echo", arguments: { value: "ok" } });
		if (!call) throw new Error("Expected the echo tool");
		const result = await completeSimple(
			model,
			{
				...context,
				messages: [
					...context.messages,
					first,
					{
						role: "toolResult",
						toolCallId: call.id,
						toolName: call.name,
						content: [{ type: "text", text: "tool output fixture" }],
						isError: false,
						timestamp: 2,
					},
				],
			},
			{
				...options,
				outputFormat: schema,
				...(route === "abliteration-messages" ? { abliterationWebFetch: { maxUses: 1 } } : {}),
			},
		);
		expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text }] });
		expect(JSON.stringify(requests[0])).toContain(image.data);
		expect(JSON.stringify(requests[1])).toContain("tool output fixture");
		expect(JSON.stringify(requests[1])).toContain("json_schema");
		if (route === "abliteration") {
			expect(requests[0]).toMatchObject({ include_reasoning: false });
			expect(requests[1]).toMatchObject({ reasoning_effort: "low", prompt_cache_key: "fixture-session" });
			expect(requests[1]).not.toHaveProperty("include_reasoning");
			expect(requests[1].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: call.id });
		} else if (route === "abliteration-responses") {
			expect(requests[1]).toMatchObject({ store: false, reasoning: { effort: "low" }, include_reasoning: false });
			expect(requests[1]).not.toHaveProperty("previous_response_id");
			expect(requests[1].input.at(-1)).toMatchObject({
				type: "function_call_output",
				output: "tool output fixture",
			});
		} else {
			expect(requests[1]).toMatchObject({
				thinking: { type: "adaptive", display: "omitted" },
				output_config: { effort: "low" },
			});
			expect(requests[1].tools.at(-1)).toMatchObject({ type: "web_fetch_2025_03_05", max_uses: 1 });
			expect(JSON.stringify(requests[1].messages)).toContain("tool_result");
		}
	});

	test(`${route} sanitizes provider policy, auth, credits and rate-limit errors`, async () => {
		for (const [status, code] of [
			[401, "invalid_api_key"],
			[402, "insufficient_credits"],
			[403, "policy_violation"],
			[429, "rate_limit_exceeded"],
		] as const) {
			let calls = 0;
			const failure = await completeSimple(modelFor(route), context, {
				apiKey: syntheticKey,
				maxRetries: 0,
				fetch: async () => {
					calls++;
					return Response.json({ error: { code, message: syntheticKey } }, { status });
				},
			});
			expect(failure).toMatchObject({ stopReason: "error", providerFailureCode: code });
			expect(failure.errorMessage).not.toContain(syntheticKey);
			expect(calls).toBe(1);
		}
	});

	test(`${route} preserves a terminal policy failure delivered within the stream`, async () => {
		const error = { code: "policy_violation", type: "policy_error", message: syntheticKey };
		const fetcher = async () =>
			route === "abliteration-responses"
				? sse([{ type: "response.failed", response: { status: "failed", error } }], true)
				: sse([{ type: "error", error }], route === "abliteration-messages");
		const output = await completeSimple(modelFor(route), context, { apiKey: syntheticKey, fetch: fetcher });
		expect(output).toMatchObject({ stopReason: "error", providerFailureCode: "policy_violation" });
		expect(output.errorMessage).not.toContain(syntheticKey);
	});

	test(`${route} reports cancellation while retaining the route identity`, async () => {
		const controller = new AbortController();
		controller.abort();
		const cancelled = await completeSimple(modelFor(route), context, {
			apiKey: syntheticKey,
			signal: controller.signal,
			fetch: async () => {
				throw new Error("Cancelled requests should not reach fetch");
			},
		});
		expect(cancelled).toMatchObject({ provider: route, stopReason: "aborted" });
	});
}

test("Messages token counting uses the fixed vendor host and omits generation controls", async () => {
	const model = modelFor("abliteration-messages") as Model<"anthropic-messages">;
	const result = await countAbliterationMessageTokens(model, context, {
		apiKey: syntheticKey,
		fetch: async (target, init) => {
			expect(String(target)).toBe("https://api.abliteration.ai/v1/messages/count_tokens");
			expect(new Headers(init?.headers).get("x-api-key")).toBe(syntheticKey);
			const payload = JSON.parse(String(init?.body));
			expect(payload).toHaveProperty("messages");
			expect(payload).not.toHaveProperty("stream");
			expect(payload).not.toHaveProperty("max_tokens");
			return Response.json({ input_tokens: 17 });
		},
	});
	expect(result).toBe(17);
	await expect(
		countAbliterationMessageTokens({ ...model, baseUrl: "https://other.invalid" }, context),
	).rejects.toThrow("endpoint");
	await expect(abliterationFetch()("https://other.invalid/v1/models")).rejects.toThrow("api.abliteration.ai");
});
