import type { Model } from "@f5-sales-demo/pi-ai";
import { findAutomaticModel, parseAutomaticModelSelector } from "../config/model-catalog";
import type { ModelRegistry } from "../config/model-registry";
import {
	LITELLM_FAMILY_TIERS,
	LITELLM_MODEL_FAMILIES,
	type LiteLLMFamilyId,
	type LiteLLMFamilyModels,
	liteLLMFamilyProvider,
	previewLiteLLMFamilyModels,
	qualifiedLiteLLMFamilyModels,
	validateLiteLLMFamilyModels,
} from "./litellm-family";
import type { RoutingTier } from "./types";

export const MODEL_FAMILY_IDS = ["litellm/anthropic", "litellm/openai", "openai-codex/openai"] as const;
export type ModelFamilyId = (typeof MODEL_FAMILY_IDS)[number];

export const MODEL_FAMILIES = {
	"litellm/anthropic": {
		name: "Anthropic",
		connection: "LiteLLM",
		label: LITELLM_MODEL_FAMILIES["litellm/anthropic"].label,
	},
	"litellm/openai": {
		name: "OpenAI",
		connection: "LiteLLM",
		label: LITELLM_MODEL_FAMILIES["litellm/openai"].label,
	},
	"openai-codex/openai": {
		name: "OpenAI",
		label: "OpenAI · ChatGPT Plus/Pro",
		connection: "ChatGPT Plus/Pro",
	},
} as const;

const SUBSCRIPTION_PROVIDER = "openai-codex";
const subscriptionAssignments = {
	utility: "openai-codex/gpt-6-luna",
	balanced: "openai-codex/latest-sol",
	frontier: "openai-codex/latest-sol",
} satisfies Record<RoutingTier, string>;

export interface ModelFamilyProvider {
	id: string;
	label: string;
	families: readonly ModelFamilyId[];
	subscription?: boolean;
}

export const MODEL_FAMILY_PROVIDERS: readonly ModelFamilyProvider[] = [
	{ id: "litellm", label: "LiteLLM", families: ["litellm/anthropic", "litellm/openai"] },
	{ id: "openai-codex", label: "ChatGPT Plus/Pro", families: ["openai-codex/openai"], subscription: true },
];

export interface ModelFamilySelection {
	id: ModelFamilyId;
	tiers: Record<RoutingTier, string>;
	plan?: string;
}

export interface ModelFamilyReview {
	models: Partial<LiteLLMFamilyModels>;
	plan?: Model;
	error?: string;
	unavailable?: readonly (keyof LiteLLMFamilyModels)[];
	fallback?: readonly (keyof LiteLLMFamilyModels | "plan")[];
}

export function isLiteLLMFamily(id: ModelFamilyId): id is LiteLLMFamilyId {
	return id === "litellm/anthropic" || id === "litellm/openai";
}

export function modelFamilyProvider(registry: ModelRegistry, id: ModelFamilyId): string | undefined {
	return isLiteLLMFamily(id) ? liteLLMFamilyProvider(registry, id) : SUBSCRIPTION_PROVIDER;
}

export function listModelFamilyProviders(
	registry: Pick<ModelRegistry, "getProviderAccessState" | "getLiteLLMAnthropicMessagesRoute">,
	excluded: readonly string[],
	providers = MODEL_FAMILY_PROVIDERS,
) {
	return providers.flatMap(provider => {
		if (excluded.includes(provider.id)) return [];
		const states = [registry.getProviderAccessState(provider.id)];
		if (provider.id === "litellm") {
			const messages = registry.getLiteLLMAnthropicMessagesRoute();
			if (messages && messages.provider !== provider.id)
				states.push(registry.getProviderAccessState(messages.provider));
		}
		const configured = states.some(state => state.configured);
		if (!configured) return [];
		const usable = states.some(
			state => state.selectable && (!provider.subscription || state.credentialSource === "stored-oauth"),
		);
		const issue = states.find(state => !state.selectable && state.configured);
		return [
			{
				...provider,
				usable,
				problem:
					provider.subscription && states[0].credentialSource !== "stored-oauth"
						? "Sign in with /login"
						: (issue?.failureReason ?? (issue ? "Check connection" : undefined)),
			},
		];
	});
}

export function modelSelector(model: Model): string {
	return `${model.provider}/${model.id}`;
}

function sameRoute(a: Model | undefined, b: Model | undefined): boolean {
	return (
		a === b || (!!a && !!b && modelSelector(a) === modelSelector(b) && a.api === b.api && a.baseUrl === b.baseUrl)
	);
}

function approvedSubscriptionModel(selector: string, candidates: Model[]): Model | undefined {
	return parseAutomaticModelSelector(selector)
		? findAutomaticModel(selector, candidates, model => model)
		: candidates.find(model => modelSelector(model) === selector);
}

/** Resolve curated assignments against the signed-in account's live catalog. */
async function resolveSubscriptionFamily(
	registry: ModelRegistry,
	sessionId: string,
	provider: string,
): Promise<ModelFamilyReview> {
	const candidates = qualifiedSubscriptionModels(registry, provider);
	const authorize = async (selector: string) => {
		const model = approvedSubscriptionModel(selector, candidates);
		return model && (await registry.getApiKey(model, sessionId).catch(() => undefined)) ? model : undefined;
	};
	const balanced = await authorize(subscriptionAssignments.balanced);
	if (!balanced)
		return {
			models: {},
			error: "The approved OpenAI default is unavailable. Check your ChatGPT entitlements or sign in again with /login.",
		};
	const [utility, frontier, plan] = await Promise.all([
		authorize(subscriptionAssignments.utility),
		authorize(subscriptionAssignments.frontier),
		authorize(subscriptionAssignments.frontier),
	]);
	const fallback: NonNullable<ModelFamilyReview["fallback"]>[number][] = [];
	if (!utility) fallback.push("utility");
	if (!frontier) fallback.push("frontier");
	if (!plan) fallback.push("plan");
	return {
		models: { utility: utility ?? balanced, balanced, frontier: frontier ?? balanced },
		plan: plan ?? balanced,
		fallback,
	};
}

function qualifiedSubscriptionModels(registry: ModelRegistry, provider: string): Model[] {
	const discovery = registry.getProviderDiscoveryState(provider);
	if (
		discovery?.status !== "ok" ||
		discovery.stale ||
		registry.getProviderAccessState(provider).credentialSource !== "stored-oauth"
	)
		return [];
	const entitled = new Set(discovery.models);
	return registry
		.getAvailable()
		.filter(
			model =>
				model.provider === provider &&
				model.visibility !== "hide" &&
				model.api === "openai-codex-responses" &&
				entitled.has(model.id) &&
				Object.values(subscriptionAssignments).some(selector => approvedSubscriptionModel(selector, [model])),
		);
}

export function qualifiedModelFamilyModels(registry: ModelRegistry, id: ModelFamilyId): Model[] {
	return isLiteLLMFamily(id)
		? qualifiedLiteLLMFamilyModels(registry, id)
		: qualifiedSubscriptionModels(registry, SUBSCRIPTION_PROVIDER);
}

export async function reviewModelFamily(
	registry: ModelRegistry,
	sessionId: string,
	id: ModelFamilyId,
	refresh = true,
): Promise<ModelFamilyReview> {
	if (isLiteLLMFamily(id)) {
		const provider = liteLLMFamilyProvider(registry, id);
		if (!provider || !registry.getProviderAccessState(provider).configured) {
			return { models: {}, error: "Configure the LiteLLM gateway with /login." };
		}
		return previewLiteLLMFamilyModels(registry, sessionId, id);
	}
	const provider = SUBSCRIPTION_PROVIDER;
	if (registry.getProviderAccessState(provider).credentialSource !== "stored-oauth") {
		return { models: {}, error: "Sign in to ChatGPT Plus/Pro with /login." };
	}
	if (refresh) await registry.refreshProvider(provider, "online");
	const access = registry.getProviderAccessState(provider);
	if (access.failureReason) return { models: {}, error: access.failureReason };
	return resolveSubscriptionFamily(registry, sessionId, provider);
}

export function completeFamilyReview(
	review: ModelFamilyReview,
): review is ModelFamilyReview & { models: LiteLLMFamilyModels } {
	return !review.error && !!(review.models.utility && review.models.balanced && review.models.frontier);
}

export async function validateModelFamily(
	registry: ModelRegistry,
	sessionId: string,
	id: ModelFamilyId,
	review: ModelFamilyReview,
	refresh: boolean,
): Promise<{ models: LiteLLMFamilyModels; selection: ModelFamilySelection }> {
	if (!completeFamilyReview(review)) throw new Error(review.error ?? "The family review is incomplete.");
	let models = review.models;
	if (isLiteLLMFamily(id)) {
		const provider = liteLLMFamilyProvider(registry, id);
		if (refresh && provider) await registry.refreshProvider(provider, "online");
		models = await validateLiteLLMFamilyModels(registry, sessionId, id, models);
	} else {
		const checked = refresh
			? await reviewModelFamily(registry, sessionId, id)
			: await resolveSubscriptionFamily(registry, sessionId, SUBSCRIPTION_PROVIDER);
		if (!completeFamilyReview(checked)) throw new Error(checked.error ?? "The family review is incomplete.");
		if (
			!LITELLM_FAMILY_TIERS.every(tier => sameRoute(models[tier], checked.models[tier])) ||
			!sameRoute(review.plan, checked.plan) ||
			String(review.fallback) !== String(checked.fallback)
		)
			throw new Error("The approved routes changed. Review the current assignments before applying.");
		models = checked.models;
		review = checked;
	}
	return {
		models,
		selection: {
			id,
			tiers: {
				utility: modelSelector(models.utility),
				balanced: modelSelector(models.balanced),
				frontier: modelSelector(models.frontier),
			},
			...(review.plan && { plan: modelSelector(review.plan) }),
		},
	};
}

export function resolveCommittedFamily(registry: ModelRegistry, selection: ModelFamilySelection) {
	const models = qualifiedModelFamilyModels(registry, selection.id);
	const find = (selector: string) => models.find(model => modelSelector(model) === selector);
	const { tiers } = selection;
	const balanced = find(tiers.balanced);
	const utility = find(tiers.utility);
	const frontier = find(tiers.frontier);
	const plan = find(selection.plan ?? tiers.frontier);
	if (!balanced || (isLiteLLMFamily(selection.id) && (!utility || !frontier || !plan))) return undefined;
	return {
		models: { balanced, utility: utility ?? balanced, frontier: frontier ?? balanced },
		plan: plan ?? balanced,
	};
}
