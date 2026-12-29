import { beforeAll, expect, it, vi } from "bun:test";
import { getBundledModel, type Model, type OAuthLoginCallbacks } from "@f5-sales-demo/pi-ai";
import { Container } from "@f5-sales-demo/pi-tui";
import type { ProviderAccessState } from "../../../src/config/model-registry";
import { Settings } from "../../../src/config/settings";
import { SelectorController } from "../../../src/modes/controllers/selector-controller";
import { OAuthManualInputManager } from "../../../src/modes/oauth-manual-input";
import { initTheme } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";
import type { ModelFamilyId, ModelFamilyReview } from "../../../src/routing/model-families";
import { VertexFamilyAccess } from "../../../src/routing/vertex-family-access";

const enter = "\r";
const down = "\x1b[B";
const esc = "\x1b";
const authUrl = "https://login.example.test/authorize?state=synthetic-state&code_challenge=synthetic-challenge";

const codexModel = {
	...getBundledModel("openai-codex", "gpt-6.1-terra")!,
	id: "gpt-6.1-terra",
	provider: "openai-codex",
	api: "openai-codex-responses",
} satisfies Model;

beforeAll(() => initTheme());

function harness(initialConnections: string[] = []) {
	const stored = new Set(initialConnections);
	const editorContainer = new Container();
	const editor = new Container();
	const settings = Settings.isolated();
	type Callbacks = OAuthLoginCallbacks & {
		confirmVertexProject?: (token: string, loginId: string) => Promise<string>;
	};
	let vertexProject: string | undefined;
	const vertexSelection = () => (vertexProject ? { id: 1, loginId: "new-login", project: vertexProject } : undefined);
	const vertexProbe = vi.fn(
		async (_url: string, _options: RequestInit) =>
			new Response("data: {}", { headers: { "Content-Type": "text/event-stream" } }),
	);
	const vertexFamilyAccess = new VertexFamilyAccess({
		getProject: () => undefined,
		getSelection: vertexSelection,
		getToken: async () => "fixture-token",
		fetch: vertexProbe,
	});
	const login = vi.fn(async (provider: string, callbacks: Callbacks) => {
		if (provider === "google-vertex")
			vertexProject = await callbacks.confirmVertexProject?.("fixture-token", "new-login");
		stored.add(provider);
	});
	const logout = vi.fn(async (provider: string) => {
		stored.delete(provider);
	});
	const refreshProvider = vi.fn(async (_provider: string, _mode: string) => {});
	const refresh = vi.fn(async () => {});
	const initializeModelFamily = vi.fn(async () => {});
	const applyModelFamily = vi.fn(async (id: ModelFamilyId, _review: ModelFamilyReview, save: boolean) => {
		if (save) settings.set("routing.defaultModelFamily", id);
	});
	const ctx = {
		editorContainer,
		editor,
		settings,
		oauthManualInput: new OAuthManualInputManager(),
		statusLine: { invalidate: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		setHookStatus: vi.fn(),
		chatContainer: new Container(),
		ui: { requestRender: vi.fn(), setFocus: vi.fn(), terminal: { rows: 24, columns: 52 } },
		showStatus: vi.fn(),
		showError: vi.fn(),
		showWarning: vi.fn(),
		openInBrowser: vi.fn(),
		session: {
			sessionId: "model-wizard-test",
			scopedModels: [],
			settings,
			getModelPickerStatus: () => ({ savedFamily: settings.get("routing.defaultModelFamily"), launchModel: false }),
			initializeModelFamily,
			applyModelFamily,
			scheduleModelSelection: async (apply: () => Promise<void>) => {
				await apply();
				return "applied";
			},
			modelRegistry: {
				authStorage: {
					login,
					logout,
					getVertexOAuthSelection: vertexSelection,
					has: (provider: string) => stored.has(provider),
					hasOAuth: (provider: string) => provider === "openai-codex" && stored.has(provider),
				},
				vertexFamilyAccess,
				refresh,
				refreshProvider,
				getConfiguredProviderIds: () => new Set<string>(),
				getAvailable: () => (stored.has("openai-codex") ? [codexModel] : []),
				getAutomaticModelCandidates: (provider: string, models: Model[]) =>
					models.filter(model => model.provider === provider),
				getApiKey: async () => "synthetic-entitlement",
				getLiteLLMAnthropicMessagesRoute: () => undefined,
				getProviderDiscoveryState: () => ({ status: "ok", stale: false, models: [codexModel.id] }),
				getProviderAccessState: (provider: string): ProviderAccessState => ({
					provider,
					configured: stored.has(provider),
					selectable: stored.has(provider),
					credentialSource: stored.has(provider)
						? provider === "openai-codex"
							? "stored-oauth"
							: "stored-api-key"
						: undefined,
					status: stored.has(provider) ? "connected" : "unconfigured",
					catalogFreshness: stored.has(provider) ? "fresh" : "none",
				}),
			},
		},
	};
	const controller = new SelectorController(ctx as unknown as InteractiveModeContext);
	return {
		controller,
		ctx,
		stored,
		login,
		logout,
		vertexProbe,
		refresh,
		refreshProvider,
		initializeModelFamily,
		applyModelFamily,
		key: (data: string) => editorContainer.children[0]?.handleInput?.(data),
		frame: () => Bun.stripANSI(editorContainer.render(52).join("\n")),
	};
}

it("opens Add Model Provider from an empty profile and leaves Claude Pro unavailable", () => {
	const h = harness(["anthropic"]);
	h.controller.showModelSelector();
	expect(h.frame()).toContain("Add Model Provider");
	expect(h.frame()).toContain("ChatGPT Plus/Pro");
	expect(h.frame()).toContain("Abliteration");
	expect(h.frame()).toContain("Claude Pro · Unavailable");
	expect(h.frame()).toContain("Vertex");
	for (let index = 0; index < 4; index++) h.key(down);
	h.key(enter);
	expect(h.frame()).toContain("Unavailable");
	expect(h.login).not.toHaveBeenCalled();
});

it("uses one provider selection to save the sole ChatGPT family", async () => {
	const h = harness(["litellm", "anthropic", "openai-codex", "abliteration"]);
	h.controller.showModelSelector();
	const frame = h.frame();
	expect(frame).toContain("Model providers");
	expect(frame).toContain("Add Model Provider");
	expect(frame).not.toContain("Search families");
	h.key(down);
	h.key(enter);
	await Bun.sleep(0);
	expect(h.applyModelFamily).toHaveBeenCalledWith("openai-codex/openai", expect.anything(), true);
	expect(h.ctx.settings.get("routing.defaultModelFamily")).toBe("openai-codex/openai");
	expect(h.frame()).not.toContain("Review model family");
});

it("saves ChatGPT immediately after sign-in when adding a second provider", async () => {
	const h = harness(["abliteration"]);
	h.controller.showModelSelector();
	h.key(down);
	h.key(enter);
	expect(h.frame()).toContain("Add Model Provider");
	h.key(down);
	h.key(enter);
	expect(h.frame()).toContain("Sign in to ChatGPT");
	h.key(enter);
	await Bun.sleep(0);
	expect(h.refreshProvider).toHaveBeenCalledWith("openai-codex", "online");
	expect(h.applyModelFamily).toHaveBeenCalledTimes(1);
	expect(h.ctx.settings.get("routing.defaultModelFamily")).toBe("openai-codex/openai");
	expect(h.frame()).not.toContain("Confirm");
});

it("keeps the saved selection when a direct provider selection fails", async () => {
	const h = harness(["openai-codex"]);
	h.ctx.settings.set("routing.defaultModelFamily", "abliteration/abliteration");
	h.applyModelFamily.mockRejectedValueOnce(new Error("Could not save the selection."));
	h.controller.showModelSelector();
	h.key(enter);
	await Bun.sleep(0);
	expect(h.ctx.settings.get("routing.defaultModelFamily")).toBe("abliteration/abliteration");
	expect(h.frame()).toContain("Could not save the selection.");
});

it("uses in-wizard manual callback entry from a narrow SSH browser frame", async () => {
	const previousSshConnection = process.env.SSH_CONNECTION;
	process.env.SSH_CONNECTION = "client server";
	try {
		const h = harness();
		const callbackUrl = "http://localhost:1455/auth/callback?code=synthetic&state=valid";
		h.login.mockImplementation(async (provider, callbacks) => {
			expect(callbacks.method).toBe("browser");
			callbacks.onAuth({ url: authUrl, kind: "browser" });
			const result = callbacks.onManualCodeInput!();
			expect(h.frame()).toContain("Paste the redirect URL here");
			h.key(`\x1b[200~${callbackUrl}\x1b[201~`);
			h.key(enter);
			expect(await result).toBe(callbackUrl);
			h.stored.add(provider);
		});
		h.controller.showModelSelector();
		h.key(down);
		h.key(enter);
		h.key(down);
		h.key(enter);
		await Bun.sleep(0);
		expect(h.ctx.openInBrowser).not.toHaveBeenCalled();
		expect(h.applyModelFamily).toHaveBeenCalledTimes(1);
	} finally {
		if (previousSshConnection === undefined) delete process.env.SSH_CONNECTION;
		else process.env.SSH_CONNECTION = previousSshConnection;
	}
});

it("keeps unsupported stored credentials out of logout and removes only the chosen provider", async () => {
	const h = harness(["openai-codex", "abliteration", "google-vertex", "anthropic"]);
	await h.controller.showProviderLogout();
	expect(h.frame()).toContain("Vertex");
	expect(h.frame()).not.toContain("Claude");
	h.key(esc);
	expect(h.logout).not.toHaveBeenCalled();
	await h.controller.showProviderLogout();
	h.key(enter);
	await Bun.sleep(0);
	expect(h.logout).toHaveBeenCalledWith("openai-codex");
	expect(h.refresh).toHaveBeenCalledTimes(1);
	expect(h.stored).toEqual(new Set(["abliteration", "google-vertex", "anthropic"]));
});

it("confirms the Vertex project and saves the single qualified Gemini family after OAuth", async () => {
	const h = harness();
	h.ctx.settings.set("providers.vertexProject", "fixture-project");
	h.controller.showModelSelector();
	h.key(down);
	h.key(down);
	h.key(enter);
	await Bun.sleep(0);
	expect(h.frame()).toContain("Confirm Vertex AI project fixture-project");
	expect(h.login).not.toHaveBeenCalled();
	h.key(enter);
	await Bun.sleep(0);
	expect(h.login).toHaveBeenCalledWith("google-vertex", expect.anything());
	expect(h.vertexProbe).toHaveBeenCalledTimes(3);
	expect(h.refreshProvider).not.toHaveBeenCalled();
	expect(h.applyModelFamily).toHaveBeenCalledTimes(1);
	expect(h.ctx.settings.get("routing.defaultModelFamily")).toBe("google-vertex/gemini");
});

it("keeps the saved family when Vertex confirmation is cancelled or a route is denied", async () => {
	for (const cancel of [true, false]) {
		const h = harness();
		h.ctx.settings.set("providers.vertexProject", "fixture-project");
		h.ctx.settings.set("routing.defaultModelFamily", "openai-codex/openai");
		h.vertexProbe.mockImplementationOnce(async () =>
			Response.json({ error: { details: [{ reason: "MODEL_ACCESS_DENIED" }] } }, { status: 403 }),
		);
		h.controller.showModelSelector();
		h.key(down);
		h.key(down);
		h.key(enter);
		await Bun.sleep(0);
		h.key(cancel ? esc : enter);
		await Bun.sleep(0);
		expect(h.stored.has("google-vertex")).toBe(false);
		expect(h.applyModelFamily).not.toHaveBeenCalled();
		expect(h.ctx.settings.get("routing.defaultModelFamily")).toBe("openai-codex/openai");
	}
});
