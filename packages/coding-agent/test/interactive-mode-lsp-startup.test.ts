import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@f5-sales-demo/pi-agent-core";
import type { Model } from "@f5-sales-demo/pi-ai";
import { registerLocales, TempDir } from "@f5-sales-demo/pi-utils";
import { locales } from "../src/locales/index";

registerLocales(locales);

import { ModelRegistry } from "../src/config/model-registry";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { StartupContextGuidance } from "../src/modes/components/startup-context";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { initTheme } from "../src/modes/theme/theme";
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
		return StartupContextGuidance.create(service, tempDir.path(), { kind: "fresh" });
	}

	it("moves the startup profile table to the transcript without interrupting input", async () => {
		const cwd = tempDir.path();
		const service = ContextService.init(path.join(cwd, "config"));
		await service.createContext({
			name: "demo",
			apiUrl: "https://demo.example.test",
			apiToken: "fixture",
			defaultNamespace: "team",
		});
		const inspect = vi.spyOn(service, "inspectChoices");
		await mode.init(StartupContextGuidance.create(service, cwd, { kind: "fresh" }));
		const start = render();
		const startupLines = start.split("\n");
		const heading = startupLines.findIndex(line => line.includes("Default namespace"));
		expect(heading).toBeGreaterThan(0);
		const tableLines = startupLines.slice(heading - 1, heading + 4);
		expect(tableLines[3]).toContain("https://demo.example.test");
		expect(start).toContain("/context <context-name>");
		render(90);
		expect(inspect).toHaveBeenCalledTimes(1);

		const listing = executeBuiltinSlashCommand("/context list", {
			ctx: mode,
			historyCwd: cwd,
			handleBackgroundCommand: () => {},
		});
		mode.editor.handleInput("/");
		await listing;
		const after = render();
		expect(after).not.toContain("/context <context-name>");
		for (const line of tableLines) {
			expect(after.split("\n").filter(row => row === line)).toHaveLength(1);
		}
		expect(mode.editor.focused).toBe(true);
		for (const key of "help") mode.editor.handleInput(key);
		expect(mode.editor.getText()).toBe("/help");
		expect(render()).toContain("https://demo.example.test");
		expect(inspect).toHaveBeenCalledTimes(2);
	});

	it("keeps the editor active while startup discovery is running", async () => {
		Reflect.set(session.state, "model", undefined);
		vi.spyOn(registry, "getAvailable").mockReturnValue([]);
		const settle = delayDiscovery();
		try {
			await mode.init();
			expect(mode.editor.focused).toBe(true);
			expect(render()).toContain("Checking for available models…");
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
		expect(render()).toMatch(/Create an XC tenant authentication profile *\n +\/context wizard *(?:\n|$)/);
		expect(render()).not.toContain("Choose a model");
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
			expect(render()).not.toContain("Connect a provider");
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
			).toContain("Connect a model provider");
			expect(render()).not.toContain("/context");
		},
	);

	it("lets a keyless model accept input in a session without an XC context", async () => {
		const model = { ...session.model!, provider: "vllm" as const };
		session.agent.setModel(model);
		vi.spyOn(registry, "isProviderKeyless").mockImplementation(provider => provider === model.provider);
		await mode.init(contextGuidance());
		expect(render()).toMatch(/Create an XC tenant authentication profile *\n +\/context wizard *(?:\n|$)/);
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

	it("suppresses startup hints in quiet mode", async () => {
		Settings.instance.override("startup.quiet", true);
		await mode.init(contextGuidance());
		expect(render()).not.toContain("xcsh vtest");
		expect(render()).not.toContain("/context");
		Reflect.set(session.state, "model", undefined);
		expect(render()).not.toMatch(/Choose a model|Connect a model provider/);
	});

	for (const kind of ["fresh", "restore"] as const) {
		it.each(["local", "global"] as const)(
			`skips the saved-choice lookup on ${kind} startup with an applied %s context`,
			async source => {
				const service = ContextService.init(path.join(tempDir.path(), "config"));
				vi.spyOn(service, "getStatus").mockReturnValue({
					...service.getStatus(),
					activeContextName: "demo",
					activeContextSource: source,
					activeContextTenant: "fixture",
					activeContextNamespace: "system",
					credentialSource: "context",
					isConfigured: true,
				});
				const inspect = vi.spyOn(service, "inspectChoices");
				const guidance = StartupContextGuidance.create(service, tempDir.path(), { kind });
				expect(inspect).not.toHaveBeenCalled();
				expect(guidance).toBeUndefined();
				await mode.init(guidance);
				expect(render()).toContain("xcsh vtest");
			},
		);
	}

	it("reports environment-only configuration and omits context hints on unbound restores", async () => {
		const service = ContextService.init(path.join(tempDir.path(), "config"));
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://fixture.example.test";
		process.env.XCSH_API_TOKEN = "fixture";
		try {
			expect(StartupContextGuidance.create(service, tempDir.path(), { kind: "restore" })).toBeUndefined();
			await mode.init(StartupContextGuidance.create(service, tempDir.path(), { kind: "fresh" }));
			expect(render()).toContain("Using environment credentials");
			expect(render()).not.toContain("/context");
		} finally {
			if (originalUrl === undefined) delete process.env.XCSH_API_URL;
			else process.env.XCSH_API_URL = originalUrl;
			if (originalToken === undefined) delete process.env.XCSH_API_TOKEN;
			else process.env.XCSH_API_TOKEN = originalToken;
		}
	});

	it("renders a directory read error through the startup banner", async () => {
		const service = ContextService.init(path.join(tempDir.path(), "config"));
		fs.mkdirSync(path.dirname(service.contextsDir), { recursive: true });
		fs.writeFileSync(service.contextsDir, "fixture");
		await mode.init(StartupContextGuidance.create(service, tempDir.path(), { kind: "fresh" }));
		expect(render()).toContain("global profile directory");
		expect(render(240)).toContain(service.contextsDir);
		expect(
			render()
				.split("\n")
				.map(row => row.trim()),
		).not.toContain("/context");
	});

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
