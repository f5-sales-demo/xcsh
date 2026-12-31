import { createHash } from "node:crypto";
import {
	Effort,
	getBundledModel,
	isDefinitiveOAuthFailure,
	MODEL_DISCOVERY_CACHE_TTL_MS,
	type Model,
} from "@f5-sales-demo/pi-ai";
import { googleVertexRequestUrl } from "@f5-sales-demo/pi-ai/providers/google-vertex";
import {
	type FamilyReview,
	type FamilyRoutes,
	isCompleteFamilyReview,
	ModelFamilyReviewError,
	sameModelRoute,
} from "./model-family-registry";
export const VERTEX_FAMILY_PROVIDER = "google-vertex";
export const VERTEX_FAMILY_ID = "google-vertex/gemini";
export const VERTEX_FAMILY_EFFORTS = { utility: "Low", balanced: "Medium", frontier: "High" } as const;
export const VERTEX_FAMILY_PLAN = { id: "gemini-4-hydrogen", effort: Effort.XHigh };

// Add exact model and effort pairs only when their Holmes qualification passes.
const GEMINI_WORK_ROUTES = [
	{ tier: "utility", modelId: "gemini-helium", level: "LOW" },
	{ tier: "balanced", modelId: "gemini-4-neon", level: "MEDIUM" },
	{ tier: "frontier", modelId: "gemini-4-argon", level: "HIGH" },
] as const;
const GEMINI_PLAN_ROUTE = { tier: "plan", modelId: VERTEX_FAMILY_PLAN.id, level: "XHIGH" } as const;
export const GEMINI_FAMILY_ROUTES = [...GEMINI_WORK_ROUTES, GEMINI_PLAN_ROUTE] as const;

type Route = (typeof GEMINI_FAMILY_ROUTES)[number];

type Result = "allowed" | "model-denied" | "project-denied" | "login" | "retry";
type Results = ReadonlyMap<Route, Result>;
type VertexSelection = { id: number; loginId?: string; project?: string };
type Connection = { project: string; selection: VertexSelection; binding: string };
type Check = { results: Results; expires: number };
const loginMessage = "Connect standalone Vertex OAuth and confirm the project with /model.";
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

export function isVertexFamilyModel(model: Model): boolean {
	return GEMINI_FAMILY_ROUTES.some(route => sameModelRoute(modelFor(route), model));
}

export class VertexFamilyAccess {
	#checks = new Map<string, Check>();
	#pending = new Map<string, Promise<void>>();

	constructor(private readonly runtime: AccessRuntime) {}

	get models(): Model[] {
		return GEMINI_FAMILY_ROUTES.map(modelFor).filter((model): model is Model => !!model);
	}

	accepts({ models, plan }: FamilyRoutes): boolean {
		return (
			(sameModelRoute(plan, models.frontier) || sameModelRoute(plan, modelFor(GEMINI_PLAN_ROUTE))) &&
			GEMINI_WORK_ROUTES.every(route => sameModelRoute(models[route.tier], modelFor(route)))
		);
	}

	#connection(sessionId?: string): Connection | undefined {
		const selection = this.runtime.getSelection(sessionId);
		if (!selection) return;
		const project = (selection.project ?? this.runtime.getProject())?.trim();
		if (!project) return;
		const binding = createHash("sha256")
			.update(JSON.stringify([project, selection.id, selection.loginId]))
			.digest("hex");
		return { project, selection, binding };
	}

	#remember(binding: string, results: Results): void {
		const now = this.runtime.now?.() ?? Date.now();
		for (const [key, cached] of this.#checks) {
			if (cached.expires <= now || this.#checks.size >= 8) this.#checks.delete(key);
		}
		this.#checks.set(binding, { results, expires: now + MODEL_DISCOVERY_CACHE_TTL_MS });
	}

	/** Probe before storing a new connection. Bind the result only after its exact OAuth row is saved. */
	async qualifyConnection(project: string, token: string, loginId: string, signal: AbortSignal) {
		const results = await this.#probeRoutes(project, token, signal);
		signal.throwIfAborted();
		const review = this.#reviewResults(results);
		if (!isCompleteFamilyReview(review)) throw new ModelFamilyReviewError(review.error ?? retryMessage);
		return (sessionId: string) => {
			const connection = this.#connection(sessionId);
			if (connection?.selection.loginId === loginId && connection.project === project)
				this.#remember(connection.binding, results);
		};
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
		return this.#reviewResults(check.results, binding);
	}

	#reviewResults(results: Results, credentialBinding?: string): FamilyReview {
		const outcomes = [...results.values()];
		if (outcomes.includes("login")) return { models: {}, error: loginMessage, recovery: "login" };
		const models: FamilyReview["models"] = {};
		let plan: Model | undefined;
		const unavailable: Route["tier"][] = [];
		const missing: string[] = [];
		for (const route of GEMINI_FAMILY_ROUTES) {
			const model = results.get(route) === "allowed" ? modelFor(route) : undefined;
			if (model) {
				if (route.tier === "plan") plan = model;
				else models[route.tier] = model;
			} else {
				unavailable.push(route.tier);
				missing.push(
					`${route.tier} (${route.modelId} · ${route.tier === "plan" ? route.level : VERTEX_FAMILY_EFFORTS[route.tier]})`,
				);
			}
		}
		const review = { models, plan, credentialBinding };
		if (!unavailable.length) return review;
		const projectDenied = outcomes.includes("project-denied");
		const transient = outcomes.includes("retry");
		const guidance = projectDenied
			? "Check Vertex AI User permission, API enablement, and billing for the confirmed project."
			: transient
				? retryMessage
				: "Check access to the listed Gemini models in global.";
		return {
			...review,
			unavailable,
			error: `Unavailable: ${missing.join(", ")}. ${guidance}`,
			recovery: transient && !projectDenied ? "refresh" : "unqualified",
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
				this.#remember(binding, results);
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
			GEMINI_WORK_ROUTES.every(route => check.results.get(route) === "allowed") &&
			(routes.plan.id !== VERTEX_FAMILY_PLAN.id || check.results.get(GEMINI_PLAN_ROUTE) === "allowed")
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
		return this.#probeRoutes(connection.project, token, AbortSignal.timeout(checkTimeout));
	}

	async #probeRoutes(project: string, token: string, signal: AbortSignal): Promise<Results> {
		return new Map(
			await Promise.all(
				GEMINI_FAMILY_ROUTES.map(
					async route => [route, await this.#probeRoute(project, token, route, signal)] as const,
				),
			),
		);
	}

	async #probeRoute(project: string, token: string, route: Route, signal: AbortSignal): Promise<Result> {
		try {
			const url = googleVertexRequestUrl(route.modelId, encodeURIComponent(project), "global");
			const response = await (this.runtime.fetch ?? fetch)(`${url}?alt=sse`, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(checkTimeout)]),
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
