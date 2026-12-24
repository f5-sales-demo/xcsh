import type { Model } from "@f5-sales-demo/pi-ai";
import { findNewestFamilyModel } from "../config/model-catalog";
import type { ModelRegistry } from "../config/model-registry";
import { type FamilyModels, MODEL_FAMILY_TIERS as LITELLM_FAMILY_TIERS } from "./model-family-registry";
import type { RoutingTier } from "./types";

export { LITELLM_FAMILY_TIERS };

export const LITELLM_MODEL_FAMILIES = {
	"litellm/anthropic": {
		label: "Anthropic · LiteLLM",
		tiers: { utility: "Haiku", balanced: "Sonnet", frontier: "Opus" },
	},
	"litellm/openai": {
		label: "OpenAI · LiteLLM",
		tiers: { utility: "Luna", balanced: "Terra", frontier: "Sol" },
	},
} as const;
export type LiteLLMFamilyId = keyof typeof LITELLM_MODEL_FAMILIES;
export const LITELLM_FAMILY_IDS = Object.keys(LITELLM_MODEL_FAMILIES) as LiteLLMFamilyId[];
export type LiteLLMFamilyModels = FamilyModels;
export type LiteLLMFamilyPreview =
	| { models: LiteLLMFamilyModels; error?: undefined; unavailable?: undefined }
	| { models: Partial<LiteLLMFamilyModels>; error: string; unavailable: RoutingTier[] };

const versionOrder = new Intl.Collator("en", { numeric: true });

function familyRoute(registry: ModelRegistry, family: LiteLLMFamilyId) {
	return family === "litellm/anthropic"
		? registry.getLiteLLMAnthropicMessagesRoute()
		: { provider: "litellm", baseUrl: undefined };
}

function openAITier(id: string): RoutingTier | undefined {
	const series = /^gpt-\d+(?:\.\d+)*-(luna|terra|sol)$/i.exec(id)?.[1].toLowerCase();
	return LITELLM_FAMILY_TIERS.find(
		tier => LITELLM_MODEL_FAMILIES["litellm/openai"].tiers[tier].toLowerCase() === series,
	);
}

function newestForTier(models: Model[], family: LiteLLMFamilyId, tier: RoutingTier, provider: string) {
	if (family === "litellm/openai") {
		return models.filter(model => openAITier(model.id) === tier).sort((a, b) => versionOrder.compare(b.id, a.id))[0];
	}
	const series = LITELLM_MODEL_FAMILIES[family].tiers[tier].toLowerCase();
	return findNewestFamilyModel({ provider, family: series }, models, model => model);
}

export function liteLLMFamilyProvider(registry: ModelRegistry, family: LiteLLMFamilyId): string | undefined {
	return familyRoute(registry, family)?.provider;
}

export function qualifiedLiteLLMFamilyModels(registry: ModelRegistry, family: LiteLLMFamilyId): Model[] {
	const route = familyRoute(registry, family);
	if (!route) return [];
	const state = registry.getProviderDiscoveryState(route.provider);
	if (state?.status !== "ok" || state.stale) return [];
	const advertised = new Set(state.models);
	return registry
		.getAvailable()
		.filter(
			model =>
				model.provider === route.provider &&
				model.visibility !== "hide" &&
				model.litellmAudit?.capability === "agent" &&
				model.litellmAudit.expiresAt > Date.now() &&
				advertised.has(model.id) &&
				(family === "litellm/anthropic"
					? model.api === "anthropic-messages" && model.baseUrl === route.baseUrl
					: (model.api === "openai-responses" || model.api === "openai-completions") &&
						openAITier(model.id) !== undefined),
		);
}

export async function discoverLiteLLMFamilyModels(
	registry: ModelRegistry,
	sessionId: string,
	family: LiteLLMFamilyId,
): Promise<LiteLLMFamilyModels> {
	const preview = await previewLiteLLMFamilyModels(registry, sessionId, family);
	if (preview.error !== undefined) throw new Error(preview.error);
	return preview.models;
}

/** Read only the current qualified catalog. Discovery and authorization are explicit operations. */
export function inspectLiteLLMFamilyModels(registry: ModelRegistry, family: LiteLLMFamilyId): LiteLLMFamilyPreview {
	const provider = liteLLMFamilyProvider(registry, family);
	const candidates = qualifiedLiteLLMFamilyModels(registry, family);
	const models: Partial<LiteLLMFamilyModels> = {};
	const unavailable = LITELLM_FAMILY_TIERS.filter(tier => {
		const model = provider && newestForTier(candidates, family, tier, provider);
		if (model) models[tier] = model;
		return !model;
	});
	const missing = unavailable.map(tier => LITELLM_MODEL_FAMILIES[family].tiers[tier]);
	return unavailable.length
		? {
				models,
				unavailable,
				error: `LiteLLM has no live agent-qualified route for ${missing.join(", ")}. Check the gateway catalog and run xcsh models audit --provider litellm.`,
			}
		: { models: models as LiteLLMFamilyModels };
}

export async function previewLiteLLMFamilyModels(
	registry: ModelRegistry,
	sessionId: string,
	family: LiteLLMFamilyId,
	refresh = true,
): Promise<LiteLLMFamilyPreview> {
	const provider = liteLLMFamilyProvider(registry, family);
	if (provider && refresh) await registry.refreshProvider(provider, "online");
	const review = inspectLiteLLMFamilyModels(registry, family);
	const unauthorized: RoutingTier[] = [];
	for (const tier of LITELLM_FAMILY_TIERS) {
		const model = review.models[tier];
		if (model && !(await authorizeTier(registry, sessionId, model))) unauthorized.push(tier);
	}
	if (!unauthorized.length) return review;
	const labels = unauthorized.map(
		tier => `${LITELLM_MODEL_FAMILIES[family].tiers[tier]} (${review.models[tier]?.id})`,
	);
	return {
		models: review.models,
		unavailable: [...(review.unavailable ?? []), ...unauthorized],
		error: [review.error, `LiteLLM could not authorize ${labels.join(", ")}. Refresh the selection and retry.`]
			.filter(Boolean)
			.join(" "),
	};
}

function authorizeTier(registry: ModelRegistry, sessionId: string, model: Model) {
	return registry.getApiKey(model, sessionId).catch(() => undefined);
}
