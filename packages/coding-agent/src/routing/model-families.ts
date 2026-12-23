import {
	ABLITERATION_DEFAULT_MODEL,
	ABLITERATION_FLASH_MODEL,
	ABLITERATION_FLASH_V2_MODEL,
	ABLITERATION_ROUTES,
	type AbliterationRoute,
	type Model,
} from "@f5-sales-demo/pi-ai";
import { findAutomaticModel, parseAutomaticModelSelector } from "../config/model-catalog";
import type { ModelRegistry } from "../config/model-registry";
import {
	LITELLM_MODEL_FAMILIES,
	type LiteLLMFamilyId,
	type LiteLLMFamilyModels,
	liteLLMFamilyProvider,
	previewLiteLLMFamilyModels,
	qualifiedLiteLLMFamilyModels,
	validateLiteLLMFamilyModels,
} from "./litellm-family";
import {
	createModelFamilyRegistry,
	type FamilyReview,
	type FamilySelection,
	isCompleteFamilyReview,
	MODEL_FAMILY_TIERS,
	type ModelFamilyDefinition,
	modelSelector,
} from "./model-family-registry";
import type { RoutingTier } from "./types";

export { modelSelector };

export const ABLITERATION_FAMILY_ID = "abliteration/abliteration";
const ABLITERATION_FAMILY_ROUTE: AbliterationRoute = "abliteration";
const ABLITERATION_FAMILY_TIERS = {
	utility: ABLITERATION_FLASH_MODEL,
	balanced: ABLITERATION_FLASH_V2_MODEL,
	frontier: ABLITERATION_DEFAULT_MODEL,
} satisfies Record<RoutingTier, string>;

const SUBSCRIPTION_PROVIDER = "openai-codex";
const subscriptionAssignments = {
	utility: "openai-codex/gpt-6-luna",
	balanced: "openai-codex/latest-sol",
	frontier: "openai-codex/latest-sol",
} satisfies Record<RoutingTier, string>;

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

function qualifiedAbliterationFamilyModels(registry: ModelRegistry): Model[] {
	const provider = ABLITERATION_FAMILY_ROUTE;
	const route = ABLITERATION_ROUTES[provider];
	const discovery = registry.getProviderDiscoveryState(provider);
	if (discovery?.status !== "ok" || discovery.stale) return [];
	return registry
		.getAvailable()
		.filter(
			model =>
				model.provider === provider &&
				model.api === route.api &&
				model.baseUrl === route.baseUrl &&
				model.visibility !== "hide" &&
				discovery.models.includes(model.id) &&
				Object.values(ABLITERATION_FAMILY_TIERS).includes(model.id) &&
				(model.id !== ABLITERATION_FAMILY_TIERS.balanced || model.input.includes("image")),
		);
}

async function reviewAbliterationFamily(
	registry: ModelRegistry,
	sessionId: string,
	refresh: boolean,
): Promise<ModelFamilyReview> {
	const provider = ABLITERATION_FAMILY_ROUTE;
	if (!registry.getProviderAccessState(provider).configured)
		return { models: {}, error: "Connect your Abliteration project with /login." };
	if (refresh) await registry.refreshProvider(provider, "online");
	const access = registry.getProviderAccessState(provider);
	if (!access.selectable || access.catalogFreshness !== "fresh")
		return { models: {}, error: access.failureReason ?? "A fresh Abliteration project catalog is unavailable." };
	const candidates = qualifiedAbliterationFamilyModels(registry);
	const models: Partial<LiteLLMFamilyModels> = {};
	const unavailable = MODEL_FAMILY_TIERS.filter(tier => {
		const model = candidates.find(model => model.id === ABLITERATION_FAMILY_TIERS[tier]);
		if (model) models[tier] = model;
		return !model;
	});
	if (unavailable.length)
		return {
			models,
			unavailable,
			error: `The Abliteration project is missing qualified assignments: ${unavailable
				.map(tier => ABLITERATION_FAMILY_TIERS[tier])
				.join(", ")}.`,
		};
	const plan = models.frontier;
	const credentialBinding =
		models.balanced && (await registry.getAbliterationCatalogBinding(models.balanced, sessionId));
	if (!credentialBinding)
		return { models, error: "The Abliteration project credential changed. Check the connection with /login." };
	return { models, plan, credentialBinding };
}

function liteLLMFamily(id: LiteLLMFamilyId, name: string): ModelFamilyDefinition {
	return {
		name,
		label: LITELLM_MODEL_FAMILIES[id].label,
		tierLabels: LITELLM_MODEL_FAMILIES[id].tiers,
		connection: "LiteLLM",
		group: { id: "litellm", label: "LiteLLM" },
		provider: registry => liteLLMFamilyProvider(registry, id),
		available: registry => qualifiedLiteLLMFamilyModels(registry, id),
		review: (registry, sessionId) => previewLiteLLMFamilyModels(registry, sessionId, id),
		revalidate: async (registry, sessionId, review, refresh) => {
			const provider = liteLLMFamilyProvider(registry, id);
			if (refresh && provider) await registry.refreshProvider(provider, "online");
			return { ...review, models: await validateLiteLLMFamilyModels(registry, sessionId, id, review.models) };
		},
	};
}

export const MODEL_FAMILIES = {
	"litellm/anthropic": liteLLMFamily("litellm/anthropic", "Anthropic"),
	"litellm/openai": liteLLMFamily("litellm/openai", "OpenAI"),
	"openai-codex/openai": {
		name: "OpenAI",
		label: "OpenAI · ChatGPT Plus/Pro",
		connection: "ChatGPT Plus/Pro",
		group: { id: SUBSCRIPTION_PROVIDER, label: "ChatGPT Plus/Pro", subscription: true },
		provider: () => SUBSCRIPTION_PROVIDER,
		available: registry => qualifiedSubscriptionModels(registry, SUBSCRIPTION_PROVIDER),
		review: async (registry, sessionId, refresh) => {
			if (registry.getProviderAccessState(SUBSCRIPTION_PROVIDER).credentialSource !== "stored-oauth")
				return { models: {}, error: "Sign in to ChatGPT Plus/Pro with /login." };
			if (refresh) await registry.refreshProvider(SUBSCRIPTION_PROVIDER, "online");
			const access = registry.getProviderAccessState(SUBSCRIPTION_PROVIDER);
			if (access.failureReason) return { models: {}, error: access.failureReason };
			return resolveSubscriptionFamily(registry, sessionId, SUBSCRIPTION_PROVIDER);
		},
	},
	[ABLITERATION_FAMILY_ID]: {
		name: "Abliteration",
		label: "Abliteration · Chat Completions",
		connection: "Chat Completions",
		group: { id: ABLITERATION_FAMILY_ROUTE, label: "Abliteration" },
		provider: () => ABLITERATION_FAMILY_ROUTE,
		available: qualifiedAbliterationFamilyModels,
		review: reviewAbliterationFamily,
		checkAssignments: ({ models, plan }) =>
			MODEL_FAMILY_TIERS.every(tier => models[tier].id === ABLITERATION_FAMILY_TIERS[tier]) &&
			plan === models.frontier,
		bindCredential: (registry, sessionId, { models }) =>
			registry.getAbliterationCatalogBinding(models.balanced, sessionId),
		balancedEffort: "high",
		retainImageHistory: true,
		checkContextCapacity: true,
	},
} satisfies Record<string, ModelFamilyDefinition>;

export type ModelFamilyId = keyof typeof MODEL_FAMILIES;
export type ModelFamilySelection = FamilySelection<ModelFamilyId>;
export type ModelFamilyReview = FamilyReview;
const familyRegistry = createModelFamilyRegistry(MODEL_FAMILIES);
export const MODEL_FAMILY_IDS: readonly ModelFamilyId[] = familyRegistry.ids;
export const isModelFamilyId = familyRegistry.has;
export const completeFamilyReview = isCompleteFamilyReview;
export const validateModelFamily = familyRegistry.validate;
export const resolveCommittedFamily = familyRegistry.resolve;
export const authorizeCommittedFamily = familyRegistry.authorizeRoutes;
export const authorizeModelFamilyRequest = familyRegistry.authorizeRequest;

export function getModelFamilyDefinition(id: ModelFamilyId): ModelFamilyDefinition {
	return MODEL_FAMILIES[id];
}

export function isLiteLLMFamily(id: ModelFamilyId): id is LiteLLMFamilyId {
	return MODEL_FAMILIES[id].group.id === "litellm";
}

export function modelFamilyProvider(registry: ModelRegistry, id: ModelFamilyId): string | undefined {
	return getModelFamilyDefinition(id).provider(registry);
}

export function qualifiedModelFamilyModels(registry: ModelRegistry, id: ModelFamilyId): Model[] {
	return getModelFamilyDefinition(id).available(registry);
}

export function reviewModelFamily(
	registry: ModelRegistry,
	sessionId: string,
	id: ModelFamilyId,
	refresh = true,
): Promise<ModelFamilyReview> {
	const provider = modelFamilyProvider(registry, id);
	if (!provider || !registry.getProviderAccessState(provider).configured)
		return Promise.resolve({ models: {}, error: `Connect ${MODEL_FAMILIES[id].connection} with /login.` });
	return familyRegistry.review(registry, sessionId, id, refresh);
}

export interface ModelFamilyProvider {
	id: string;
	label: string;
	families: readonly ModelFamilyId[];
	subscription?: boolean;
}

const providerGroups = new Map<string, ModelFamilyProvider>();
for (const id of MODEL_FAMILY_IDS) {
	const { group } = getModelFamilyDefinition(id);
	const prior = providerGroups.get(group.id);
	providerGroups.set(group.id, { ...group, families: [...(prior?.families ?? []), id] });
}
export const MODEL_FAMILY_PROVIDERS: readonly ModelFamilyProvider[] = [...providerGroups.values()];

export function listModelFamilyProviders(
	registry: Pick<ModelRegistry, "getProviderAccessState" | "getLiteLLMAnthropicMessagesRoute">,
	excluded: readonly string[],
	providers = MODEL_FAMILY_PROVIDERS,
) {
	return providers.flatMap(provider => {
		if (excluded.includes(provider.id)) return [];
		const states = [registry.getProviderAccessState(provider.id)];
		for (const id of provider.families) {
			const definition = getModelFamilyDefinition(id);
			if (definition.group.id !== provider.id) continue;
			const route = definition.provider(registry as ModelRegistry);
			if (route && route !== provider.id && !excluded.includes(route))
				states.push(registry.getProviderAccessState(route));
		}
		if (!states.some(state => state.configured)) return [];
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
