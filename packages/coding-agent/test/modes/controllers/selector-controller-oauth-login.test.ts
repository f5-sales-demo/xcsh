import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { AuthCredentialStore, AuthStorage, getBundledModel, type Model } from "@f5-sales-demo/pi-ai";
import { setTerminalHyperlinks, TERMINAL } from "@f5-sales-demo/pi-tui";
import { Settings } from "../../../src/config/settings";
import { SelectorController } from "../../../src/modes/controllers/selector-controller";
import { isHeadlessTerminal } from "../../../src/modes/controllers/vertex-login-flow";
import { OAuthManualInputManager } from "../../../src/modes/oauth-manual-input";
import { initTheme } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";
import * as clipboardAction from "../../../src/modes/utils/clipboard-action";
import { providerSelectorFixture, signedOutVertexFamilyAccess } from "../../helpers/provider-selector-fixture";

const LONG_AUTH_URL =
	"https://login.example.test/authorize?client_id=synthetic-client&redirect_uri=https%3A%2F%2Flocalhost%2Fcallback&scope=openid%20profile&state=synthetic-state&code_challenge=synthetic-challenge";

function renderVisible(components: Array<{ render(width: number): string[] }>, width = 40): string {
	return Bun.stripANSI(components.flatMap(component => component.render(width)).join("\n"))
		.replace(/\s+/g, " ")
		.trim();
}

function confirmReviewedAction(
	factory: (
		ui: unknown,
		theme: unknown,
		keys: unknown,
		done: (value: unknown) => void,
	) => {
		render(width: number): string[];
		handleInput?(data: string): void;
	},
): Promise<unknown> {
	return new Promise(resolve => {
		const component = factory({ terminal: { rows: 32 }, requestRender() {} }, {}, {}, resolve);
		component.handleInput?.("\x1b[B");
		component.handleInput?.("\r");
	});
}

beforeAll(() => {
	initTheme();
});

describe("SelectorController native login lifecycle", () => {
	it("emits select prompt lifecycle events when the OAuth provider selector opens and is cancelled", async () => {
		const emit = vi.fn(async (_event: unknown) => undefined);
		const editorContainer = {
			children: [] as Array<{ handleInput?: (key: string) => void }>,
			clear() {
				this.children = [];
			},
			addChild(child: { handleInput?: (key: string) => void }) {
				this.children.push(child);
			},
		};
		const ctx = {
			hasActiveLlmProvider: () => false,
			editorContainer,
			editor: {},
			session: {
				extensionRunner: { emit },
				modelRegistry: {
					authStorage: { has: () => false, hasAuth: () => false },
					getApiKeyForProvider: vi.fn(async () => undefined),
					getProviderInventory: () => [],
					getConfiguredProviderIds: () => new Set(),
					getProviderAccessState: (provider: string) => ({
						provider,
						configured: false,
						status: "unconfigured",
						catalogFreshness: "none",
						selectable: false,
					}),
					getProviderPickerMetadata: () => undefined,
				},
			},
			ui: { requestRender: vi.fn(), setFocus: vi.fn() },
		} as unknown as InteractiveModeContext;

		await new SelectorController(ctx).showOAuthSelector("login");

		expect(emit).toHaveBeenCalledWith({ type: "user_prompt_start", kind: "select" });
		editorContainer.children[0]?.handleInput?.("\x1b");
		expect(emit).toHaveBeenLastCalledWith({ type: "user_prompt_end", kind: "select" });
	});

	it("retains provider search and selection when credential review is cancelled", async () => {
		const emit = vi.fn(async () => undefined);
		const login = vi.fn(async () => undefined);
		const editorContainer = {
			children: [] as Array<{ handleInput?(key: string): void; render(width: number): string[] }>,
			clear() {
				this.children = [];
			},
			addChild(child: (typeof this.children)[number]) {
				this.children.push(child);
			},
		};
		let review = "";
		const ctx = {
			hasActiveLlmProvider: () => false,
			editorContainer,
			editor: { render: () => [] },
			session: {
				extensionRunner: { emit },
				modelRegistry: {
					authStorage: { has: () => false, hasAuth: () => false, login },
					getApiKeyForProvider: vi.fn(async () => undefined),
					getProviderInventory: () => [],
					getConfiguredProviderIds: () => new Set(),
					getProviderAccessState: (provider: string) => ({
						provider,
						configured: false,
						status: "unconfigured",
						catalogFreshness: "none",
						selectable: false,
					}),
					getProviderPickerMetadata: () => undefined,
					refreshProvider: vi.fn(async () => undefined),
				},
			},
			ui: { terminal: { rows: 24 }, requestRender: vi.fn(), setFocus: vi.fn() },
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showHookCustom: (factory: Parameters<typeof confirmReviewedAction>[0]) =>
				new Promise(resolve => {
					const component = factory(ctx.ui, {}, {}, resolve);
					review = Bun.stripANSI(component.render(80).join("\n"));
					component.handleInput?.("\r");
				}),
		} as unknown as InteractiveModeContext;

		await new SelectorController(ctx).showOAuthSelector("login");
		const selector = editorContainer.children[0]!;
		for (const character of "google-antigravity") selector.handleInput?.(character);
		selector.handleInput?.("\r");
		await Bun.sleep(0);

		expect(review).toContain("Review provider sign-in");
		expect(login).not.toHaveBeenCalled();
		expect(editorContainer.children[0]).toBe(selector);
		expect(renderVisible(editorContainer.children, 80)).toContain("Search providers: google-antigravity");
		selector.handleInput?.("\x1b");
		expect(editorContainer.children[0]).toBe(selector);
		selector.handleInput?.("\x1b");
		expect(editorContainer.children[0]).toBe(ctx.editor);
		expect(emit).toHaveBeenCalledWith({ type: "user_prompt_end", kind: "select" });
	});

	it.each([false, true])("advances startup after successful login (family already active: %s)", async activeFamily => {
		const components: Array<{ handleInput?(key: string): void }> = [];
		const login = vi.fn(async () => undefined);
		const initializeModelFamily = vi.fn(async () => undefined);
		const finish = vi.fn();
		const ctx = {
			hasActiveLlmProvider: () => false,
			editor: {},
			editorContainer: {
				clear: () => components.splice(0),
				addChild: (component: (typeof components)[number]) => components.push(component),
			},
			session: {
				sessionId: "fixture",
				initializeModelFamily,
				getModelPickerStatus: () => ({ family: activeFamily ? "litellm/openai" : undefined }),
				modelRegistry: {
					authStorage: { has: () => false, hasAuth: () => false, login },
					getApiKeyForProvider: vi.fn(async () => undefined),
					getProviderInventory: () => [],
					getConfiguredProviderIds: () => new Set(),
					getProviderAccessState: (provider: string) => ({
						provider,
						configured: false,
						status: "unconfigured",
						catalogFreshness: "none",
						selectable: login.mock.calls.length > 0,
					}),
					getProviderPickerMetadata: () => undefined,
					refreshProvider: vi.fn(async () => undefined),
				},
			},
			oauthManualInput: new OAuthManualInputManager(),
			ui: { terminal: { rows: 24 }, requestRender: vi.fn(), setFocus: vi.fn() },
			showStatus: vi.fn(),
			showError: vi.fn(),
			showHookCustom: confirmReviewedAction,
		} as unknown as InteractiveModeContext;
		const controller = new SelectorController(ctx);
		const familyPicker = spyOn(controller, "showModelSelector").mockImplementation(() => {});
		await controller.showModelSetup("/login", finish);
		const selector = components[0]!;
		for (const character of "google-antigravity") selector.handleInput?.(character);
		selector.handleInput?.("\r");
		await Bun.sleep(0);

		expect(login).toHaveBeenCalledTimes(1);
		expect(initializeModelFamily).toHaveBeenCalledWith(true);
		if (activeFamily) {
			expect(familyPicker).not.toHaveBeenCalled();
			expect(finish).toHaveBeenCalledTimes(1);
		} else {
			expect(familyPicker).toHaveBeenCalledWith(expect.objectContaining({ initialProvider: "google-antigravity" }));
			expect(finish).not.toHaveBeenCalled();
		}
	});

	it("opens the catalog from /model and restores both pickers after backing out", async () => {
		const fixture = providerSelectorFixture();
		const editorContainer = {
			children: [] as Array<{ handleInput?(key: string): void; render(width: number): string[] }>,
			clear() {
				this.children = [];
			},
			addChild(child: (typeof this.children)[number]) {
				this.children.push(child);
			},
		};
		const login = vi.fn(async (_provider, callbacks) => {
			callbacks.onAuth({ url: "https://abliteration.ai/console", kind: "api-key" });
			const prompt = callbacks.onPrompt({ message: "Paste your project API key", secret: true });
			const key = await prompt;
			expect(key).toBe("synthetic-rejected");
			throw Object.assign(new Error("upstream failure"), { status: 401 });
		});
		const accessState = fixture.registry.getProviderAccessState;
		fixture.registry.getProviderAccessState = provider =>
			provider === "abliteration"
				? { ...accessState(provider), configured: false, status: "unconfigured", selectable: false }
				: accessState(provider);
		Object.assign(fixture.registry.authStorage, {
			has: () => false,
			hasAuth: () => false,
			login,
		});
		const ctx = {
			hasActiveLlmProvider: () => false,
			editorContainer,
			editor: { render: () => [] },
			settings: fixture.settings,
			session: {
				model: fixture.active,
				modelRegistry: fixture.registry,
				scopedModels: [],
				getModelPickerStatus: () => ({
					model: fixture.active,
					manualPin: `${fixture.active.provider}/${fixture.active.id}`,
					savedFamily: "none",
				}),
			},
			ui: { terminal: { rows: 30 }, requestRender: vi.fn(), setFocus: vi.fn() },
			oauthManualInput: new OAuthManualInputManager(),
			showStatus: vi.fn(),
			showHookCustom: confirmReviewedAction,
		} as unknown as InteractiveModeContext;
		const screen = () => renderVisible(editorContainer.children, 100);
		const key = (data: string) => editorContainer.children[0]?.handleInput?.(data);
		const type = (value: string) => {
			for (const character of value) key(character);
		};

		new SelectorController(ctx).showModelSelector();
		const modelResults = screen();
		expect(modelResults).toContain("Model families");
		key("\t");
		key("\r");
		expect(screen()).toContain("Add provider…");
		key("\t");
		key("\r");
		expect(screen()).toContain("Connect a provider");
		expect(screen()).toContain("Search providers:");
		type("abli");
		const catalog = editorContainer.children[0];
		key("\r");
		await Bun.sleep(0);
		expect(screen()).toContain("Paste your project API key");
		key("\x1b");
		await Bun.sleep(0);
		expect(editorContainer.children[0]).toBe(catalog);
		expect(screen()).toContain("Search providers: abli");

		key("\r");
		await Bun.sleep(0);
		type("synthetic-rejected");
		expect(screen()).not.toContain("synthetic-rejected");
		key("\r");
		await Bun.sleep(0);
		expect(screen()).toContain("Abliteration API key rejected");
		expect(screen()).toContain("Retry");
		key("\x1b");
		await Bun.sleep(0);
		expect(editorContainer.children[0]).toBe(catalog);
		key("\x1b");
		key("\x1b");
		key("\x1b");
		await Bun.sleep(0);
		expect(screen()).toBe(modelResults);
	});
});

describe("SelectorController Google Antigravity login", () => {
	it("reviews credential persistence with Cancel selected and masks an existing credential", async () => {
		const login = vi.fn(async () => undefined);
		const showStatus = vi.fn();
		let review = "";
		const ctx = {
			hasActiveLlmProvider: () => false,
			session: {
				modelRegistry: {
					authStorage: {
						hasAuth: () => true,
						get: () => ({ type: "oauth", access: "must-not-render" }),
						login,
					},
				},
			},
			oauthManualInput: new OAuthManualInputManager(),
			ui: { requestRender: vi.fn() },
			showStatus,
			showWarning: vi.fn(),
			showHookCustom: (
				factory: (
					ui: unknown,
					theme: unknown,
					keys: unknown,
					done: (value: unknown) => void,
				) => {
					render(width: number): string[];
					handleInput?(data: string): void;
				},
			) =>
				new Promise(resolve => {
					const component = factory({ terminal: { rows: 24 }, requestRender() {} }, {}, {}, resolve);
					review = Bun.stripANSI(component.render(80).join("\n"));
					component.handleInput?.("\r");
				}),
		} as unknown as InteractiveModeContext;

		await new SelectorController(ctx).showOAuthSelector("login", "google-antigravity");

		expect(review).toContain("Review provider sign-in");
		expect(review).toContain("Credential: Stored (masked) → Replace after successful sign-in (masked)");
		expect(review).toContain("Cancel");
		expect(review).not.toContain("must-not-render");
		expect(login).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenCalledWith("Login cancelled. Existing credentials unchanged.");
	});

	it.each(["available", "empty", "unavailable"] as const)(
		"keeps connection management available for a %s catalog",
		async catalog => {
			const model = {
				id: "gemini-3.6-flash-high",
				provider: "google-antigravity",
			};
			const addedComponents: Array<{ render(width: number): string[] }> = [];
			const selectorComponents: Array<{ render(width: number): string[]; handleInput?(key: string): void }> = [];
			const login = vi.fn(async () => undefined);
			const refresh = vi.fn(async () => undefined);
			const setModel = vi.fn(async () => undefined);
			const setThinkingLevel = vi.fn();
			const invalidate = vi.fn();
			const updateEditorBorderColor = vi.fn();
			const showError = vi.fn();
			const ctx = {
				hasActiveLlmProvider: () => catalog === "available",
				session: {
					modelRegistry: {
						authStorage: { login },
						refreshProvider: refresh,
						getProviderDiscoveryState: () =>
							refresh.mock.calls.length > 1 || catalog === "available"
								? { status: "ok", stale: false, models: [model.id] }
								: { status: catalog === "empty" ? "ok" : "unavailable", stale: false, models: [] },
						getProviderAccessState: () => ({
							selectable: refresh.mock.calls.length > 1 || catalog === "available",
							failureReason: catalog === "empty" ? "No models returned" : "Discovery unavailable",
						}),
						getAll: () => [model],
					},
					setModel,
					setThinkingLevel,
				},
				oauthManualInput: new OAuthManualInputManager(),
				statusLine: { invalidate },
				updateEditorBorderColor,
				chatContainer: {
					addChild: (component: { render(width: number): string[] }) => addedComponents.push(component),
				},
				editor: {},
				editorContainer: {
					clear: () => selectorComponents.splice(0),
					addChild: (component: (typeof selectorComponents)[number]) => selectorComponents.push(component),
				},
				ui: { requestRender: vi.fn(), setFocus: vi.fn() },
				showStatus: vi.fn(),
				showError,
				showHookCustom: confirmReviewedAction,
				openInBrowser: vi.fn(),
			} as unknown as InteractiveModeContext;

			await new SelectorController(ctx).showOAuthSelector("login", "google-antigravity");

			expect(login).toHaveBeenCalledTimes(1);
			expect(refresh).toHaveBeenCalledTimes(1);
			expect(refresh).toHaveBeenCalledWith("google-antigravity", "online");
			expect(setModel).not.toHaveBeenCalled();
			expect(setThinkingLevel).not.toHaveBeenCalled();
			expect(invalidate).not.toHaveBeenCalled();
			expect(updateEditorBorderColor).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			if (catalog !== "available") {
				const failure = renderVisible(selectorComponents, 100);
				expect(failure).toContain(catalog === "empty" ? "No models returned" : "Discovery unavailable");
				expect(failure).toContain("Retry connection");
				expect(failure).not.toContain("Browse models");
				selectorComponents[0]?.handleInput?.("\r");
				await Bun.sleep(0);
				expect(refresh).toHaveBeenCalledTimes(2);
				expect(login).toHaveBeenCalledTimes(1);
			}
			const rendered = renderVisible(selectorComponents, 100);
			expect(rendered).toContain("Provider connected");
			expect(rendered).toContain("Done");
			expect(rendered).not.toContain("Choose model family");
			selectorComponents[0]?.handleInput?.("\r");
			expect(selectorComponents[0]).toBe(ctx.editor);
			expect(setModel).not.toHaveBeenCalled();
		},
	);

	for (const providerId of ["google-antigravity", "google-gemini-cli"] as const) {
		it(`presents the shared exact link, copy action, and manual pairing for ${providerId}`, async () => {
			const model = {
				id: providerId === "google-gemini-cli" ? "gemini-synthetic" : "gemini-3.6-flash-high",
				provider: providerId,
			};
			const addedComponents: Array<{ render(width: number): string[]; handleInput?(key: string): void }> = [];
			const manualInput = new OAuthManualInputManager();
			const openInBrowser = vi.fn();
			const copy = spyOn(clipboardAction, "reviewClipboardAction").mockImplementation(async (_ctx, action) => {
				expect(action.resolveText()).toBe(LONG_AUTH_URL);
				return "copied";
			});
			const login = vi.fn(async (_provider, callbacks) => {
				callbacks.onAuth({ url: LONG_AUTH_URL, instructions: "Finish the provider instructions." });
				expect(callbacks.onManualCodeInput).toBeDefined();
				const redirect = callbacks.onManualCodeInput();
				expect(manualInput.authorizationUrl).toBe(LONG_AUTH_URL);
				const frame = addedComponents.find(component =>
					component.render(100).join("\n").includes("Open sign-in page"),
				);
				frame?.handleInput?.("c");
				frame?.handleInput?.("\r");
				await Bun.sleep(0);
				expect(copy).toHaveBeenCalledTimes(1);
				expect(manualInput.hasPending()).toBe(true);
				const prompt = callbacks.onPrompt({ message: "Paste the authorization code" });
				frame?.handleInput?.("c");
				frame?.handleInput?.("\r");
				await Bun.sleep(0);
				expect(copy).toHaveBeenCalledTimes(2);
				let promptSettled = false;
				void prompt.then(() => {
					promptSettled = true;
				});
				await Bun.sleep(0);
				expect(promptSettled).toBe(false);
				for (const key of "synthetic-prompt-code") frame?.handleInput?.(key);
				frame?.handleInput?.("\r");
				expect(await prompt).toBe("synthetic-prompt-code");
				expect(manualInput.submit("http://localhost/callback?code=synthetic&state=valid")).toBe(true);
				await expect(redirect).resolves.toContain("code=synthetic");
			});
			const ctx = {
				hasActiveLlmProvider: () => false,
				session: {
					modelRegistry: { authStorage: { login }, refresh: vi.fn(async () => undefined), getAll: () => [model] },
					setModel: vi.fn(async () => undefined),
					setThinkingLevel: vi.fn(),
				},
				oauthManualInput: manualInput,
				statusLine: { invalidate: vi.fn() },
				updateEditorBorderColor: vi.fn(),
				chatContainer: {
					addChild: (component: { render(width: number): string[] }) => addedComponents.push(component),
				},
				editor: { render: () => [] },
				editorContainer: {
					clear: vi.fn(),
					addChild: (component: (typeof addedComponents)[number]) => addedComponents.push(component),
				},
				ui: { requestRender: vi.fn(), setFocus: vi.fn() },
				showStatus: vi.fn(),
				showError: vi.fn(),
				showHookCustom: confirmReviewedAction,
				openInBrowser,
			} as unknown as InteractiveModeContext;

			await new SelectorController(ctx).showOAuthSelector("login", providerId);

			const visible = renderVisible(addedComponents, 100);
			expect(visible).toContain("Open sign-in page");
			expect(visible).toContain(process.platform === "darwin" ? "Cmd+click to open" : "Ctrl+click to open");
			expect(visible).toContain("Finish the provider instructions.");
			expect(visible).toContain("Tip: You can complete pairing with /login <redirect URL>.");
			expect(visible).not.toContain(LONG_AUTH_URL);
			expect(openInBrowser.mock.calls).toEqual(isHeadlessTerminal(process.env) ? [] : [[LONG_AUTH_URL]]);
			copy.mockRestore();
		});
	}
});

describe("SelectorController retired Claude subscription login", () => {
	it("shows API-key guidance without requesting browser sign-in", async () => {
		const login = vi.fn();
		const openHttpUrl = vi.fn();
		const openInBrowser = vi.fn();
		const showStatus = vi.fn();
		const returnToSetup = vi.fn();
		const ctx = {
			hasActiveLlmProvider: () => false,
			session: { modelRegistry: { authStorage: { login } } },
			openHttpUrl,
			openInBrowser,
			showStatus,
		} as unknown as InteractiveModeContext;

		await new SelectorController(ctx).showOAuthSelector("login", "anthropic", returnToSetup);

		expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("ANTHROPIC_API_KEY"));
		expect(login).not.toHaveBeenCalled();
		expect(openHttpUrl).not.toHaveBeenCalled();
		expect(openInBrowser).not.toHaveBeenCalled();
		expect(returnToSetup).toHaveBeenCalledTimes(1);
	});
});

describe("SelectorController browser launch policy", () => {
	it.each([
		{ provider: "abliteration", kind: "api-key", headless: true, opens: false },
		{ provider: "abliteration", kind: "api-key", headless: false, opens: false },
		{ provider: "google-gemini-cli", kind: "browser", headless: true, opens: false },
		{ provider: "google-gemini-cli", kind: "browser", headless: false, opens: true },
	] as const)("$provider $kind login (headless=$headless)", async ({ provider, kind, headless, opens }) => {
		const environmentKeys = ["CLOUD_SHELL", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "DISPLAY", "WAYLAND_DISPLAY"];
		const previousEnvironment = environmentKeys.map(key => [key, process.env[key]] as const);
		for (const key of environmentKeys) delete process.env[key];
		if (headless) process.env.SSH_CONNECTION = "synthetic-ssh";
		else process.env.DISPLAY = ":0";
		const previousHyperlinks = TERMINAL.hyperlinks;
		setTerminalHyperlinks(true);

		try {
			const url = kind === "api-key" ? "https://abliteration.ai/console" : LONG_AUTH_URL;
			const components: Array<{ render(width: number): string[]; handleInput?(key: string): void }> = [];
			const openHttpUrl = vi.fn(async (_url: string) => ({ ok: true as const }));
			const login = vi.fn(async (_provider, callbacks) => {
				callbacks.onAuth({ url, kind });
				const prompt = callbacks.onPrompt({ message: "Paste the credential", secret: true });
				const frame = components.at(-1);
				for (const key of "synthetic-secret") frame?.handleInput?.(key);
				const rendered = renderVisible(components, 100);
				expect(rendered).toContain("Paste the credential");
				expect(rendered).not.toContain("synthetic-secret");
				if (kind === "api-key") expect(rendered).toContain(url);
				else expect(rendered).toContain("Open sign-in page");
				frame?.handleInput?.("\x1b");
				await prompt;
			});
			const showError = vi.fn();
			const ctx = {
				hasActiveLlmProvider: () => false,
				session: { modelRegistry: { authStorage: { login } } },
				oauthManualInput: new OAuthManualInputManager(),
				editor: { render: () => [] },
				editorContainer: {
					clear: vi.fn(),
					addChild: (component: (typeof components)[number]) => components.push(component),
				},
				ui: { requestRender: vi.fn(), setFocus: vi.fn() },
				showStatus: vi.fn(),
				showError,
				showHookCustom: confirmReviewedAction,
				openHttpUrl,
			} as unknown as InteractiveModeContext;

			await new SelectorController(ctx).showOAuthSelector("login", provider);

			expect(login).toHaveBeenCalledTimes(1);
			expect(showError).not.toHaveBeenCalled();
			expect(openHttpUrl.mock.calls).toEqual(opens ? [[url]] : []);
		} finally {
			setTerminalHyperlinks(previousHyperlinks);
			for (const [key, value] of previousEnvironment) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
});

describe("SelectorController Corporate Vertex login", () => {
	it("reports the licensed build/configuration cause when OAuth fails before presenting an action", async () => {
		const previousClientId = Bun.env.XCSH_VERTEX_OAUTH_CLIENT_ID;
		const previousClientSecret = Bun.env.XCSH_VERTEX_OAUTH_CLIENT_SECRET;
		delete Bun.env.XCSH_VERTEX_OAUTH_CLIENT_ID;
		delete Bun.env.XCSH_VERTEX_OAUTH_CLIENT_SECRET;
		const authStorage = new AuthStorage(new AuthCredentialStore(new Database(":memory:")));
		try {
			const showError = vi.fn();
			const setSetting = vi.fn();
			const reachedAuthAction = vi.fn();
			const login = vi.fn(async (_provider, callbacks) => {
				await authStorage.login("google-vertex", {
					...callbacks,
					onAuth: info => {
						reachedAuthAction();
						callbacks.onAuth(info);
					},
				});
			});
			const ctx = {
				hasActiveLlmProvider: () => false,
				session: {
					modelRegistry: { authStorage: { getApiKey: vi.fn(async () => undefined), login } },
					settings: { set: setSetting },
				},
				oauthManualInput: new OAuthManualInputManager(),
				chatContainer: { addChild: vi.fn() },
				ui: { requestRender: vi.fn() },
				showStatus: vi.fn(),
				showError,
				showHookCustom: confirmReviewedAction,
				openInBrowser: vi.fn(),
			} as unknown as InteractiveModeContext;

			await new SelectorController(ctx).showOAuthSelector("login", "google-vertex");

			expect(login).toHaveBeenCalledWith("google-vertex", expect.any(Object));
			expect(authStorage.list()).toEqual([]);
			expect(reachedAuthAction).not.toHaveBeenCalled();
			expect(showError).toHaveBeenCalledWith(
				expect.stringContaining("Corporate Vertex OAuth credentials are unavailable in this build"),
			);
			expect(showError).toHaveBeenCalledWith(expect.stringContaining("Install an official xcsh binary"));
			expect(setSetting).not.toHaveBeenCalled();
		} finally {
			authStorage.close();
			if (previousClientId === undefined) delete Bun.env.XCSH_VERTEX_OAUTH_CLIENT_ID;
			else Bun.env.XCSH_VERTEX_OAUTH_CLIENT_ID = previousClientId;
			if (previousClientSecret === undefined) delete Bun.env.XCSH_VERTEX_OAUTH_CLIENT_SECRET;
			else Bun.env.XCSH_VERTEX_OAUTH_CLIENT_SECRET = previousClientSecret;
		}
	});

	it("preserves existing Vertex settings when project confirmation is cancelled", async () => {
		const previousProject = Bun.env.GOOGLE_CLOUD_PROJECT;
		Bun.env.GOOGLE_CLOUD_PROJECT = "detected-project";
		try {
			const emit = vi.fn(async (_event: unknown) => undefined);
			const setSetting = vi.fn();
			const showStatus = vi.fn();
			const editorContainer = {
				children: [] as Array<{ handleInput?: (key: string) => void }>,
				clear() {
					this.children = [];
				},
				addChild(child: { handleInput?: (key: string) => void }) {
					this.children.push(child);
				},
			};
			const ctx = {
				hasActiveLlmProvider: () => false,
				editorContainer,
				editor: {},
				session: {
					extensionRunner: { emit },
					modelRegistry: {
						authStorage: {
							getApiKey: vi.fn(async () => "existing-vertex-token"),
							login: vi.fn(),
						},
					},
					settings: { set: setSetting },
				},
				oauthManualInput: new OAuthManualInputManager(),
				chatContainer: { addChild: vi.fn() },
				ui: { requestRender: vi.fn(), setFocus: vi.fn() },
				showStatus,
				showError: vi.fn(),
				openInBrowser: vi.fn(),
			} as unknown as InteractiveModeContext;

			const loginPromise = new SelectorController(ctx).showOAuthSelector("login", "google-vertex");
			await Bun.sleep(0);
			expect(emit).toHaveBeenLastCalledWith({ type: "user_prompt_start", kind: "input" });
			editorContainer.children[0]?.handleInput?.("\x1b");
			await loginPromise;

			expect(emit.mock.calls).toEqual([
				[{ type: "user_prompt_start", kind: "input" }],
				[{ type: "user_prompt_end", kind: "input" }],
			]);
			expect(setSetting).not.toHaveBeenCalled();
			expect(showStatus).toHaveBeenLastCalledWith("Vertex AI login cancelled. Existing configuration unchanged.");
		} finally {
			if (previousProject === undefined) delete Bun.env.GOOGLE_CLOUD_PROJECT;
			else Bun.env.GOOGLE_CLOUD_PROJECT = previousProject;
		}
	});

	it("emits input lifecycle events while OAuth authorization awaits a manual code", async () => {
		const previousHerdr = process.env.HERDR_ENV;
		process.env.HERDR_ENV = "1";
		try {
			const emit = vi.fn(async (_event: unknown) => undefined);
			const manualInput = new OAuthManualInputManager();
			const authorizationShown = Promise.withResolvers<void>();
			const login = vi.fn(async (_provider, callbacks) => {
				callbacks.onAuth({ url: LONG_AUTH_URL });
				const code = callbacks.onManualCodeInput();
				authorizationShown.resolve();
				await code;
				throw new Error("stop after authorization wait");
			});
			const ctx = {
				hasActiveLlmProvider: () => false,
				session: {
					extensionRunner: { emit },
					modelRegistry: { authStorage: { getApiKey: vi.fn(async () => undefined), login } },
				},
				oauthManualInput: manualInput,
				chatContainer: { addChild: vi.fn() },
				ui: { requestRender: vi.fn() },
				showStatus: vi.fn(),
				showError: vi.fn(),
				showHookCustom: confirmReviewedAction,
				openInBrowser: vi.fn(),
			} as unknown as InteractiveModeContext;

			const loginPromise = new SelectorController(ctx).showOAuthSelector("login", "google-vertex");
			await authorizationShown.promise;

			expect(emit.mock.calls).toEqual([[{ type: "user_prompt_start", kind: "input" }]]);
			expect(manualInput.authorizationUrl).toBe(LONG_AUTH_URL);
			expect(manualInput.submit("synthetic-code")).toBe(true);
			await loginPromise;
			expect(emit).toHaveBeenLastCalledWith({ type: "user_prompt_end", kind: "input" });
		} finally {
			if (previousHerdr === undefined) delete process.env.HERDR_ENV;
			else process.env.HERDR_ENV = previousHerdr;
		}
	});

	it("keeps SSH login manual with a usable recovery action", async () => {
		const environment = {
			SSH_CONNECTION: "synthetic-client synthetic-server",
			HERDR_ENV: "",
			DISPLAY: ":0",
			CLOUD_SHELL: "",
		};
		const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
		Object.assign(process.env, environment);
		try {
			const addedComponents: Array<{ render(width: number): string[] }> = [];
			const openInBrowser = vi.fn();
			let submitted = false;
			let receivedCode: string | undefined;
			const login = vi.fn(async (_provider, callbacks) => {
				callbacks.onAuth({ url: LONG_AUTH_URL });
				const pending = callbacks.onManualCodeInput();
				submitted = ctx.oauthManualInput.submit("synthetic-code");
				receivedCode = await pending;
				throw new Error("stop after presentation");
			});
			const ctx = {
				hasActiveLlmProvider: () => false,
				session: { modelRegistry: { authStorage: { getApiKey: vi.fn(async () => undefined), login } } },
				oauthManualInput: new OAuthManualInputManager(),
				chatContainer: {
					addChild: (component: { render(width: number): string[] }) => addedComponents.push(component),
				},
				ui: { requestRender: vi.fn() },
				showStatus: vi.fn(),
				showError: vi.fn(),
				showHookCustom: confirmReviewedAction,
				openInBrowser,
			} as unknown as InteractiveModeContext;

			await new SelectorController(ctx).showOAuthSelector("login", "google-vertex");

			const visible = renderVisible(addedComponents);
			expect(visible).toContain("Open sign-in page");
			expect(visible).toContain("Tip: After browser sign-in, complete pairing with /login <authorization code>.");
			expect(submitted).toBe(true);
			expect(receivedCode).toBe("synthetic-code");
			expect(visible).not.toContain("synthetic-code");
			expect(addedComponents.flatMap(component => component.render(500)).join("\n")).toContain(LONG_AUTH_URL);
			expect(visible).not.toContain(LONG_AUTH_URL);
			expect(openInBrowser).not.toHaveBeenCalled();
		} finally {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("launches Vertex sign-in for local macOS under Herdr and retains manual recovery", async () => {
		if (process.platform !== "darwin") return;
		const previous = { HERDR_ENV: process.env.HERDR_ENV, SSH_CONNECTION: process.env.SSH_CONNECTION };
		process.env.HERDR_ENV = "1";
		delete process.env.SSH_CONNECTION;
		try {
			const addedComponents: Array<{ render(width: number): string[] }> = [];
			const manualInput = new OAuthManualInputManager();
			const openHttpUrl = vi.fn(async () => ({ ok: true as const }));
			const login = vi.fn(async (_provider, callbacks) => {
				callbacks.onAuth({ url: LONG_AUTH_URL });
				const pending = callbacks.onManualCodeInput();
				manualInput.submit("synthetic-code");
				await pending;
				throw new Error("stop after presentation");
			});
			const ctx = {
				hasActiveLlmProvider: () => false,
				session: { modelRegistry: { authStorage: { getApiKey: vi.fn(async () => undefined), login } } },
				oauthManualInput: manualInput,
				chatContainer: {
					addChild: (component: { render(width: number): string[] }) => addedComponents.push(component),
				},
				ui: { requestRender: vi.fn() },
				showStatus: vi.fn(),
				showError: vi.fn(),
				showWarning: vi.fn(),
				showHookCustom: confirmReviewedAction,
				openHttpUrl,
			} as unknown as InteractiveModeContext;

			await new SelectorController(ctx).showOAuthSelector("login", "google-vertex");
			expect(openHttpUrl).toHaveBeenCalledWith(LONG_AUTH_URL);
			expect(renderVisible(addedComponents)).toContain("/login <authorization code>");
		} finally {
			if (previous.HERDR_ENV === undefined) delete process.env.HERDR_ENV;
			else process.env.HERDR_ENV = previous.HERDR_ENV;
			if (previous.SSH_CONNECTION === undefined) delete process.env.SSH_CONNECTION;
			else process.env.SSH_CONNECTION = previous.SSH_CONNECTION;
		}
	});
});

describe("SelectorController ChatGPT device login", () => {
	it("keeps the full browser authorization target clickable in a narrow remote frame", async () => {
		const previousSshConnection = process.env.SSH_CONNECTION;
		const previousHyperlinks = TERMINAL.hyperlinks;
		process.env.SSH_CONNECTION = "client server";
		setTerminalHyperlinks(false);
		try {
			const manualInput = new OAuthManualInputManager();
			const openInBrowser = vi.fn();
			const editorContainer = {
				children: [] as Array<{ render(width: number): string[]; handleInput?(key: string): void }>,
				clear() {
					this.children = [];
				},
				addChild(child: (typeof this.children)[number]) {
					this.children.push(child);
				},
			};
			const login = vi.fn(async (_provider, callbacks) => {
				expect(callbacks.method).toBe("browser");
				callbacks.onAuth({ url: LONG_AUTH_URL, kind: "browser" });
				const redirect = callbacks.onManualCodeInput();
				const frame = editorContainer.children[0];
				const rendered = frame?.render(44).join("\n") ?? "";
				const targets = [...rendered.matchAll(/\x1b\]8;;([^\x07]+)\x07/g)].map(match => match[1]);
				expect(targets.length).toBeGreaterThan(0);
				expect(targets.every(target => target === LONG_AUTH_URL)).toBe(true);
				expect(manualInput.authorizationUrl).toBe(LONG_AUTH_URL);
				manualInput.submit("http://localhost/callback?code=synthetic&state=valid");
				await redirect;
			});
			const settings = Settings.isolated();
			const model = {
				...getBundledModel("anthropic", "claude-sonnet-4-5")!,
				id: "gpt-6-sol",
				provider: "openai-codex",
				api: "openai-codex-responses",
			} satisfies Model;
			const applyModelFamily = vi.fn();
			const editor = { render: () => [] };
			const ctx = {
				hasActiveLlmProvider: () => false,
				editorContainer,
				editor,
				settings,
				session: {
					scopedModels: [],
					settings,
					getModelPickerStatus: () => ({ savedFamily: "none", launchModel: false }),
					initializeModelFamily: vi.fn(async () => undefined),
					applyModelFamily,
					modelRegistry: {
						vertexFamilyAccess: signedOutVertexFamilyAccess,
						authStorage: { login, hasOAuth: () => true },
						refreshProvider: vi.fn(async () => undefined),
						getAvailable: () => [model],
						getLiteLLMAnthropicMessagesRoute: () => undefined,
						getProviderDiscoveryState: () => ({ status: "ok", stale: false, models: [model.id] }),
						getProviderAccessState: (provider: string) => ({
							provider,
							configured: provider === "openai-codex",
							selectable: provider === "openai-codex",
							credentialSource: "stored-oauth",
							status: "connected",
							catalogFreshness: "fresh",
						}),
						getApiKey: vi.fn(async () => "synthetic-entitlement"),
					},
				},
				oauthManualInput: manualInput,
				statusLine: { invalidate: vi.fn() },
				updateEditorBorderColor: vi.fn(),
				chatContainer: { addChild: vi.fn() },
				ui: { requestRender: vi.fn(), setFocus: vi.fn(), terminal: { rows: 24 } },
				showStatus: vi.fn(),
				showError: vi.fn(),
				showHookCustom: confirmReviewedAction,
				openInBrowser,
			} as unknown as InteractiveModeContext;

			const loginPromise = new SelectorController(ctx).showOAuthSelector("login", "openai-codex");
			await Bun.sleep(0);
			editorContainer.children[0]?.handleInput?.("\x1b[B");
			editorContainer.children[0]?.handleInput?.("\n");
			await loginPromise;
			await Bun.sleep(0);
			const review = renderVisible(editorContainer.children, 96);
			expect(review).toContain("ChatGPT Plus/Pro");
			expect(review).toContain("Enter: apply and save");
			expect(review).toContain("openai-codex/gpt-6-sol");
			editorContainer.children[0]?.handleInput?.("\x1b");
			expect(editorContainer.children[0]).toBe(editor);
			expect(applyModelFamily).not.toHaveBeenCalled();
			expect(settings.get("routing.defaultModelFamily")).toBe("none");
			expect(login).toHaveBeenCalledTimes(1);
			expect(openInBrowser).not.toHaveBeenCalled();
		} finally {
			setTerminalHyperlinks(previousHyperlinks);
			if (previousSshConnection === undefined) delete process.env.SSH_CONNECTION;
			else process.env.SSH_CONNECTION = previousSshConnection;
		}
	});

	it("does not try to open a browser on the remote Ubuntu host", async () => {
		const previousSshConnection = process.env.SSH_CONNECTION;
		process.env.SSH_CONNECTION = "client server";
		try {
			const openInBrowser = vi.fn();
			const refresh = vi.fn(async () => undefined);
			const manualInput = new OAuthManualInputManager();
			const editorContainer = {
				children: [] as Array<{ handleInput?: (key: string) => void }>,
				clear() {
					this.children = [];
				},
				addChild(child: { handleInput?: (key: string) => void }) {
					this.children.push(child);
				},
			};
			const login = vi.fn(async (_provider, callbacks) => {
				expect(callbacks.onManualCodeInput).toBeDefined();
				callbacks.onAuth({
					url: "https://auth.openai.com/oauth/authorize?state=redacted",
					instructions: "Complete browser login and paste the redirect URL",
				});
				const redirect = callbacks.onManualCodeInput();
				expect(manualInput.submit("http://localhost:1455/auth/callback?code=manual&state=valid")).toBe(true);
				await expect(redirect).resolves.toContain("code=manual");
			});
			const ctx = {
				hasActiveLlmProvider: () => false,
				editorContainer,
				editor: {},
				session: {
					modelRegistry: { authStorage: { login }, refreshProvider: refresh, getAll: () => [] },
				},
				oauthManualInput: manualInput,
				statusLine: { invalidate: vi.fn() },
				updateEditorBorderColor: vi.fn(),
				chatContainer: { addChild: vi.fn() },
				ui: { requestRender: vi.fn(), setFocus: vi.fn() },
				showStatus: vi.fn(),
				showError: vi.fn(),
				showHookCustom: confirmReviewedAction,
				openInBrowser,
			} as unknown as InteractiveModeContext;

			const loginPromise = new SelectorController(ctx).showOAuthSelector("login", "openai-codex");
			await Bun.sleep(0);
			editorContainer.children[0]?.handleInput?.("\n");
			await loginPromise;

			expect(login).toHaveBeenCalledTimes(1);
			expect(login.mock.calls[0]?.[1]?.method).toBe("device");
			expect(refresh).toHaveBeenCalledWith("openai-codex", "online");
			expect(openInBrowser).not.toHaveBeenCalled();
		} finally {
			if (previousSshConnection === undefined) delete process.env.SSH_CONNECTION;
			else process.env.SSH_CONNECTION = previousSshConnection;
		}
	});
});

describe("SelectorController provider logout", () => {
	function harness() {
		const stored = new Set(["anthropic", "openai"]);
		const logout = vi.fn(async (provider: string) => {
			stored.delete(provider);
		});
		const refresh = vi.fn(async () => {});
		const editorContainer = {
			children: [] as Array<{ handleInput?: (key: string) => void }>,
			clear() {
				this.children = [];
			},
			addChild(child: { handleInput?: (key: string) => void }) {
				this.children.push(child);
			},
		};
		const ctx = {
			hasActiveLlmProvider: () => false,
			editorContainer,
			editor: {},
			session: {
				initializeModelFamily: vi.fn(async () => {}),
				modelRegistry: {
					authStorage: {
						has: (provider: string) => stored.has(provider),
						hasAuth: (provider: string) => stored.has(provider),
						logout,
					},
					refresh,
					getApiKeyForProvider: vi.fn(async () => undefined),
					getProviderInventory: () => [],
					getConfiguredProviderIds: () => new Set(stored),
					getProviderAccessState: () => undefined,
					getProviderPickerMetadata: () => undefined,
				},
			},
			ui: { terminal: { rows: 24 }, requestRender: vi.fn(), setFocus: vi.fn() },
			chatContainer: { addChild: vi.fn() },
			statusLine: { invalidate: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError: vi.fn(),
			showHookCustom: vi.fn(),
		} as unknown as InteractiveModeContext;
		return { controller: new SelectorController(ctx), ctx, editorContainer, logout, refresh, stored };
	}

	it("Escape before provider selection leaves stored credentials intact", async () => {
		const h = harness();
		await h.controller.showOAuthSelector("logout");
		h.editorContainer.children[0]?.handleInput?.("\x1b");
		expect(h.logout).not.toHaveBeenCalled();
		expect(h.stored).toEqual(new Set(["anthropic", "openai"]));
	});

	it("one Enter removes only the selected provider and refreshes afterwards", async () => {
		const h = harness();
		h.refresh.mockImplementationOnce(async () => {
			expect(h.stored).toEqual(new Set(["openai"]));
		});
		await h.controller.showOAuthSelector("logout");
		const selector = h.editorContainer.children[0];
		for (const char of "anthropic") selector?.handleInput?.(char);
		selector?.handleInput?.("\r");
		await Bun.sleep(0);
		expect(h.logout).toHaveBeenCalledTimes(1);
		expect(h.logout).toHaveBeenCalledWith("anthropic");
		expect(h.refresh).toHaveBeenCalledTimes(1);
		expect(h.ctx.showHookCustom).not.toHaveBeenCalled();
		expect(h.ctx.showWarning).not.toHaveBeenCalled();
	});

	it("reports a removal failure and leaves catalog refresh unstarted", async () => {
		const h = harness();
		h.logout.mockRejectedValueOnce(new Error("synthetic write failure"));
		await h.controller.showOAuthSelector("logout", "anthropic");
		expect(h.refresh).not.toHaveBeenCalled();
		expect(h.ctx.showError).toHaveBeenCalledWith(
			"Could not remove credentials for anthropic: synthetic write failure",
		);
		expect(h.stored).toEqual(new Set(["anthropic", "openai"]));
	});

	it("reports a completed removal separately from a failed catalog refresh", async () => {
		const h = harness();
		h.refresh.mockRejectedValueOnce(new Error("synthetic offline catalog"));
		await h.controller.showOAuthSelector("logout", "anthropic");
		expect(h.logout).toHaveBeenCalledTimes(1);
		expect(h.logout).toHaveBeenCalledWith("anthropic");
		expect(h.stored).toEqual(new Set(["openai"]));
		expect(h.ctx.showWarning).toHaveBeenCalledWith(
			"Credentials were removed, but provider refresh failed: synthetic offline catalog",
		);
	});
});

it("cancels an in-flight browser wait through the provider abort signal", async () => {
	let active: { handleInput?(data: string): void } | undefined;
	const showStatus = vi.fn();
	const setModel = vi.fn();
	const login = vi.fn(async (_provider, callbacks) => {
		callbacks.onAuth({ url: LONG_AUTH_URL });
		await new Promise((_, reject) =>
			callbacks.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }),
		);
	});
	const ctx = {
		hasActiveLlmProvider: () => false,
		editor: {},
		editorContainer: {
			clear: () => {
				active = undefined;
			},
			addChild: (component: typeof active) => {
				active = component;
			},
		},
		ui: { requestRender: vi.fn(), setFocus: vi.fn() },
		session: { modelRegistry: { authStorage: { login } }, setModel },
		oauthManualInput: new OAuthManualInputManager(),
		showStatus,
		showError: vi.fn(),
		showHookCustom: confirmReviewedAction,
		openInBrowser: vi.fn(),
	} as unknown as InteractiveModeContext;
	const promise = new SelectorController(ctx).showOAuthSelector("login", "google-antigravity");
	await Bun.sleep(0);
	active?.handleInput?.("\x1b");
	await promise;
	expect(login.mock.calls[0][1].signal.aborted).toBe(true);
	expect(showStatus).toHaveBeenCalledWith("Login cancelled.");
	expect(setModel).not.toHaveBeenCalled();
});

describe("/model provider recovery", () => {
	for (const outcome of ["cancelled", "failed", "connected", "conversation changed"] as const) {
		it(`preserves picker state and the conversation when ChatGPT sign-in is ${outcome}`, async () => {
			const model = {
				...getBundledModel("anthropic", "claude-sonnet-4-5")!,
				id: "gpt-6-sol",
				provider: "openai-codex",
				api: "openai-codex-responses",
			} satisfies Model;
			const settings = Settings.isolated({ modelProviderAllowlist: ["openai-codex"] });
			let authenticated = false;
			const login = vi.fn(async (_provider: string) => {
				if (outcome === "failed") throw new Error("Synthetic sign-in failure");
				authenticated = true;
			});
			const catalog = Promise.withResolvers<void>();
			const refreshProvider = vi.fn(async (_provider: string) => {
				if (outcome === "conversation changed") await catalog.promise;
			});
			const initializeModelFamily = vi.fn();
			const applyModelFamily = vi.fn(async () => {});
			const scheduleModelSelection = vi.fn(async (apply: () => Promise<void>) => apply());
			const onFinish = vi.fn();
			const editor = { render: () => ["replacement editor"] };
			const editorContainer = {
				children: [] as Array<{ handleInput?(key: string): void; render(width: number): string[] }>,
				clear() {
					this.children = [];
				},
				addChild(child: (typeof this.children)[number]) {
					this.children.push(child);
				},
			};
			const session = {
				sessionId: "original",
				scopedModels: [],
				initializeModelFamily,
				applyModelFamily,
				scheduleModelSelection,
				getModelPickerStatus: () => ({
					savedFamily: "abliteration/abliteration",
					family: "abliteration/abliteration",
				}),
				modelRegistry: {
					authStorage: { login, hasOAuth: () => authenticated },
					getProviderAccessState: (provider: string) => ({
						provider,
						configured: authenticated,
						selectable: authenticated,
						credentialSource: authenticated ? "stored-oauth" : undefined,
						status: authenticated ? "connected" : "unconfigured",
						catalogFreshness: authenticated ? "fresh" : "none",
					}),
					getProviderDiscoveryState: () => ({ status: "ok", stale: false, models: [model.id] }),
					getLiteLLMAnthropicMessagesRoute: () => undefined,
					getAvailable: () => [model],
					getApiKey: vi.fn(async () => "synthetic"),
					refreshProvider,
				},
			};
			const ctx = {
				settings,
				session,
				editor,
				editorContainer,
				oauthManualInput: new OAuthManualInputManager(),
				ui: { requestRender: vi.fn(), setFocus: vi.fn(), terminal: { rows: 24, columns: 80 } },
				statusLine: { invalidate: vi.fn() },
				updateEditorBorderColor: vi.fn(),
				setHookStatus: vi.fn(),
				showStatus: vi.fn(),
				showError: vi.fn(),
				showHookCustom: confirmReviewedAction,
			};
			const controller = new SelectorController(ctx as unknown as InteractiveModeContext);
			const screen = () => renderVisible(editorContainer.children, 80);
			const key = (data: string) => editorContainer.children[0]?.handleInput?.(data);
			await controller.showModelSetup("/model", onFinish);
			key("chatgpt");
			expect(screen()).toContain("ChatGPT Plus/Pro · Login Required");
			expect(refreshProvider).not.toHaveBeenCalled();
			key("\r");
			expect(screen()).toContain("Sign in to ChatGPT");
			key(outcome === "cancelled" ? "\x1b" : "\r");
			await Bun.sleep(0);
			if (outcome === "conversation changed") {
				expect(refreshProvider).toHaveBeenCalledWith("openai-codex", "online");
				session.sessionId = "replacement";
				editorContainer.clear();
				editorContainer.addChild(editor);
				catalog.resolve();
				await Bun.sleep(0);
				expect(screen()).toBe("replacement editor");
			} else {
				expect(screen()).toContain("Search families: chatgpt");
				expect(screen()).toContain("Current and default · Abliteration");
				expect(screen()).toContain(outcome === "connected" ? "Enter: apply and save" : "Login Required");
			}
			if (outcome === "cancelled") expect(login).not.toHaveBeenCalled();
			else expect(login).toHaveBeenCalledTimes(1);
			expect(onFinish).not.toHaveBeenCalled();
			expect(initializeModelFamily).not.toHaveBeenCalled();
			expect(scheduleModelSelection).not.toHaveBeenCalled();
			expect(applyModelFamily).not.toHaveBeenCalled();
			if (outcome === "connected") {
				key("\r");
				await Bun.sleep(0);
				expect(applyModelFamily).toHaveBeenCalledTimes(1);
				expect(onFinish).toHaveBeenCalledTimes(1);
			}
		});
	}
});
