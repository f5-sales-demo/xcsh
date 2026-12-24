import { afterEach, describe, expect, it } from "bun:test";
import { Type } from "@sinclair/typebox";
import { getBundledModel } from "../src/models";
import { convertMessages, detectCompat, streamOpenAICompletions } from "../src/providers/openai-completions";
import type { AssistantMessage, Context, Model, OpenAICompat } from "../src/types";

const originalFetch = global.fetch;

afterEach(() => {
	global.fetch = originalFetch;
});

function createAbortedSignal(): AbortSignal {
	const controller = new AbortController();
	controller.abort();
	return controller.signal;
}

function toObject(value: unknown): object | null {
	return typeof value === "object" && value !== null ? value : null;
}

function getNestedObject(value: unknown, key: string): object | null {
	const obj = toObject(value);
	if (!obj) return null;
	return toObject(Reflect.get(obj, key));
}

function getNestedBoolean(value: unknown, key: string): boolean | undefined {
	const obj = toObject(value);
	if (!obj) return undefined;
	const property = Reflect.get(obj, key);
	return typeof property === "boolean" ? property : undefined;
}

function createSseResponse(events: unknown[]): Response {
	const payload = `${events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}`).join("\n\n")}\n\n`;
	return new Response(payload, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function createMockFetch(events: unknown[]): typeof fetch {
	async function mockFetch(_input: string | URL | Request, _init?: RequestInit): Promise<Response> {
		return createSseResponse(events);
	}

	return Object.assign(mockFetch, { preconnect: originalFetch.preconnect });
}

function baseContext(): Context {
	return {
		messages: [
			{
				role: "user",
				content: "hello",
				timestamp: Date.now(),
			},
		],
	};
}

describe("openai-completions compatibility", () => {
	it("omits the xcsh intent field on fresh and resumed Flash V2 requests", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			id: "abliterated-model-large-flash-v2",
			provider: "abliteration",
			baseUrl: "https://api.abliteration.ai/v1",
			api: "openai-completions",
		};
		const systemPrompt =
			"Use Bash when needed.\n\n<intent-field>\nSet `_i` to the tool intent.\n</intent-field>\n\nKeep the answer concise.";
		const tools = [
			{
				name: "bash",
				description: "Run the fixture",
				parameters: Type.Object({ _i: Type.String(), command: Type.String() }),
			},
		];
		const initial: Context = { ...baseContext(), systemPrompt, tools };
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "fixture-call",
					name: "bash",
					arguments: { _i: "Inspecting fixture", command: "printf fixture" },
				},
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		};
		const resumed: Context = {
			...initial,
			messages: [
				...initial.messages,
				assistant,
				{
					role: "toolResult",
					toolCallId: "fixture-call",
					toolName: "bash",
					content: [{ type: "text", text: "fixture" }],
					isError: false,
					timestamp: 2,
				},
			],
		};
		const original = JSON.stringify(resumed);
		const send = async (selected: typeof model, context: Context) => {
			let payload: unknown;
			await streamOpenAICompletions(selected, context, {
				apiKey: "fixture-key",
				fetch: createMockFetch(["[DONE]"]),
				onPayload: body => {
					payload = body;
				},
			}).result();
			expect(payload).toBeDefined();
			return JSON.stringify(payload);
		};
		for (const context of [initial, resumed]) {
			const wire = await send(model, context);
			expect(wire).not.toContain('"_i"');
			expect(wire).not.toContain("Inspecting fixture");
			expect(wire).not.toContain("<intent-field>");
			expect(wire).toContain('"required":["command"]');
			expect(wire).toContain("Keep the answer concise.");
		}
		expect(await send(model, resumed)).toContain("printf fixture");
		expect(await send({ ...model, id: "abliterated-model-large-flash" }, resumed)).toContain("Inspecting fixture");
		expect(JSON.stringify(resumed)).toBe(original);
	});

	it("serializes image input for the bundled LiteLLM GPT-5.6 Sol model", () => {
		const bundled = getBundledModel("litellm", "gpt-5.6-sol");
		if (bundled.api !== "openai-completions") throw new Error("GPT-5.6 Sol must use Chat Completions");
		const model = bundled as Model<"openai-completions">;
		const messages = convertMessages(
			model,
			{
				messages: [
					{
						role: "user",
						content: [
							{ type: "image", data: "c3ludGhldGljLWltYWdl", mimeType: "image/png" },
							{ type: "text", text: "Read the synthetic code." },
						],
						timestamp: Date.now(),
					},
				],
			},
			detectCompat(model),
		);

		const user = messages.find(message => message.role === "user");
		expect(Array.isArray(user?.content)).toBe(true);
		expect(user?.content).toContainEqual({
			type: "image_url",
			image_url: { url: "data:image/png;base64,c3ludGhldGljLWltYWdl" },
		});
	});

	it("serializes assistant text content as a plain string", () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			api: "openai-completions",
		};
		const compat = {
			supportsStore: true,
			supportsMidConvoSystemMessages: false,
			supportsMidConvoToolChanges: false,
			supportsTemperature: true,
			supportsDeveloperRole: true,
			supportsReasoningEffort: true,
			reasoningEffortMap: {},
			supportsUsageInStreaming: true,
			supportsFinishReason: true,
			supportsToolChoice: true,
			maxTokensField: "max_completion_tokens",
			requiresToolResultName: false,
			requiresAssistantAfterToolResult: false,
			requiresThinkingAsText: false,
			requiresMistralToolIds: false,
			thinkingFormat: "openai",
			chatTemplateKwargs: {},
			chatTemplateArgs: {},
			thinkingTokenBudgetField: "thinking_token_budget",
			supportsThinkingTokenBudget: false,
			sendSessionAffinityHeaders: false,
			allowEmptySignature: false,
			supportsCacheControlOnTools: true,
			forceAdaptiveThinking: false,
			supportsOpenAIGrammarTools: false,
			reasoningContentField: "reasoning_content",
			requiresReasoningContentForToolCalls: false,
			requiresAssistantContentForToolCalls: false,
			openRouterRouting: {},
			vercelGatewayRouting: {},
			extraBody: {},
			supportsStrictMode: true,
			toolStrictMode: "none",
		} satisfies Required<OpenAICompat>;
		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "text", text: "hello" },
				{ type: "text", text: " world" },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const messages = convertMessages(model, { messages: [assistantMessage] }, compat);
		const assistant = messages.find(message => message.role === "assistant");
		expect(assistant).toBeDefined();
		if (assistant?.role !== "assistant") {
			throw new Error("assistant message missing");
		}
		expect(typeof assistant.content).toBe("string");
		expect(assistant.content).toBe("hello world");
	});

	it("reads usage from choice usage fallback", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			api: "openai-completions",
		};
		global.fetch = createMockFetch([
			{
				id: "chatcmpl-test",
				object: "chat.completion.chunk",
				created: 0,
				model: model.id,
				choices: [
					{
						index: 0,
						delta: { content: "Hello" },
						usage: {
							prompt_tokens: 12,
							completion_tokens: 3,
							prompt_tokens_details: { cached_tokens: 2 },
						},
					},
				],
			},
			{
				id: "chatcmpl-test",
				object: "chat.completion.chunk",
				created: 0,
				model: model.id,
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			},
			"[DONE]",
		]);

		const result = await streamOpenAICompletions(model, baseContext(), { apiKey: "test-key" }).result();
		expect(result.stopReason).toBe("stop");
		expect(result.usage.input).toBe(10);
		expect(result.usage.output).toBe(3);
		expect(result.usage.cacheRead).toBe(2);
		expect(result.usage.totalTokens).toBe(15);
	});

	it("maps qwen chat template reasoning into chat_template_kwargs", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			api: "openai-completions",
			reasoning: true,
			compat: {
				thinkingFormat: "qwen-chat-template",
			},
		};
		const { promise, resolve } = Promise.withResolvers<unknown>();
		streamOpenAICompletions(model, baseContext(), {
			apiKey: "test-key",
			reasoning: "high",
			signal: createAbortedSignal(),
			onPayload: payload => resolve(payload),
		});
		const payload = await promise;
		const chatTemplateArgs = getNestedObject(payload, "chat_template_kwargs");
		expect(getNestedBoolean(chatTemplateArgs, "enable_thinking")).toBe(true);
	});

	it("treats finish_reason end as stop", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			api: "openai-completions",
		};
		global.fetch = createMockFetch([
			{
				id: "chatcmpl-end",
				object: "chat.completion.chunk",
				created: 0,
				model: model.id,
				choices: [{ index: 0, delta: { content: "done" } }],
			},
			{
				id: "chatcmpl-end",
				object: "chat.completion.chunk",
				created: 0,
				model: model.id,
				choices: [{ index: 0, delta: {}, finish_reason: "end" }],
			},
			"[DONE]",
		]);

		const result = await streamOpenAICompletions(model, baseContext(), { apiKey: "test-key" }).result();
		expect(result.stopReason).toBe("stop");
		expect(result.content[0]).toMatchObject({ type: "text", text: "done" });
	});

	it("injects compat.extraBody into OpenAI payload", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			api: "openai-completions",
			compat: {
				extraBody: {
					gateway: "m1-01",
					controller: "mlx",
				},
			},
		};

		const { promise, resolve } = Promise.withResolvers<unknown>();
		global.fetch = createMockFetch(["[DONE]"]);
		streamOpenAICompletions(model, baseContext(), {
			apiKey: "test-key",
			signal: createAbortedSignal(),
			onPayload: payload => resolve(payload),
		});

		const payload = await promise;
		expect(payload).toEqual(
			expect.objectContaining({
				gateway: "m1-01",
				controller: "mlx",
			}),
		);
	});

	it("omits unsupported temperature from discovered GPT-5.6 Sol requests", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("litellm", "gpt-5.6-sol"),
			api: "openai-completions",
			compat: undefined,
		};
		const { promise, resolve } = Promise.withResolvers<unknown>();
		streamOpenAICompletions(model, baseContext(), {
			apiKey: "test-key",
			temperature: 0,
			signal: createAbortedSignal(),
			onPayload: payload => resolve(payload),
		});

		const payload = toObject(await promise);
		expect(payload).not.toBeNull();
		if (!payload) throw new Error("request payload missing");
		expect(Reflect.has(payload, "temperature")).toBe(false);
	});

	it("preserves explicit temperature for models that support it", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			api: "openai-completions",
		};
		const { promise, resolve } = Promise.withResolvers<unknown>();
		streamOpenAICompletions(model, baseContext(), {
			apiKey: "test-key",
			temperature: 0.25,
			signal: createAbortedSignal(),
			onPayload: payload => resolve(payload),
		});

		const payload = toObject(await promise);
		expect(payload).not.toBeNull();
		if (!payload) throw new Error("request payload missing");
		expect(Reflect.get(payload, "temperature")).toBe(0.25);
	});

	it("preserves the streamed reasoning field name for follow-up requests", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			api: "openai-completions",
		};
		global.fetch = createMockFetch([
			{
				id: "chatcmpl-reasoning-text",
				object: "chat.completion.chunk",
				created: 0,
				model: model.id,
				choices: [
					{
						index: 0,
						delta: { reasoning_text: "inspect tool output" },
					},
				],
			},
			{
				id: "chatcmpl-reasoning-text",
				object: "chat.completion.chunk",
				created: 0,
				model: model.id,
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			},
			"[DONE]",
		]);

		const result = await streamOpenAICompletions(model, baseContext(), { apiKey: "test-key" }).result();
		expect(result.content).toContainEqual({
			type: "thinking",
			thinking: "inspect tool output",
			thinkingSignature: "reasoning_text",
		});

		const messages = convertMessages(model, { messages: [result] }, detectCompat(model));
		const assistant = messages.find(message => message.role === "assistant");
		expect(assistant).toBeDefined();
		const assistantObject = toObject(assistant);
		expect(assistantObject).toBeDefined();
		expect(assistantObject ? Reflect.get(assistantObject, "reasoning_text") : undefined).toBe("inspect tool output");
		expect(assistantObject ? Reflect.get(assistantObject, "reasoning_content") : undefined).toBeUndefined();
	});
});

describe("kimi model detection via detectCompat", () => {
	function kimiOpenCodeModel(id: string): Model<"openai-completions"> {
		return {
			...getBundledModel("openai", "gpt-4o-mini"),
			api: "openai-completions",
			provider: "opencode-go",
			baseUrl: "https://opencode.ai/zen/go/v1",
			id,
			reasoning: true,
		};
	}

	it("requires reasoning_content for tool calls on kimi-k2.5 (opencode-go)", () => {
		const compat = detectCompat(kimiOpenCodeModel("kimi-k2.5"));
		expect(compat.requiresReasoningContentForToolCalls).toBe(true);
		expect(compat.requiresAssistantContentForToolCalls).toBe(true);
	});

	it("scopes malformed tool recovery to the next request while preserving valid calls", () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			id: "abliterated-model-large-flash-v2",
			provider: "abliteration",
			baseUrl: "https://api.abliteration.ai/v1",
			api: "openai-completions",
		};
		const malformed = '_i" string="true';
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "text",
					text: "Checking the fixtures.\n[A malformed tool name was rejected. Retry with an exact name from the available tools.] Retrying the read.",
				},
				{ type: "toolCall", id: "invalid", name: malformed, arguments: { path: "discarded-argument" } },
				{ type: "toolCall", id: "valid", name: "read", arguments: { path: "fixture.txt" } },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		};
		const context: Context = {
			systemPrompt: "Act on the fixture.",
			messages: [
				assistant,
				{
					role: "toolResult",
					toolCallId: "invalid",
					toolName: malformed,
					content: [{ type: "text", text: "discarded-result" }],
					isError: true,
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "valid",
					toolName: "read",
					content: [{ type: "text", text: "valid-result" }],
					isError: false,
					timestamp: 3,
				},
			],
		};
		const original = structuredClone(context);
		const projected = convertMessages(model, context, detectCompat(model));
		expect(projected).toEqual([
			{ role: "system", content: expect.stringMatching(/^Act on the fixture\.[\s\S]+malformed tool invocation/) },
			expect.objectContaining({
				role: "assistant",
				content: "Checking the fixtures.\nRetrying the read.",
				tool_calls: [
					expect.objectContaining({
						id: "valid",
						function: { name: "read", arguments: '{"path":"fixture.txt"}' },
					}),
				],
			}),
			expect.objectContaining({ role: "tool", tool_call_id: "valid", content: "valid-result" }),
		]);
		const wire = JSON.stringify(projected);
		expect(wire).not.toContain("discarded-argument");
		expect(wire).not.toContain("discarded-result");
		expect(context).toEqual(original);

		const malformedOnly = convertMessages(
			model,
			{
				messages: [{ ...assistant, content: [assistant.content[1]] }, context.messages[1]],
			},
			{ ...detectCompat(model), requiresAssistantAfterToolResult: true },
		);
		expect(malformedOnly).toEqual([
			{ role: "system", content: expect.stringContaining("malformed tool invocation") },
		]);

		const recovered = convertMessages(
			model,
			{
				...context,
				messages: [
					...context.messages,
					{ ...assistant, content: [{ type: "text", text: "The fixture was read." }], stopReason: "stop" },
				],
			},
			detectCompat(model),
		);
		expect(recovered).toEqual([
			{ role: "system", content: "Act on the fixture." },
			...projected.slice(1),
			{ role: "assistant", content: "The fixture was read." },
		]);
	});

	it("injects reasoning_content placeholder when assistant with tool calls has no reasoning field", () => {
		const model = kimiOpenCodeModel("kimi-k2.5");
		const compat = detectCompat(model);
		const toolCallMessage: AssistantMessage = {
			role: "assistant",
			content: [
				// Thinking returned as plain text (as kimi-k2.5 on opencode-go does)
				{ type: "text", text: "Let me research this." },
				{
					type: "toolCall",
					id: "call_abc123",
					name: "web_search",
					arguments: { query: "beads gastownhall" },
				},
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
		const messages = convertMessages(model, { messages: [toolCallMessage] }, compat);
		const assistant = messages.find(m => m.role === "assistant");
		expect(assistant).toBeDefined();
		const reasoningContent = Reflect.get(assistant as object, "reasoning_content");
		expect(reasoningContent).toBeDefined();
		expect(typeof reasoningContent).toBe("string");
		expect((reasoningContent as string).length).toBeGreaterThan(0);
	});

	it("does not inject reasoning_content when model is not kimi", () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			api: "openai-completions",
			provider: "opencode-go",
			baseUrl: "https://opencode.ai/zen/go/v1",
			id: "some-other-model",
		};
		const compat = detectCompat(model);
		expect(compat.requiresReasoningContentForToolCalls).toBe(false);
	});

	it.each(["kimi-k2.5", "kimi-k1.5", "kimi-k2-5"])("matches kimi model id: %s", id => {
		const compat = detectCompat(kimiOpenCodeModel(id));
		expect(compat.requiresReasoningContentForToolCalls).toBe(true);
	});

	it("still matches moonshotai/kimi via openrouter", () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			api: "openai-completions",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			id: "moonshotai/kimi-k2-5",
			reasoning: true,
		};
		const compat = detectCompat(model);
		expect(compat.requiresReasoningContentForToolCalls).toBe(true);
	});
});
