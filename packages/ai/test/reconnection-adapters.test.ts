import { expect, test } from "bun:test";
import { agentLoop } from "../../agent/src/agent-loop";
import { getBundledModel } from "../src/models";
import { streamOpenAIResponses } from "../src/providers/openai-responses";
import type { Message, Model } from "../src/types";
import { RecoveryState } from "../src/utils/recovery";
import { completedTextResponse } from "./fixtures/completed-text-response";

const model: Model<"openai-responses"> = {
	...getBundledModel("openai", "gpt-4o-mini")!,
	api: "openai-responses",
	baseUrl: "https://synthetic.example/v1",
};
const context = { messages: [{ role: "user" as const, content: "Original input", timestamp: 1 }] };
const recoveredAnswer = "Recovered answer.";
const completion = completedTextResponse("test-response", recoveredAnswer);
function response(events: object[]) {
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

test("OpenAI adapter uses four request retries independently of the stream budget", async () => {
	let requests = 0;
	const recovery = new RecoveryState({ sleep: async () => {}, random: () => 0.5 });
	const stream = streamOpenAIResponses(model, context, {
		apiKey: "synthetic",
		recovery,
		fetch: async () =>
			++requests <= 4
				? Response.json({ error: { code: "server_error", message: "Unavailable" } }, { status: 503 })
				: response(completion),
	});
	for await (const _event of stream) {
		/* drain */
	}
	expect((await stream.result()).stopReason).toBe("stop");
	expect(requests).toBe(5);
	expect(recovery.counters).toEqual({ request: 4, stream: 0, connection: 0 });
});

test("quota failures inside HTTP 200 streams and HTTP 429 both remain terminal", async () => {
	for (const failure of [
		response([
			{
				type: "response.failed",
				response: { status: "failed", error: { code: "insufficient_quota", message: "Account quota exhausted" } },
			},
		]),
		Response.json({ error: { code: "insufficient_quota", message: "Account quota exhausted" } }, { status: 429 }),
	]) {
		let requests = 0;
		const recovery = new RecoveryState({ sleep: async () => {} });
		const stream = streamOpenAIResponses(model, context, {
			apiKey: "synthetic",
			recovery,
			fetch: async () => {
				requests++;
				return failure;
			},
		});
		for await (const _event of stream) {
			/* drain */
		}
		expect((await stream.result()).recoveryFailure?.kind).toBe("terminal");
		expect(requests).toBe(1);
		expect(recovery.counters.request).toBe(0);
	}
});

test("a stream cut during text regenerates from confirmed history without an error row", async () => {
	let requests = 0;
	const bodies: string[] = [];
	const prefix = [
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "message", id: "unfinished", role: "assistant", content: [] },
		},
		{
			type: "response.content_part.added",
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "" },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Unfinished output" },
	];
	const loop = agentLoop(
		context.messages,
		{ systemPrompt: "Test", messages: [] },
		{ model, convertToLlm: value => value as Message[], recoveryOptions: { baseDelayMs: 0 } },
		undefined,
		(selected, requestContext, options) =>
			streamOpenAIResponses(selected as typeof model, requestContext, {
				...options,
				apiKey: "synthetic",
				fetch: async (_url, init) => {
					bodies.push(String(init?.body));
					return response(++requests === 1 ? prefix : completion);
				},
			}),
	);
	const events = [];
	for await (const event of loop) events.push(event);
	expect(requests).toBe(2);
	expect(bodies[1]).not.toContain("Unfinished output");
	expect(
		events.filter(
			event =>
				event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error",
		),
	).toHaveLength(0);
	const messages = await loop.result();
	expect(messages.filter(message => message.role === "user")).toHaveLength(1);
	expect(messages.at(-1)).toMatchObject({
		stopReason: "stop",
		content: [{ type: "text", text: recoveredAnswer }],
	});
});

test("a local first-event watchdog recovers instead of being mistaken for user cancellation", async () => {
	let requests = 0;
	const loop = agentLoop(
		context.messages,
		{ systemPrompt: "Test", messages: [] },
		{
			model,
			convertToLlm: value => value as Message[],
			streamFirstEventTimeoutMs: 15,
			recoveryOptions: { baseDelayMs: 0 },
		},
		undefined,
		(selected, requestContext, options) =>
			streamOpenAIResponses(selected as typeof model, requestContext, {
				...options,
				apiKey: "synthetic",
				fetch: async (_input, init) => {
					if (++requests > 1) return response(completion);
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), {
									once: true,
								});
							},
						}),
						{ headers: { "content-type": "text/event-stream" } },
					);
				},
			}),
	);
	for await (const _event of loop) {
		/* drain */
	}
	expect(requests).toBe(2);
	expect((await loop.result()).at(-1)).toMatchObject({
		stopReason: "stop",
		content: [{ type: "text", text: recoveredAnswer }],
	});
});
