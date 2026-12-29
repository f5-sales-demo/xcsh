import { beforeAll, expect, test, vi } from "bun:test";
import { join } from "node:path";
import { Agent, ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import type { Component } from "@f5-sales-demo/pi-tui";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import { initTheme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { inspectModelFamilyPicker, reviewModelFamily } from "../src/routing/model-families";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

beforeAll(() => initTheme());

const provider = "google-vertex";
const family = "google-vertex/gemini";
const routes = {
	utility: "google-vertex/gemini-helium",
	balanced: "google-vertex/gemini-4-neon",
	frontier: "google-vertex/gemini-4-argon",
};
const startingModel = getBundledModel("openai-codex", "gpt-6.1-terra")!;

async function harness() {
	const tmp = TempDir.createSync("xcsh-vertex-family-selection-");
	const cwd = tmp.path();
	const auth = await AuthStorage.create(join(cwd, "auth.db"));
	const settings = Settings.isolated();
	let project = "fixture-project";
	const modelsPath = join(cwd, "models.yml");
	const registry = () =>
		new ModelRegistry(auth, modelsPath, { supportedModelsOnly: true, getVertexProject: () => project });
	const modelRegistry = registry();
	const expires = Date.now() + 3_600_000;
	const logIn = (vertexLoginId: string) =>
		auth.set(provider, {
			type: "oauth",
			vertexLoginId,
			access: "fixture-token",
			refresh: "fixture-refresh",
			expires,
		});
	await logIn("initial-login");

	const requests: Array<{ model: string; effort: string }> = [];
	const errors = new Map<string, { status: number; reason?: string }>();
	const vertexFetch = async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const match = String(url).match(/\/locations\/global\/publishers\/google\/models\/([^:]+):streamGenerateContent/);
		if (!match) throw new Error("Unexpected request in Vertex family fixture");
		const model = match[1]!;
		const effort = JSON.parse(String(init?.body)).generationConfig.thinkingConfig.thinkingLevel;
		requests.push({ model, effort });
		const failure = errors.get(model);
		return failure
			? Response.json({ error: { details: [{ reason: failure.reason }] } }, { status: failure.status })
			: new Response("data: {}", { headers: { "Content-Type": "text/event-stream" } });
	};
	const fetchSpy = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(Object.assign(vertexFetch, { preconnect: fetch.preconnect }));

	const manager = SessionManager.create(cwd, join(cwd, "sessions"));
	const createSession = (sessionManager: SessionManager, modelRegistry: ModelRegistry) =>
		new AgentSession({
			agent: new Agent({ initialState: { model: startingModel, tools: [], messages: [] } }),
			sessionManager,
			modelRegistry,
			settings,
		});
	const session = createSession(manager, modelRegistry);
	let active: Component;
	let applied = Promise.withResolvers<void>();
	let rendered = Promise.withResolvers<void>();
	const controller = new SelectorController({
		session,
		settings,
		editor: { render: () => [] },
		editorContainer: {
			clear() {},
			addChild: (component: Component) => {
				active = component;
			},
		},
		ui: { terminal: { rows: 38, columns: 110 }, requestRender: () => rendered.resolve(), setFocus() {} },
		statusLine: { invalidate() {} },
		showStatus() {},
		showWarning() {},
		showError() {},
		chatContainer: { addChild() {} },
		updateEditorBorderColor() {},
		setHookStatus() {},
	} as unknown as InteractiveModeContext);
	const render = () => Bun.stripANSI(active.render(110).join("\n"));
	return {
		auth,
		errors,
		logIn,
		manager,
		requests,
		session,
		settings,
		changeProject: () => {
			project = "other-fixture-project";
		},
		inspect: () => inspectModelFamilyPicker(modelRegistry, family, session.sessionId),
		review: () => reviewModelFamily(modelRegistry, session.sessionId, family),
		openPicker: () => {
			applied = Promise.withResolvers<void>();
			controller.showModelSelector(() => applied.resolve());
			active.handleInput?.("\r");
		},
		render,
		cancel: () => {
			active.handleInput?.("\x1b");
			active.handleInput?.("\x1b");
		},
		confirmPicker: async () => {
			rendered = Promise.withResolvers<void>();
			active.handleInput?.("\r");
			await rendered.promise;
			for (let attempt = 0; attempt < 20 && render().includes("Checking catalog"); attempt++) await Bun.sleep(5);
		},
		applied: () => applied.promise,
		resume: async () => createSession(await SessionManager.open(manager.getSessionFile()!), registry()),
		close: async () => {
			try {
				await session.dispose();
			} finally {
				fetchSpy.mockRestore();
				auth.close();
				tmp.removeSync();
			}
		},
	};
}

test("reviews, applies and resumes the production Gemini assignments through the model picker", async () => {
	const h = await harness();
	try {
		h.openPicker();
		expect(h.render()).toContain("Check model access on the confirmed Vertex project.");
		expect(h.requests).toEqual([]);
		await h.confirmPicker();

		const details = h.render();
		expect(details).toContain(`Utility · ${routes.utility} · Low`);
		expect(details).toContain(`Balanced · ${routes.balanced} · Medium`);
		expect(details).toContain(`Frontier · ${routes.frontier} · High`);
		expect(details).toContain(`Plan · ${routes.frontier} · High`);
		expect(details).toContain("Enter: select");
		expect(details).not.toMatch(/Carbon|Hydrogen|Alternative/i);
		expect(h.requests).toEqual(
			expect.arrayContaining([
				{ model: "gemini-helium", effort: "LOW" },
				{ model: "gemini-4-neon", effort: "MEDIUM" },
				{ model: "gemini-4-argon", effort: "HIGH" },
			]),
		);
		h.cancel();
		expect(h.settings.get("routing.defaultModelFamily")).toBe("none");
		expect(await Bun.file(h.manager.getSessionFile()!).exists()).toBe(false);

		h.openPicker();
		expect(h.render()).toContain("Enter: select");
		await h.confirmPicker();
		await h.applied();
		expect(h.settings.get("routing.defaultModelFamily")).toBe(family);
		expect(h.session.model?.id).toBe("gemini-4-neon");
		expect(h.session.thinkingLevel).toBe(ThinkingLevel.Medium);

		const resumed = await h.resume();
		try {
			await resumed.initializeModelFamily();
			expect(resumed.modelFamily).toBe(family);
			expect(resumed.model?.id).toBe("gemini-4-neon");
			expect(resumed.resolveRoleModelWithThinking("smol")).toMatchObject({
				model: { id: "gemini-helium" },
				thinkingLevel: ThinkingLevel.Low,
			});
			for (const role of ["slow", "plan"]) {
				expect(resumed.resolveRoleModelWithThinking(role)).toMatchObject({
					model: { id: "gemini-4-argon" },
					thinkingLevel: ThinkingLevel.High,
				});
			}
			expect(resumed.thinkingLevel).toBe(ThinkingLevel.Medium);
		} finally {
			await resumed.dispose();
		}
	} finally {
		await h.close();
	}
});

test("denied, transient and rejected Vertex checks cannot replace a saved default or journal", async () => {
	const h = await harness();
	try {
		await h.session.applyModelFamily(family, await h.review(), true);
		const file = h.manager.getSessionFile()!;
		const before = await Bun.file(file).text();
		h.errors.set("gemini-helium", { status: 403, reason: "MODEL_ACCESS_DENIED" });
		const denied = await h.review();
		expect(denied).toMatchObject({ recovery: "unqualified", unavailable: ["utility"], plan: expect.anything() });
		expect(denied.models.utility).toBeUndefined();
		h.openPicker();
		expect(h.render()).toContain("No approved route");
		expect(h.render()).not.toContain("apply and save");

		h.errors.set("gemini-helium", { status: 429 });
		await h.confirmPicker();
		expect(h.render()).toContain("Enter: refresh catalog");
		expect(h.inspect().review.error).toContain("Refresh to retry");
		h.errors.set("gemini-helium", { status: 401 });
		await h.confirmPicker();
		expect(h.render()).toContain("Enter: sign in");
		expect(h.settings.get("routing.defaultModelFamily")).toBe(family);
		expect(await Bun.file(file).text()).toBe(before);
	} finally {
		await h.close();
	}
});

test("renewing the selected record preserves a review while project changes and new sign-ins invalidate it", async () => {
	const h = await harness();
	try {
		const review = await h.review();
		await h.session.applyModelFamily(family, review, true);
		const file = h.manager.getSessionFile()!;
		const before = await Bun.file(file).text();
		const credentialId = h.auth.getVertexOAuthSelection(h.session.sessionId)!.id;
		const renewed = await h.auth.refreshStoredOAuthCredential(provider, {
			credentialId,
			forceRefresh: true,
			credentialFromRow: credential => credential,
			refresh: async credential => ({ ...credential, access: "renewed-fixture-token" }),
		});
		expect(renewed.refreshed).toBe(true);
		expect(await h.auth.getVertexOAuthToken(credentialId)).toBe("renewed-fixture-token");
		expect(h.inspect().review.credentialBinding).toBe(review.credentialBinding);
		h.changeProject();
		expect(h.inspect().recovery?.kind).toBe("refresh");
		await expect(h.session.applyModelFamily(family, review, true)).rejects.toThrow("Reopen the model picker");
		const projectReview = await h.review();
		expect(projectReview.credentialBinding).not.toBe(review.credentialBinding);

		await h.auth.logout(provider);
		expect(h.inspect().recovery?.kind).toBe("login");
		await expect(h.session.applyModelFamily(family, projectReview, true)).rejects.toThrow("Reopen the model picker");
		await h.logIn("second-login");
		expect(h.inspect().recovery?.kind).toBe("refresh");
		const loginReview = await h.review();
		expect(loginReview.credentialBinding).not.toBe(projectReview.credentialBinding);
		await expect(h.session.applyModelFamily(family, projectReview, true)).rejects.toThrow("Reopen the model picker");
		expect(h.settings.get("routing.defaultModelFamily")).toBe(family);
		expect(await Bun.file(file).text()).toBe(before);
	} finally {
		await h.close();
	}
});
