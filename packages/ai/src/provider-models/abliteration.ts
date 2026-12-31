import { createHash } from "node:crypto";
import type { ModelManagerOptions } from "../model-manager";
import { createThinkingConfig } from "../model-thinking";
import {
	ABLITERATION_ARLEN_MODEL,
	ABLITERATION_DEFAULT_MODEL,
	ABLITERATION_FLASH_MODEL,
	ABLITERATION_FLASH_V2_MODEL,
	ABLITERATION_ORIGIN,
	ABLITERATION_ROUTES,
	type AbliterationRoute,
	abliterationFailure,
	abliterationFetch,
	abliterationReasoning,
	isRetiredAbliterationModel,
} from "../providers/abliteration";
import type { Model } from "../types";
import { isRecord } from "../utils";

export async function listAbliterationModels(apiKey: string, signal?: AbortSignal): Promise<unknown[]> {
	const timeout = AbortSignal.timeout(10_000);
	const response = await abliterationFetch()(`${ABLITERATION_ORIGIN}/v1/models`, {
		headers: { Authorization: `Bearer ${apiKey}` },
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	const catalog: unknown = await response.json().catch(() => undefined);
	if (!response.ok) {
		const { code, message } = abliterationFailure(response.status, catalog);
		throw Object.assign(new Error(message), { code, status: response.status });
	}
	if (!isRecord(catalog) || !Array.isArray(catalog.data)) throw new Error("Invalid Abliteration model catalog.");
	return catalog.data;
}

function modelThinking(id: string, api: Model["api"]) {
	const frontier = id === ABLITERATION_DEFAULT_MODEL;
	if (
		frontier ||
		id === ABLITERATION_ARLEN_MODEL ||
		id === ABLITERATION_FLASH_MODEL ||
		id === ABLITERATION_FLASH_V2_MODEL
	) {
		const config = createThinkingConfig(
			["none", "minimal", "low", "medium", "high", "xhigh", "max"],
			"effort",
			frontier ? "max" : "high",
		);
		return {
			...config,
			supportedLevels: config.supportedLevels.map(level => {
				const { effort, hidden } = abliterationReasoning(id, level.effort, api);
				if (hidden && effort === "low") return { ...level, description: "Low reasoning with the trace hidden" };
				return effort === level.effort ? level : { ...level, description: `Uses ${effort} reasoning` };
			}),
		};
	}
	return createThinkingConfig(
		api === "openai-responses"
			? ["none", "minimal", "low", "medium", "high", "xhigh"]
			: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
	);
}

function mapCatalogEntry(provider: AbliterationRoute, entry: unknown): Model | undefined {
	if (!isRecord(entry) || entry.is_ready !== true || !isRecord(entry.access)) return undefined;
	if (entry.access.available !== true || entry.access.locked !== false) return undefined;
	const { id, display_name, name, input_modalities, context_length, max_output_length, pricing } = entry;
	if (
		typeof id !== "string" ||
		!id ||
		isRetiredAbliterationModel({ id, provider }) ||
		!Array.isArray(input_modalities) ||
		!input_modalities.includes("text") ||
		typeof context_length !== "number" ||
		!Number.isSafeInteger(context_length) ||
		context_length <= 0 ||
		typeof max_output_length !== "number" ||
		!Number.isSafeInteger(max_output_length) ||
		max_output_length <= 0
	)
		return undefined;
	const prices = isRecord(pricing) ? pricing : {};
	const perMillion = (price: unknown) => {
		if (typeof price !== "string" || !price.trim()) return undefined;
		const value = Number(price) * 1_000_000;
		return Number.isFinite(value) && value >= 0 ? value : undefined;
	};
	const input = perMillion(prices.prompt);
	const output = perMillion(prices.completion);
	const cacheRead = perMillion(prices.input_cache_read);
	const route = ABLITERATION_ROUTES[provider];
	return {
		id,
		name: (typeof display_name === "string" && display_name) || (typeof name === "string" && name) || id,
		provider,
		api: route.api,
		baseUrl: route.baseUrl,
		reasoning: true,
		thinking: modelThinking(id, route.api),
		providerDefault: id === ABLITERATION_DEFAULT_MODEL,
		input: input_modalities.includes("image") ? ["text", "image"] : ["text"],
		cost: {
			input: input ?? 0,
			output: output ?? 0,
			cacheRead: cacheRead ?? 0,
			cacheWrite: input ?? 0,
			pricingKnown: input !== undefined && output !== undefined && cacheRead !== undefined,
		},
		contextWindow: context_length,
		maxTokens: max_output_length,
		compat:
			route.api === "openai-completions"
				? {
						supportsDeveloperRole: false,
						supportsStore: false,
						supportsUsageInStreaming: true,
						maxTokensField: "max_tokens",
					}
				: undefined,
	};
}

const inFlightCatalogs = new Map<string, Promise<unknown[]>>();

function sharedCatalog(apiKey: string, fingerprint: string, signal?: AbortSignal): Promise<unknown[]> {
	if (signal) return listAbliterationModels(apiKey, signal);
	const existing = inFlightCatalogs.get(fingerprint);
	if (existing) return existing;
	const request = listAbliterationModels(apiKey).finally(() => inFlightCatalogs.delete(fingerprint));
	inFlightCatalogs.set(fingerprint, request);
	return request;
}

export function abliterationModelManagerOptions(provider: AbliterationRoute, apiKey?: string): ModelManagerOptions {
	const fingerprint = apiKey && createHash("sha256").update(apiKey).digest("hex");
	return {
		providerId: provider,
		cacheNamespace: fingerprint ? `${provider}:${fingerprint}` : provider,
		staticModels: [],
		fetchDynamicModels:
			apiKey && fingerprint
				? async signal => {
						const catalog = await sharedCatalog(apiKey, fingerprint, signal);
						return catalog.flatMap(entry => {
							const model = mapCatalogEntry(provider, entry);
							return model ? [model] : [];
						});
					}
				: undefined,
	};
}
