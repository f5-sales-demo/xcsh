import { createHash } from "node:crypto";
import type { Model } from "@f5-sales-demo/pi-ai";
import type { ModelRegistry } from "../config/model-registry";
import type { RoutingTier } from "./types";

export const MODEL_FAMILY_TIERS = ["utility", "balanced", "frontier"] as const;
export type FamilyModels = Record<RoutingTier, Model>;

export class ModelFamilyReviewError extends Error {}

export type FamilyRecoveryKind = "login" | "checking" | "refresh" | "unqualified";

export interface FamilyReview {
	models: Partial<FamilyModels>;
	plan?: Model;
	credentialBinding?: string;
	error?: string;
	recovery?: FamilyRecoveryKind;
	unavailable?: readonly RoutingTier[];
	fallback?: readonly (RoutingTier | "plan")[];
}

export interface FamilySelection<Id extends string> {
	id: Id;
	tiers: Record<RoutingTier, string>;
	plan?: string;
	routeBinding?: string;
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
	tierEfforts?: Readonly<Record<RoutingTier | "plan", string>>;
	alternativeLabel?: string;
	balancedEffort?: "medium" | "high";
	retainImageHistory?: boolean;
	checkContextCapacity?: boolean;
}

export function isCompleteFamilyReview(review: FamilyReview): review is FamilyReview & { models: FamilyModels } {
	return !review.error && MODEL_FAMILY_TIERS.every(tier => !!review.models[tier]);
}

export function modelSelector(model: Model): string {
	return `${model.provider}/${model.id}`;
}

export function sameModelRoute(a: Model | undefined, b: Model | undefined): boolean {
	return (
		a === b || (!!a && !!b && modelSelector(a) === modelSelector(b) && a.api === b.api && a.baseUrl === b.baseUrl)
	);
}

function bindRoutes({ models, plan }: FamilyRoutes): string {
	return createHash("sha256")
		.update(
			JSON.stringify(
				[...MODEL_FAMILY_TIERS.map(tier => models[tier]), plan].map(model => [
					modelSelector(model),
					model.api,
					model.baseUrl,
					model.litellmAudit?.credential,
				]),
			),
		)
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

	const resolve = (registry: ModelRegistry, selection: FamilySelection<Id>): FamilyRoutes | undefined => {
		if (!has(selection.id)) return;
		const definition = definitions[selection.id];
		const candidates = definition.available(registry);
		const find = (selector: string) => candidates.find(model => modelSelector(model) === selector);
		const { tiers } = selection;
		const utility = find(tiers.utility);
		const balanced = find(tiers.balanced);
		const frontier = find(tiers.frontier);
		const plan = find(selection.plan ?? tiers.frontier);
		if (!utility || !balanced || !frontier || !plan) return;
		const routes = { models: { utility, balanced, frontier }, plan };
		if (definition.checkAssignments?.(routes, registry) === false) return;
		if (selection.routeBinding && selection.routeBinding !== bindRoutes(routes)) return;
		return routes;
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
		if (
			!MODEL_FAMILY_TIERS.every(tier => sameModelRoute(reviewed.models[tier], checked.models[tier])) ||
			!sameModelRoute(reviewed.plan, checked.plan) ||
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
		const routes = resolve(registry, selection);
		if (!routes) throw new Error("A reviewed family route is unavailable.");
		if (
			![...Object.values(routes.models), routes.plan].every(route =>
				[...Object.values(models), checked.plan ?? models.frontier].some(model => sameModelRoute(route, model)),
			)
		)
			throw new Error("The reviewed family transport changed.");
		selection.routeBinding = bindRoutes(routes);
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
	) => {
		const routes = resolve(registry, selection);
		const model =
			routes &&
			[...Object.values(routes.models), routes.plan].find(candidate => sameModelRoute(candidate, requested));
		if (!selection.routeBinding || !routes || !model)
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
		if (!auth || !resolve(registry, selection))
			throw new Error("The committed family route could not be authorized. Review /model.");
		return { model, ...auth };
	};

	return { ids, has, review, validate, resolve, authorizeRoutes, authorizeRequest };
}
