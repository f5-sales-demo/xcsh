import {
	ABLITERATION_ARLEN_MODEL,
	ABLITERATION_DEFAULT_MODEL,
	ABLITERATION_FLASH_MODEL,
	ABLITERATION_FLASH_V2_MODEL,
	ABLITERATION_ROUTES,
	type AbliterationRoute,
	Effort,
	type Model,
} from "@f5-sales-demo/pi-ai";
import { findAutomaticModel, getGPTModelSeries, LITELLM_ANTHROPIC_PLAN_MODEL } from "../config/model-catalog";
import type { ModelRegistry } from "../config/model-registry";
import {
	inspectLiteLLMFamilyModels,
	LITELLM_MODEL_FAMILIES,
	type LiteLLMFamilyId,
	type LiteLLMFamilyModels,
	liteLLMFamilyProvider,
	previewLiteLLMFamilyModels,
	qualifiedLiteLLMFamilyModels,
} from "./litellm-family";
import {
	createModelFamilyRegistry,
	type FamilyRecoveryKind,
	type FamilyReview,
	type FamilySelection,
	familyPlanEffort,
	isCompleteFamilyReview,
	MODEL_FAMILY_TIERS,
	type ModelFamilyDefinition,
	ModelFamilyReviewError,
	modelSelector,
} from "./model-family-registry";
import type { RoutingTier } from "./types";
import {
	VERTEX_FAMILY_EFFORTS,
	VERTEX_FAMILY_ID,
	VERTEX_FAMILY_PLAN,
	VERTEX_FAMILY_PROVIDER,
} from "./vertex-family-access";

export { familyPlanEffort, modelSelector };

export const ABLITERATION_FAMILY_ID = "abliteration/abliteration";
const ABLITERATION_FAMILY_ROUTE: AbliterationRoute = "abliteration";
const abliterationPlan = { id: ABLITERATION_ARLEN_MODEL, effort: Effort.Max };
const ABLITERATION_FAMILY_TIERS = {
	utility: ABLITERATION_FLASH_MODEL,
	balanced: ABLITERATION_FLASH_V2_MODEL,
	frontier: ABLITERATION_DEFAULT_MODEL,
} satisfies Record<RoutingTier, string>;

const SUBSCRIPTION_PROVIDER = "openai-codex";
const subscriptionPlan = {
	id: "gpt-6.3-astra",
	effort: Effort.High,
	lowerEfforts: [Effort.Medium, Effort.Low, Effort.Minimal],
};
const liteLLMAnthropicPlan = { id: LITELLM_ANTHROPIC_PLAN_MODEL, effort: Effort.High, fallbackToFrontier: true };
const subscriptionAssignments = {
	utility: "openai-codex/latest-luna",
	balanced: "openai-codex/latest-terra",
	frontier: "openai-codex/latest-sol",
} satisfies Record<RoutingTier, string>;

function subscriptionReview(balanced?: Model, utility?: Model, frontier?: Model, plan?: Model): ModelFamilyReview {
	if (!balanced)
		return {
			models: { utility, frontier },
			unavailable: ["balanced"],
			error: "The catalog is missing the approved OpenAI default (Terra). Check your ChatGPT model access.",
		};
	const fallback: NonNullable<ModelFamilyReview["fallback"]>[number][] = [];
	if (!utility) fallback.push("utility");
	if (!frontier) fallback.push("frontier");
	return {
		models: { utility: utility ?? balanced, balanced, frontier: frontier ?? balanced },
		plan,
		fallback,
		...(!plan && {
			unavailable: ["plan"],
			error: "The ChatGPT catalog is missing the Plan assignment (gpt-6.3-astra) with supported reasoning. Check your ChatGPT model access.",
		}),
	};
}

function inspectSubscriptionFamily(registry: ModelRegistry): ModelFamilyReview {
	const access = registry.getProviderAccessState(SUBSCRIPTION_PROVIDER);
	if (access.credentialSource !== "stored-oauth")
		return { models: {}, error: "Sign in to ChatGPT Plus/Pro with /model." };
	if (access.failureReason) return { models: {}, error: access.failureReason };
	const candidates = qualifiedSubscriptionModels(registry, SUBSCRIPTION_PROVIDER);
	const frontier = findAutomaticModel(subscriptionAssignments.frontier, candidates, model => model);
	return subscriptionReview(
		findAutomaticModel(subscriptionAssignments.balanced, candidates, model => model),
		findAutomaticModel(subscriptionAssignments.utility, candidates, model => model),
		frontier,
		candidates.find(model => familyPlanEffort({ planModel: subscriptionPlan }, model)),
	);
}

/** Resolve curated assignments against the signed-in account's live catalog. */
async function resolveSubscriptionFamily(registry: ModelRegistry, sessionId: string): Promise<ModelFamilyReview> {
	const candidates = qualifiedSubscriptionModels(registry, SUBSCRIPTION_PROVIDER);
	const authorize = async (selector: string) => {
		const model = findAutomaticModel(selector, candidates, model => model);
		return model && (await registry.getApiKey(model, sessionId).catch(() => undefined)) ? model : undefined;
	};
	const balanced = await authorize(subscriptionAssignments.balanced);
	if (!balanced) return subscriptionReview();
	const plan = candidates.find(model => familyPlanEffort({ planModel: subscriptionPlan }, model));
	const [utility, frontier, planKey] = await Promise.all([
		authorize(subscriptionAssignments.utility),
		authorize(subscriptionAssignments.frontier),
		plan && registry.getApiKey(plan, sessionId).catch(() => undefined),
	]);
	return subscriptionReview(balanced, utility, frontier, planKey ? plan : undefined);
}

function qualifiedSubscriptionModels(registry: ModelRegistry, provider: string): Model[] {
	return registry
		.getAutomaticModelCandidates(provider, registry.getAvailable())
		.filter(model => getGPTModelSeries(model.id) !== undefined || model.id === subscriptionPlan.id);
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
				(Object.values(ABLITERATION_FAMILY_TIERS).includes(model.id) || model.id === abliterationPlan.id) &&
				(model.id !== ABLITERATION_FAMILY_TIERS.balanced || model.input.includes("image")),
		);
}

function inspectAbliterationFamily(registry: ModelRegistry): ModelFamilyReview {
	const provider = ABLITERATION_FAMILY_ROUTE;
	const access = registry.getProviderAccessState(provider);
	if (!access.configured) return { models: {}, error: "Connect your Abliteration project with /model." };
	if (!access.selectable || access.catalogFreshness !== "fresh")
		return { models: {}, error: access.failureReason ?? "A fresh Abliteration project catalog is unavailable." };
	const candidates = qualifiedAbliterationFamilyModels(registry);
	const models: Partial<LiteLLMFamilyModels> = {};
	const unavailable = MODEL_FAMILY_TIERS.filter(tier => {
		const model = candidates.find(model => model.id === ABLITERATION_FAMILY_TIERS[tier]);
		if (model) models[tier] = model;
		return !model;
	});
	const plan = candidates.find(model => familyPlanEffort({ planModel: abliterationPlan }, model));
	if (unavailable.length || !plan)
		return {
			models,
			plan,
			unavailable: plan ? unavailable : [...unavailable, "plan"],
			error: `The Abliteration project is missing qualified assignments: ${[
				...unavailable.map(tier => ABLITERATION_FAMILY_TIERS[tier]),
				...(!plan ? [`Plan (${abliterationPlan.id})`] : []),
			].join(", ")}.`,
		};
	return { models, plan };
}

async function reviewAbliterationFamily(
	registry: ModelRegistry,
	sessionId: string,
	refresh: boolean,
): Promise<ModelFamilyReview> {
	const provider = ABLITERATION_FAMILY_ROUTE;
	if (refresh && registry.getProviderAccessState(provider).configured)
		await registry.refreshProvider(provider, "online");
	const review = inspectAbliterationFamily(registry);
	if (!isCompleteFamilyReview(review)) return review;
	const credentialBinding = await registry.getAbliterationCatalogBinding(review.models.balanced, sessionId);
	if (!credentialBinding)
		return {
			models: review.models,
			error: "The Abliteration project credential changed. Check the connection with /model.",
		};
	if (!review.plan || !(await registry.getApiKey(review.plan, sessionId).catch(() => undefined)))
		return {
			models: review.models,
			unavailable: ["plan"],
			error: "Authorize Arlen-1 on the connected Abliteration project in /model.",
		};
	return { ...review, credentialBinding };
}

function liteLLMFamily(id: LiteLLMFamilyId, name: string): ModelFamilyDefinition {
	const planModel = id === "litellm/anthropic" ? liteLLMAnthropicPlan : undefined;
	const preferredPlan = (registry: ModelRegistry) =>
		planModel && qualifiedLiteLLMFamilyModels(registry, id).find(model => familyPlanEffort({ planModel }, model));
	const withPlan = (review: FamilyReview, plan?: Model): FamilyReview => {
		if (!planModel) return review;
		if (plan) return { ...review, plan };
		const opus = review.models.frontier;
		if (opus && !review.unavailable?.includes("frontier") && familyPlanEffort({ planModel }, opus, opus))
			return { ...review, plan: opus, fallback: ["plan"] };
		return {
			...review,
			unavailable: [...(review.unavailable ?? []), "plan"],
			error: [
				review.error,
				`Plan requires agent-qualified Fable or Opus with High reasoning. Check the LiteLLM catalog and run xcsh models audit --provider litellm.`,
			]
				.filter(Boolean)
				.join(" "),
		};
	};
	return {
		name,
		label: LITELLM_MODEL_FAMILIES[id].label,
		tierLabels: LITELLM_MODEL_FAMILIES[id].tiers,
		connection: "LiteLLM",
		group: { id: "litellm", label: "LiteLLM" },
		provider: registry => liteLLMFamilyProvider(registry, id),
		available: registry => qualifiedLiteLLMFamilyModels(registry, id),
		planModel,
		alternativeLabel: planModel ? "Fallback" : undefined,
		inspect: registry => withPlan(inspectLiteLLMFamilyModels(registry, id), preferredPlan(registry)),
		review: async (registry, sessionId, refresh) => {
			const review = await previewLiteLLMFamilyModels(registry, sessionId, id, refresh);
			const preferred = preferredPlan(registry);
			return withPlan(
				review,
				preferred && (await registry.getApiKey(preferred, sessionId).catch(() => undefined))
					? preferred
					: undefined,
			);
		},
	};
}

export const MODEL_FAMILIES = {
	"litellm/anthropic": liteLLMFamily("litellm/anthropic", "Anthropic"),
	"litellm/openai": liteLLMFamily("litellm/openai", "OpenAI"),
	"openai-codex/openai": {
		name: "OpenAI",
		label: "OpenAI · ChatGPT Plus/Pro",
		tierLabels: LITELLM_MODEL_FAMILIES["litellm/openai"].tiers,
		connection: "ChatGPT Plus/Pro",
		group: { id: SUBSCRIPTION_PROVIDER, label: "ChatGPT Plus/Pro", subscription: true },
		provider: () => SUBSCRIPTION_PROVIDER,
		available: registry => qualifiedSubscriptionModels(registry, SUBSCRIPTION_PROVIDER),
		inspect: inspectSubscriptionFamily,
		review: async (registry, sessionId, refresh) => {
			if (registry.getProviderAccessState(SUBSCRIPTION_PROVIDER).credentialSource !== "stored-oauth")
				return { models: {}, error: "Sign in to ChatGPT Plus/Pro with /model." };
			if (refresh) await registry.refreshProvider(SUBSCRIPTION_PROVIDER, "online");
			const access = registry.getProviderAccessState(SUBSCRIPTION_PROVIDER);
			if (access.failureReason) return { models: {}, error: access.failureReason };
			return resolveSubscriptionFamily(registry, sessionId);
		},
		planModel: subscriptionPlan,
	},
	[VERTEX_FAMILY_ID]: {
		name: "Gemini",
		label: "Gemini · Vertex AI",
		connection: "Gemini on Vertex AI",
		group: { id: VERTEX_FAMILY_PROVIDER, label: "Gemini · Vertex AI" },
		provider: () => VERTEX_FAMILY_PROVIDER,
		available: registry => registry.vertexFamilyAccess.models,
		inspect: (registry, sessionId) => registry.vertexFamilyAccess.inspect(sessionId),
		review: (registry, sessionId, refresh) => registry.vertexFamilyAccess.review(sessionId, refresh),
		checkAssignments: (routes, registry) => registry.vertexFamilyAccess.accepts(routes),
		checkCommittedAccess: async (registry, sessionId) => {
			const review = await registry.vertexFamilyAccess.review(sessionId);
			if (review.error && MODEL_FAMILY_TIERS.some(tier => !review.models[tier]))
				throw new ModelFamilyReviewError(review.error);
		},
		bindCredential: async (registry, sessionId, routes) => registry.vertexFamilyAccess.binding(sessionId, routes),
		authorizeCredential: (registry, sessionId, routes) => registry.vertexFamilyAccess.authorize(sessionId, routes),
		explicitSetup: true,
		planModel: VERTEX_FAMILY_PLAN,
		tierEfforts: VERTEX_FAMILY_EFFORTS,
		retainImageHistory: true,
	},
	[ABLITERATION_FAMILY_ID]: {
		name: "Abliteration",
		label: "Abliteration · Chat Completions",
		connection: "Chat Completions",
		group: { id: ABLITERATION_FAMILY_ROUTE, label: "Abliteration" },
		provider: () => ABLITERATION_FAMILY_ROUTE,
		available: qualifiedAbliterationFamilyModels,
		inspect: inspectAbliterationFamily,
		review: reviewAbliterationFamily,
		checkAssignments: ({ models, plan }) =>
			MODEL_FAMILY_TIERS.every(tier => models[tier].id === ABLITERATION_FAMILY_TIERS[tier]) &&
			(plan === models.frontier || plan.id === abliterationPlan.id),
		bindCredential: (registry, sessionId, { models }) =>
			registry.getAbliterationCatalogBinding(models.balanced, sessionId),
		balancedEffort: "high",
		planModel: abliterationPlan,
		retainImageHistory: true,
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
export const resolveCommittedFamilyPlan = familyRegistry.resolvePlan;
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

export function inspectModelFamily(registry: ModelRegistry, id: ModelFamilyId): ModelFamilyReview {
	const definition = getModelFamilyDefinition(id);
	const provider = definition.provider(registry);
	if (!provider || !registry.getProviderAccessState(provider).configured)
		return { models: {}, error: `Connect ${definition.connection} with /model.` };
	return definition.inspect(registry);
}

export type ModelFamilyPickerState = {
	review: ModelFamilyReview;
	recovery?: { kind: FamilyRecoveryKind; provider: string };
};

/** Read credential and discovery state without refreshing the provider or authorizing routes. */
export function inspectModelFamilyPicker(
	registry: ModelRegistry,
	id: ModelFamilyId,
	sessionId?: string,
): ModelFamilyPickerState {
	const definition = getModelFamilyDefinition(id);
	const provider = definition.provider(registry);
	const target = provider ?? definition.group.id;
	if (definition.explicitSetup) {
		const review = definition.inspect(registry, sessionId);
		return { review, ...(review.recovery && { recovery: { kind: review.recovery, provider: target } }) };
	}
	const access = registry.getProviderAccessState(target);
	const blocked = (kind: NonNullable<ModelFamilyPickerState["recovery"]>["kind"], error: string) => ({
		review: { models: {}, error },
		recovery: { kind, provider: kind === "login" ? definition.group.id : target },
	});
	if (
		access.status === "reauth-required" ||
		!access.credentialSource ||
		(target === SUBSCRIPTION_PROVIDER &&
			(access.credentialSource !== "stored-oauth" || !registry.authStorage.hasOAuth(target)))
	)
		return blocked(
			"login",
			target === SUBSCRIPTION_PROVIDER
				? "Sign in to ChatGPT Plus/Pro."
				: `Update the ${definition.group.label} connection.`,
		);
	if (access.status === "checking") return blocked("checking", "Checking the provider catalog…");
	if (access.status === "unreachable" || access.catalogFreshness !== "fresh")
		return blocked(
			"refresh",
			access.failureReason ??
				(access.catalogFreshness === "stale"
					? "The provider catalog is out of date."
					: "A fresh provider catalog is needed."),
		);
	const review = provider
		? definition.inspect(registry)
		: { models: {}, error: "Configure a LiteLLM Anthropic Messages route, then refresh the catalog." };
	return isCompleteFamilyReview(review) ? { review } : { review, recovery: { kind: "unqualified", provider: target } };
}

export function reviewModelFamily(
	registry: ModelRegistry,
	sessionId: string,
	id: ModelFamilyId,
	refresh = true,
): Promise<ModelFamilyReview> {
	if (getModelFamilyDefinition(id).explicitSetup) return familyRegistry.review(registry, sessionId, id, refresh);
	const provider = modelFamilyProvider(registry, id);
	if (!provider || !registry.getProviderAccessState(provider).configured)
		return Promise.resolve({ models: {}, error: `Connect ${MODEL_FAMILIES[id].connection} with /model.` });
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
						? "Sign in with /model"
						: (issue?.failureReason ?? (issue ? "Check connection" : undefined)),
			},
		];
	});
}
