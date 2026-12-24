export function completedTextResponse(responseId: string, text: string) {
	const part = { type: "output_text", text, annotations: [] };
	const item = {
		type: "message",
		id: `msg_${responseId}`,
		role: "assistant",
		status: "completed",
		content: [part],
	};
	return [
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.content_part.added", output_index: 0, content_index: 0, part: { ...part, text: "" } },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id: responseId, status: "completed", output: [item] } },
	];
}
