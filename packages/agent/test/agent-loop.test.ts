import { describe, expect, it } from "bun:test";
import { agentLoop, agentLoopContinue, INTENT_FIELD } from "@f5-sales-demo/pi-agent-core/agent-loop";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolContext,
	ToolCallContext,
} from "@f5-sales-demo/pi-agent-core/types";
import type { AssistantMessage, Context, Message, Model, ToolResultMessage, UserMessage } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { Type } from "@sinclair/typebox";

// Mock stream for testing - uses actual AssistantMessageEventStream with throttling
class MockAssistantStream extends AssistantMessageEventStream {}

function createUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createModel(): Model<"openai-responses"> {
	return {
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	};
}

function createAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: createUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}

function createUserMessage(text: string): UserMessage {
	return {
		role: "user",
		content: text,
		timestamp: Date.now(),
	};
}

// Simple identity converter for tests - just passes through standard messages
function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
}

const textOnlyPlan = {
	instructions: "Plan in text without tools.",
	correction: "Return the plan in text.",
	isCurrent: () => true,
};

describe("tool-free completion correction", () => {
	it.each([
		"answer",
		"authentication",
		"credits",
		"streamed text",
		"local tool",
		"hosted tool",
		"payload tool",
		"superseded",
	])("makes only the original request after %s", async kind => {
		let current = true;
		let requests = 0;
		const loop = agentLoop(
			[createUserMessage("Plan for a synthetic backup.")],
			{ systemPrompt: "", messages: [], tools: [] },
			{
				model: createModel(),
				convertToLlm: identityConverter,
				toolFreeResponse: { ...textOnlyPlan, isCurrent: () => current },
			},
			undefined,
			async (model, _context, options) => {
				requests++;
				const response = new MockAssistantStream();
				const blank = createAssistantMessage([{ type: "thinking", thinking: "Thinking." }]);
				response.push({ type: "start", partial: blank });
				if (kind === "authentication" || kind === "credits") {
					const error = {
						...blank,
						stopReason: "error" as const,
						errorMessage: kind === "credits" ? "Insufficient credits" : "Authentication denied",
					};
					response.push({ type: "error", reason: "error", error });
					return response;
				}
				if (kind === "streamed text") {
					response.push({ type: "text_delta", contentIndex: 0, delta: "Plan text", partial: blank });
				}
				if (kind === "local tool") response.push({ type: "toolcall_start", contentIndex: 0, partial: blank });
				if (kind === "hosted tool")
					response.push({ type: "server_tool_start", toolName: "search", toolId: "hosted-1", partial: blank });
				if (kind === "payload tool") await options?.onPayload?.({ tools: [{ type: "web_search" }] }, model);
				if (kind === "superseded") current = false;
				const message = kind === "answer" ? createAssistantMessage([{ type: "text", text: "A plan." }]) : blank;
				response.push({ type: "done", reason: "stop", message });
				return response;
			},
		);
		const results = await loop.result();
		expect(requests).toBe(1);
		if (kind === "answer")
			expect(results.at(-1)).toMatchObject({ stopReason: "stop", content: [{ text: "A plan." }] });
		else expect(results.at(-1)).toMatchObject({ stopReason: "error" });
	});

	it("starts no correction when the Plan request has a local tool", async () => {
		let requests = 0;
		const tool: AgentTool = {
			name: "read_fixture",
			label: "Read fixture",
			description: "Read a synthetic report",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
		};
		const loop = agentLoop(
			[createUserMessage("Plan a verification.")],
			{ systemPrompt: "", messages: [], tools: [tool] },
			{ model: createModel(), convertToLlm: identityConverter, toolFreeResponse: textOnlyPlan },
			undefined,
			(_model, context) => {
				requests++;
				expect(context.tools?.map(item => item.name)).toEqual(["read_fixture"]);
				expect(JSON.stringify(context.messages)).not.toContain(textOnlyPlan.instructions);
				const response = new MockAssistantStream();
				response.push({ type: "done", reason: "stop", message: createAssistantMessage([]) });
				return response;
			},
		);
		expect((await loop.result()).at(-1)).toMatchObject({ stopReason: "error" });
		expect(requests).toBe(1);
	});

	it("reports a provider error from the correction once", async () => {
		let requests = 0;
		const loop = agentLoop(
			[createUserMessage("Plan a verification.")],
			{ systemPrompt: "", messages: [], tools: [] },
			{ model: createModel(), convertToLlm: identityConverter, toolFreeResponse: textOnlyPlan },
			undefined,
			() => {
				const response = new MockAssistantStream();
				if (requests++ === 0) {
					response.push({ type: "done", reason: "stop", message: createAssistantMessage([]) });
				} else {
					response.push({
						type: "error",
						reason: "error",
						error: {
							...createAssistantMessage([], "error"),
							errorMessage: "Insufficient credits for this request.",
							providerFailureCode: "insufficient_credits",
						},
					});
				}
				return response;
			},
		);
		const messages = await loop.result();
		expect(requests).toBe(2);
		expect(messages.filter(message => message.role === "assistant")).toEqual([
			expect.objectContaining({
				stopReason: "error",
				providerFailureCode: "insufficient_credits",
				errorMessage: "Insufficient credits for this request.",
				recoveryFailure: expect.objectContaining({ kind: "terminal" }),
			}),
		]);
	});

	it("discards the correction when the original turn is cancelled", async () => {
		const controller = new AbortController();
		const correcting = Promise.withResolvers<void>();
		let requests = 0;
		const loop = agentLoop(
			[createUserMessage("Plan a verification.")],
			{ systemPrompt: "", messages: [], tools: [] },
			{ model: createModel(), convertToLlm: identityConverter, toolFreeResponse: textOnlyPlan },
			controller.signal,
			() => {
				const response = new MockAssistantStream();
				if (requests++ === 0) response.push({ type: "done", reason: "stop", message: createAssistantMessage([]) });
				else {
					controller.signal.addEventListener(
						"abort",
						() =>
							response.push({ type: "error", reason: "aborted", error: createAssistantMessage([], "aborted") }),
						{ once: true },
					);
					correcting.resolve();
				}
				return response;
			},
		);
		await correcting.promise;
		controller.abort();
		expect((await loop.result()).at(-1)).toMatchObject({ stopReason: "aborted" });
		expect(requests).toBe(2);
	});
});

describe("agentLoop with AgentMessage", () => {
	it.each([
		["openai-codex-responses", true],
		["openai-codex-responses", false],
		["openai-responses", true],
		["openai-responses", false],
	] as const)("rejects tool calls when the selection disables tools for %s with text %s", async (api, withText) => {
		const executed: string[] = [];
		const tool: AgentTool = {
			name: "work",
			label: "Work",
			description: "Synthetic fixture read",
			parameters: Type.Object({}),
			execute: async id => {
				executed.push(id);
				return { content: [{ type: "text", text: "Fixture result." }], details: {} };
			},
		};
		const model = { ...createModel(), api };
		const candidate = { type: "text", text: "The observed port is 8080." } as const;
		const call = { type: "toolCall", id: "unexpected", name: tool.name, arguments: {} } as const;
		let requests = 0;
		const stream = agentLoop(
			[createUserMessage("Use only the previous evidence.")],
			{ systemPrompt: "", messages: [], tools: [tool] },
			{ model, convertToLlm: identityConverter, getToolChoice: () => "none" },
			undefined,
			(_model, _context, options) => {
				expect(options?.toolChoice).toBe("none");
				const response = new MockAssistantStream();
				if (++requests === 1) {
					const content = withText ? [candidate, call] : [call];
					const message = createAssistantMessage(content, "toolUse");
					response.push({ type: "start", partial: createAssistantMessage([]) });
					response.push({
						type: "toolcall_end",
						contentIndex: content.length - 1,
						toolCall: call,
						partial: message,
					});
					response.push({ type: "done", reason: "toolUse", message });
				} else {
					response.push({ type: "done", reason: "stop", message: createAssistantMessage([candidate]) });
				}
				return response;
			},
		);
		const events: AgentEvent[] = [];
		for await (const event of stream) events.push(event);
		expect(executed).toEqual([]);
		expect(requests).toBe(1);
		expect(events.some(event => event.type === "tool_execution_start")).toBe(false);
		const published = events.filter(event => event.type === "message_end" && event.message.role === "assistant");
		expect(published).toHaveLength(1);
		const result = (await stream.result()).findLast(message => message.role === "assistant");
		expect(result).toMatchObject(
			withText
				? { stopReason: "stop", content: [candidate] }
				: { stopReason: "error", content: [], errorMessage: "The provider completed without an answer." },
		);
	});

	it.each(["empty", "reasoning only", "discarded tool call"])(
		"reports %s prepared completions as terminal errors",
		async kind => {
			const content: Record<string, AssistantMessage["content"]> = {
				empty: [],
				"reasoning only": [{ type: "thinking", thinking: "No final text." }],
				"discarded tool call": [{ type: "toolCall", id: "unexpected", name: "work", arguments: {} }],
			};
			const reason = kind === "discarded tool call" ? "toolUse" : "stop";
			const stream = agentLoop(
				[createUserMessage("Summarize the verified observation.")],
				{ systemPrompt: "", messages: [], tools: [] },
				{
					model: createModel(),
					convertToLlm: identityConverter,
					preparedAnalysis: { instructions: "Use the existing evidence." },
				},
				undefined,
				(_model, context) => {
					expect(context.tools).toBeUndefined();
					const response = new MockAssistantStream();
					response.push({ type: "done", reason, message: createAssistantMessage(content[kind], reason) });
					return response;
				},
			);
			const events: AgentEvent[] = [];
			for await (const event of stream) events.push(event);
			const result = (await stream.result()).findLast(message => message.role === "assistant");
			expect(result).toMatchObject({
				stopReason: "error",
				errorMessage: "The provider completed without an answer.",
				recoveryFailure: { kind: "terminal", stage: "stream" },
			});
			expect(events.filter(event => event.type === "message_end" && event.message.role === "assistant")).toEqual([
				expect.objectContaining({ message: result }),
			]);
			expect(events.some(event => event.type === "tool_execution_start")).toBe(false);
		},
	);

	it("preserves independent tool execution when a correlated reply arrives during a tool batch", async () => {
		const reply = createUserMessage(
			"<send_user_message_question_reply>\n" +
				JSON.stringify([{ questionItemId: "q", question: "Who?", answer: "Developers" }]) +
				"\n</send_user_message_question_reply>",
		);
		const queue: AgentMessage[] = [];
		const executed: string[] = [];
		const tool: AgentTool = {
			name: "work",
			label: "Work",
			description: "Independent work",
			parameters: Type.Object({}),
			concurrency: "exclusive",
			execute: async (id, _args, signal) => {
				executed.push(id);
				if (id === "one") queue.push(reply);
				expect(signal?.aborted).toBe(false);
				return { content: [{ type: "text", text: `Complete ${id}` }], details: {} };
			},
		};
		let calls = 0;
		const contexts: Message[][] = [];
		const stream = agentLoop(
			[createUserMessage("Start")],
			{ systemPrompt: "", messages: [], tools: [tool] },
			{
				model: createModel(),
				convertToLlm: identityConverter,
				getSteeringMessages: async () => queue.splice(0),
			},
			undefined,
			(_model, context) => {
				contexts.push([...context.messages]);
				const result = new MockAssistantStream();
				const first = calls++ === 0;
				queueMicrotask(() => {
					const message = createAssistantMessage(
						first
							? [
									{ type: "toolCall", id: "one", name: "work", arguments: {} },
									{ type: "toolCall", id: "two", name: "work", arguments: {} },
								]
							: [{ type: "text", text: "Developers" }],
						first ? "toolUse" : "stop",
					);
					result.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
				});
				return result;
			},
		);
		for await (const _event of stream) {
		}
		expect(executed).toEqual(["one", "two"]);
		expect(contexts[1].filter(message => message.role === "toolResult")).toHaveLength(2);
		expect((await stream.result()).filter(message => message === reply)).toHaveLength(1);
	});
	it.each(["canonical", "legacy"])(
		"delivers %s correlated replies once at the next boundary without live steering",
		async kind => {
			const text =
				kind === "canonical"
					? "<send_user_message_question_reply>\n" +
						JSON.stringify([
							{ questionItemId: "question-a", question: "Audience?", answer: "Developers" },
							{ questionItemId: "question-b", question: "Format?", answer: "Email" },
						]) +
						"\n</send_user_message_question_reply>"
					: JSON.stringify({
							type: "user_input_reply",
							itemId: "item",
							questionId: "question",
							answer: "Developers",
						});
			const reply = createUserMessage(text);
			const queue: AgentMessage[] = [];
			let calls = 0;
			let liveClaims = 0;
			const model = { ...createModel(), compat: { supportsWebSocketSteering: true } };
			const contexts: Message[][] = [];
			const config: AgentLoopConfig = {
				model,
				convertToLlm: identityConverter,
				getSteeringMessages: async () => queue.splice(0),
				waitForSteeringMessages: async () => {},
				restoreSteeringMessages: messages => {
					queue.unshift(...messages);
				},
			};
			const streamFn: import("../src/types").StreamFn = (_model, context, options) => {
				const stream = new MockAssistantStream();
				contexts.push([...context.messages]);
				const call = calls++;
				queueMicrotask(async () => {
					if (call === 0) {
						queue.push(reply);
						const claim = await options?.liveSteering?.claim(new AbortController().signal);
						if (claim) {
							liveClaims++;
							claim.accept();
						}
					}
					const message = createAssistantMessage([
						{ type: "text", text: call === 0 ? "Independent work complete" : "Developers, Email" },
					]);
					stream.push({ type: "done", reason: "stop", message });
				});
				return stream;
			};
			const stream = agentLoop(
				[createUserMessage("Start")],
				{ systemPrompt: "", messages: [], tools: [] },
				config,
				undefined,
				streamFn,
			);
			const events: AgentEvent[] = [];
			for await (const event of stream) events.push(event);
			expect(liveClaims).toBe(0);
			expect(contexts).toHaveLength(2);
			expect(contexts[1].filter(message => message.role === "user" && message.content === text)).toHaveLength(1);
			expect((await stream.result()).filter(message => message === reply)).toHaveLength(1);
			expect(events.filter(event => event.type === "message_end" && event.message === reply)).toHaveLength(1);
		},
	);
	it("should emit events with AgentMessage types", async () => {
		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [],
			tools: [],
		};

		const userPrompt: AgentMessage = createUserMessage("Hello");

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistantMessage([{ type: "text", text: "Hi there!" }]);
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([userPrompt], context, config, undefined, streamFn);

		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();

		// Should have user message and assistant message
		expect(messages.length).toBe(2);
		expect(messages[0].role).toBe("user");
		expect(messages[1].role).toBe("assistant");

		// Verify event sequence
		const eventTypes = events.map(e => e.type);
		expect(eventTypes).toContain("agent_start");
		expect(eventTypes).toContain("turn_start");
		expect(eventTypes).toContain("message_start");
		expect(eventTypes).toContain("message_end");
		expect(eventTypes).toContain("turn_end");
		expect(eventTypes).toContain("agent_end");
	});

	it("should handle custom message types via convertToLlm", async () => {
		// Create a custom message type
		interface CustomNotification {
			role: "notification";
			text: string;
			timestamp: number;
		}

		const notification: CustomNotification = {
			role: "notification",
			text: "This is a notification",
			timestamp: Date.now(),
		};

		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [notification as unknown as AgentMessage], // Custom message in context
			tools: [],
		};

		const userPrompt: AgentMessage = createUserMessage("Hello");

		let convertedMessages: Message[] = [];
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: messages => {
				// Filter out notifications, convert rest
				convertedMessages = messages
					.filter(m => (m as { role: string }).role !== "notification")
					.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
				return convertedMessages;
			},
		};

		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistantMessage([{ type: "text", text: "Response" }]);
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([userPrompt], context, config, undefined, streamFn);

		for await (const event of stream) {
			events.push(event);
		}

		// The notification should have been filtered out in convertToLlm
		expect(convertedMessages.length).toBe(1); // Only user message
		expect(convertedMessages[0].role).toBe("user");
	});

	it("should apply transformContext before convertToLlm", async () => {
		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [
				createUserMessage("old message 1"),
				createAssistantMessage([{ type: "text", text: "old response 1" }]),
				createUserMessage("old message 2"),
				createAssistantMessage([{ type: "text", text: "old response 2" }]),
			],
			tools: [],
		};

		const userPrompt: AgentMessage = createUserMessage("new message");

		let transformedMessages: AgentMessage[] = [];
		let convertedMessages: Message[] = [];

		const config: AgentLoopConfig = {
			model: createModel(),
			transformContext: async messages => {
				// Keep only last 2 messages (prune old ones)
				transformedMessages = messages.slice(-2);
				return transformedMessages;
			},
			convertToLlm: messages => {
				convertedMessages = messages.filter(
					m => m.role === "user" || m.role === "assistant" || m.role === "toolResult",
				) as Message[];
				return convertedMessages;
			},
		};

		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistantMessage([{ type: "text", text: "Response" }]);
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};

		const stream = agentLoop([userPrompt], context, config, undefined, streamFn);

		for await (const _ of stream) {
			// consume
		}

		// transformContext should have been called first, keeping only last 2
		expect(transformedMessages.length).toBe(2);
		// Then convertToLlm receives the pruned messages
		expect(convertedMessages.length).toBe(2);
	});

	it("provides tool call batch context", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const contexts: ToolCallContext[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const toolCall = (ctx as { toolCall?: ToolCallContext })?.toolCall;
				if (toolCall) {
					contexts.push(toolCall);
				}
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = {
			systemPrompt: "",
			messages: [],
			tools: [tool],
		};

		const userPrompt: AgentMessage = createUserMessage("echo something");

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			getToolContext: toolCall => ({ toolCall }) as AgentToolContext,
		};

		let callIndex = 0;
		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					const message = createAssistantMessage(
						[
							{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } },
							{ type: "toolCall", id: "tool-2", name: "echo", arguments: { value: "world" } },
						],
						"toolUse",
					);
					stream.push({ type: "done", reason: "toolUse", message });
				} else {
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					stream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return stream;
		};

		const stream = agentLoop([userPrompt], context, config, undefined, streamFn);

		for await (const _ of stream) {
			// consume
		}

		expect(contexts).toHaveLength(2);
		expect(contexts[0]?.batchId).toBe(contexts[1]?.batchId);
		expect(contexts[0]?.total).toBe(2);
		expect(contexts[0]?.toolCalls).toEqual([
			{ id: "tool-1", name: "echo" },
			{ id: "tool-2", name: "echo" },
		]);
		expect(contexts[0]?.index).toBe(0);
		expect(contexts[1]?.index).toBe(1);
	});

	it.each([false, true])("propagates returned tool failure status %s", async returnedFailure => {
		const toolSchema = Type.Object({ value: Type.String() });
		const executed: string[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
					...(returnedFailure ? { isError: true } : {}),
				};
			},
		};

		const context: AgentContext = {
			systemPrompt: "",
			messages: [],
			tools: [tool],
		};

		const userPrompt: AgentMessage = createUserMessage("echo something");

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		let callIndex = 0;
		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					// First call: return tool call
					const message = createAssistantMessage(
						[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }],
						"toolUse",
					);
					stream.push({ type: "done", reason: "toolUse", message });
				} else {
					// Second call: return final response
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					stream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return stream;
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([userPrompt], context, config, undefined, streamFn);

		for await (const event of stream) {
			events.push(event);
		}

		// Tool should have been executed
		expect(executed).toEqual(["hello"]);

		// Should have tool execution events
		const toolStart = events.find(e => e.type === "tool_execution_start");
		const toolEnd = events.find(e => e.type === "tool_execution_end");
		expect(toolStart).toBeDefined();
		expect(toolEnd).toMatchObject({
			isError: returnedFailure,
			result: { details: { value: "hello" } },
		});
		expect((await stream.result()).find(message => message.role === "toolResult")).toMatchObject({
			isError: returnedFailure,
			content: [{ type: "text", text: "echoed: hello" }],
			details: { value: "hello" },
		});
	});

	it("reports successful tools with empty output explicitly to the next model call", async () => {
		const toolSchema = Type.Object({});
		const tool: AgentTool<typeof toolSchema> = {
			name: "empty_success",
			label: "Empty success",
			description: "Succeeds without output",
			parameters: toolSchema,
			async execute() {
				return { content: [] };
			},
		};
		const context: AgentContext = {
			systemPrompt: "",
			messages: [],
			tools: [tool],
		};
		let callIndex = 0;
		let observedResult: ToolResultMessage | undefined;
		const stream = agentLoop(
			[createUserMessage("run the tool")],
			context,
			{ model: createModel(), convertToLlm: identityConverter },
			undefined,
			(_model, llmContext) => {
				if (callIndex === 1) {
					observedResult = llmContext.messages.find(
						(message): message is ToolResultMessage => message.role === "toolResult",
					);
				}
				const assistantStream = new MockAssistantStream();
				const stopReason = callIndex === 0 ? "toolUse" : "stop";
				const message =
					callIndex === 0
						? createAssistantMessage(
								[{ type: "toolCall", id: "tool-1", name: "empty_success", arguments: {} }],
								stopReason,
							)
						: createAssistantMessage([{ type: "text", text: "done" }]);
				callIndex++;
				queueMicrotask(() => assistantStream.push({ type: "done", reason: stopReason, message }));
				return assistantStream;
			},
		);

		for await (const _ of stream) {
			// consume
		}

		expect(observedResult?.isError).toBe(false);
		expect(observedResult?.content).toEqual([
			{ type: "text", text: "Tool completed successfully and produced no output." },
		]);
	});

	it("injects and strips intent when intent tracing is enabled", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const executedParams: Record<string, unknown>[] = [];
		let firstRequestToolSchema: Record<string, unknown> | undefined;
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executedParams.push(params as Record<string, unknown>);
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = {
			systemPrompt: "",
			messages: [],
			tools: [tool],
		};

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			intentTracing: true,
		};

		let callIndex = 0;
		const streamFn = (_model: Model, llmContext: Context) => {
			if (callIndex === 0) {
				firstRequestToolSchema = llmContext.tools?.[0]?.parameters;
			}
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					const message = createAssistantMessage(
						[
							{
								type: "toolCall",
								id: "tool-1",
								name: "echo",
								arguments: { value: "hello", [INTENT_FIELD]: "Read one file" },
							},
						],
						"toolUse",
					);
					stream.push({ type: "done", reason: "toolUse", message });
				} else {
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					stream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return stream;
		};

		const stream = agentLoop([createUserMessage("run")], context, config, undefined, streamFn);
		for await (const _ of stream) {
			// consume
		}
		const messages = await stream.result();
		const assistantWithToolCall = messages.find(
			message => message.role === "assistant" && message.content.some(content => content.type === "toolCall"),
		) as AssistantMessage | undefined;
		const tracedToolCall = assistantWithToolCall?.content.find(content => content.type === "toolCall");

		expect(firstRequestToolSchema?.properties).toMatchObject({
			value: { type: "string" },
			[INTENT_FIELD]: { type: "string" },
		});
		expect(firstRequestToolSchema?.required).toEqual(expect.arrayContaining([INTENT_FIELD]));
		expect(executedParams).toEqual([{ value: "hello" }]);
		expect(tracedToolCall?.type).toBe("toolCall");
		if (tracedToolCall?.type === "toolCall") {
			expect(tracedToolCall.intent).toBe("Read one file");
		}
	});

	it("runs shared tools in parallel and emits completion-ordered results", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const startTimes: Record<string, number> = {};
		const finishTimes: Record<string, number> = {};
		const { promise: slowContinue, resolve: slowResolve } = Promise.withResolvers<void>();
		const { promise: slowStarted, resolve: slowStartedResolve } = Promise.withResolvers<void>();
		const { promise: fastFinished, resolve: fastFinishedResolve } = Promise.withResolvers<void>();

		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				if (params.value === "slow") {
					startTimes.slow = Bun.nanoseconds();
					slowStartedResolve();
					await slowContinue;
					finishTimes.slow = Bun.nanoseconds();
				} else {
					await slowStarted;
					startTimes.fast = Bun.nanoseconds();
					finishTimes.fast = Bun.nanoseconds();
					fastFinishedResolve();
				}
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = {
			systemPrompt: "",
			messages: [],
			tools: [tool],
		};

		const userPrompt: AgentMessage = createUserMessage("start");

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		let callIndex = 0;
		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					const message = createAssistantMessage(
						[
							{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "slow" } },
							{ type: "toolCall", id: "tool-2", name: "echo", arguments: { value: "fast" } },
						],
						"toolUse",
					);
					stream.push({ type: "done", reason: "toolUse", message });
				} else {
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					stream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return stream;
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([userPrompt], context, config, undefined, streamFn);
		const streamTask = (async () => {
			for await (const event of stream) {
				events.push(event);
			}
		})();

		await fastFinished;
		slowResolve();
		await streamTask;

		expect(startTimes.fast).toBeDefined();
		expect(startTimes.slow).toBeDefined();
		expect(finishTimes.fast).toBeDefined();
		expect(finishTimes.slow).toBeDefined();
		expect(startTimes.fast).toBeLessThan(finishTimes.slow);
		expect(finishTimes.fast).toBeLessThan(finishTimes.slow);

		const toolResultStarts = events.filter(
			(e): e is Extract<AgentEvent, { type: "message_start" }> =>
				e.type === "message_start" && e.message.role === "toolResult",
		);
		expect(toolResultStarts).toHaveLength(2);
		expect((toolResultStarts[0].message as ToolResultMessage).toolCallId).toBe("tool-2");
		expect((toolResultStarts[1].message as ToolResultMessage).toolCallId).toBe("tool-1");

		const turnEndEvent = events.find((e): e is Extract<AgentEvent, { type: "turn_end" }> => e.type === "turn_end");
		expect(turnEndEvent).toBeDefined();
		if (!turnEndEvent) return;
		expect(turnEndEvent.toolResults.map(result => result.toolCallId)).toEqual(["tool-2", "tool-1"]);
	});

	it("emits an explicit warning toolResult when assistant aborts after issuing tool calls", async () => {
		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [],
			tools: [],
		};

		const userPrompt: AgentMessage = createUserMessage("start");
		const abortController = new AbortController();
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const partial = createAssistantMessage(
					[{ type: "toolCall", id: "tool-1", name: "submit_result", arguments: { data: { ok: true } } }],
					"toolUse",
				);
				stream.push({ type: "start", partial });
				setTimeout(() => {
					abortController.abort();
					stream.push({ type: "done", reason: "toolUse", message: partial });
				}, 0);
			});
			return stream;
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([userPrompt], context, config, abortController.signal, streamFn);
		for await (const event of stream) {
			events.push(event);
		}

		const toolResultEvent = events.find(
			(e): e is Extract<AgentEvent, { type: "message_end" }> =>
				e.type === "message_end" && e.message.role === "toolResult",
		);
		expect(toolResultEvent).toBeDefined();
		if (toolResultEvent?.message.role !== "toolResult") return;
		expect(toolResultEvent.message.isError).toBe(true);
		expect(toolResultEvent.message.toolCallId).toBe("tool-1");
		expect(toolResultEvent.message.content[0]?.type).toBe("text");
		if (toolResultEvent.message.content[0]?.type === "text") {
			const text = toolResultEvent.message.content[0].text;
			expect(text).toContain("Tool execution was aborted");
			expect(text).not.toContain("Tool execution was aborted.:");
		}
	});
	it("should skip remaining tool calls when steering is queued", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const executed: string[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			concurrency: "exclusive",
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return {
					content: [{ type: "text", text: `ok:${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = {
			systemPrompt: "",
			messages: [],
			tools: [tool],
		};

		const userPrompt: AgentMessage = createUserMessage("start");
		const queuedUserMessage: AgentMessage = createUserMessage("interrupt");

		let queuedDelivered = false;
		let callIndex = 0;
		let sawInterruptInContext = false;

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			interruptMode: "immediate",
			getSteeringMessages: async () => {
				// Return steering message after tool execution has started
				if (executed.length >= 1 && !queuedDelivered) {
					queuedDelivered = true;
					return [queuedUserMessage];
				}
				return [];
			},
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([userPrompt], context, config, undefined, (_model, ctx, _options) => {
			// Check if interrupt message is in context on second call
			if (callIndex === 1) {
				sawInterruptInContext = ctx.messages.some(
					m => m.role === "user" && typeof m.content === "string" && m.content === "interrupt",
				);
			}

			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					// First call: return two tool calls
					const message = createAssistantMessage(
						[
							{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "first" } },
							{ type: "toolCall", id: "tool-2", name: "echo", arguments: { value: "second" } },
						],
						"toolUse",
					);
					mockStream.push({ type: "done", reason: "toolUse", message });
				} else {
					// Second call: return final response
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					mockStream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return mockStream;
		});

		for await (const event of stream) {
			events.push(event);
		}

		// Only the first tool should execute; the second is skipped after steering is queued.
		expect(executed).toEqual(["first"]);

		const toolEnds = events.filter(
			(e): e is Extract<AgentEvent, { type: "tool_execution_end" }> => e.type === "tool_execution_end",
		);
		expect(toolEnds.length).toBe(2);
		expect(toolEnds[0].isError).toBe(false);
		expect(toolEnds[1].isError).toBe(true);
		expect(toolEnds[1].result.details).toMatchObject({ terminationReason: "steering" });
		if (toolEnds[1].result.content[0]?.type === "text") {
			expect(toolEnds[1].result.content[0].text).toContain("Skipped due to queued user message");
		}

		// Queued message should appear in events after the tool results and before the next model call.
		const eventSequence = events.flatMap(event => {
			if (event.type !== "message_start") return [];
			if (event.message.role === "toolResult") return [`tool:${event.message.toolCallId}`];
			if (event.message.role === "user" && typeof event.message.content === "string") {
				return [event.message.content];
			}
			return [];
		});
		expect(eventSequence).toContain("interrupt");
		expect(eventSequence.indexOf("tool:tool-1")).toBeLessThan(eventSequence.indexOf("interrupt"));
		expect(eventSequence.indexOf("tool:tool-2")).toBeLessThan(eventSequence.indexOf("interrupt"));

		// Interrupt message should be in context when second LLM call is made
		expect(sawInterruptInContext).toBe(true);
	});
});

it("refreshes tools and system prompt between same-turn model calls", async () => {
	const toolSchema = Type.Object({ value: Type.String() });
	let activeSystemPrompt = "prompt-one";
	let activeTools: Array<AgentTool<typeof toolSchema, { value: string }>> = [];
	const betaTool: AgentTool<typeof toolSchema, { value: string }> = {
		name: "beta",
		label: "Beta",
		description: "Beta tool",
		parameters: toolSchema,
		async execute(_toolCallId, params) {
			return {
				content: [{ type: "text", text: `beta:${params.value}` }],
				details: { value: params.value },
			};
		},
	};
	const alphaTool: AgentTool<typeof toolSchema, { value: string }> = {
		name: "alpha",
		label: "Alpha",
		description: "Alpha tool",
		parameters: toolSchema,
		async execute(_toolCallId, params) {
			activeSystemPrompt = "prompt-two";
			activeTools = [alphaTool, betaTool];
			return {
				content: [{ type: "text", text: `alpha:${params.value}` }],
				details: { value: params.value },
			};
		},
	};
	activeTools = [alphaTool];

	const context: AgentContext = {
		systemPrompt: activeSystemPrompt,
		messages: [],
		tools: activeTools,
	};
	const userPrompt: AgentMessage = createUserMessage("refresh tools");
	const config: AgentLoopConfig = {
		model: createModel(),
		convertToLlm: identityConverter,
		syncContextBeforeModelCall: async currentContext => {
			currentContext.systemPrompt = activeSystemPrompt;
			currentContext.tools = activeTools;
		},
	};

	const callContexts: Context[] = [];
	let callIndex = 0;
	const streamFn = (_model: Model, llmContext: Context) => {
		callContexts.push(llmContext);
		const stream = new MockAssistantStream();
		queueMicrotask(() => {
			if (callIndex === 0) {
				const message = createAssistantMessage(
					[{ type: "toolCall", id: "tool-1", name: "alpha", arguments: { value: "hello" } }],
					"toolUse",
				);
				stream.push({ type: "done", reason: "toolUse", message });
			} else {
				const message = createAssistantMessage([{ type: "text", text: "done" }]);
				stream.push({ type: "done", reason: "stop", message });
			}
			callIndex += 1;
		});
		return stream;
	};

	const stream = agentLoop([userPrompt], context, config, undefined, streamFn);
	for await (const _event of stream) {
		// consume
	}

	expect(callContexts).toHaveLength(2);
	expect(callContexts[0]?.systemPrompt).toBe("prompt-one");
	expect(callContexts[0]?.tools?.map(tool => tool.name)).toEqual(["alpha"]);
	expect(callContexts[1]?.systemPrompt).toBe("prompt-two");
	expect(callContexts[1]?.tools?.map(tool => tool.name)).toEqual(["alpha", "beta"]);
});

describe("agentLoopContinue with AgentMessage", () => {
	it("should throw when context has no messages", () => {
		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [],
			tools: [],
		};

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		expect(() => agentLoopContinue(context, config)).toThrow("Cannot continue: no messages in context");
	});

	it("should continue from existing context without emitting user message events", async () => {
		const userMessage: AgentMessage = createUserMessage("Hello");

		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [userMessage],
			tools: [],
		};

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistantMessage([{ type: "text", text: "Response" }]);
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};

		const events: AgentEvent[] = [];
		const stream = agentLoopContinue(context, config, undefined, streamFn);

		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();

		// Should only return the new assistant message (not the existing user message)
		expect(messages.length).toBe(1);
		expect(messages[0].role).toBe("assistant");

		// Should NOT have user message events (that's the key difference from agentLoop)
		const messageEndEvents = events.filter(e => e.type === "message_end");
		expect(messageEndEvents.length).toBe(1);
		expect((messageEndEvents[0] as any).message.role).toBe("assistant");
	});

	it("should allow custom message types as last message (caller responsibility)", async () => {
		// Custom message that will be converted to user message by convertToLlm
		interface HookMessage {
			role: "hookMessage";
			text: string;
			timestamp: number;
		}

		const hookMessage: HookMessage = {
			role: "hookMessage",
			text: "Hook content",
			timestamp: Date.now(),
		};

		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [hookMessage as unknown as AgentMessage],
			tools: [],
		};

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: messages => {
				// Convert hookMessage to user message
				return messages
					.map(m => {
						if ((m as any).role === "hookMessage") {
							return {
								role: "user" as const,
								content: (m as any).text,
								timestamp: m.timestamp,
							};
						}
						return m;
					})
					.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
			},
		};

		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistantMessage([{ type: "text", text: "Response to hook" }]);
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};

		// Should not throw - the hookMessage will be converted to user message
		const stream = agentLoopContinue(context, config, undefined, streamFn);

		const events: AgentEvent[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();
		expect(messages.length).toBe(1);
		expect(messages[0].role).toBe("assistant");
	});
});

describe("Codex interrupted streaming dispatch", () => {
	it("dispatches a completed five-assignment task before disconnect and retains failed results", async () => {
		const model = { ...createModel(), api: "openai-codex-responses" as const, provider: "openai-codex" };
		const children: number[] = [];
		const started = Promise.withResolvers<void>();
		let requests = 0;
		const tool: AgentTool = {
			name: "task",
			label: "Synthetic task",
			description: "Synthetic assignments",
			parameters: Type.Object({ assignments: Type.Array(Type.Number()) }),
			async execute(_id, args) {
				children.push(...(args as { assignments: number[] }).assignments);
				started.resolve();
				throw new Error("Synthetic child failure retained");
			},
		};
		const call = {
			type: "toolCall" as const,
			id: "call|item",
			name: "task",
			arguments: { assignments: [1, 2, 3, 4, 5] },
		};
		const streamFn = (_model: Model<any>, ctx: Context) => {
			const response = new MockAssistantStream();
			const request = requests++;
			void (async () => {
				const message = {
					...createAssistantMessage(
						request === 0
							? [...Array.from({ length: 6 }, () => ({ type: "thinking" as const, thinking: "" })), call]
							: request === 1
								? [call]
								: [{ type: "text" as const, text: "Recovered" }],
					),
					api: model.api,
					provider: model.provider,
				};
				response.push({ type: "start", partial: message });
				if (request === 0) {
					response.push({ type: "toolcall_end", contentIndex: 6, toolCall: call, partial: message });
					await Promise.race([started.promise, new Promise(resolve => setTimeout(resolve, 100))]);
					expect(children).toEqual([1, 2, 3, 4, 5]);
					message.stopReason = "error";
					message.errorMessage = "Synthetic socket interruption";
					Object.assign(message, {
						interruption: {
							transport: "sse",
							classification: "socket_closed",
							providerRetriesConsumed: 0,
							completedContentIndices: [0, 1, 2, 3, 4, 5, 6],
						},
					});
					response.push({ type: "error", reason: "error", error: message });
				} else {
					expect(
						ctx.messages.some(
							m =>
								m.role === "toolResult" &&
								m.isError &&
								JSON.stringify(m.content).includes("Synthetic child failure retained"),
						),
					).toBe(true);
					message.stopReason = request === 1 ? "toolUse" : "stop";
					response.push({ type: "done", reason: message.stopReason, message });
				}
			})().catch(error =>
				response.push({
					type: "error",
					reason: "error",
					error: { ...createAssistantMessage([], "error"), errorMessage: String(error) },
				}),
			);
			return response;
		};
		const events: AgentEvent[] = [];
		const stream = agentLoop(
			[createUserMessage("Run synthetic assignments")],
			{ systemPrompt: "Synthetic test", messages: [], tools: [tool] },
			{ model, convertToLlm: identityConverter },
			undefined,
			streamFn,
		);
		for await (const event of stream) events.push(event);
		const result = await stream.result();
		expect(children).toEqual([1, 2, 3, 4, 5]);
		expect(requests).toBe(3);
		expect(events.filter(e => e.type === "tool_execution_start")).toHaveLength(1);
		expect(result.filter(m => m.role === "toolResult")).toHaveLength(1);
		expect(result.at(-1)).toMatchObject({ stopReason: "stop" });
	});
});

it("shares mixed provider and agent interruption budget without another session attempt", async () => {
	const model = { ...createModel(), api: "openai-codex-responses" as const };
	const allowances: Array<number | undefined> = [];
	const stream = agentLoop(
		[createUserMessage("Synthetic interruption")],
		{ systemPrompt: "Synthetic", messages: [], tools: [] },
		{ model, convertToLlm: identityConverter, recoveryOptions: { maxRetries: 2, baseDelayMs: 0 } },
		undefined,
		(_model, _context, options) => {
			allowances.push(options?.maxRetries);
			const response = new MockAssistantStream();
			const failure = {
				...createAssistantMessage([], "error"),
				api: model.api,
				interruption: {
					transport: "sse" as const,
					classification: "socket_closed" as const,
					providerRetriesConsumed: allowances.length === 1 ? 1 : 0,
					completedContentIndices: [],
				},
				errorMessage: "Synthetic socket interruption",
			};
			queueMicrotask(() => response.push({ type: "error", reason: "error", error: failure }));
			return response;
		},
	);
	const events: AgentEvent[] = [];
	for await (const event of stream) events.push(event);
	expect(allowances).toEqual([2, 0]);
	expect(events.filter(e => e.type === "agent_end")).toHaveLength(1);
	expect(events.filter(e => e.type === "turn_end")).toHaveLength(1);
});

it("cancels during recovery backoff without reopening or a second settlement", async () => {
	const controller = new AbortController();
	let requests = 0;
	const model = { ...createModel(), api: "openai-codex-responses" as const };
	const stream = agentLoop(
		[createUserMessage("Synthetic cancellation")],
		{ systemPrompt: "Synthetic", messages: [], tools: [] },
		{ model, convertToLlm: identityConverter },
		controller.signal,
		() => {
			requests++;
			const response = new MockAssistantStream();
			queueMicrotask(() => {
				response.push({
					type: "error",
					reason: "error",
					error: {
						...createAssistantMessage([], "error"),
						api: model.api,
						interruption: {
							transport: "sse",
							classification: "socket_closed",
							providerRetriesConsumed: 0,
							completedContentIndices: [],
						},
					},
				});
				setTimeout(() => controller.abort(), 20);
			});
			return response;
		},
	);
	const events: AgentEvent[] = [];
	for await (const event of stream) events.push(event);
	expect(requests).toBe(1);
	expect(events.filter(e => e.type === "agent_end")).toHaveLength(1);
	expect(events.filter(e => e.type === "turn_end")).toHaveLength(1);
	expect((await stream.result()).at(-1)).toMatchObject({ stopReason: "aborted" });
});

it("retains noncontiguous completed content once in quiet recovery and subsequent history", async () => {
	const model = { ...createModel(), api: "openai-codex-responses" as const };
	let requests = 0;
	const call = { type: "toolCall" as const, id: "completed", name: "synthetic", arguments: {} };
	const events: AgentEvent[] = [];
	const loop = agentLoop(
		[createUserMessage("Synthetic interleaved completion")],
		{
			systemPrompt: "Synthetic",
			messages: [],
			tools: [
				{
					name: "synthetic",
					label: "Synthetic",
					description: "Synthetic",
					parameters: Type.Object({}),
					async execute() {
						return { content: [{ type: "text", text: "Retained" }], details: {} };
					},
				},
			],
		},
		{ model, convertToLlm: identityConverter },
		undefined,
		(_model, context) => {
			const response = new MockAssistantStream();
			const request = requests++;
			queueMicrotask(() => {
				if (request === 0) {
					const partial = {
						...createAssistantMessage([{ type: "thinking" as const, thinking: "unfinished" }, call]),
						api: model.api,
					};
					response.push({ type: "start", partial });
					response.push({ type: "toolcall_end", contentIndex: 1, toolCall: call, partial });
					response.push({
						type: "error",
						reason: "error",
						error: {
							...partial,
							stopReason: "error",
							errorMessage: "Synthetic socket",
							interruption: {
								transport: "sse",
								classification: "socket_closed",
								providerRetriesConsumed: 0,
								completedContentIndices: [1],
							},
						},
					});
				} else {
					const retained = context.messages.find(m => m.role === "assistant") as AssistantMessage;
					expect(retained.content).toEqual([call]);
					expect(retained.interruption?.completedContentIndices).toEqual([0]);
					response.push({
						type: "done",
						reason: "stop",
						message: { ...createAssistantMessage([{ type: "text", text: "Done" }]), api: model.api },
					});
				}
			});
			return response;
		},
	);
	for await (const event of loop) events.push(event);
	const quiet = events.find(e => e.type === "message_recovery" && e.message.role === "assistant") as Extract<
		AgentEvent,
		{ type: "message_end" }
	>;
	expect(quiet.message).toMatchObject({ stopReason: "toolUse", content: [call] });
	expect(JSON.stringify(quiet.message)).not.toContain("unfinished");
	expect(requests).toBe(2);
});

it("preserves prototype tool execution and private receiver state", async () => {
	class SyntheticTool {
		#value = "Private receiver retained";
		name = "synthetic";
		label = "Synthetic";
		description = "Synthetic class tool";
		parameters = Type.Object({});
		async execute() {
			return { content: [{ type: "text" as const, text: this.#value }], details: {} };
		}
	}
	let request = 0;
	const loop = agentLoop(
		[createUserMessage("Synthetic class execution")],
		{ systemPrompt: "Synthetic", messages: [], tools: [new SyntheticTool()] },
		{ model: createModel(), convertToLlm: identityConverter },
		undefined,
		() => {
			const response = new MockAssistantStream();
			const message = createAssistantMessage(
				request++ === 0
					? [{ type: "toolCall", id: "class-call", name: "synthetic", arguments: {} }]
					: [{ type: "text", text: "Done" }],
				request === 1 ? "toolUse" : "stop",
			);
			queueMicrotask(() =>
				response.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message }),
			);
			return response;
		},
	);
	for await (const _event of loop) {
		/* drain */
	}
	expect((await loop.result()).find(m => m.role === "toolResult")).toMatchObject({
		isError: false,
		content: [{ type: "text", text: "Private receiver retained" }],
	});
});

it("drains admitted tools and settles when a later checkpoint cannot persist", async () => {
	let checkpoints = 0;
	let finished = false;
	const model = { ...createModel(), api: "openai-codex-responses" as const };
	const first = { type: "toolCall" as const, id: "first", name: "synthetic", arguments: {} };
	const second = { ...first, id: "second" };
	const loop = agentLoop(
		[createUserMessage("Synthetic checkpoint failure")],
		{
			systemPrompt: "Synthetic",
			messages: [],
			tools: [
				{
					name: "synthetic",
					label: "Synthetic",
					description: "Synthetic",
					nonAbortable: true,
					parameters: Type.Object({}),
					async execute() {
						await new Promise(resolve => setTimeout(resolve, 20));
						finished = true;
						return { content: [{ type: "text", text: "Drained" }], details: {} };
					},
				},
			],
		},
		{
			model,
			convertToLlm: identityConverter,
			onAssistantCheckpoint: async () => {
				if (++checkpoints === 2) throw new Error("Synthetic persistence failure");
			},
		},
		undefined,
		(_model, _ctx, options) => {
			const response = new MockAssistantStream();
			queueMicrotask(() => {
				const partial = { ...createAssistantMessage([first, second]), api: model.api };
				response.push({ type: "start", partial });
				response.push({ type: "toolcall_end", contentIndex: 0, toolCall: first, partial });
				response.push({ type: "toolcall_end", contentIndex: 1, toolCall: second, partial });
			});
			options?.signal?.addEventListener("abort", () => response.end(), { once: true });
			return response;
		},
	);
	const events: AgentEvent[] = [];
	for await (const event of loop) events.push(event);
	expect(finished).toBe(true);
	expect(events.filter(e => e.type === "agent_end")).toHaveLength(1);
	expect(events.filter(e => e.type === "tool_execution_end" && !e.isError)).toHaveLength(1);
	expect((await loop.result()).filter(m => m.role === "toolResult" && !m.isError)).toHaveLength(1);
});

it("serves a named tool once and continues interruption without forcing a fresh call", async () => {
	const model = { ...createModel(), api: "openai-codex-responses" as const };
	let choices = 0;
	let requests = 0;
	let executions = 0;
	const call = { type: "toolCall" as const, id: "named", name: "synthetic", arguments: {} };
	const loop = agentLoop(
		[createUserMessage("Synthetic named interruption")],
		{
			systemPrompt: "Synthetic",
			messages: [],
			tools: [
				{
					name: "synthetic",
					label: "Synthetic",
					description: "Synthetic",
					parameters: Type.Object({}),
					async execute() {
						executions++;
						return { content: [{ type: "text", text: "Served" }], details: {} };
					},
				},
			],
		},
		{
			model,
			convertToLlm: identityConverter,
			getToolChoice: () => {
				choices++;
				return { type: "tool", name: "synthetic" };
			},
		},
		undefined,
		(_model, context, options) => {
			const response = new MockAssistantStream();
			const request = requests++;
			queueMicrotask(() => {
				if (request === 0) {
					expect(options?.toolChoice).toEqual({ type: "tool", name: "synthetic" });
					const partial = { ...createAssistantMessage([call]), api: model.api };
					response.push({ type: "start", partial });
					response.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial });
					response.push({
						type: "error",
						reason: "error",
						error: {
							...partial,
							stopReason: "error",
							interruption: {
								transport: "sse",
								classification: "socket_closed",
								providerRetriesConsumed: 0,
								completedContentIndices: [0],
							},
						},
					});
				} else {
					expect(options?.toolChoice).toBe("none");
					expect(context.messages[0]).toMatchObject({ role: "user" });
					response.push({
						type: "done",
						reason: "stop",
						message: { ...createAssistantMessage([{ type: "text", text: "Done" }]), api: model.api },
					});
				}
			});
			return response;
		},
	);
	for await (const _event of loop) {
		/* drain */
	}
	expect(executions).toBe(1);
	expect(choices).toBe(1);
	expect(requests).toBe(2);
});

it("retains served forced choice through later empty interruption exhaustion", async () => {
	const model = { ...createModel(), api: "openai-codex-responses" as const };
	let request = 0;
	let executions = 0;
	const call = { type: "toolCall" as const, id: "forced", name: "synthetic", arguments: {} };
	const loop = agentLoop(
		[createUserMessage("Synthetic forced exhaustion")],
		{
			systemPrompt: "Synthetic",
			messages: [],
			tools: [
				{
					name: "synthetic",
					label: "Synthetic",
					description: "Synthetic",
					parameters: Type.Object({}),
					async execute() {
						executions++;
						return { content: [{ type: "text", text: "Served" }], details: {} };
					},
				},
			],
		},
		{
			model,
			toolChoice: { type: "tool", name: "synthetic" },
			convertToLlm: identityConverter,
			recoveryOptions: { maxRetries: 2, baseDelayMs: 0 },
		},
		undefined,
		() => {
			const response = new MockAssistantStream();
			const first = request++ === 0;
			queueMicrotask(() => {
				const partial = { ...createAssistantMessage(first ? [call] : []), api: model.api };
				response.push({ type: "start", partial });
				if (first) response.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial });
				response.push({
					type: "error",
					reason: "error",
					error: {
						...partial,
						stopReason: "error",
						interruption: {
							transport: "sse",
							classification: "socket_closed",
							providerRetriesConsumed: 0,
							completedContentIndices: first ? [0] : [],
						},
					},
				});
			});
			return response;
		},
	);
	const events: AgentEvent[] = [];
	for await (const event of loop) events.push(event);
	expect(executions).toBe(1);
	expect(request).toBe(3);
	const terminal = events.find(e => e.type === "turn_end") as Extract<AgentEvent, { type: "turn_end" }>;
	expect(terminal.message).toMatchObject({ stopReason: "error", interruption: { toolChoiceServed: true } });
	expect(terminal.toolResults).toHaveLength(0);
});
