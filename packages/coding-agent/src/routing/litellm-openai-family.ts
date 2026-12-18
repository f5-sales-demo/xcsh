import type { Model } from "@f5-sales-demo/pi-ai";
import type { ModelRegistry } from "../config/model-registry";
import type { RoutingPoolTiers, RoutingTier } from "./types";

export const LITELLM_OPENAI_FAMILY = "litellm/openai";
export const LITELLM_OPENAI_FAMILY_LABEL = "OpenAI · LiteLLM";
export const LITELLM_OPENAI_TIER_LABELS = { utility: "Luna", balanced: "Terra", frontier: "Sol" } as const;
const TIERS = ["utility", "balanced", "frontier"] as const;
const versionOrder = new Intl.Collator("en", { numeric: true });

export type LiteLLMOpenAIModels = Record<RoutingTier, Model>;

function tierForModel(id: string): RoutingTier | undefined {
	const series = /^gpt-\d+(?:\.\d+)*-(luna|terra|sol)$/i.exec(id)?.[1].toLowerCase();
	return TIERS.find(tier => LITELLM_OPENAI_TIER_LABELS[tier].toLowerCase() === series);
}

export function qualifiedLiteLLMOpenAIModels(registry: ModelRegistry): Model[] {
	const state = registry.getProviderDiscoveryState("litellm");
	if (state?.status !== "ok" || state.stale) return [];
	const advertised = new Set(state.models);
	return registry
		.getAvailable()
		.filter(
			model =>
				model.provider === "litellm" &&
				model.visibility !== "hide" &&
				model.litellmAudit?.capability === "agent" &&
				(model.api === "openai-responses" || model.api === "openai-completions") &&
				advertised.has(model.id) &&
				tierForModel(model.id) !== undefined,
		);
}

export async function discoverLiteLLMOpenAIModels(
	registry: ModelRegistry,
	sessionId: string,
): Promise<LiteLLMOpenAIModels> {
	await registry.refreshProvider("litellm", "online");
	const discovery = registry.getProviderDiscoveryState("litellm");
	if (discovery?.status !== "ok" || discovery.stale) {
		throw new Error(
			"LiteLLM model discovery could not verify the current catalog. Check the provider connection and retry.",
		);
	}
	const candidates = qualifiedLiteLLMOpenAIModels(registry);
	const resolved = {} as LiteLLMOpenAIModels;
	const missing: string[] = [];
	for (const tier of TIERS) {
		const model = candidates
			.filter(candidate => tierForModel(candidate.id) === tier)
			.sort((a, b) => versionOrder.compare(b.id, a.id))[0];
		if (model) resolved[tier] = model;
		else missing.push(LITELLM_OPENAI_TIER_LABELS[tier]);
	}
	if (missing.length) {
		throw new Error(
			`LiteLLM has no available agent-qualified model for ${missing.join(", ")}. Check the catalog and model audit, then retry.`,
		);
	}
	await validateLiteLLMOpenAIModels(registry, sessionId, resolved);
	return resolved;
}

export async function validateLiteLLMOpenAIModels(
	registry: ModelRegistry,
	sessionId: string,
	models: LiteLLMOpenAIModels,
): Promise<void> {
	const currentModels = qualifiedLiteLLMOpenAIModels(registry);
	for (const tier of TIERS) {
		const selected = models[tier];
		const current = currentModels.find(
			model => model.id === selected.id && model.api === selected.api && model.baseUrl === selected.baseUrl,
		);
		if (!current || tierForModel(current.id) !== tier || !(await registry.getApiKey(current, sessionId))) {
			throw new Error(
				`LiteLLM could not authorize ${LITELLM_OPENAI_TIER_LABELS[tier]} (${selected.id}). Refresh the selection and retry.`,
			);
		}
	}
}

export function isLiteLLMOpenAISelection(tiers: RoutingPoolTiers | undefined): tiers is RoutingPoolTiers {
	return (
		tiers !== undefined && TIERS.every(tier => typeof tiers[tier] === "string" && tierForModel(tiers[tier]) === tier)
	);
}
