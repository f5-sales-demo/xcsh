import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import type { Model } from "@f5-sales-demo/pi-ai";
import { Text } from "@f5-sales-demo/pi-tui";
import { setKittyProtocolActive } from "@f5-sales-demo/pi-tui/keys";
import { registerLocales, TempDir } from "@f5-sales-demo/pi-utils";
import { locales } from "../src/locales/index";
import { fixtureContextId, saveContextFixture } from "./context-fixture";

registerLocales(locales);

import { ModelRegistry } from "../src/config/model-registry";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { StartupContextGuidance } from "../src/modes/components/startup-context";
import { WelcomeComponent } from "../src/modes/components/welcome";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { initTheme } from "../src/modes/theme/theme";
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
		familyState("litellm/anthropic");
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
		expect(startupBanner()).toEqual(["Anthropic · LiteLLM"]);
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

	function familyState(family?: ModelFamilyId, problem?: string, action?: "/model", discovering = false) {
		vi.spyOn(session, "getModelPickerStatus").mockReturnValue({
			family,
			familyProblem: problem,
			familyAction: action,
			familyDiscovering: discovering,
			savedFamily: "none",
			launchModel: false,
			pending: false,
			fastMode: false,
		});
	}

	it.each([
		["litellm/openai", "OpenAI · LiteLLM"],
		["litellm/anthropic", "Anthropic · LiteLLM"],
		["openai-codex/openai", "OpenAI · ChatGPT Plus/Pro"],
	] as const)("renders the committed %s family and suppresses it in the picker", async (id, label) => {
		const original = session.model!;
		familyState(id);
		await mode.init();
		expect(startupBanner()).toEqual([label]);
		mode.showModelSelector();
		expect(startupBanner()).toEqual([]);
		mode.editorContainer.children[0].handleInput?.("\x1b");
		await session.setModelTemporary({ ...original, name: "Routed tier" }, ThinkingLevel.High);
		expect(startupBanner()).toEqual([label]);
		if (id === "openai-codex/openai") expect(startupBanner(23)).toEqual(["OpenAI", "ChatGPT Plus/Pro"]);
	});

	it("keeps the family beneath the welcome logo and scrolls it with the transcript", async () => {
		await mode.init(contextGuidance());
		expect(startupBanner(76)).toEqual(["Anthropic · LiteLLM"]);
		expect(render(76)).toContain("Optional F5 XC setup · /context");
		mode.chatContainer.addChild(new Text("Fixture transcript\n".repeat(60), 0, 0));
		const lines = render(76).split("\n");
		const modelLine = lines.findIndex(line => line.trim() === "Anthropic · LiteLLM");
		expect(modelLine).toBeGreaterThanOrEqual(0);
		expect(modelLine).toBeLessThan(lines.findIndex(line => line.trim() === "Fixture transcript"));
		expect(lines.slice(-24).join("\n")).not.toContain("Anthropic · LiteLLM");
		mode.rebuildChatFromMessages();
		expect(startupBanner(76)).toEqual(["Anthropic · LiteLLM"]);
	});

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

	it("locks restored drafts during discovery and requires a fresh Enter after setup", async () => {
		familyState(undefined, undefined, undefined, true);
		mode.editor.setText("keep this draft");
		vi.spyOn(session.sessionManager, "readDraftSnapshot").mockResolvedValue(mode.imageDraft.snapshot());
		mode.editor.setText("");
		const discovery = Promise.withResolvers<void>();
		vi.spyOn(session, "initializeModelFamily").mockReturnValue(discovery.promise);
		const inputReady = Promise.withResolvers<void>();
		await mode.init(contextGuidance(), inputReady.promise);
		const input = mode.getUserInput();
		inputReady.resolve();
		expect(render()).toContain("Checking model families…");
		expect(render()).not.toContain("/context");
		for (const key of ["x", "\x1b[200~pasted text\x1b[201~", "\x16", "\r"]) mode.editor.handleInput(key);
		expect(mode.editor.getText()).toBe("keep this draft");

		familyState(undefined, "Choose a model family.", "/model");
		discovery.resolve();
		await Bun.sleep(0);
		expect(render()).toContain("Add Model Provider");
		expect(mode.editor.focused).toBe(false);
		mode.editorContainer.children[0].handleInput?.("\x1b");
		expect(render()).toContain("Model setup required · Enter to reopen setup · Ctrl+D to quit");
		expect(render()).not.toContain("/context");
		for (const key of ["x", "\x1b[200~pasted text\x1b[201~"]) mode.editor.handleInput(key);
		expect(mode.editor.getText()).toBe("keep this draft");

		mode.editor.handleInput("\r");
		expect(mode.editor.focused).toBe(false);
		familyState("litellm/openai");
		mode.editorContainer.children[0].handleInput?.("\x1b");
		expect(render()).toContain("Optional F5 XC setup · /context");
		setKittyProtocolActive(true);
		try {
			mode.editor.handleInput("\x1b[13;1:2u");
		} finally {
			setKittyProtocolActive(false);
		}
		expect(mode.editor.getText()).toBe("keep this draft");
		mode.editor.handleInput("\r");
		expect((await input).text).toBe("keep this draft");
	});

	it.each([
		["typed", [..."/cloud-status invalid"]],
		["pasted", ["\x1b[200~/cloud-status invalid\x1b[201~"]],
	] as const)("accepts the %s Cloudstatus slash command after dismissing model setup", async (_, chunks) => {
		familyState(undefined, "No qualified model family is connected.", "/model");
		const usage = Promise.withResolvers<string>();
		vi.spyOn(mode, "showError").mockImplementation(message => usage.resolve(message));
		await mode.init();
		mode.getUserInput();
		await Bun.sleep(0);
		mode.editorContainer.children[0].handleInput?.("\x1b");
		expect(mode.editor.focused).toBe(true);
		expect(render()).not.toContain("Enter to reopen setup");
		expect(render()).not.toContain("/map and /cloud-status are available");

		for (const chunk of chunks) mode.editor.handleInput(chunk);
		expect(mode.editor.getText()).toBe("/cloud-status invalid");
		mode.editor.handleInput("\r");
		expect(await usage.promise).toContain("Use /cloud-status");
	});

	it("dispatches the Map slash command before model setup", async () => {
		familyState(undefined, "No qualified model family is connected.", "/model");
		const opened = Promise.withResolvers<unknown>();
		vi.spyOn(mode, "openRegionalEdgeMap").mockImplementation(async request => opened.resolve(request));
		await mode.init();
		mode.getUserInput();
		await Bun.sleep(0);
		mode.editorContainer.children[0].handleInput?.("\x1b");
		for (const char of "/map regional-edges Montréal") mode.editor.handleInput(char);
		mode.editor.handleInput("\r");
		expect(await opened.promise).toEqual({ query: "Montréal" });
	});

	it("opens model provider setup automatically in quiet mode and lets Ctrl+D exit with a restored draft", async () => {
		Settings.instance.override("startup.quiet", true);
		familyState(undefined, "No qualified model family is connected.", "/model");
		const shutdown = vi.spyOn(mode, "shutdown").mockResolvedValue(undefined);
		await mode.init(contextGuidance());
		mode.getUserInput();
		await Bun.sleep(0);
		expect(render()).not.toContain("xcsh vtest");
		expect(render()).not.toContain("/context");
		expect(mode.editor.focused).toBe(false);
		mode.editorContainer.children[0].handleInput?.("\x1b");
		expect(render()).not.toContain("Enter to reopen setup");
		mode.editor.handleInput("\r");
		expect(mode.editor.focused).toBe(false);
		mode.editorContainer.children[0].handleInput?.("\x1b");
		mode.editor.setText("keep this draft");
		mode.editor.handleInput("\x04");
		expect(shutdown).toHaveBeenCalledTimes(1);
		expect(mode.editor.getText()).toBe("keep this draft");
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
			expect(startupBanner()).toEqual(["Anthropic · LiteLLM"]);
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
		vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json([], { status: httpStatus }));
		const validateToken = vi.spyOn(service, "validateToken");
		const inputReady = Promise.withResolvers<void>();
		try {
			const validation = validateInteractiveStartupContext(service, inputReady.promise, () => false);
			await mode.init(StartupContextGuidance.create(service, {}));
			mode.watchStartupContextValidation(validation);
			expect(validateToken).not.toHaveBeenCalled();
			expect(mode.editor.focused).toBe(true);
			expect(render()).toContain("Optional F5 XC setup · /context");
			expect(render()).not.toContain("/context wizard");
			inputReady.resolve();
			await validation;
			expect(validateToken).toHaveBeenCalledTimes(1);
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
