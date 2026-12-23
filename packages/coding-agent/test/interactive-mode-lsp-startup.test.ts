import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import type { Model } from "@f5-sales-demo/pi-ai";
import { Text } from "@f5-sales-demo/pi-tui";
import { registerLocales, TempDir } from "@f5-sales-demo/pi-utils";
import { locales } from "../src/locales/index";
import { fixtureContextId, saveContextFixture } from "./context-fixture";

registerLocales(locales);

import { ModelRegistry } from "../src/config/model-registry";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { StartupContextGuidance } from "../src/modes/components/startup-context";
import { WelcomeComponent } from "../src/modes/components/welcome";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { initTheme, theme } from "../src/modes/theme/theme";
import type { ModelFamilyId } from "../src/routing/model-families";
import { validateInteractiveStartupContext } from "../src/services/directory-context";
import { ContextService } from "../src/services/xcsh-context";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";
import { EventBus } from "../src/utils/event-bus";

describe("InteractiveMode welcome banner status checks", () => {
	let authStorage: AuthStorage;
	let eventBus: EventBus;
	let registry: ModelRegistry;
	let scopedModels: Array<{ model: Model }>;
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
		if (typeof process.stdin.setRawMode === "function") {
			vi.spyOn(process.stdin, "setRawMode").mockReturnValue(process.stdin);
		}

		_resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-interactive-mode-welcome-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		// Register an in-memory provider credential so hasActiveLlmProvider() is true
		// regardless of ambient env. Otherwise the banner renders the "no LLM provider
		// — run /login" gate (which contains "Model Provider"), failing this test on any
		// runner without an ANTHROPIC_API_KEY (e.g. CI). No network — init only does the
		// instant local credential check. (#1903)
		authStorage.setRuntimeApiKey("anthropic", "sk-ant-test-key");
		registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const model = registry.find("anthropic", "claude-sonnet-5-5");
		if (!model) throw new Error("Expected claude-sonnet-5-5 to exist in registry");

		scopedModels = [];
		session = new AgentSession({
			scopedModels,
			agent: new Agent({
				initialState: { model, systemPrompt: "Test", tools: [], messages: [] },
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry: registry,
		});
		eventBus = new EventBus();
		mode = new InteractiveMode(session, "test", () => {}, undefined, eventBus);
	});

	afterEach(async () => {
		mode?.stop();
		vi.restoreAllMocks();
		await session?.dispose();
		authStorage?.close();
		ContextService._resetForTest();
		tempDir?.removeSync();
		_resetSettingsForTest();
	});

	it("renders the logo + version banner with no status panel after init", async () => {
		await mode.init();
		const output = Bun.stripANSI(mode.ui.render(120).join("\n"));
		expect(output).toContain("xcsh vtest");
		expect(startupBanner()[0]).toMatch(new RegExp(`^${RegExp.escape(session.model!.name)}(?: \\w+)?$`));
		expect(startupBanner()).toHaveLength(1);
		// The status panel is gone — provider/context status live in on-demand commands.
		expect(output).not.toContain("Model Provider");
		expect(output).not.toContain("F5 XC Context");
	}, 30_000);

	it("does not render old Tips/LSP/Sessions sections", async () => {
		await mode.init();
		const output = Bun.stripANSI(mode.ui.render(120).join("\n"));
		expect(output).not.toContain("Tips");
		expect(output).not.toContain("LSP Servers");
		expect(output).not.toContain("Recent sessions");
	}, 30_000);

	function render(width = 120): string {
		return Bun.stripANSI(mode.ui.render(width).join("\n"));
	}

	function startupBanner(width = 120): string[] {
		const { children } = mode.chatContainer.startup;
		const index = children.findIndex(child => child instanceof WelcomeComponent);
		expect(index).toBeGreaterThanOrEqual(0);
		return children[index + 1]!.render(width).map(line => Bun.stripANSI(line).trim());
	}

	function restoreFamily(id: ModelFamilyId, selector: string) {
		session.restoreRoutingState({
			modelFamily: { id, tiers: { utility: selector, balanced: selector, frontier: selector } },
			downshiftStreak: 0,
		});
	}

	it.each([
		["litellm/openai", "auto", "OpenAI · LiteLLM · Auto"],
		["litellm/anthropic", "shadow", "Anthropic · LiteLLM · Shadow"],
		["openai-codex/openai", "off", "OpenAI · ChatGPT Plus/Pro · Off"],
	] as const)("renders the active %s family in %s mode beside the transcript", async (id, routingMode, label) => {
		const original = session.model!;
		const selector = `${original.provider}/${original.id}`;
		restoreFamily(id, selector);
		session.setRoutingMode(routingMode);
		await mode.init();
		expect(startupBanner()).toEqual([label]);

		expect(mode.editor.focused).toBe(true);
		mode.showModelSelector();
		expect(mode.editor.focused).toBe(false);
		expect(startupBanner()).toEqual([label]);
		mode.editorContainer.children[0].handleInput?.("\x1b");

		await session.setModelTemporary({ ...original, name: "Routed tier" }, ThinkingLevel.High);
		expect(startupBanner()).toEqual([label]);
		expect(startupBanner(12).join("").replace(/ /g, "")).toBe(label.replace(/ /g, ""));
	});

	it("keeps the committed exact model during a provider change and displays the family after Apply", async () => {
		const original = session.model!;
		const target = { ...original, id: "gpt-6.2-sol", name: "GPT-6.2 Sol", provider: "litellm" };
		let connected = false;
		const hasAuth = authStorage.hasAuth.bind(authStorage);
		vi.spyOn(authStorage, "hasAuth").mockImplementation(provider =>
			provider === target.provider ? connected : hasAuth(provider),
		);
		await mode.init();
		const exact = startupBanner();
		const started = Promise.withResolvers<void>();
		const commit = Promise.withResolvers<void>();
		const applied = vi.fn(() => {
			expect(startupBanner()).toEqual(["OpenAI · LiteLLM · Auto"]);
		});
		const apply = session.scheduleModelSelection(
			async () => {
				session.agent.setModel(target);
				started.resolve();
				await commit.promise;
				connected = true;
				restoreFamily("litellm/openai", `${target.provider}/${target.id}`);
			},
			undefined,
			applied,
		);
		try {
			await started.promise;
			expect(mode.hasActiveLlmProvider()).toBe(false);
			expect(startupBanner()).toEqual(exact);
			expect(applied).not.toHaveBeenCalled();
		} finally {
			commit.resolve();
			await apply;
		}
		expect(applied).toHaveBeenCalledTimes(1);
	});

	it("updates the family mode after /route is confirmed", async () => {
		const model = session.model!;
		restoreFamily("litellm/anthropic", `${model.provider}/${model.id}`);
		await mode.init();
		expect(startupBanner()).toEqual(["Anthropic · LiteLLM · Auto"]);
		vi.spyOn(mode, "showHookCustom").mockImplementation(
			factory =>
				new Promise((resolve, reject) => {
					void Promise.resolve(factory(mode.ui, theme, mode.keybindings, resolve))
						.then(component => {
							expect(startupBanner()).toEqual(["Anthropic · LiteLLM · Auto"]);
							component.handleInput?.("\x1b[B");
							component.handleInput?.("\r");
						})
						.catch(reject);
				}),
		);
		await executeBuiltinSlashCommand("/route shadow", {
			ctx: mode,
			historyCwd: tempDir.path(),
			handleBackgroundCommand: () => {},
		});
		expect(render()).toContain("Effective mode: shadow");
		expect(startupBanner()).toEqual(["Anthropic · LiteLLM · Shadow"]);
	});

	it("uses the exact model name with a scoped model or a manual pin", async () => {
		const model = session.model!;
		const selector = `${model.provider}/${model.id}`;
		restoreFamily("litellm/anthropic", selector);
		await mode.init();
		expect(startupBanner()).toEqual(["Anthropic · LiteLLM · Auto"]);
		scopedModels.push({ model });
		expect(startupBanner()[0]).toStartWith(model.name);
		scopedModels.pop();
		session.routingCoordinator.getStateMachine().setManualPin(selector);
		expect(startupBanner()[0]).toStartWith(model.name);
	});

	it("uses an available exact fallback after family restoration fails", async () => {
		const model = session.model!;
		restoreFamily("litellm/openai", "litellm/unavailable");
		vi.spyOn(registry, "refreshProvider").mockResolvedValue(undefined);
		await session.initializeModelFamily();
		expect(session.getModelPickerStatus().familyProblem).toContain("A committed route is unavailable.");
		await mode.init();
		expect(startupBanner()[0]).toStartWith(model.name);
		vi.spyOn(registry, "isModelAvailable").mockReturnValue(false);
		expect(startupBanner()).toEqual([]);
	});

	it("keeps the active model below the splash and lets both scroll out of the viewport", async () => {
		const original = session.model!;
		const model = { ...original, id: "gpt-6.2-sol", name: "GPT-6.2 Sol" };
		await session.setModelTemporary(model, ThinkingLevel.High);
		session.setFastMode(true);
		await mode.init(contextGuidance());
		expect(startupBanner(76)).toEqual(["GPT-6.2-Sol high fast"]);
		expect(render(76)).toContain("Optional F5 XC setup · /context");

		session.setFastMode(false);
		await session.setModelTemporary(original, ThinkingLevel.Low);
		mode.chatContainer.addChild(new Text("Fixture transcript\n".repeat(60), 0, 0));
		const lines = render(76).split("\n");
		expect(startupBanner(76)[0]).toStartWith(original.name);
		const modelLine = lines.findIndex(line => line.trim().startsWith(original.name));
		expect(modelLine).toBeGreaterThanOrEqual(0);
		expect(modelLine).toBeLessThan(lines.findIndex(line => line.trim() === "Fixture transcript"));
		const viewport = lines.slice(-24).join("\n");
		expect(viewport).toContain("Fixture transcript");
		expect(viewport).not.toContain("xcsh vtest");
		expect(viewport).not.toContain("GPT-6.2-Sol");
		expect(viewport).not.toContain(original.name);
		mode.rebuildChatFromMessages();
		expect(render(76)).toContain("xcsh vtest");
		expect(startupBanner(76)[0]).toStartWith(original.name);
	});

	function delayDiscovery() {
		const discovery = Promise.withResolvers<void>();
		vi.spyOn(registry, "refresh").mockReturnValue(discovery.promise);
		registry.refreshInBackground();
		return async () => {
			discovery.resolve();
			await registry.awaitBackgroundRefresh();
			await Bun.sleep(0);
		};
	}

	function contextGuidance() {
		const service = ContextService.init(path.join(tempDir.path(), "config"));
		return StartupContextGuidance.create(service, {});
	}

	it("lists profiles on request without interrupting input", async () => {
		const cwd = tempDir.path();
		const service = ContextService.init(path.join(cwd, "config"));
		await saveContextFixture(service, {
			name: "demo",
			apiUrl: "https://demo.example.test",
			apiToken: "fixture",
			defaultNamespace: "team",
		});
		const inspect = vi.spyOn(service, "inspectChoices");
		await mode.init(StartupContextGuidance.create(service, {}));
		const start = render();
		expect(start).toContain("Optional F5 XC setup · /context");
		expect(start).not.toContain("demo.example.test");
		render(90);
		expect(inspect).not.toHaveBeenCalled();

		const listing = executeBuiltinSlashCommand("/context list", {
			ctx: mode,
			historyCwd: cwd,
			handleBackgroundCommand: () => {},
		});
		mode.editor.handleInput("/");
		await listing;
		const after = render();
		expect(after).toContain("Optional F5 XC setup · /context");
		expect(after.match(/demo · demo\.example\.test/g)).toHaveLength(1);
		expect(after).not.toContain("https://demo.example.test");
		expect(mode.editor.focused).toBe(true);
		for (const key of "help") mode.editor.handleInput(key);
		expect(mode.editor.getText()).toBe("/help");
		expect(render()).toContain("demo · demo.example.test");
		expect(inspect).toHaveBeenCalledTimes(1);
	});

	it("keeps the editor active while startup discovery is running", async () => {
		Reflect.set(session.state, "model", undefined);
		vi.spyOn(registry, "getAvailable").mockReturnValue([]);
		const settle = delayDiscovery();
		try {
			await mode.init();
			expect(mode.editor.focused).toBe(true);
			expect(render()).toContain("Checking for available models…");
			mode.editor.handleInput("draft");
			expect(mode.editor.getText()).toBe("draft");
		} finally {
			await settle();
		}
	});

	it("waits for discovery, offers /model, then shows optional F5 XC guidance after selection", async () => {
		const model = session.model!;
		Reflect.set(session.state, "model", undefined);
		const available = vi.spyOn(registry, "getAvailable").mockReturnValue([]);
		const settle = delayDiscovery();
		await mode.init(contextGuidance());
		expect(mode.editor.focused).toBe(true);
		expect(render()).toContain("Checking for available models…");
		expect(render()).not.toContain("/context");

		available.mockReturnValue([model]);
		await settle();
		expect(mode.editor.focused).toBe(true);
		expect(
			render()
				.split("\n")
				.map(line => line.trim()),
		).toContain("Choose a model");
		expect(render()).not.toContain("/context");
		expect(render(5)).not.toContain("/mode");
		expect(render(6).split("\n")).toContain("/model");

		await session.setModelTemporary(model);
		expect(render()).toMatch(/Optional F5 XC setup · \/context *(?:\n|$)/);
		expect(render()).not.toContain("Choose a model");
		expect(startupBanner()[0]).toStartWith(model.name);
	});

	it.each([false, true])(
		"returns to current guidance near the editor after provider picker exit (setup=%s)",
		async setup => {
			const model = session.model!;
			Reflect.set(session.state, "model", undefined);
			const available = vi.spyOn(registry, "getAvailable").mockReturnValue([]);
			vi.spyOn(registry, "getProviderInventory").mockReturnValue([]);
			vi.spyOn(registry, "getConfiguredProviderIds").mockReturnValue(new Set());
			vi.spyOn(registry, "refreshProvider").mockResolvedValue(undefined);
			const access = registry.getProviderAccessState(model.provider);
			const providerState = vi.spyOn(registry, "getProviderAccessState").mockImplementation(provider => ({
				provider,
				configured: false,
				status: "unconfigured",
				catalogFreshness: "none",
				selectable: false,
			}));
			const settle = delayDiscovery();
			await mode.init(contextGuidance());
			expect(mode.editor.focused).toBe(true);
			await settle();
			expect(mode.editor.focused).toBe(true);
			expect(render()).toContain("Connect a model provider");
			await mode.showOAuthSelector("login");
			expect(mode.editor.focused).toBe(false);
			expect(render()).toContain("Connect a provider");
			expect(render()).not.toContain("/context");

			if (setup) {
				available.mockReturnValue([model]);
				providerState.mockReturnValue(access);
			}
			mode.editorContainer.children[0].handleInput?.("\x1b");
			expect(mode.editor.focused).toBe(true);
			const command = setup ? "/model" : "/login";
			expect(
				render()
					.split("\n")
					.map(line => line.trim()),
			).toContain(command);
			expect(render(6).split("\n")).toContain(command);
			expect(render()).not.toContain("/context");
			expect(render()).not.toContain("Search providers");
			await Bun.sleep(0);
			expect(mode.editor.focused).toBe(true);
		},
	);

	it.each(["explicit model", "editor interaction"] as const)(
		"does not replace the editor after empty discovery with %s",
		async reason => {
			Reflect.set(session.state, "model", undefined);
			vi.spyOn(registry, "getAvailable").mockReturnValue([]);
			if (reason === "explicit model")
				Object.defineProperty(session, "modelResolutionSource", { value: "launch-flag" });
			const settle = delayDiscovery();
			await mode.init(contextGuidance());
			if (reason === "editor interaction") mode.editor.handleInput("\x1b[D");
			await settle();
			expect(mode.editor.focused).toBe(true);
			expect(
				render()
					.split("\n")
					.map(line => line.trim()),
			).toContain("Choose a model");
			expect(render()).not.toContain("/context");
		},
	);

	it("shows the same reauthentication requirement in guidance and prompt admission", async () => {
		const access = registry.getProviderAccessState(session.model!.provider);
		vi.spyOn(registry, "getProviderAccessState").mockReturnValue({
			...access,
			status: "reauth-required",
			selectable: false,
		});
		await mode.init(contextGuidance());
		const draft = "keep this draft";
		mode.getUserInput();
		mode.editor.setText(draft);
		mode.editor.handleInput("\r");
		await Bun.sleep(0);
		expect(mode.editor.getText()).toBe(draft);
		expect(render()).toContain("Connect a model provider with /login, then submit again.");
		expect(render()).not.toContain("/context wizard");
	});

	it("lets a keyless model accept input in a session without an XC context", async () => {
		const model = { ...session.model!, provider: "vllm" as const };
		session.agent.setModel(model);
		vi.spyOn(registry, "isProviderKeyless").mockImplementation(provider => provider === model.provider);
		await mode.init(contextGuidance());
		expect(render()).toMatch(/Optional F5 XC setup · \/context *(?:\n|$)/);
		const input = mode.getUserInput();
		mode.editor.setText("hello");
		mode.editor.handleInput("\r");
		expect((await input).text).toBe("hello");
	});

	it("uses the model picker's provider allowlist and explicit session scope", async () => {
		const model = session.model!;
		Reflect.set(session.state, "model", undefined);
		Object.defineProperty(session, "modelResolutionSource", { value: "launch-flag" });
		vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
		session.settings.set("modelProviderAllowlist", ["openai"]);
		await mode.init(contextGuidance());
		expect(
			render()
				.split("\n")
				.map(line => line.trim()),
		).toContain("Connect a model provider");
		scopedModels.push({ model });
		expect(
			render()
				.split("\n")
				.map(line => line.trim()),
		).toContain("Choose a model");
		scopedModels[0] = { model: { ...model, visibility: "hide" } };
		expect(
			render()
				.split("\n")
				.map(line => line.trim()),
		).toContain("Connect a model provider");
	});

	it.each([false, true])(
		"updates the editor after logging out of the active provider (alternative=%s)",
		async alternate => {
			const current = session.model!;
			const other = { ...current, provider: "openai" };
			let loggedOut = false;
			vi.spyOn(authStorage, "hasAuth").mockImplementation(provider =>
				provider === current.provider ? !loggedOut : alternate && provider === other.provider,
			);
			vi.spyOn(authStorage, "logout").mockImplementation(async () => {
				loggedOut = true;
			});
			vi.spyOn(registry, "refresh").mockResolvedValue(undefined);
			vi.spyOn(registry, "getProviderAccessState").mockImplementation(provider => ({
				provider,
				configured: true,
				status: "connected",
				catalogFreshness: "fresh",
				selectable: true,
			}));
			vi.spyOn(registry, "getAvailable").mockReturnValue([current, other]);
			await mode.init(contextGuidance());
			expect(startupBanner()[0]).toStartWith(current.name);
			vi.spyOn(mode, "showHookCustom").mockImplementation(
				factory =>
					new Promise(resolve => {
						void Promise.resolve(factory(mode.ui, theme, mode.keybindings, resolve)).then(component => {
							component.handleInput?.("\x1b[B");
							component.handleInput?.("\r");
						});
					}),
			);
			await mode.showOAuthSelector("logout", current.provider);
			expect(loggedOut).toBe(true);
			expect(startupBanner()).toEqual([]);
			expect(render()).toContain(alternate ? "Choose a model" : "Connect a model provider");
			expect(mode.editor.focused).toBe(true);
		},
	);

	it("suppresses startup hints in quiet mode", async () => {
		Settings.instance.override("startup.quiet", true);
		Reflect.set(session.state, "model", undefined);
		vi.spyOn(registry, "getAvailable").mockReturnValue([]);
		const settle = delayDiscovery();
		await mode.init(contextGuidance());
		await settle();
		expect(mode.editor.focused).toBe(true);
		expect(render()).not.toContain("Search providers");
		expect(render()).not.toContain("xcsh vtest");
		expect(render()).not.toContain("/context");
		Reflect.set(session.state, "model", undefined);
		expect(render()).not.toMatch(/Choose a model|Connect a model provider/);
	});

	it.each(["local", "global"] as const)("skips the saved-choice lookup with an applied %s context", async _source => {
		const service = ContextService.init(path.join(tempDir.path(), "config"));
		vi.spyOn(service, "getStatus").mockReturnValue({
			...service.getStatus(),
			activeContextName: "demo",
			activeContextTenant: "fixture",
			activeContextNamespace: "system",
			credentialSource: "context",
			isConfigured: true,
		});
		const inspect = vi.spyOn(service, "inspectChoices");
		const guidance = StartupContextGuidance.create(service, {});
		expect(inspect).not.toHaveBeenCalled();
		expect(guidance).toBeUndefined();
		await mode.init(guidance);
		expect(render()).toContain("xcsh vtest");
	});

	it("keeps setup optional when environment credentials are usable", async () => {
		const service = ContextService.init(path.join(tempDir.path(), "config"));
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://fixture.example.test";
		process.env.XCSH_API_TOKEN = "fixture";
		try {
			await saveContextFixture(service, {
				name: "demo",
				apiUrl: "https://demo.example.test",
				apiToken: "fixture",
				defaultNamespace: "system",
			});
			const inspect = vi.spyOn(service, "inspectChoices");
			await mode.init(StartupContextGuidance.create(service, {}));
			expect(startupBanner()[0]).toStartWith(session.model!.name);
			expect(inspect).not.toHaveBeenCalled();
			expect(render()).toContain("Optional F5 XC setup · /context");
			expect(render()).not.toContain("https://demo.example.test");
		} finally {
			if (originalUrl === undefined) delete process.env.XCSH_API_URL;
			else process.env.XCSH_API_URL = originalUrl;
			if (originalToken === undefined) delete process.env.XCSH_API_TOKEN;
			else process.env.XCSH_API_TOKEN = originalToken;
		}
	});

	it("defers a profile directory read error until an explicit list", async () => {
		const service = ContextService.init(path.join(tempDir.path(), "config"));
		fs.mkdirSync(path.dirname(service.contextsDir), { recursive: true });
		fs.writeFileSync(service.contextsDir, "fixture");
		await mode.init(StartupContextGuidance.create(service, {}));
		expect(render()).not.toContain("profile directory");
		expect(render()).toContain("Optional F5 XC setup · /context");
		await executeBuiltinSlashCommand("/context list", {
			ctx: mode,
			historyCwd: tempDir.path(),
			handleBackgroundCommand: () => {},
		});
		expect(render(240)).toContain(service.contextsDir);
	});

	it.each([401, 503, 200])("repaints the current environment credential state after HTTP %s", async httpStatus => {
		const service = ContextService.init(path.join(tempDir.path(), "config"));
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://fixture.example.test";
		process.env.XCSH_API_TOKEN = "synthetic-credential";
		const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json([], { status: httpStatus }));
		const inputReady = Promise.withResolvers<void>();
		try {
			const validation = validateInteractiveStartupContext(service, inputReady.promise, () => false);
			await mode.init(StartupContextGuidance.create(service, {}));
			mode.watchStartupContextValidation(validation);
			expect(request).not.toHaveBeenCalled();
			expect(mode.editor.focused).toBe(true);
			expect(render()).toContain("Optional F5 XC setup · /context");
			expect(render()).not.toContain("/context wizard");
			inputReady.resolve();
			await validation;
			const view = render();
			expect(view.includes("The tenant rejected XCSH_API_TOKEN")).toBe(httpStatus === 401);
			expect(view).toContain("Optional F5 XC setup · /context");
			expect(view.includes("XC offline")).toBe(httpStatus === 503);
			expect(view).not.toContain("synthetic-credential");
			expect(mode.editor.focused).toBe(true);
		} finally {
			if (originalUrl === undefined) delete process.env.XCSH_API_URL;
			else process.env.XCSH_API_URL = originalUrl;
			if (originalToken === undefined) delete process.env.XCSH_API_TOKEN;
			else process.env.XCSH_API_TOKEN = originalToken;
		}
	});

	it.each([false, true])(
		"rebuilds XC guidance when in-app resume cannot bind a context (missing=%s)",
		async missing => {
			const cwd = tempDir.path();
			const service = ContextService.init(path.join(cwd, "config"));
			vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json([]));
			await saveContextFixture(service, {
				name: "demo",
				apiUrl: "https://demo.example.test",
				apiToken: "fixture",
				defaultNamespace: "default",
			});
			await service.activate({ name: fixtureContextId("demo") }, undefined, cwd);
			await mode.init(StartupContextGuidance.create(service, {}));
			expect(render()).not.toContain("/context");
			if (missing) session.sessionManager.appendContextChange("gone", "gone", "historical");
			await mode.restoreStartupContext();
			expect(service.activeTarget).toBeNull();
			const view = render(240);
			if (missing) {
				expect(view).toContain("Saved profile “gone” is unavailable. Choose another profile.");
				expect(view).toContain("/context");
				expect(mode.editor.focused).toBe(true);
			} else {
				expect(view).toContain("Optional F5 XC setup · /context");
				expect(view).not.toContain("https://demo.example.test");
				expect(view).not.toContain("is unavailable.");
			}
			mode.editor.handleInput("/help");
			expect(mode.editor.getText()).toBe("/help");
		},
	);

	it("retains typed and pasted input when Enter arrives during startup", async () => {
		const reachedHooks = Promise.withResolvers<void>();
		const releaseHooks = Promise.withResolvers<void>();
		vi.spyOn(mode, "initHooksAndCustomTools").mockImplementation(async () => {
			reachedHooks.resolve();
			await releaseHooks.promise;
		});
		const initializing = mode.init();
		await reachedHooks.promise;
		mode.editor.handleInput("hello ");
		mode.editor.handleInput("\x1b[200~startup draft\x1b[201~");
		mode.editor.handleInput("\r");
		expect(mode.editor.getText()).toBe("hello startup draft");
		expect(Bun.stripANSI(mode.ui.render(120).join("\n"))).toContain("Startup is in progress");
		releaseHooks.resolve();
		await initializing;
		const input = mode.getUserInput();
		expect(Bun.stripANSI(mode.ui.render(120).join("\n"))).not.toContain("Startup is in progress");
		mode.editor.handleInput("\r");
		expect((await input).text).toBe("hello startup draft");
		expect(mode.editor.getText()).toBe("");
		expect(mode.onInputCallback).toBeUndefined();
	});
});
