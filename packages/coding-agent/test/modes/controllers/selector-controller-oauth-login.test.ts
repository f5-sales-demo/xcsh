import { afterEach, beforeAll, beforeEach, expect, it, vi } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBundledModel, type Model, type OAuthLoginCallbacks } from "@f5-sales-demo/pi-ai";
import { Container } from "@f5-sales-demo/pi-tui";
import { getAgentDir, setAgentDir } from "@f5-sales-demo/pi-utils";
import { parse } from "yaml";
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
let agentDir: string;
let previousAgentDir: string;
let previousAgentOverride: string | undefined;
beforeEach(async () => {
	previousAgentDir = getAgentDir();
	previousAgentOverride = process.env.PI_CODING_AGENT_DIR;
	agentDir = await mkdtemp(join(tmpdir(), "xcsh-model-wizard-"));
	setAgentDir(agentDir);
});
afterEach(async () => {
	setAgentDir(previousAgentDir);
	if (previousAgentOverride === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentOverride;
	await rm(agentDir, { recursive: true, force: true });
});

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
					listPersistedProviderIds: () => [...stored],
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

it("lists legacy persisted credentials and removes only the chosen provider", async () => {
	const h = harness(["anthropic", "openai-codex", "abliteration", "google-vertex", "legacy-fixture"]);
	await h.controller.showProviderLogout();
	expect(h.frame()).toContain("Vertex");
	expect(h.frame()).toContain("Anthropic");
	expect(h.frame()).toContain("legacy-fixture");
	h.key(esc);
	expect(h.logout).not.toHaveBeenCalled();
	await h.controller.showProviderLogout();
	h.key(enter);
	await Bun.sleep(0);
	expect(h.logout).toHaveBeenCalledWith("anthropic");
	expect(h.refresh).toHaveBeenCalledTimes(1);
	expect(h.stored).toEqual(new Set(["openai-codex", "abliteration", "google-vertex", "legacy-fixture"]));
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

it("rechecks persisted state at selection and does not report success for a failed delete", async () => {
	const h = harness(["legacy-fixture"]);
	await h.controller.showProviderLogout();
	h.stored.delete("legacy-fixture");
	h.key(enter);
	expect(h.ctx.showWarning).toHaveBeenCalledWith("No stored credential for legacy-fixture.");
	expect(h.logout).not.toHaveBeenCalled();

	h.stored.add("legacy-fixture");
	h.logout.mockResolvedValueOnce(undefined);
	await h.controller.showProviderLogout();
	h.key(enter);
	await Bun.sleep(0);
	expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Could not remove credentials"));
	expect(h.refresh).not.toHaveBeenCalled();
	expect(h.stored.has("legacy-fixture")).toBe(true);
});

it("returns to provider selection on Escape while a ChatGPT request is still pending", async () => {
	const h = harness();
	h.ctx.settings.set("routing.defaultModelFamily", "abliteration/abliteration");
	const pending = Promise.withResolvers<void>();
	let signal: AbortSignal | undefined;
	h.login.mockImplementation(async (provider, callbacks) => {
		signal = callbacks.signal;
		callbacks.onProgress?.("Waiting for approval in your browser…");
		await pending.promise;
		signal?.throwIfAborted();
		h.stored.add(provider);
	});
	h.controller.showModelSelector();
	h.key(down);
	h.key(enter);
	h.key(enter);
	await Bun.sleep(0);
	h.key(esc);
	await Bun.sleep(0);
	const restoredFrame = h.frame();
	pending.resolve();
	await Bun.sleep(0);
	expect(signal?.aborted).toBe(true);
	expect(restoredFrame).toContain("Add Model Provider");
	expect(h.stored.has("openai-codex")).toBe(false);
	expect(h.refreshProvider).not.toHaveBeenCalled();
	expect(h.applyModelFamily).not.toHaveBeenCalled();
	expect(h.ctx.settings.get("routing.defaultModelFamily")).toBe("abliteration/abliteration");
});

it("removes a config-only LiteLLM gateway and preserves unrelated routes", async () => {
	const h = harness();
	const models = join(agentDir, "models.yml");
	const refreshed = Promise.withResolvers<void>();
	h.refresh.mockImplementationOnce(async () => refreshed.resolve());
	const anthropic = { baseUrl: "https://custom.example.test", apiKey: "fixture-other-key" };
	await writeFile(
		models,
		JSON.stringify({
			configVersion: 14,
			providers: {
				litellm: { baseUrl: "https://gateway.example.test", apiKey: "fixture-gateway-key" },
				anthropic,
			},
		}),
	);
	await h.controller.showProviderLogout();
	expect(h.frame()).toContain("LiteLLM");
	h.key(enter);
	await refreshed.promise;
	expect(h.logout).not.toHaveBeenCalled();
	expect(parse(await readFile(models, "utf8"))).toEqual({ configVersion: 14, providers: { anthropic } });
});

it("never lists or removes environment-only credentials", async () => {
	const h = harness();
	const before = process.env.LITELLM_API_KEY;
	process.env.LITELLM_API_KEY = "fixture-environment-key";
	try {
		await h.controller.showProviderLogout();
		expect(h.ctx.showStatus).toHaveBeenCalledWith("No stored provider credentials to remove.");
		expect(h.logout).not.toHaveBeenCalled();
		expect(process.env.LITELLM_API_KEY).toBe("fixture-environment-key");
	} finally {
		if (before === undefined) delete process.env.LITELLM_API_KEY;
		else process.env.LITELLM_API_KEY = before;
	}
});

it("omits the three retired pickers from the package entry point", async () => {
	const sdk = await import("../../../src/index");
	for (const name of ["ModelSelectorComponent", "OAuthSelectorComponent", "LiteLLMModelSelectorComponent"]) {
		expect(Object.hasOwn(sdk, name)).toBe(false);
	}
	expect(typeof sdk.SettingsSelectorComponent).toBe("function");
});
