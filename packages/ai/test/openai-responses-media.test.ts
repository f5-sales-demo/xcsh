import { expect, it } from "bun:test";
import { completeSimple } from "../src/stream";
import type { Context, Model } from "../src/types";

const model: Model<"openai-responses"> = {
	id: "gpt-6.3-astra",
	name: "GPT-6.3 Astra",
	provider: "openai",
	api: "openai-responses",
	baseUrl: "https://api.openai.com/v1",
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4000,
};
const audio = { label: "[Audio fixture]", file: new File(["wav fixture"], "audio.wav", { type: "audio/wav" }) };
const mp3 = { label: "[MP3 fixture]", file: new File(["mp3 fixture"], "audio.mp3", { type: "audio/mpeg" }) };
const video = { label: "[Video fixture]", file: new File(["mp4 fixture"], "video.mp4", { type: "video/mp4" }) };
const context: Context = {
	messages: [{ role: "user", content: `Read ${audio.label}, ${mp3.label}, and ${video.label}`, timestamp: 1 }],
};

for (const outcome of ["success", "failure", "cancellation"] as const) {
	it(`deletes hosted video on ${outcome} and retries a failed deletion`, async () => {
		const abort = new AbortController();
		let deletes = 0;
		let requested = false;
		const result = await completeSimple(model, context, {
			apiKey: "synthetic-openai-key",
			responseMedia: [audio, mp3, video],
			signal: abort.signal,
			maxRetries: 0,
			fetch: async (input, init) => {
				const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
				const endpoint = new URL(request.url).pathname;
				if (endpoint === "/v1/files" && request.method === "POST") {
					const form = await request.formData();
					expect(form.get("purpose")).toBe("user_data");
					expect(form.get("expires_after[anchor]")).toBe("created_at");
					expect(form.get("expires_after[seconds]")).toBe("3600");
					if (outcome === "cancellation") abort.abort();
					return Response.json({ id: "file_synthetic" });
				}
				if (endpoint === "/v1/files/file_synthetic" && request.method === "DELETE") {
					deletes++;
					return deletes === 1 ? new Response(null, { status: 503 }) : Response.json({ deleted: true });
				}
				expect(endpoint).toBe("/v1/responses");
				requested = true;
				const body = (await request.json()) as { tools: unknown; store: boolean; input: { content: unknown[] }[] };
				expect(body.tools).toEqual([{ type: "video_read", execution: "server" }]);
				expect(body.store).toBe(false);
				expect(body.input.at(-1)?.content.slice(-3)).toEqual([
					{
						type: "input_audio",
						audio_url: `data:audio/wav;base64,${Buffer.from("wav fixture").toString("base64")}`,
					},
					{
						type: "input_audio",
						audio_url: `data:audio/mpeg;base64,${Buffer.from("mp3 fixture").toString("base64")}`,
					},
					{ type: "input_video_reference", execution: "server", file_id: "file_synthetic" },
				]);
				if (outcome === "success") {
					const event = { type: "response.completed", response: { status: "completed", output: [] } };
					return new Response(`data: ${JSON.stringify(event)}\n\n`, {
						headers: { "Content-Type": "text/event-stream" },
					});
				}
				return Response.json({ error: { message: "synthetic error" } }, { status: 400 });
			},
		});
		expect(deletes).toBe(2);
		expect(requested).toBe(outcome !== "cancellation");
		const stopReasons = { success: "stop", failure: "error", cancellation: "aborted" } as const;
		expect(result.stopReason).toBe(stopReasons[outcome]);
		expect(result.providerPayload).toBeUndefined();
	});
}
