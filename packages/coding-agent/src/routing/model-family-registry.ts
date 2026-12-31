import { createHash } from "node:crypto";
import { Effort, getSupportedEfforts, type Model } from "@f5-sales-demo/pi-ai";
import type { ModelRegistry } from "../config/model-registry";
import type { RoutingTier } from "./types";

export const MODEL_FAMILY_TIERS = ["utility", "balanced", "frontier"] as const;
export type FamilyModels = Record<RoutingTier, Model>;
type FamilyAssignment = RoutingTier | "plan";

export class ModelFamilyReviewError extends Error {}

export type FamilyRecoveryKind = "login" | "checking" | "refresh" | "unqualified";

export interface FamilyReview {
	models: Partial<FamilyModels>;
	plan?: Model;
	credentialBinding?: string;
	error?: string;
	recovery?: FamilyRecoveryKind;
	unavailable?: readonly FamilyAssignment[];
	fallback?: readonly FamilyAssignment[];
}

export interface FamilySelection<Id extends string> {
	id: Id;
	tiers: Record<RoutingTier, string>;
	plan?: string;
	routeBinding?: string;
	planRouteBinding?: string;
	credentialBinding?: string;
}

export interface FamilyRoutes {
	models: FamilyModels;
	plan: Model;
}

export interface FamilyRequestAuth {
	apiKey: string;
	project?: string;
}

export interface ModelFamilyDefinition {
	name: string;
	label: string;
	tierLabels?: Readonly<Record<RoutingTier, string>>;
	connection: string;
	group: { id: string; label: string; subscription?: boolean };
	provider(registry: ModelRegistry): string | undefined;
	available(registry: ModelRegistry): Model[];
	inspect(registry: ModelRegistry, sessionId?: string): FamilyReview;
	review(registry: ModelRegistry, sessionId: string, refresh: boolean): Promise<FamilyReview>;
	checkAssignments?(routes: FamilyRoutes, registry: ModelRegistry): boolean;
	checkCommittedAccess?(registry: ModelRegistry, sessionId: string): Promise<void>;
	authorizeCredential?(
		registry: ModelRegistry,
		sessionId: string,
		routes: FamilyRoutes,
	): Promise<(FamilyRequestAuth & { binding: string }) | undefined>;
	bindCredential?(registry: ModelRegistry, sessionId: string, routes: FamilyRoutes): Promise<string | undefined>;
	explicitSetup?: boolean;
	planModel?: { id: string; effort: Effort; lowerEfforts?: readonly Effort[]; fallbackToFrontier?: boolean };
	tierEfforts?: Readonly<Partial<Record<RoutingTier, Effort>>>;
	alternativeLabel?: string;
	retainImageHistory?: boolean;
}

export function isCompleteFamilyReview(review: FamilyReview): review is FamilyReview & { models: FamilyModels } {
	return !review.error && MODEL_FAMILY_TIERS.every(tier => !!review.models[tier]);
}

const DEFAULT_TIER_EFFORTS: Readonly<Record<RoutingTier, Effort>> = {
	utility: Effort.Low,
	balanced: Effort.Medium,
	frontier: Effort.High,
};

export function familyTierEffort(definition: ModelFamilyDefinition | undefined, tier: RoutingTier): Effort {
	return definition?.tierEfforts?.[tier] ?? DEFAULT_TIER_EFFORTS[tier];
}

export function familyPlanEffort(
	definition: Pick<ModelFamilyDefinition, "planModel">,
	model: Model,
	frontier?: Model,
): Effort | undefined {
	const plan = definition.planModel;
	if (
		!plan ||
		!model.thinking ||
		(plan.id !== model.id && !(plan.fallbackToFrontier && sameModelRoute(model, frontier)))
	)
		return;
	const supported = getSupportedEfforts(model);
	return [plan.effort, ...(plan.lowerEfforts ?? [])].find(effort => supported.includes(effort));
}

export function modelSelector(model: Model): string {
	return `${model.provider}/${model.id}`;
}

export function sameModelRoute(a: Model | undefined, b: Model | undefined): boolean {
	return (
		a === b || (!!a && !!b && modelSelector(a) === modelSelector(b) && a.api === b.api && a.baseUrl === b.baseUrl)
	);
}

function bindRoutes({ models, plan }: FamilyRoutes, planEffort?: Effort): string {
	const routes = [...MODEL_FAMILY_TIERS.map(tier => models[tier]), plan].map(model => [
		modelSelector(model),
		model.api,
		model.baseUrl,
		model.litellmAudit?.credential,
	]);
	return createHash("sha256")
		.update(JSON.stringify(planEffort ? [routes, planEffort] : routes))
		.digest("hex");
}

export function createModelFamilyRegistry<const Definitions extends Record<string, ModelFamilyDefinition>>(
	definitions: Definitions,
) {
	type Id = Extract<keyof Definitions, string>;
	const ids = Object.keys(definitions) as Id[];
	const has = (id: unknown): id is Id => typeof id === "string" && Object.hasOwn(definitions, id);

	const review = (registry: ModelRegistry, sessionId: string, id: Id, refresh = true) =>
		definitions[id].review(registry, sessionId, refresh);

	const resolve = (
		registry: ModelRegistry,
		selection: FamilySelection<Id>,
		planning = false,
	): FamilyRoutes | undefined => {
		if (!has(selection.id)) return;
		const definition = definitions[selection.id];
		const candidates = definition.available(registry);
		const find = (selector: string) => candidates.find(model => modelSelector(model) === selector);
		const { tiers } = selection;
		const utility = find(tiers.utility);
		const balanced = find(tiers.balanced);
		const frontier = find(tiers.frontier);
		const dedicated = definition.planModel;
		// Working routes keep the original binding format so pre-upgrade journals can resume.
		const plan = find(dedicated && !planning ? tiers.frontier : (selection.plan ?? tiers.frontier));
		if (!utility || !balanced || !frontier || !plan) return;
		const planEffort = dedicated && planning ? familyPlanEffort(definition, plan, frontier) : undefined;
		if (dedicated && planning && !planEffort) return;
		const routes = { models: { utility, balanced, frontier }, plan };
		if (definition.checkAssignments?.(routes, registry) === false) return;
		const binding = dedicated && planning ? selection.planRouteBinding : selection.routeBinding;
		if (binding && binding !== bindRoutes(routes, planEffort)) return;
		return routes;
	};

	const resolvePlan = (registry: ModelRegistry, selection: FamilySelection<Id>) => {
		if (!selection.planRouteBinding) return;
		const routes = resolve(registry, selection, true);
		if (!routes) return;
		const effort = familyPlanEffort(definitions[selection.id], routes.plan, routes.models.frontier);
		if (effort) return { model: routes.plan, effort };
	};

	const bindCredential = async (
		registry: ModelRegistry,
		sessionId: string,
		selection: FamilySelection<Id>,
		routes: FamilyRoutes,
	) => {
		const bind = definitions[selection.id].bindCredential;
		if (!bind) return;
		const binding = await bind(registry, sessionId, routes);
		if (!binding) throw new Error("The selected family credential changed. Review /model.");
		const proof = createHash("sha256")
			.update(JSON.stringify(["xcsh model family credential", selection.id, binding]))
			.digest("hex");
		if (selection.credentialBinding && selection.credentialBinding !== proof)
			throw new Error("The selected family credential changed. Review /model.");
		return { binding, proof };
	};

	const validate = async (
		registry: ModelRegistry,
		sessionId: string,
		id: Id,
		reviewed: FamilyReview,
		refresh: boolean,
	) => {
		if (!isCompleteFamilyReview(reviewed))
			throw new ModelFamilyReviewError(reviewed.error ?? "The family review is incomplete.");
		const checked = await review(registry, sessionId, id, refresh);
		if (!isCompleteFamilyReview(checked))
			throw new ModelFamilyReviewError(checked.error ?? "The family review is incomplete.");
		const definition = definitions[id];
		const planEffort = checked.plan && familyPlanEffort(definition, checked.plan, checked.models.frontier);
		if (definition.planModel && !planEffort)
			throw new ModelFamilyReviewError(`The Plan assignment (${definition.planModel.id}) is unavailable.`);
		if (
			!MODEL_FAMILY_TIERS.every(tier => sameModelRoute(reviewed.models[tier], checked.models[tier])) ||
			!sameModelRoute(reviewed.plan, checked.plan) ||
			(reviewed.plan && familyPlanEffort(definition, reviewed.plan, reviewed.models.frontier)) !== planEffort ||
			reviewed.credentialBinding !== checked.credentialBinding ||
			String(reviewed.fallback) !== String(checked.fallback)
		)
			throw new Error("The approved routes changed. Review the current assignments before applying.");
		const { models } = checked;
		const selection: FamilySelection<Id> = {
			id,
			tiers: {
				utility: modelSelector(models.utility),
				balanced: modelSelector(models.balanced),
				frontier: modelSelector(models.frontier),
			},
			...(checked.plan && { plan: modelSelector(checked.plan) }),
		};
		const routes = resolve(registry, selection, true);
		const work = resolve(registry, selection);
		if (!routes || !work) throw new Error("A reviewed family route is unavailable.");
		if (
			![...Object.values(routes.models), routes.plan].every(route =>
				[...Object.values(models), checked.plan ?? models.frontier].some(model => sameModelRoute(route, model)),
			)
		)
			throw new Error("The reviewed family transport changed.");
		selection.routeBinding = bindRoutes(work);
		if (planEffort) selection.planRouteBinding = bindRoutes(routes, planEffort);
		const credentialBinding = await bindCredential(registry, sessionId, selection, routes);
		if (credentialBinding) {
			if (checked.credentialBinding && credentialBinding.binding !== checked.credentialBinding)
				throw new Error("The selected family credential changed. Review /model.");
			selection.credentialBinding = credentialBinding.proof;
		}
		return { models: routes.models, selection };
	};

	const authorizeRoutes = async (registry: ModelRegistry, sessionId: string, selection: FamilySelection<Id>) => {
		const routes = resolve(registry, selection);
		if (!routes) throw new Error("A committed family route is unavailable. Review /model.");
		const definition = definitions[selection.id];
		await definition.checkCommittedAccess?.(registry, sessionId);
		const credentialBinding = await bindCredential(registry, sessionId, selection, routes);
		const approved = new Set([...Object.values(routes.models), routes.plan]);
		if (definition.authorizeCredential) {
			const auth = await definition.authorizeCredential(registry, sessionId, routes).catch(() => undefined);
			if (!auth || auth.binding !== credentialBinding?.binding)
				throw new Error("A committed family route could not be authorized. Review /model.");
		} else {
			for (const model of approved) {
				if (!(await registry.getApiKey(model, sessionId).catch(() => undefined)))
					throw new Error("A committed family route could not be authorized. Review /model.");
			}
		}
		const bound = {
			...selection,
			routeBinding: bindRoutes(routes),
			...(credentialBinding && { credentialBinding: credentialBinding.proof }),
		};
		if (!resolve(registry, bound))
			throw new Error("The committed family changed during authorization. Review /model.");
		return { ...routes, selection: bound };
	};

	const authorizeRequest = async (
		registry: ModelRegistry,
		sessionId: string,
		selection: FamilySelection<Id>,
		requested: Model,
		planning = definitions[selection.id].planModel?.id === requested.id,
	) => {
		const routes = resolve(registry, selection, planning);
		const model =
			routes &&
			(planning ? [routes.plan] : [...Object.values(routes.models), routes.plan]).find(candidate =>
				sameModelRoute(candidate, requested),
			);
		if (!selection.routeBinding || (planning && !selection.planRouteBinding) || !routes || !model)
			throw new Error("The requested model is outside the committed family. Review /model.");
		const credential = await bindCredential(registry, sessionId, selection, routes);
		const authorize = definitions[selection.id].authorizeCredential;
		let auth: FamilyRequestAuth | undefined;
		if (authorize) {
			const result = await authorize(registry, sessionId, routes).catch(() => undefined);
			if (result && result.binding === credential?.binding)
				auth = { apiKey: result.apiKey, project: result.project };
		} else {
			const apiKey = await registry.getApiKey(model, sessionId);
			if (apiKey) auth = { apiKey };
		}
		if (!auth || !resolve(registry, selection, planning))
			throw new Error("The committed family route could not be authorized. Review /model.");
		return { model, ...auth };
	};

	return { ids, has, review, validate, resolve, resolvePlan, authorizeRoutes, authorizeRequest };
}
