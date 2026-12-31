import type { AssistantMessage, Message, Model, StreamOptions } from "../types";
import { isRecord } from "../utils";
import { attachRecoveryFailure } from "../utils/recovery";

export const ABLITERATION_ORIGIN = "https://api.abliteration.ai";
export const ABLITERATION_CONSOLE = "https://abliteration.ai/console";
export const ABLITERATION_DEFAULT_MODEL = "abliterated-model-large-v2";
export const ABLITERATION_FLASH_MODEL = "abliterated-model-large-flash";
export const ABLITERATION_FLASH_V2_MODEL = "abliterated-model-large-flash-v2";
export const ABLITERATION_ARLEN_MODEL = "arlen-1";

export const ABLITERATION_ROUTES = {
	abliteration: { api: "openai-completions", label: "Chat Completions", baseUrl: `${ABLITERATION_ORIGIN}/v1` },
	"abliteration-responses": { api: "openai-responses", label: "Responses", baseUrl: `${ABLITERATION_ORIGIN}/v1` },
	"abliteration-messages": { api: "anthropic-messages", label: "Messages", baseUrl: ABLITERATION_ORIGIN },
} as const;

export type AbliterationRoute = keyof typeof ABLITERATION_ROUTES;
export const ABLITERATION_ROUTE_IDS = Object.keys(ABLITERATION_ROUTES) as AbliterationRoute[];

export function isAbliterationRoute(provider: string): provider is AbliterationRoute {
	return Object.hasOwn(ABLITERATION_ROUTES, provider);
}

export function isRetiredAbliterationModel({ id, provider }: { id: string; provider?: string }): boolean {
	return (
		id.trim().toLowerCase() === "abliterated-model-large" &&
		(provider === undefined || isAbliterationRoute(provider.toLowerCase()))
	);
}

export function assertAbliterationModel(
	model: Pick<Model, "provider" | "api" | "baseUrl"> & Partial<Pick<Model, "id">>,
): void {
	if (model.id !== undefined && isRetiredAbliterationModel({ id: model.id, provider: model.provider }))
		throw new Error("Abliterated Large is retired.");
	if (!isAbliterationRoute(model.provider)) throw new Error("Select a built-in Abliteration route.");
	const route = ABLITERATION_ROUTES[model.provider];
	if (model.api !== route.api || model.baseUrl.replace(/\/$/, "") !== route.baseUrl)
		throw new Error("Abliteration requires its built-in transport and api.abliteration.ai endpoint.");
}

export function abliterationReasoning(
	modelId: string,
	requested?: string,
	api?: Model["api"],
): { effort?: string; hidden: boolean } {
	if (!requested || requested === "inherit") return { hidden: false };
	const off = requested === "none" || requested === "off";
	const largeV2 = modelId === ABLITERATION_DEFAULT_MODEL;
	if (off) return { effort: largeV2 ? "low" : "none", hidden: true };
	const deepest = requested === "max" || requested === "ultra";
	let effort = deepest ? "max" : requested;
	if (largeV2 || modelId === ABLITERATION_ARLEN_MODEL)
		effort = ["minimal", "low"].includes(effort) ? "low" : ["xhigh", "max"].includes(effort) ? "max" : "high";
	else if (modelId === ABLITERATION_FLASH_MODEL || modelId === ABLITERATION_FLASH_V2_MODEL)
		effort = ["minimal", "low"].includes(effort) ? "low" : effort === "max" ? "max" : "high";
	else if (effort === "max" && (api === "openai-responses" || !api)) effort = "xhigh";
	return { effort, hidden: false };
}

export function abliterationSessionHeaders(options?: Pick<StreamOptions, "headers" | "sessionId">) {
	const headers = { ...options?.headers };
	if (options?.sessionId && !Object.keys(headers).some(name => name.toLowerCase() === "x-abliteration-session-id"))
		headers["x-abliteration-session-id"] = options.sessionId;
	return headers;
}

const ABLITERATION_IMAGE_LIMIT = 12;
const IMAGE_LIMIT_CODE = "image_count_limit_exceeded";
const IMAGE_OMITTED = `[Image omitted due to Abliteration’s ${ABLITERATION_IMAGE_LIMIT}-image limit.]`;

class AbliterationImageHookError extends Error {
	readonly code = IMAGE_LIMIT_CODE;

	constructor() {
		super(
			`A payload hook exceeded Abliteration’s ${ABLITERATION_IMAGE_LIMIT}-image limit. Remove images added by the hook and retry.`,
		);
	}
}

interface WireImage {
	content: unknown[];
	index: number;
}

function collectWireImages(payload: unknown, api: Model["api"]): WireImage[] {
	const images: WireImage[] = [];
	if (!isRecord(payload)) return images;
	const imageType = api === "openai-responses" ? "input_image" : api === "openai-completions" ? "image_url" : "image";
	const items = api === "openai-responses" ? payload.input : payload.messages;
	if (!Array.isArray(items)) return images;

	const visitContent = (content: unknown) => {
		if (!Array.isArray(content)) return;
		for (const [index, block] of content.entries()) {
			if (!isRecord(block)) continue;
			if (block.type === imageType) images.push({ content, index });
			else if (api === "anthropic-messages" && block.type === "tool_result") visitContent(block.content);
		}
	};
	for (const item of items) {
		if (!isRecord(item)) continue;
		visitContent(item.content);
		if (api === "openai-responses") visitContent(item.output);
	}
	return images;
}

/** Project only the converted request. The source messages (including saved images) are untouched. */
export class AbliterationImageBudget {
	readonly #latestPrompt: Message | undefined;
	#promptContent?: unknown[];

	constructor(
		private readonly api: Model["api"],
		messages: readonly Message[],
	) {
		this.#latestPrompt = messages.findLast(
			message => message.role === "user" && !message.synthetic && message.attribution !== "agent",
		);
	}

	markPromptContent(message: Message, content: unknown[]): void {
		if (message === this.#latestPrompt) this.#promptContent = content;
	}

	project(payload: unknown): AssistantMessage["imageOmissions"] {
		const images = collectWireImages(payload, this.api);
		if (images.length <= ABLITERATION_IMAGE_LIMIT) return undefined;

		const promptImages = images.filter(image => image.content === this.#promptContent);
		const historyImages = images.filter(image => image.content !== this.#promptContent);
		const currentPrompt = Math.max(0, promptImages.length - ABLITERATION_IMAGE_LIMIT);
		const history = Math.max(0, historyImages.length - Math.max(0, ABLITERATION_IMAGE_LIMIT - promptImages.length));
		const placeholder = { type: this.api === "openai-responses" ? "input_text" : "text", text: IMAGE_OMITTED };
		for (const { content, index } of [...promptImages.slice(0, currentPrompt), ...historyImages.slice(0, history)]) {
			content[index] = { ...placeholder };
		}
		return { total: images.length - ABLITERATION_IMAGE_LIMIT, currentPrompt };
	}

	validate(payload: unknown): void {
		if (collectWireImages(payload, this.api).length > ABLITERATION_IMAGE_LIMIT)
			throw new AbliterationImageHookError();
	}
}

export function abliterationFailure(status?: number, error?: unknown): { code: string; message: string } {
	const outer = isRecord(error) ? error : {};
	const details = isRecord(outer.error) ? outer.error : outer;
	const envelope = isRecord(details.error) ? details.error : details;
	const recovery = isRecord(outer.recoveryFailure) ? outer.recoveryFailure : {};
	const code = envelope.code ?? details.providerFailureCode ?? recovery.providerCode;
	const type = envelope.type;
	const message = [envelope.message, details.message, outer.message]
		.filter((value): value is string => typeof value === "string")
		.join("\n");
	if (
		[code, type].some(
			value =>
				typeof value === "string" &&
				/^(?:image_count_limit_exceeded|too_many_images|max_images_exceeded|maximum_images_exceeded|image_count_exceeded)$/i.test(
					value,
				),
		) ||
		/\b(?:too many images|(?:at most|up to|max(?:imum)?(?: of| is)?)\s+\d+\s+images|(?:image count|number of images).{0,45}(?:exceed|limit|maximum|allowed)|(?:limit|maximum) of \d+ images)\b/i.test(
			message,
		)
	)
		return {
			code: IMAGE_LIMIT_CODE,
			message:
				"Abliteration rejected the request because it contains too many images. Retry with fewer image attachments or start a new session.",
		};
	if (
		code === "web_search_organization_disabled" ||
		(status === 403 && /Web search is disabled for this organization/i.test(message))
	)
		return {
			code: "web_search_organization_disabled",
			message: "Abliteration web tools are disabled for this organization.",
		};
	if (code === "policy_evaluation_unavailable" || /\bpolicy_evaluation_unavailable\b/.test(message))
		return {
			code: "policy_evaluation_unavailable",
			message: "Abliteration policy evaluation is temporarily unavailable.",
		};
	if (code === "policy_violation" || type === "policy_error" || /\bpolicy_violation\b/.test(message))
		return {
			code: "policy_violation",
			message: "Abliteration blocked the request under a project or platform policy.",
		};
	if (
		status === 401 ||
		status === 403 ||
		code === "invalid_api_key" ||
		type === "auth_error" ||
		/requires reauthentication/i.test(message)
	)
		return {
			code: "invalid_api_key",
			message: "Abliteration requires reauthentication. Reconnect Abliteration in /model.",
		};
	if (
		status === 402 ||
		type === "billing_error" ||
		code === "insufficient_credits" ||
		code === "credits_required" ||
		/\b(?:insufficient_credits|credits_required)\b/.test(message)
	)
		return {
			code: "insufficient_credits",
			message: "Abliteration project credits are exhausted or its spend limit was reached.",
		};
	if (status === 429 || type === "rate_limit_error" || code === "rate_limit_exceeded")
		return { code: "rate_limit_exceeded", message: "Abliteration rate limit exceeded." };
	return {
		code: status && status < 500 ? "invalid_request_error" : "provider_error",
		message: status ? `Abliteration request failed (HTTP ${status}).` : "Abliteration stream or request failed.",
	};
}

export function abliterationError(error: unknown): ReturnType<typeof abliterationFailure> {
	if (error instanceof AbliterationImageHookError) return { code: error.code, message: error.message };
	const status = isRecord(error) && typeof error.status === "number" ? error.status : undefined;
	return abliterationFailure(status, error);
}

export function isAbliterationImageLimitError(error: unknown): boolean {
	return abliterationError(error).code === IMAGE_LIMIT_CODE;
}

export function recordAbliterationFailure(output: AssistantMessage, error: unknown, timeoutMessage?: string): void {
	const failure = abliterationError(error);
	output.providerFailureCode = failure.code;
	output.errorMessage = timeoutMessage ?? (output.stopReason === "aborted" ? "Request was aborted" : failure.message);
	if (!timeoutMessage && output.stopReason === "error" && failure.code === IMAGE_LIMIT_CODE)
		attachRecoveryFailure(
			output,
			{ ...failure, status: output.recoveryFailure?.status },
			output.recoveryFailure?.stage,
		);
}

/** Keep credentials on the fixed origin, including for SDK requests and redirects. */
export function abliterationFetch(transport: NonNullable<StreamOptions["fetch"]> = fetch): typeof fetch {
	const request: typeof fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.origin !== ABLITERATION_ORIGIN || url.username || url.password)
				throw new Error("Abliteration credentials require api.abliteration.ai.");
			const response = await transport(input, { ...init, redirect: "error" });
			if (response.ok) return response;
			const headers = new Headers({ "content-type": "application/json" });
			const retryAfter = response.headers.get("retry-after");
			if (retryAfter) headers.set("retry-after", retryAfter);
			const failure = abliterationFailure(response.status, await response.json().catch(() => undefined));
			return new Response(JSON.stringify({ type: "error", error: { type: failure.code, ...failure } }), {
				status: response.status,
				headers,
			});
		},
		{ preconnect: fetch.preconnect },
	);
	return request;
}
