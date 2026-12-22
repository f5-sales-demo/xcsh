import type { Model } from "@f5-sales-demo/pi-ai";
import { findNewestFamilyModel } from "../config/model-catalog";
import type { ModelRegistry } from "../config/model-registry";
import type { RoutingPoolTiers, RoutingTier } from "./types";

export const LITELLM_MODEL_FAMILIES = {
	"litellm/anthropic": {
		label: "Anthropic · LiteLLM",
		tiers: { utility: "Haiku", balanced: "Sonnet", frontier: "Opus" },
		mode: "routing.litellmAnthropicMode",
	},
	"litellm/openai": {
		label: "OpenAI · LiteLLM",
		tiers: { utility: "Luna", balanced: "Terra", frontier: "Sol" },
		mode: "routing.litellmOpenAiMode",
	},
} as const;
export type LiteLLMFamilyId = keyof typeof LITELLM_MODEL_FAMILIES;
export const LITELLM_FAMILY_IDS = Object.keys(LITELLM_MODEL_FAMILIES) as LiteLLMFamilyId[];
export type LiteLLMFamilyModels = Record<RoutingTier, Model>;
export type LiteLLMFamilyPreview =
	| { models: LiteLLMFamilyModels; error?: undefined; unavailable?: undefined }
	| { models: Partial<LiteLLMFamilyModels>; error: string; unavailable: RoutingTier[] };
export interface LiteLLMFamilySelection {
	id: LiteLLMFamilyId;
	tiers: RoutingPoolTiers;
}

export const LITELLM_FAMILY_TIERS = ["utility", "balanced", "frontier"] as const;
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

export async function previewLiteLLMFamilyModels(
	registry: ModelRegistry,
	sessionId: string,
	family: LiteLLMFamilyId,
): Promise<LiteLLMFamilyPreview> {
	const provider = liteLLMFamilyProvider(registry, family);
	if (provider) await registry.refreshProvider(provider, "online");
	const candidates = qualifiedLiteLLMFamilyModels(registry, family);
	const models: Partial<LiteLLMFamilyModels> = {};
	const unavailable: RoutingTier[] = [];
	const missing: string[] = [];
	const unauthorized: string[] = [];
	for (const tier of LITELLM_FAMILY_TIERS) {
		const model = provider && newestForTier(candidates, family, tier, provider);
		const label = LITELLM_MODEL_FAMILIES[family].tiers[tier];
		if (!model) {
			missing.push(label);
			unavailable.push(tier);
			continue;
		}
		models[tier] = model;
		if (!(await authorizeTier(registry, sessionId, model))) {
			unauthorized.push(`${label} (${model.id})`);
			unavailable.push(tier);
		}
	}
	const errors = [];
	if (missing.length)
		errors.push(
			`LiteLLM has no live agent-qualified route for ${missing.join(", ")}. Check the gateway catalog and model audit.`,
		);
	if (unauthorized.length)
		errors.push(`LiteLLM could not authorize ${unauthorized.join(", ")}. Refresh the selection and retry.`);
	return unavailable.length
		? { models, unavailable, error: errors.join(" ") }
		: { models: models as LiteLLMFamilyModels };
}

function authorizeTier(registry: ModelRegistry, sessionId: string, model: Model) {
	return registry.getApiKey(model, sessionId).catch(() => undefined);
}

export async function validateLiteLLMFamilyModels(
	registry: ModelRegistry,
	sessionId: string,
	family: LiteLLMFamilyId,
	models: LiteLLMFamilyModels,
): Promise<LiteLLMFamilyModels> {
	const candidates = qualifiedLiteLLMFamilyModels(registry, family);
	const resolved = {} as LiteLLMFamilyModels;
	for (const tier of LITELLM_FAMILY_TIERS) {
		const selected = models[tier];
		const current = candidates.find(
			model =>
				model.provider === selected.provider &&
				model.id === selected.id &&
				model.api === selected.api &&
				model.baseUrl === selected.baseUrl,
		);
		const authorized =
			current &&
			newestForTier([current], family, tier, current.provider) &&
			(await authorizeTier(registry, sessionId, current));
		if (!current || !authorized) {
			throw new Error(
				`LiteLLM could not authorize ${LITELLM_MODEL_FAMILIES[family].tiers[tier]} (${selected.id}). Refresh the selection and retry.`,
			);
		}
		resolved[tier] = current;
	}
	return resolved;
}

export function restoreLegacyLiteLLMFamily(tiers: RoutingPoolTiers | undefined): LiteLLMFamilySelection | undefined {
	if (
		!tiers ||
		!LITELLM_FAMILY_TIERS.every(tier => typeof tiers[tier] === "string" && openAITier(tiers[tier]) === tier)
	)
		return undefined;
	return {
		id: "litellm/openai",
		tiers: {
			utility: `litellm/${tiers.utility}`,
			balanced: `litellm/${tiers.balanced}`,
			frontier: `litellm/${tiers.frontier}`,
		},
	};
}
