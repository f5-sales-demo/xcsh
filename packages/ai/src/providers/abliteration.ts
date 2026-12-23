import type { Model, StreamOptions } from "../types";
import { isRecord } from "../utils";

export const ABLITERATION_ORIGIN = "https://api.abliteration.ai";
export const ABLITERATION_CONSOLE = "https://abliteration.ai/console";
export const ABLITERATION_DEFAULT_MODEL = "abliterated-model-large-v2";
export const ABLITERATION_FLASH_MODEL = "abliterated-model-large-flash";
export const ABLITERATION_FLASH_V2_MODEL = "abliterated-model-large-flash-v2";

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
	if (largeV2)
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

export function abliterationFailure(status?: number, error?: unknown): { code: string; message: string } {
	const outer = isRecord(error) ? error : {};
	const details = isRecord(outer.error) ? outer.error : outer;
	const envelope = isRecord(details.error) ? details.error : details;
	const recovery = isRecord(outer.recoveryFailure) ? outer.recoveryFailure : {};
	const code = envelope.code ?? details.providerFailureCode ?? recovery.providerCode;
	const type = envelope.type;
	const message = typeof details.message === "string" ? details.message : "";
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
		return { code: "invalid_api_key", message: "Abliteration requires reauthentication. Run /login abliteration." };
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
	const status = isRecord(error) && typeof error.status === "number" ? error.status : undefined;
	return abliterationFailure(status, error);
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
