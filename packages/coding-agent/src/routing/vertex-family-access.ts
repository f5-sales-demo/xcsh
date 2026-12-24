import { createHash } from "node:crypto";
import {
	getBundledModel,
	isDefinitiveOAuthFailure,
	MODEL_DISCOVERY_CACHE_TTL_MS,
	type Model,
} from "@f5-sales-demo/pi-ai";
import { googleVertexRequestUrl } from "@f5-sales-demo/pi-ai/providers/google-vertex";
import { type FamilyReview, type FamilyRoutes, MODEL_FAMILY_TIERS } from "./model-family-registry";
import type { RoutingTier } from "./types";

export const VERTEX_FAMILY_PROVIDER = "google-vertex";
export const VERTEX_FAMILY_ID = "google-vertex/gemini";
export const VERTEX_FAMILY_EFFORTS = { utility: "Low", balanced: "Medium", frontier: "High", plan: "High" } as const;

// Add exact model and effort pairs only when their Holmes qualification passes.
const admittedRoutes = [
	{ tier: "utility", modelId: "gemini-helium", level: "LOW" },
	{ tier: "balanced", modelId: "gemini-4-neon", level: "MEDIUM" },
	{ tier: "frontier", modelId: "gemini-4-argon", level: "HIGH" },
] as const;

export const GEMINI_FAMILY_ROUTES = [
	...admittedRoutes,
	{ tier: "utility", modelId: "gemini-4-hydrogen", level: "LOW" },
	{ tier: "balanced", modelId: "gemini-4-hydrogen", level: "MEDIUM" },
	{ tier: "frontier", modelId: "gemini-4-carbon", level: "HIGH" },
] as const;
type Route = (typeof GEMINI_FAMILY_ROUTES)[number];

type Result = "allowed" | "model-denied" | "project-denied" | "login" | "retry";
type Results = ReadonlyMap<Route, Result>;
type VertexSelection = { id: number; loginId?: string };
type Connection = { project: string; selection: VertexSelection; binding: string };
type Check = { results: Results; expires: number };
const loginMessage = "Connect standalone Vertex OAuth and confirm the project with /login google-vertex.";
const retryMessage = "Could not check Vertex model access. Refresh to retry.";
const checkTimeout = 12_000;

interface AccessRuntime {
	getProject(): string | undefined;
	getSelection(sessionId?: string): VertexSelection | undefined;
	getToken(id: number, signal: AbortSignal): Promise<string | undefined>;
	fetch?(url: string, init: RequestInit): Promise<Response>;
	now?(): number;
}

function modelFor(route: Route): Model | undefined {
	return getBundledModel(VERTEX_FAMILY_PROVIDER, route.modelId);
}

export class VertexFamilyAccess {
	#checks = new Map<string, Check>();
	#pending = new Map<string, Promise<void>>();
	#project?: string;

	constructor(
		private readonly runtime: AccessRuntime,
		private readonly admitted: readonly Route[] = admittedRoutes,
	) {}

	get models(): Model[] {
		return [...new Set(this.admitted.map(modelFor).filter((model): model is Model => !!model))];
	}

	accepts({ models, plan }: FamilyRoutes): boolean {
		return (
			plan === models.frontier &&
			MODEL_FAMILY_TIERS.every(tier => this.#routeFor(tier, models[tier].id) !== undefined)
		);
	}

	#routeFor(tier: RoutingTier, id: string): Route | undefined {
		return this.admitted.find(route => route.tier === tier && route.modelId === id);
	}

	#connection(sessionId?: string): Connection | undefined {
		const project = this.runtime.getProject()?.trim();
		if (project !== this.#project) {
			this.#checks.clear();
			this.#pending.clear();
			this.#project = project;
		}
		const selection = this.runtime.getSelection(sessionId);
		if (!project || !selection) return;
		const binding = createHash("sha256")
			.update(JSON.stringify([project, selection.id, selection.loginId]))
			.digest("hex");
		return { project, selection, binding };
	}

	#freshCheck(binding: string): Check | undefined {
		const current = this.#checks.get(binding);
		if (current && current.expires > (this.runtime.now?.() ?? Date.now())) return current;
	}

	inspect(sessionId?: string): FamilyReview {
		const connection = this.#connection(sessionId);
		if (!connection) return { models: {}, error: loginMessage, recovery: "login" };
		const { binding } = connection;
		if (this.#pending.has(binding))
			return { models: {}, error: "Checking Vertex model access…", recovery: "checking" };
		const check = this.#freshCheck(binding);
		if (!check)
			return { models: {}, error: "Check model access on the confirmed Vertex project.", recovery: "refresh" };
		const { results } = check;
		if ([...results.values()].includes("login")) return { models: {}, error: loginMessage, recovery: "login" };
		const models: FamilyReview["models"] = {};
		const fallback: NonNullable<FamilyReview["fallback"]>[number][] = [];
		const unavailable: RoutingTier[] = [];
		const missing: string[] = [];
		let retry = false;
		for (const tier of MODEL_FAMILY_TIERS) {
			const [preferred, alternative] = GEMINI_FAMILY_ROUTES.filter(route => route.tier === tier);
			const status = results.get(preferred);
			const route = status === "model-denied" && this.admitted.includes(alternative) ? alternative : preferred;
			const outcome = results.get(route);
			const model = outcome === "allowed" && this.admitted.includes(route) ? modelFor(route) : undefined;
			if (model) {
				models[tier] = model;
				if (route !== preferred) {
					fallback.push(tier);
					if (tier === "frontier") fallback.push("plan");
				}
			} else {
				unavailable.push(tier);
				retry ||= outcome === "retry";
				missing.push(`${tier} (${route.modelId} · ${VERTEX_FAMILY_EFFORTS[tier]})`);
			}
		}
		const review = { models, plan: models.frontier, fallback, credentialBinding: binding };
		if (!unavailable.length) return review;
		const projectDenied = [...results.values()].includes("project-denied");
		const guidance = retry
			? retryMessage
			: projectDenied
				? "Check Vertex AI User permission, API enablement, and billing for the confirmed project."
				: "Check enterprise model access in global and the route’s Holmes qualification.";
		return {
			...review,
			unavailable,
			error: `Unavailable: ${missing.join(", ")}. ${guidance}`,
			recovery: retry ? "refresh" : "unqualified",
		};
	}

	async check(sessionId: string, force = false): Promise<void> {
		const connection = this.#connection(sessionId);
		if (!connection) return;
		const { binding } = connection;
		const pending = this.#pending.get(binding);
		if (pending) return pending;
		if (!force && this.#freshCheck(binding)) return;
		const work = this.#probe(connection)
			.then(results => {
				if (this.#pending.get(binding) !== work || this.#connection(sessionId)?.binding !== binding) return;
				const now = this.runtime.now?.() ?? Date.now();
				for (const [key, cached] of this.#checks) {
					if (cached.expires <= now || this.#checks.size >= 8) this.#checks.delete(key);
				}
				this.#checks.set(binding, { results, expires: now + MODEL_DISCOVERY_CACHE_TTL_MS });
			})
			.finally(() => {
				if (this.#pending.get(binding) === work) this.#pending.delete(binding);
			});
		this.#pending.set(binding, work);
		return work;
	}

	async review(sessionId: string, force = false): Promise<FamilyReview> {
		await this.check(sessionId, force);
		return this.inspect(sessionId);
	}

	binding(sessionId: string, routes: FamilyRoutes): string | undefined {
		const connection = this.#connection(sessionId);
		const check = connection && !this.#pending.has(connection.binding) && this.#freshCheck(connection.binding);
		if (!check || [...check.results.values()].includes("login") || !this.accepts(routes)) return;
		if (
			MODEL_FAMILY_TIERS.every(
				tier => check.results.get(this.#routeFor(tier, routes.models[tier].id)!) === "allowed",
			)
		)
			return connection.binding;
	}

	async authorize(sessionId: string, routes: FamilyRoutes) {
		const connection = this.#connection(sessionId);
		if (!connection || this.binding(sessionId, routes) !== connection.binding) return;
		const apiKey = await this.runtime.getToken(connection.selection.id, AbortSignal.timeout(checkTimeout));
		if (apiKey && this.binding(sessionId, routes) === connection.binding)
			return { apiKey, project: connection.project, binding: connection.binding };
	}

	async #probe(connection: Connection): Promise<Results> {
		let token: string | undefined;
		let failure: Result = "login";
		try {
			token = await this.runtime.getToken(connection.selection.id, AbortSignal.timeout(checkTimeout));
		} catch (error) {
			failure =
				isDefinitiveOAuthFailure(error) || /reauthentication required|no longer exists/i.test(String(error))
					? "login"
					: "retry";
		}
		if (!token) return new Map(GEMINI_FAMILY_ROUTES.map(route => [route, failure]));
		const accessToken = token;
		return new Map(
			await Promise.all(
				GEMINI_FAMILY_ROUTES.map(
					async route => [route, await this.#probeRoute(connection.project, accessToken, route)] as const,
				),
			),
		);
	}

	async #probeRoute(project: string, token: string, route: Route): Promise<Result> {
		try {
			const url = googleVertexRequestUrl(route.modelId, encodeURIComponent(project), "global");
			const response = await (this.runtime.fetch ?? fetch)(`${url}?alt=sse`, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(checkTimeout),
				headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
				body: JSON.stringify({
					contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }],
					generationConfig: { thinkingConfig: { thinkingLevel: route.level }, maxOutputTokens: 8 },
				}),
			});
			if (response.status === 401) {
				await response.body?.cancel();
				return "login";
			}
			if (response.ok && response.headers.get("Content-Type")?.includes("text/event-stream")) {
				await response.body?.cancel();
				return "allowed";
			}
			if (response.status !== 403 && response.status !== 404) {
				await response.body?.cancel();
				return "retry";
			}
			const payload = (await response.json().catch(() => undefined)) as
				| {
						error?: { message?: string; details?: Array<{ reason?: string }> };
				  }
				| undefined;
			const reasons = Array.isArray(payload?.error?.details)
				? payload.error.details.map(detail => detail.reason)
				: [];
			if (reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT")) return "login";
			if (
				reasons.some(reason => reason === "MODEL_ACCESS_DENIED" || reason === "MODEL_NOT_FOUND") ||
				(typeof payload?.error?.message === "string" &&
					payload.error.message.includes(route.modelId) &&
					/publisher model|model access/i.test(payload.error.message))
			)
				return "model-denied";
			return "project-denied";
		} catch {
			return "retry";
		}
	}
}
