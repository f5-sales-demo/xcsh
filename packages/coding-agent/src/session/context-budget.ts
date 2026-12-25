import {
	type Context,
	getModelEffectiveContextWindow,
	type Model,
	type SimpleStreamOptions,
} from "@f5-sales-demo/pi-ai";

/** Estimate the portable provider-visible input, including framing and tool schemas. */
export function estimateContextComponents(context: Context, model: Model) {
	const systemPrompt = context.systemPrompt ? Math.ceil(context.systemPrompt.length / 4) + 4 : 0;
	let tools = 0;
	let messages = 0;
	const chatOnly = model.litellmAudit?.capability === "chat";
	if (!chatOnly && context.tools?.length) {
		tools = Math.ceil(
			JSON.stringify(
				context.tools.map(({ name, description, parameters }) => ({
					name,
					description,
					parameters,
				})),
			).length / 4,
		);
	}
	for (const message of context.messages) {
		if (
			message.role === "assistant" &&
			(message.stopReason === "error" || message.stopReason === "aborted") &&
			message.content.length === 0
		)
			continue;
		if (chatOnly && message.role === "toolResult") continue;
		let chars = 0;
		let images = 0;
		if (typeof message.content === "string") {
			chars = message.content.length;
		} else {
			for (const block of message.content) {
				if (block.type === "text") chars += block.text.length;
				if (block.type === "image" && model.input.includes("image")) images++;
				if (!chatOnly && block.type === "toolCall")
					chars += block.name.length + JSON.stringify(block.arguments).length;
				if (
					!chatOnly &&
					block.type === "thinking" &&
					message.role === "assistant" &&
					message.provider === model.provider &&
					message.api === model.api &&
					message.model === model.id
				) {
					chars += block.thinking.length;
				}
			}
		}
		if (!chatOnly || chars) messages += 4 + Math.ceil(chars / 4) + images * 1200;
	}
	return { systemPrompt, tools, messages };
}

export function estimateContextInput(context: Context, model: Model): number {
	const { systemPrompt, tools, messages } = estimateContextComponents(context, model);
	return systemPrompt + tools + messages;
}

export function answerOutputReserve(model: Model, options?: SimpleStreamOptions): number {
	return Math.min(model.maxTokens, options?.maxTokens ?? 32_000);
}

export function requestFits(context: Context, model: Model, options?: SimpleStreamOptions): boolean {
	const window = getModelEffectiveContextWindow(model);
	return window <= 0 || estimateContextInput(context, model) + answerOutputReserve(model, options) <= window;
}

export function distinctModelRoutes(models: readonly Model[]): Model[] {
	const routes = new Map<string, Model>();
	for (const model of models) {
		const key = JSON.stringify([model.provider, model.id, model.api, model.baseUrl]);
		if (!routes.has(key)) routes.set(key, model);
	}
	return [...routes.values()];
}
