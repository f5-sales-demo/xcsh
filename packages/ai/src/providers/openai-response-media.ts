import { logger } from "@f5-sales-demo/pi-utils";
import type OpenAI from "openai";
import type { ResponseCreateParamsStreaming, ResponseMediaUserMessage } from "openai/resources/responses/responses";
import type { Model, OpenAIResponseMedia } from "../types";

const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
const MAX_VIDEO_BYTES = 48 * 1024 * 1024;

export function supportsOpenAIResponseMedia(model: Model | undefined): boolean {
	return (
		model?.api === "openai-responses" &&
		model.provider === "openai" &&
		model.baseUrl.replace(/\/+$/, "") === "https://api.openai.com/v1" &&
		/^gpt-6\.3-astra(?:-\d{4}-\d{2}-\d{2})?$/.test(model.id)
	);
}

export function validateOpenAIResponseMedia(attachments: readonly OpenAIResponseMedia[]): void {
	let audioBytes = 0;
	let videoBytes = 0;
	for (const { file } of attachments) {
		if (!file.size) throw new Error("Media attachments must have content.");
		if (file.type === "video/mp4") videoBytes += file.size;
		else if (file.type === "audio/wav" || file.type === "audio/mpeg") audioBytes += file.size;
		else throw new Error("Responses attachments must be WAV, MP3, or MP4.");
	}
	if (audioBytes > MAX_AUDIO_BYTES || videoBytes > MAX_VIDEO_BYTES)
		throw new Error("Per-message media limits are 12 MiB of audio and 48 MiB of video.");
}

export async function attachOpenAIResponseMedia(
	client: OpenAI,
	params: ResponseCreateParamsStreaming,
	attachments: readonly OpenAIResponseMedia[],
	uploads: string[],
	signal: AbortSignal,
): Promise<void> {
	validateOpenAIResponseMedia(attachments);
	if (!Array.isArray(params.input)) throw new Error("Media attachments require a user message.");
	const userIndex = params.input.findLastIndex(item => {
		if (!("role" in item) || item.role !== "user" || !("content" in item) || !Array.isArray(item.content))
			return false;
		const content = item.content;
		return attachments.every(({ label }) =>
			content.some(part => part.type === "input_text" && part.text.includes(label)),
		);
	});
	const userItem = params.input[userIndex];
	if (!userItem || !("content" in userItem) || !Array.isArray(userItem.content))
		throw new Error("Media attachment labels are missing from the message.");
	const content: ResponseMediaUserMessage["content"] = userItem.content.filter(
		part => part.type === "input_text" || part.type === "input_image" || part.type === "input_file",
	);
	for (const { file } of attachments) {
		signal.throwIfAborted();
		if (file.type !== "video/mp4") {
			content.push({
				type: "input_audio",
				audio_url: `data:${file.type};base64,${Buffer.from(await file.arrayBuffer()).toString("base64")}`,
			});
			continue;
		}
		// Let an accepted upload return its ID even if the user cancels. The caller's
		// finally block can then delete it. Expiry covers an ambiguous transport failure.
		const uploaded = await client.files.create(
			{
				file,
				purpose: "user_data",
				expires_after: { anchor: "created_at", seconds: 3600 },
			},
			{ timeout: 25_000, maxRetries: 0 },
		);
		uploads.push(uploaded.id);
		content.push({ type: "input_video_reference", execution: "server", file_id: uploaded.id });
	}
	signal.throwIfAborted();
	params.input[userIndex] = { type: "message", role: "user", content };
	if (uploads.length) {
		params.tools = [{ type: "video_read", execution: "server" }];
		params.tool_choice = "auto";
		delete params.parallel_tool_calls;
	}
	params.store = false;
	delete params.previous_response_id;
	delete params.conversation;
}

export async function deleteOpenAIResponseMedia(client: OpenAI, uploads: string[]): Promise<void> {
	await Promise.all(
		uploads.map(async id => {
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					await client.files.delete(id, { timeout: 5_000, maxRetries: 0 });
					return;
				} catch (error) {
					if (error instanceof Error && "status" in error && error.status === 404) return;
					if (attempt < 2) await Bun.sleep(250 * (attempt + 1));
				}
			}
			logger.warn("Could not delete a hosted video. The upload expires after one hour.");
		}),
	);
}
