import { expect, it } from "bun:test";
import { hookFetch } from "@f5-sales-demo/pi-utils";
import { ThinkingLevel } from "@google/genai";
import { Type } from "@sinclair/typebox";
import { Effort, getSupportedEfforts } from "../src/model-thinking";
import { getBundledModel } from "../src/models";
import { DEFAULT_MODEL_PER_PROVIDER } from "../src/provider-models/descriptors";
import { buildGoogleVertexParams, type GoogleVertexOptions, streamGoogleVertex } from "../src/providers/google-vertex";
import { mapOptionsForApi } from "../src/stream";
import type { Context, Model } from "../src/types";

const baseEfforts = [Effort.Low, Effort.Medium, Effort.High];
const extendedEfforts = [...baseEfforts, Effort.XHigh];
const catalog = [
	{
		id: "gemini-4-argon",
		efforts: baseEfforts,
		defaultLevel: Effort.Medium,
		defaultWire: ThinkingLevel.MEDIUM,
		cost: [4, 20, 0.2, 0],
	},
	{
		id: "gemini-4-carbon",
		efforts: baseEfforts,
		defaultLevel: Effort.Medium,
		defaultWire: ThinkingLevel.MEDIUM,
		cost: [4, 20, 0.2, 0],
	},
	{
		id: "gemini-4-hydrogen",
		efforts: extendedEfforts,
		defaultLevel: Effort.High,
		defaultWire: ThinkingLevel.HIGH,
		cost: [1.5, 7.5, 0.075, 1.875],
	},
	{
		id: "gemini-4-neon",
		efforts: extendedEfforts,
		defaultLevel: Effort.High,
		defaultWire: ThinkingLevel.HIGH,
		cost: [3, 15, 0.15, 3.75],
	},
];

function vertexModel(id: string): Model<"google-vertex"> {
	const model = getBundledModel("google-vertex", id);
	if (model?.api !== "google-vertex") throw new Error(`Missing bundled Vertex model ${id}`);
	return model as Model<"google-vertex">;
}

const context: Context = { messages: [{ role: "user", content: "Reply with OK.", timestamp: 1 }] };
const sampling = { temperature: 0.7, topP: 0.9, topK: 20, minP: 0.1, presencePenalty: 0.2, repetitionPenalty: 1.1 };

it("defaults Vertex to Argon and retains older bundled models", () => {
	expect(DEFAULT_MODEL_PER_PROVIDER["google-vertex"]).toBe("gemini-4-argon");
	expect(getBundledModel("google-vertex", "gemini-3.8-flash")).toBeDefined();
	expect(getBundledModel("google-vertex", "gemini-2.5-pro")).toBeDefined();
});

for (const { id, efforts, defaultLevel, defaultWire, cost } of catalog) {
	it(`bundles ${id} with its Vertex limits, price and thinking defaults`, () => {
		const model = vertexModel(id);
		const [input, output, cacheRead, cacheWrite] = cost;
		expect(model).toMatchObject({
			api: "google-vertex",
			provider: "google-vertex",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1_048_576,
			maxTokens: 65_536,
			cost: { input, output, cacheRead, cacheWrite },
			thinking: { mode: "google-level", defaultLevel },
		});
		expect(getSupportedEfforts(model)).toEqual(efforts);
		expect(buildGoogleVertexParams(model, context).config?.thinkingConfig).toEqual({
			includeThoughts: true,
			thinkingLevel: defaultWire,
		});
		expect(() => buildGoogleVertexParams(model, context, { thinking: { enabled: true, level: "MINIMAL" } })).toThrow(
			/MINIMAL thinking is not supported/,
		);
		if (efforts === baseEfforts) {
			expect(() => mapOptionsForApi(model, { reasoning: Effort.XHigh })).toThrow(/not supported/);
		}
	});

	for (const effort of efforts) {
		it(`sends ${id} ${effort} to global Vertex v1 with standalone OAuth and fixed sampling`, async () => {
			const model = vertexModel(id);
			const token = "synthetic-vertex-token";
			const previous = Bun.env.GOOGLE_APPLICATION_CREDENTIALS;
			Bun.env.GOOGLE_APPLICATION_CREDENTIALS = "/nonexistent/synthetic-adc-must-not-be-used.json";
			let requests = 0;
			using _hook = hookFetch(async (input, init) => {
				const request = makeRequest(input, init);
				expect(request.url).toBe(
					`https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google/models/${id}:streamGenerateContent?alt=sse`,
				);
				expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
				const body = (await request.json()) as { generationConfig: unknown };
				expect(body.generationConfig).toEqual({
					maxOutputTokens: 2048,
					thinkingConfig: { includeThoughts: true, thinkingLevel: effort.toUpperCase() },
				});
				requests++;
				return vertexResponse([{ text: "OK" }]);
			});
			try {
				const options = mapOptionsForApi(
					model,
					{
						...sampling,
						reasoning: effort,
						maxTokens: 2048,
						project: "test-project",
						location: "us-central1",
					},
					token,
				) as GoogleVertexOptions;
				const result = await streamGoogleVertex(model, context, options).result();
				expect(result).toMatchObject({ provider: "google-vertex", model: id, stopReason: "stop" });
				expect(result.content).toContainEqual({ type: "text", text: "OK" });
				expect(requests).toBe(1);
			} finally {
				if (previous === undefined) delete Bun.env.GOOGLE_APPLICATION_CREDENTIALS;
				else Bun.env.GOOGLE_APPLICATION_CREDENTIALS = previous;
			}
		});
	}
}

function makeRequest(input: Request | URL | string, init?: RequestInit): Request {
	return input instanceof Request ? new Request(input, init) : new Request(String(input), init);
}

function vertexResponse(parts: Record<string, unknown>[]): Response {
	const data = JSON.stringify({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] });
	return new Response(`data: ${data}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

it("replays Gemini 4 signed text and parallel tool calls on Vertex v1", async () => {
	const model = vertexModel("gemini-4-argon");
	const textPart = { text: "Looking up both.", thoughtSignature: "dGV4dA==" };
	const signedCall = { functionCall: { name: "lookup", args: { key: "a" } }, thoughtSignature: "Y2FsbA==" };
	const unsignedCall = { functionCall: { name: "lookup", args: { key: "b" } } };
	const tools = [
		{ name: "lookup", description: "Look up a test value", parameters: Type.Object({ key: Type.String() }) },
	];
	const toolContext = { ...context, tools };
	const options = { apiKey: "synthetic-vertex-token", project: "test-project" };
	let requests = 0;
	using _hook = hookFetch(async (input, init) => {
		const body = (await makeRequest(input, init).json()) as {
			toolConfig: { functionCallingConfig: unknown };
			contents: unknown[];
		};
		requests++;
		if (requests === 1) {
			expect(body.toolConfig.functionCallingConfig).toEqual({ mode: "ANY", allowedFunctionNames: ["lookup"] });
			return vertexResponse([textPart, signedCall, unsignedCall]);
		}
		expect(body.contents.slice(1)).toEqual([
			{ role: "model", parts: [textPart, signedCall, unsignedCall] },
			{
				role: "user",
				parts: [
					{ functionResponse: { name: "lookup", response: { output: "value 1" } } },
					{ functionResponse: { name: "lookup", response: { output: "value 2" } } },
				],
			},
		]);
		return vertexResponse([{ text: "OK" }]);
	});
	const first = await streamGoogleVertex(model, toolContext, { ...options, toolChoice: { name: "lookup" } }).result();
	expect(first.stopReason).toBe("toolUse");
	const calls = first.content.filter(block => block.type === "toolCall");
	expect(calls).toHaveLength(2);
	expect(calls[0]?.id).not.toBe(calls[1]?.id);
	const replay: Context = {
		...toolContext,
		messages: [
			...toolContext.messages,
			first,
			...calls.map((call, index) => ({
				role: "toolResult" as const,
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text" as const, text: `value ${index + 1}` }],
				isError: false,
				timestamp: 2,
			})),
		],
	};
	const second = await streamGoogleVertex(model, replay, options).result();
	expect(second.stopReason).toBe("stop");
	expect(second.content).toContainEqual({ type: "text", text: "OK" });
	expect(requests).toBe(2);

	const importedCall = { ...first, model: "gemini-3.8-flash" };
	const imported = buildGoogleVertexParams(model, {
		...replay,
		messages: [...context.messages, importedCall, ...replay.messages.slice(2)],
	});
	expect(imported.contents).toMatchObject([
		{ role: "user" },
		{
			role: "model",
			parts: [{ text: textPart.text }, { thoughtSignature: "skip_thought_signature_validator" }, unsignedCall],
		},
		{ role: "user" },
	]);
});
