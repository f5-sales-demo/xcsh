import { afterEach, beforeAll, beforeEach, expect, it, vi } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createThinkingConfig,
	Effort,
	getBundledModel,
	type Model,
	type OAuthLoginCallbacks,
} from "@f5-sales-demo/pi-ai";
import { Container } from "@f5-sales-demo/pi-tui";
import { getAgentDir, setAgentDir } from "@f5-sales-demo/pi-utils";
import { parse } from "yaml";
import { generateModelsYml, updateLiteLLMConnection } from "../../../src/config/auto-config";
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
const codexCatalog = [
	codexModel,
	{
		...codexModel,
		id: "gpt-6.3-astra",
		reasoning: true,
		thinking: createThinkingConfig([Effort.High], "effort", Effort.High),
	},
];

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
	const requireFamilyAfterProviderRemoval = vi.fn(async (_group: string, _routes: readonly string[]) => false);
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
			requireFamilyAfterProviderRemoval,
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
				getAvailable: () => (stored.has("openai-codex") ? codexCatalog : []),
				getAutomaticModelCandidates: (provider: string, models: Model[]) =>
					models.filter(model => model.provider === provider),
				getApiKey: async () => "synthetic-entitlement",
				getLiteLLMAnthropicMessagesRoute: () => undefined,
				getProviderDiscoveryState: () => ({
					status: "ok",
					stale: false,
					models: codexCatalog.map(model => model.id),
				}),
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
		requireFamilyAfterProviderRemoval,
		applyModelFamily,
		key: (data: string) => editorContainer.children[0]?.handleInput?.(data),
		frame: () => Bun.stripANSI(editorContainer.render(52).join("\n")),
		async until(check: () => boolean) {
			for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(5);
			expect(check()).toBe(true);
		},
	};
}

it("opens Add Model Provider from an empty profile and leaves Claude Pro unavailable", async () => {
	const h = harness(["anthropic"]);
	await h.controller.showModelSetup(() => {});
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

it("opens the provider management panel and applies a selected family", async () => {
	const h = harness(["openai-codex"]);
	h.controller.showModelSelector();
	const frame = h.frame();
	for (const item of [
		"Model providers",
		"Apply model family",
		"Add Model Provider",
		"Reconnect provider",
		"Refresh catalog",
		"Remove connection",
	])
		expect(frame).toContain(item);
	h.key(enter);
	expect(h.frame()).toContain("Model families");
	h.key(enter);
	await h.until(() => h.ctx.settings.get("routing.defaultModelFamily") === "openai-codex/openai");
	expect(h.applyModelFamily).toHaveBeenCalledWith("openai-codex/openai", expect.anything(), true);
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
	await h.until(() => h.applyModelFamily.mock.calls.length === 1);
	expect(h.refreshProvider).toHaveBeenCalledWith("openai-codex", "online");
	expect(h.ctx.settings.get("routing.defaultModelFamily")).toBe("openai-codex/openai");
	expect(h.frame()).not.toContain("Confirm");
});

it("keeps the saved selection when a direct provider selection fails", async () => {
	const h = harness(["openai-codex"]);
	h.ctx.settings.set("routing.defaultModelFamily", "abliteration/abliteration");
	h.applyModelFamily.mockRejectedValueOnce(new Error("Could not save the selection."));
	await expect(h.controller.handleModelCommand("apply openai-codex/openai")).rejects.toThrow(
		"Could not save the selection.",
	);
	expect(h.ctx.settings.get("routing.defaultModelFamily")).toBe("abliteration/abliteration");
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
		await h.controller.handleModelCommand("login openai --browser-auth");
		expect(h.ctx.openInBrowser).not.toHaveBeenCalled();
		expect(h.stored.has("openai-codex")).toBe(true);
		expect(h.applyModelFamily).not.toHaveBeenCalled();
	} finally {
		if (previousSshConnection === undefined) delete process.env.SSH_CONNECTION;
		else process.env.SSH_CONNECTION = previousSshConnection;
	}
});

it("requires confirmation before removing a disabled connection and preserves other credentials", async () => {
	const h = harness(["anthropic", "openai-codex", "abliteration", "google-vertex", "legacy-fixture"]);
	h.ctx.settings.set("disabledProviders", ["openai-codex"]);
	h.ctx.settings.set("routing.defaultModelFamily", "openai-codex/openai");
	h.controller.showModelSelector();
	for (let i = 0; i < 4; i++) h.key(down);
	h.key(enter);
	expect(h.frame()).toContain("ChatGPT Plus/Pro");
	expect(h.frame()).toContain("disabled");
	expect(h.frame()).not.toContain("legacy-fixture");
	h.key(enter);
	expect(h.frame()).toContain("Remove the saved ChatGPT");
	h.key(enter);
	expect(h.logout).not.toHaveBeenCalled();
	for (let i = 0; i < 4; i++) h.key(down);
	h.key(enter);
	h.key(enter);
	h.key(down);
	h.key(enter);
	await h.until(() => !h.stored.has("openai-codex") && h.refresh.mock.calls.length === 1);
	expect(h.logout).toHaveBeenCalledWith("openai-codex");
	expect(h.refresh).toHaveBeenCalledTimes(1);
	expect(h.stored).toEqual(new Set(["anthropic", "abliteration", "google-vertex", "legacy-fixture"]));
	expect(h.ctx.settings.get("routing.defaultModelFamily")).toBe("none");
	expect(h.requireFamilyAfterProviderRemoval).toHaveBeenCalledWith("openai-codex", ["openai-codex"]);
});

it("runs reconnect, refresh and list from the provider panel and slash commands", async () => {
	const h = harness(["openai-codex"]);
	h.controller.showModelSelector();
	h.key(down);
	h.key(down);
	h.key(enter);
	h.key(enter);
	expect(h.frame()).toContain("Sign in to ChatGPT");
	h.key(enter);
	await h.until(() => h.frame().includes("Model providers"));
	expect(h.applyModelFamily).not.toHaveBeenCalled();
	h.key(down);
	h.key(down);
	h.key(down);
	h.key(enter);
	h.key(enter);
	await h.until(() => h.frame().includes("Model providers"));
	expect(h.refreshProvider).toHaveBeenCalledTimes(2);
	h.key(esc);
	await h.controller.handleModelCommand("list");
	expect(h.ctx.showStatus).toHaveBeenLastCalledWith(expect.stringContaining("openai  connected  openai-codex/openai"));
});

it("restores a blocked saved family when its provider reconnects successfully", async () => {
	const h = harness(["openai-codex"]);
	h.ctx.settings.set("routing.defaultModelFamily", "openai-codex/openai");
	const status = h.ctx.session.getModelPickerStatus;
	h.ctx.session.getModelPickerStatus = () => ({
		...status(),
		familyProblem: "Sign in to ChatGPT again.",
	});

	h.controller.showModelSelector();
	h.key(down);
	h.key(down);
	h.key(enter);
	h.key(enter);
	expect(h.frame()).toContain("Sign in to ChatGPT");
	h.key(enter);
	await h.until(() => h.frame().includes("Model providers"));
	expect(h.initializeModelFamily).toHaveBeenCalledWith(true);
	expect(h.applyModelFamily).not.toHaveBeenCalled();
	expect(h.ctx.settings.get("routing.defaultModelFamily")).toBe("openai-codex/openai");
});

it("preserves unrelated families, failed refreshes, and required selection after removal", async () => {
	for (const scenario of ["unrelated", "failed", "removed"]) {
		const h = harness(["openai-codex"]);
		const saved = scenario === "unrelated" ? "abliteration/abliteration" : "openai-codex/openai";
		h.ctx.settings.set("routing.defaultModelFamily", saved);
		const status = h.ctx.session.getModelPickerStatus;
		h.ctx.session.getModelPickerStatus = () => ({
			...status(),
			familyProblem: "The saved family is unavailable.",
		});
		if (scenario === "failed") h.refreshProvider.mockRejectedValueOnce(new Error("Catalog unavailable."));
		if (scenario === "removed") Object.assign(h.ctx.session, { requiresFamilyAfterProviderRemoval: true });
		await h.controller.handleModelCommand("refresh openai");
		expect(h.initializeModelFamily).not.toHaveBeenCalled();
		expect(h.ctx.settings.get("routing.defaultModelFamily")).toBe(saved);
	}
});

it("confirms the Vertex project and saves the single qualified Gemini family after OAuth", async () => {
	const h = harness();
	h.ctx.settings.set("providers.vertexProject", "fixture-project");
	await h.controller.showModelSetup(() => {});
	h.key(down);
	h.key(down);
	h.key(enter);
	await Bun.sleep(0);
	expect(h.frame()).toContain("Confirm Vertex AI project fixture-project");
	expect(h.login).not.toHaveBeenCalled();
	h.key(enter);
	await h.until(() => h.applyModelFamily.mock.calls.length === 1);
	expect(h.login).toHaveBeenCalledWith("google-vertex", expect.anything());
	expect(h.vertexProbe).toHaveBeenCalledTimes(4);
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
		await h.controller.showModelSetup(() => {});
		h.key(down);
		h.key(down);
		h.key(enter);
		await Bun.sleep(0);
		expect(h.frame()).toContain("Confirm Vertex AI project");
		h.key(cancel ? esc : enter);
		await Bun.sleep(0);
		expect(h.stored.has("google-vertex")).toBe(false);
		expect(h.applyModelFamily).not.toHaveBeenCalled();
		expect(h.ctx.settings.get("routing.defaultModelFamily")).toBe("openai-codex/openai");
	}
});

it("reports failed removal when persisted credentials survive a delete attempt", async () => {
	const h = harness(["openai-codex"]);
	h.logout.mockResolvedValueOnce(undefined);
	await h.controller.handleModelCommand("remove openai --confirm");
	expect(h.ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining("Could not verify removal"));
	expect(h.stored.has("openai-codex")).toBe(true);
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
	await h.controller.showModelSetup(() => {});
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

it("removes a config-only managed LiteLLM gateway and preserves unrelated routes", async () => {
	const h = harness();
	const models = join(agentDir, "models.yml");
	await writeFile(models, "providers:\n  unrelated:\n    apiKey: UNRELATED_API_KEY\n");
	await updateLiteLLMConnection(
		models,
		generateModelsYml("https://gateway.example.test", { apiKeyLiteral: "fixture-gateway-key" }),
	);
	await h.controller.handleModelCommand("remove litellm --confirm");
	expect(h.logout).not.toHaveBeenCalled();
	expect(parse(await readFile(models, "utf8"))).toEqual({
		configVersion: 14,
		providers: { unrelated: { apiKey: "UNRELATED_API_KEY" } },
	});
});

it("keeps environment credentials on removal", async () => {
	const h = harness();
	const before = process.env.LITELLM_API_KEY;
	process.env.LITELLM_API_KEY = "fixture-environment-key";
	try {
		await h.controller.handleModelCommand("remove litellm --confirm");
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
