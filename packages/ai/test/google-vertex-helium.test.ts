import { expect, it } from "bun:test";
import { ThinkingLevel } from "@google/genai";
import { Effort, getSupportedEfforts } from "../src/model-thinking";
import { getBundledModel } from "../src/models";
import { buildGoogleVertexParams, type GoogleVertexOptions } from "../src/providers/google-vertex";
import { mapOptionsForApi } from "../src/stream";
import type { Context, Model } from "../src/types";

function vertexModel(id: string): Model<"google-vertex"> {
	const model = getBundledModel("google-vertex", id);
	if (model?.api !== "google-vertex") throw new Error(`Missing Vertex model ${id}`);
	return model as Model<"google-vertex">;
}

const image = { type: "image", data: "AA==", mimeType: "image/png" } as const;
const context: Context = { messages: [{ role: "user", content: [image], timestamp: 1 }] };

it("uses the documented Helium thinking levels with fixed sampling and the v1 streaming limit", () => {
	const model = vertexModel("gemini-helium");
	expect(model.maxTokens).toBe(65_536);
	expect(model.contextWindow).toBe(1_048_576);
	const levels = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
	expect(getSupportedEfforts(model)).toEqual(levels);
	for (const effort of levels) {
		const options = mapOptionsForApi(model, {
			reasoning: effort,
			maxTokens: 1024,
			temperature: 0.5,
			topK: 10,
			topP: 0.8,
		}) as GoogleVertexOptions;
		expect(buildGoogleVertexParams(model, context, options).config).toMatchObject({
			maxOutputTokens: 1024,
			thinkingConfig: { includeThoughts: true, thinkingLevel: effort.toUpperCase() },
		});
		const config = buildGoogleVertexParams(model, context, options).config;
		expect(config?.temperature).toBeUndefined();
		expect(config?.topP).toBeUndefined();
		expect(config?.topK).toBeUndefined();
	}
	expect(buildGoogleVertexParams(model, context).config?.thinkingConfig?.thinkingLevel).toBe(ThinkingLevel.HIGH);
});

it("matches Helium tool IDs and replays image history across a model switch", () => {
	const helium = vertexModel("gemini-helium");
	const neon = vertexModel("gemini-4-neon");
	const signature = "Y2FsbA==";
	const messages: Context["messages"] = [
		...context.messages,
		{
			role: "assistant",
			api: "google-vertex",
			provider: "google-vertex",
			model: helium.id,
			content: [{ type: "toolCall", id: "call_1", name: "lookup", arguments: {}, thoughtSignature: signature }],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "lookup",
			content: [{ type: "text", text: "found" }],
			isError: false,
			timestamp: 3,
		},
	];
	const inlineData = { mimeType: "image/png", data: "AA==" };
	const replay = (model: Model<"google-vertex">) => buildGoogleVertexParams(model, { messages }).contents;
	expect(replay(helium)).toEqual([
		{ role: "user", parts: [{ inlineData }] },
		{
			role: "model",
			parts: [{ functionCall: { name: "lookup", args: {}, id: "call_1" }, thoughtSignature: signature }],
		},
		{ role: "user", parts: [{ functionResponse: { name: "lookup", response: { output: "found" }, id: "call_1" } }] },
	]);
	expect(replay(neon)).toEqual([
		{ role: "user", parts: [{ inlineData }] },
		{
			role: "model",
			parts: [{ functionCall: { name: "lookup", args: {} }, thoughtSignature: "skip_thought_signature_validator" }],
		},
		{ role: "user", parts: [{ functionResponse: { name: "lookup", response: { output: "found" } } }] },
	]);
});
