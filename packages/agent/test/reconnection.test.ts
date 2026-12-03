import { expect, test } from "bun:test";
import { type AssistantMessage, getBundledModel, type Message } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { classifyRecoveryFailure } from "@f5-sales-demo/pi-ai/utils/recovery";
import { Type } from "@sinclair/typebox";
import { agentLoop } from "../src/agent-loop";
import type { AgentEvent, AgentLoopConfig } from "../src/types";

const model = getBundledModel("openai", "gpt-4o-mini")!;
function message(stopReason: "stop" | "error", code = "ECONNRESET"): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: stopReason === "stop" ? [{ type: "text", text: "Recovered" }] : [],
		stopReason,
		timestamp: Date.now(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		...(stopReason === "error"
			? { errorMessage: "socket failed", recoveryFailure: classifyRecoveryFailure({ code }, "stream") }
			: {}),
	};
}
async function run(failures: number, overrides: Partial<AgentLoopConfig> = {}, signal?: AbortSignal) {
	let calls = 0;
	const requests: Message[][] = [];
	const events: AgentEvent[] = [];
	const config: AgentLoopConfig = {
		model,
		convertToLlm: value => value as Message[],
		recoveryOptions: { baseDelayMs: 0, unboundedConnectionRetries: false },
		...overrides,
	};
	const loop = agentLoop(
		[{ role: "user", content: "Original input", timestamp: 1 }],
		{ systemPrompt: "Test", messages: [] },
		config,
		signal,
		(_model, context) => {
			requests.push(structuredClone(context.messages));
			const output = message(calls++ < failures ? "error" : "stop");
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "start", partial: { ...output, content: [] } });
			if (output.stopReason === "error") stream.push({ type: "error", reason: "error", error: output });
			else stream.push({ type: "done", reason: "stop", message: output });
			return stream;
		},
	);
	for await (const event of loop) events.push(structuredClone(event));
	return { calls, events, requests, messages: await loop.result() };
}

test("transient attempts stay out of terminal messages and original input is submitted once", async () => {
	const result = await run(3);
	expect(result.calls).toBe(4);
	expect(
		result.events.filter(
			event =>
				event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error",
		),
	).toHaveLength(0);
	expect(result.events.filter(event => event.type === "message_start" && event.message.role === "user")).toHaveLength(
		1,
	);
	expect(
		result.events.filter(event => event.type === "recovery_status" && event.status.phase === "waiting"),
	).toHaveLength(3);
	expect(result.messages.filter(m => m.role === "assistant")).toHaveLength(1);
	for (const request of result.requests) expect(request).toHaveLength(1);
});

test("five retries end in one terminal error and no extra agent cycle", async () => {
	const result = await run(10);
	expect(result.calls).toBe(6);
	expect(
		result.events.filter(
			event =>
				event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error",
		),
	).toHaveLength(1);
	expect(result.events.filter(event => event.type === "agent_end")).toHaveLength(1);
	expect(result.messages.at(-1)).toMatchObject({ stopReason: "error", recoveryId: expect.any(String) });
});

test("retry disabled and structured terminal failure make no recovery request", async () => {
	expect((await run(2, { recoveryOptions: { enabled: false } })).calls).toBe(1);
});

test("cancellation restores steering captured after a confirmed tool result", async () => {
	const controller = new AbortController();
	const queued: Message = { role: "user", content: "Queued input", timestamp: 2 };
	const restored: Message[] = [];
	let executed = false;
	let taken = false;
	let requests = 0;
	const selected = { ...model, api: "openai-codex-responses" as const };
	const call = { type: "toolCall" as const, id: "confirmed", name: "synthetic", arguments: {} };
	const loop = agentLoop(
		[{ role: "user", content: "Original input", timestamp: 1 }],
		{
			systemPrompt: "Test",
			messages: [],
			tools: [
				{
					name: "synthetic",
					label: "Synthetic",
					description: "Synthetic",
					parameters: Type.Object({}),
					async execute() {
						executed = true;
						return { content: [{ type: "text", text: "Confirmed result" }] };
					},
				},
			],
		},
		{
			model: selected,
			convertToLlm: value => value as Message[],
			interruptMode: "immediate",
			getSteeringMessages: async () => {
				if (!executed || taken) return [];
				taken = true;
				return [queued];
			},
			restoreSteeringMessages: messages => restored.push(...(messages as Message[])),
		},
		controller.signal,
		() => {
			requests++;
			const output = { ...message("error"), api: selected.api, content: [call] };
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "start", partial: output });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: output });
			stream.push({ type: "error", reason: "error", error: output });
			return stream;
		},
	);
	for await (const event of loop)
		if (event.type === "recovery_status" && event.status.phase === "waiting") controller.abort();
	expect(executed).toBe(true);
	expect(restored).toEqual([queued]);
	expect(requests).toBe(1);
	expect((await loop.result()).filter(result => result.role === "toolResult")).toHaveLength(1);
});

for (const phase of ["credentials", "continuation"] as const)
	test(`cancellation settles immediately during ${phase} preparation`, async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<string>();
		const controller = new AbortController();
		let requests = 0;
		const pending = async () => {
			entered.resolve();
			return release.promise;
		};
		const config: AgentLoopConfig = {
			model,
			convertToLlm: value => value as Message[],
			recoveryOptions: { baseDelayMs: 0 },
			...(phase === "credentials"
				? { getApiKey: pending }
				: {
						beforeRecoveryRetry: async () => {
							await pending();
						},
					}),
		};
		const loop = agentLoop(
			[{ role: "user", content: "Original input", timestamp: 1 }],
			{ systemPrompt: "Test", messages: [] },
			config,
			controller.signal,
			() => {
				requests++;
				const stream = new AssistantMessageEventStream();
				stream.push({ type: "error", reason: "error", error: message("error") });
				return stream;
			},
		);
		try {
			await entered.promise;
			controller.abort();
			const settled = Promise.withResolvers<void>();
			const timer = setTimeout(() => settled.reject(new Error("Cancellation did not settle")), 250);
			try {
				await Promise.race([loop.result(), settled.promise]);
			} finally {
				clearTimeout(timer);
			}
			expect((await loop.result()).at(-1)).toMatchObject({ stopReason: "aborted" });
			expect(requests).toBe(phase === "credentials" ? 0 : 1);
		} finally {
			release.resolve("synthetic");
		}
	});
