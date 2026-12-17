import { afterEach, beforeAll, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Component } from "@f5-sales-demo/pi-tui";
import {
	getLocalXCSHActiveContextPath,
	getLocalXCSHContextPath,
	getLocalXCSHContextsDir,
	getProjectDir,
	setProjectDir,
} from "@f5-sales-demo/pi-utils";
import { defaultEditorTheme } from "../../../../tui/test/test-themes";
import { _resetSettingsForTest, Settings } from "../../../src/config/settings";
import { ContextAddWizard } from "../../../src/modes/components/context-add-wizard";
import { CustomEditor } from "../../../src/modes/components/custom-editor";
import { StatusLineComponent } from "../../../src/modes/components/status-line";
import { ContextCommandController } from "../../../src/modes/controllers/context-command-controller";
import { getThemeByName, setThemeInstance } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";
import { captureContextExecution, runWithContextExecution } from "../../../src/services/context-execution";
import { WHOAMI_PATH } from "../../../src/services/xcsh-api-paths";
import { ContextService } from "../../../src/services/xcsh-context";
import type { AgentSession } from "../../../src/session/agent-session";
import { AgentStorage } from "../../../src/session/agent-storage";
import { SessionManager } from "../../../src/session/session-manager";
import { executeBuiltinSlashCommand } from "../../../src/slash-commands/builtin-registry";
import { XcshApiTool } from "../../../src/tools/xcsh-api";
import { fixtureContextId, saveContextFixture, savedContextFixture } from "../../context-fixture";

beforeAll(async () => setThemeInstance((await getThemeByName("xcsh-dark"))!));
let directory = "";
let discoveryMock: ReturnType<typeof withoutManagedTenants> | undefined;
const originalProjectDir = getProjectDir();
const originalNamespace = process.env.XCSH_NAMESPACE;

beforeEach(async () => {
	delete process.env.XCSH_NAMESPACE;
	directory = await mkdtemp(join(tmpdir(), "xcsh-context-review-"));
	fs.mkdirSync(join(directory, "project"), { recursive: true });
	setProjectDir(join(directory, "project"));
	_resetSettingsForTest();
	await Settings.init({
		cwd: join(directory, "project"),
		agentDir: join(directory, "agent"),
		inMemory: true,
	});
	ContextService._resetForTest();
	ContextService.init(directory);
});

afterEach(async () => {
	discoveryMock?.mockRestore();
	discoveryMock = undefined;
	if (originalNamespace === undefined) delete process.env.XCSH_NAMESPACE;
	else process.env.XCSH_NAMESPACE = originalNamespace;
	setProjectDir(originalProjectDir);
	ContextService._resetForTest();
	_resetSettingsForTest();
	await rm(directory, { recursive: true, force: true });
});

function harness(inputs: string[][], storedBorder = false) {
	const screens: string[] = [];
	const invalidateIntegration = vi.fn();
	let current: Component | undefined;
	const editor = storedBorder ? new CustomEditor(defaultEditorTheme) : { setText: vi.fn() };
	const statusLine = storedBorder
		? new StatusLineComponent({
				state: { messages: [] },
				getAsyncJobSnapshot: () => undefined,
				sessionManager: { getCwd: () => directory, getUsageStatistics: () => ({}) },
			} as unknown as AgentSession)
		: { invalidate: vi.fn() };
	if (statusLine instanceof StatusLineComponent)
		statusLine.updateSettings({ preset: "custom", leftSegments: ["context_xcsh"], rightSegments: [] });
	const updateEditorTopBorder = vi.fn(() => {
		if (editor instanceof CustomEditor && statusLine instanceof StatusLineComponent)
			editor.setTopBorder(statusLine.getTopBorder(78));
	});
	updateEditorTopBorder();
	const ctx = {
		editor,
		editorContainer: {
			clear: vi.fn(),
			addChild: vi.fn((child: Component) => {
				if (typeof child?.render === "function") current = child;
			}),
		},
		showStatus: vi.fn(),
		showError: vi.fn(),
		session: {
			extensionRunner: {
				getAllRegisteredIntegrations: () => [{ invalidate: invalidateIntegration }],
			},
		},
		statusLine,
		updateEditorTopBorder,
		ui: { terminal: { rows: 24 }, requestRender: vi.fn(), setFocus: vi.fn() },
		showHookCustom: (
			factory: (ui: unknown, theme: unknown, keys: unknown, done: (result: unknown) => void) => Component,
		) =>
			new Promise(resolve => {
				current = factory({ terminal: { rows: 24 }, requestRender() {} }, {}, {}, resolve);
				screens.push(Bun.stripANSI(current.render(80).join("\n")));
				for (const input of inputs.shift() ?? []) current.handleInput?.(input);
			}),
	} as unknown as InteractiveModeContext;
	return {
		ctx,
		invalidateIntegration,
		screens,
		controller: new ContextCommandController(ctx),
		input: (value: string) => current?.handleInput?.(value),
		text: () => Bun.stripANSI(current?.render(80).join("\n") ?? ""),
		border: () => (editor instanceof CustomEditor ? Bun.stripANSI(editor.render(80).join("\n")) : ""),
	};
}

test("submitting a project completion applies the selected scope when a global name matches", async () => {
	const service = ContextService.instance;
	const global = {
		name: "demo",
		apiUrl: "https://global.example.invalid",
		apiToken: "test",
		defaultNamespace: "shared",
	};
	await saveContextFixture(service, global);
	fs.mkdirSync(getLocalXCSHContextsDir(getProjectDir()), { recursive: true });
	fs.writeFileSync(
		getLocalXCSHContextPath(fixtureContextId("demo-local"), getProjectDir()),
		JSON.stringify(savedContextFixture({ ...global, name: "demo-local", defaultNamespace: "project" })),
	);
	const validate = vi.spyOn(service, "validateToken").mockResolvedValue({ status: "connected" });
	const h = harness([]);
	for (const [args, source, namespace] of [
		["activate global --source local", "local", "default"],
		["activate global --source global", "global", "default"],
	] as const) {
		await h.controller.handle({ name: "context", args, text: `/context ${args}` });
		expect(service.activeTarget).toEqual({
			name: fixtureContextId(source === "local" ? "demo-local" : "demo"),
			source,
		});
		expect(service.getStatus().activeContextNamespace).toBe(namespace);
	}
	expect(validate).toHaveBeenCalledTimes(2);
});

test("the documented previous-context shortcut uses normal activation", async () => {
	const service = ContextService.instance;
	for (const name of ["first", "second"]) {
		await saveContextFixture(service, {
			name,
			apiUrl: `https://${name}.example.invalid`,
			apiToken: "test",
			defaultNamespace: name,
		});
	}
	vi.spyOn(service, "validateToken").mockResolvedValue({ status: "connected" });
	await service.activate({ name: fixtureContextId("first"), source: "global" });
	await service.activate({ name: fixtureContextId("second"), source: "global" });
	const h = harness([["\x1b"]]);
	await h.controller.handle({ name: "context", args: "-", text: "/context -" });
	expect(service.getStatus().activeContextName).toBe(fixtureContextId("first"));
	expect(h.screens).toEqual([]);
	expect(h.invalidateIntegration).toHaveBeenCalledTimes(1);
});

test("submitting a scoped project profile name applies that profile", async () => {
	const service = ContextService.instance;
	const cwd = getProjectDir();
	fs.mkdirSync(getLocalXCSHContextsDir(cwd), { recursive: true });
	fs.writeFileSync(
		getLocalXCSHContextPath(fixtureContextId("sandbox"), cwd),
		JSON.stringify(
			savedContextFixture({
				name: "sandbox",
				apiUrl: "https://sandbox.example.invalid",
				apiToken: "test",
				defaultNamespace: "team",
			}),
		),
	);
	vi.spyOn(service, "validateToken").mockResolvedValue({ status: "connected" });
	const h = harness([]);
	await h.controller.handle({
		name: "context",
		args: "activate sandbox --source local",
		text: "/context activate sandbox --source local",
	});
	expect(service.activeTarget).toEqual({ name: fixtureContextId("sandbox"), source: "local" });
	expect(service.getStatus().activeContextNamespace).toBe("default");
});

test("refused namespace selection reports a normal status and leaves the controller usable", async () => {
	const h = harness([]);
	await expect(h.controller.handleNamespace("default")).resolves.toBeUndefined();
	expect(h.ctx.showStatus).toHaveBeenCalledWith("No active context. Run `/context activate SELECTOR` to select one.", {
		dim: false,
	});
	expect(ContextService.instance.getStatus().activeContextName).toBeNull();
});

function withoutManagedTenants() {
	const original = globalThis.fetch;
	return vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(((...args: Parameters<typeof fetch>) =>
			String(args[0]).includes("/managed_tenants_by_user")
				? Promise.resolve(Response.json({ access_config: [], next_page: "" }))
				: original(...args)) as typeof fetch);
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (predicate()) return;
		await Bun.sleep(1);
	}
	throw new Error("Expected context review state was not rendered");
}

test("retired typed context creation directs users to the wizard and masks the old arguments", async () => {
	const secret = "SYNTHETIC_CONTEXT_SECRET";
	const h = harness([]);
	await h.controller.handle({
		name: "context",
		args: `create demo https://demo.example.invalid ${secret} app`,
		text: "/context create",
	});
	expect(await ContextService.instance.listContexts()).toHaveLength(0);
	expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Use /context create"));
	expect(h.ctx.showError).not.toHaveBeenCalledWith(expect.stringContaining(secret));
});

test("argument-free environment changes let users choose a profile before entering a key", async () => {
	const service = ContextService.instance;
	await saveContextFixture(service, {
		name: "demo",
		apiUrl: "https://demo.example.invalid",
		apiToken: "fixture",
		defaultNamespace: "default",
	});
	await service.activate({ name: fixtureContextId("demo"), source: "global" });

	for (const action of ["set", "unset"]) {
		const h = harness([["\x1b"]]);
		await h.controller.handle({ name: "context", args: `env ${action}`, text: `/context env ${action}` });
		expect(h.screens[0]).toContain("Choose a profile");
		expect(h.screens[0]).toContain("demo:default · Global");
		expect(h.screens[0]).not.toContain(fixtureContextId("demo"));
	}
});

test("context environment reviews mask secrets and persist only after confirmation", async () => {
	const service = ContextService.instance;
	await saveContextFixture(service, {
		name: "demo",
		apiUrl: "https://demo.example.invalid",
		apiToken: "token-value",
		defaultNamespace: "default",
	});
	await service.activate({ name: fixtureContextId("demo"), source: "global" });
	const secret = "SYNTHETIC_ENV_SECRET";
	const cancelled = harness([["\r"]]);
	await cancelled.controller.handle({
		name: "context",
		args: `env set API_TOKEN=${secret} REGION=ca`,
		text: "/context env set",
	});
	expect(cancelled.screens[0]).not.toContain(secret);
	expect((await service.listContexts())[0].env).toBeUndefined();

	const confirmed = harness([["\x1b[B", "\r"]]);
	await confirmed.controller.handle({
		name: "context",
		args: `env set API_TOKEN=${secret} REGION=ca`,
		text: "/context env set",
	});
	expect((await service.listContexts())[0].env).toEqual({ API_TOKEN: secret, REGION: "ca" });
});

test("typed environment changes review and update the active project record", async () => {
	const service = ContextService.instance;
	const project = getProjectDir();
	const base = { name: "env-scope", apiUrl: "https://demo.example.invalid", apiToken: "fixture" };
	const id = fixtureContextId(base.name);
	await saveContextFixture(service, { ...base, defaultNamespace: "default" });
	const target = { name: id, source: "local" } as const;
	fs.mkdirSync(getLocalXCSHContextsDir(project), { recursive: true });
	fs.writeFileSync(
		getLocalXCSHContextPath(id, project),
		JSON.stringify(savedContextFixture({ ...base, defaultNamespace: "default" })),
	);
	await service.activate(target, undefined, project);
	const h = harness([["\x1b[B", "\r"]]);
	await h.controller.handle({
		name: "context",
		args: "env set XCSH_REGION=project-value",
		text: "/context env set",
	});
	expect(service.resolveTarget(target, project).env).toEqual({ XCSH_REGION: "project-value" });
	expect(service.resolveTarget({ name: id, source: "global" }).env).toBeUndefined();
	expect(service.getActiveEnvKeys()).toEqual(["XCSH_REGION"]);
});

test("context namespace selection distinguishes effective state from the unchanged saved default", async () => {
	const service = ContextService.instance;
	await saveContextFixture(service, {
		name: "demo",
		apiUrl: "https://demo.example.invalid",
		apiToken: "token-value",
		defaultNamespace: "saved-default",
	});
	await service.activate({ name: fixtureContextId("demo"), source: "global" });
	const h = harness([["\x1b[B", "\r"]]);
	await h.controller.handleNamespace("runtime-only");

	expect(h.screens).toHaveLength(0);
	expect(service.activeNamespace).toBe("runtime-only");
	expect(
		(await service.listContexts()).find(context => context.name === fixtureContextId("demo"))?.defaultNamespace,
	).toBe("default");
});

test("R2 inherited namespace yields to the applied context for future controller admissions", async () => {
	const service = ContextService.instance;
	await saveContextFixture(service, {
		name: "context-a",
		apiUrl: "https://tenant-a.example.invalid",
		apiToken: "synthetic-token",
		defaultNamespace: "ns-old",
	});
	await service.activate({ name: fixtureContextId("context-a"), source: "global" });
	process.env.XCSH_NAMESPACE = "ns-old";
	const saved = fs.readFileSync(join(directory, "contexts", `${fixtureContextId("context-a")}.json`), "utf8");
	const h = harness([]);
	await h.controller.handleNamespace("default");
	expect(service.activeNamespace).toBe("default");
	expect(service.getStatus().activeContextNamespace).toBe("default");
	expect(captureContextExecution(Settings.instance).environment.XCSH_NAMESPACE).toBe("default");
	expect(h.ctx.showStatus).not.toHaveBeenCalled();
	expect(fs.readFileSync(join(directory, "contexts", `${fixtureContextId("context-a")}.json`), "utf8")).toBe(saved);
	expect(process.env.XCSH_NAMESPACE).toBe("ns-old");
});

test("R1 R3 R8 explicit and guided namespace commands immediately refresh the stored editor border", async () => {
	const service = ContextService.instance;
	await saveContextFixture(service, {
		name: "context-a",
		apiUrl: "https://tenant-a.example.invalid",
		apiToken: "synthetic-token",
		defaultNamespace: "ns-old",
	});
	await service.activate({ name: fixtureContextId("context-a"), source: "global" });
	fs.writeFileSync(service.activeContextPath, fixtureContextId("context-a"));
	const saved = fs.readFileSync(join(directory, "contexts", `${fixtureContextId("context-a")}.json`), "utf8");
	for (const guided of [false, true]) {
		service.setNamespace("ns-old");
		if (guided) process.env.XCSH_NAMESPACE = "ns-old";
		const h = harness(guided ? [["\r"], ["\x01", "\x0b", "default", "\r"]] : [], true);
		const ensureOnDisk = vi.fn(async () => {});
		Object.assign(h.ctx, { sessionManager: { getCwd: () => directory, ensureOnDisk } });
		expect(h.border()).toContain("tenant-a:ns-old");
		await expect(
			executeBuiltinSlashCommand(guided ? "/namespace" : "/namespace default", {
				ctx: h.ctx,
				historyCwd: directory,
				handleBackgroundCommand() {},
			}),
		).resolves.toBe(true);
		expect(h.border()).toContain("tenant-a:default");
		expect(h.border()).not.toContain("tenant-a:ns-old");
		expect(service.getStatus().activeContextNamespace).toBe("default");
		expect(ensureOnDisk).toHaveBeenCalledTimes(1);
		expect(h.ctx.showStatus).not.toHaveBeenCalled();
		expect(fs.readFileSync(join(directory, "contexts", `${fixtureContextId("context-a")}.json`), "utf8")).toBe(saved);
		expect(fs.readFileSync(service.activeContextPath, "utf8")).toBe(fixtureContextId("context-a"));
	}
});

test("R4 R11 namespace selection preserves failed auth without network and listeners see coherent future state", async () => {
	const previousFetch = globalThis.fetch;
	try {
		for (const offline of [false, true]) {
			const request = vi.fn(async () => {
				if (offline) throw new Error("synthetic offline");
				return new Response("{}", { status: 401, headers: { "Content-Type": "application/json" } });
			});
			globalThis.fetch = request as unknown as typeof fetch;
			const service = ContextService.instance;
			if (!(await service.listContexts()).length)
				await saveContextFixture(service, {
					name: "context-a",
					apiUrl: "https://tenant-a.example.invalid",
					apiToken: "synthetic-token",
					defaultNamespace: "ns-old",
				});
			await service.activate({ name: fixtureContextId("context-a"), source: "global" });
			service.setNamespace("ns-old");
			await service.validateToken();
			const status = service.getStatus();
			expect(status.authStatus).toBe(offline ? "offline" : "auth_error");
			request.mockClear();
			const observations: string[] = [];
			const listener = (context?: { defaultNamespace: string }) => {
				observations.push(context?.defaultNamespace ?? "unbound");
				expect(service.getStatus().activeContextNamespace).toBe("default");
				expect(service.getStatus().credentialSource).toBe("context");
				expect(captureContextExecution(Settings.instance).environment.XCSH_NAMESPACE).toBe("default");
			};
			ContextService.onContextChange(listener);
			try {
				await harness([]).controller.handleNamespace("default");
			} finally {
				ContextService.offContextChange(listener);
			}
			expect(observations).toEqual(["default"]);
			expect(service.getStatus()).toMatchObject({
				authStatus: status.authStatus,
				activeContextUrl: status.activeContextUrl,
				activeContextTenant: status.activeContextTenant,
			});
			expect(request).not.toHaveBeenCalled();
		}
	} finally {
		globalThis.fetch = previousFetch;
	}
});

test("R9 repeated selection and guided cancellation preserve state; missing context fails safely", async () => {
	const service = ContextService.instance;
	expect(() => service.setNamespace("default")).toThrow("No active context");
	await saveContextFixture(service, {
		name: "context-a",
		apiUrl: "https://tenant-a.example.invalid",
		apiToken: "synthetic-token",
		defaultNamespace: "ns-old",
	});
	await service.activate({ name: fixtureContextId("context-a"), source: "global" });
	service.setNamespace("ns-old");
	const changed = vi.fn();
	ContextService.onContextChange(changed);
	try {
		await harness([]).controller.handleNamespace("ns-old");
		await harness([["\x1b"]]).controller.handleNamespace("");
		expect(service.activeNamespace).toBe("ns-old");
		expect(changed).not.toHaveBeenCalled();
	} finally {
		ContextService.offContextChange(changed);
	}
});

test("unsafe context link names are rejected before any pointer path is resolved or reviewed", async () => {
	const outside = join(directory, "victim.json");
	fs.writeFileSync(outside, "unchanged");
	const h = harness([]);
	await h.controller.handle({
		name: "context",
		args: "link ../../victim",
		text: "/context link ../../victim",
	});

	expect(h.screens).toEqual([]);
	expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("not found"));
	expect(fs.readFileSync(outside, "utf8")).toBe("unchanged");
	expect(fs.existsSync(getLocalXCSHContextsDir(getProjectDir()))).toBe(false);
});

test("corrupt unlink reviews and removes only the active pointer without deriving an unsafe path", async () => {
	const contextsDir = getLocalXCSHContextsDir(getProjectDir());
	fs.mkdirSync(contextsDir, { recursive: true });
	const active = getLocalXCSHActiveContextPath(getProjectDir());
	fs.writeFileSync(active, "../../victim");
	const outside = join(directory, "victim");
	fs.writeFileSync(outside, "preserved");
	const h = harness([["\x1b[B", "\r"]]);
	await h.controller.handle({ name: "context", args: "unlink", text: "/context unlink" });

	expect(h.screens[0]).toContain("Repairs a corrupt project-local active-context file");
	expect(h.screens[0]).toContain("No path is derived from the invalid contents");
	expect(h.screens[0]).not.toContain("Local context pointer");
	expect(fs.existsSync(active)).toBe(false);
	expect(fs.readFileSync(outside, "utf8")).toBe("preserved");
});

test("context unlink renews a stale pointer proposal and cancellation preserves the replacement", async () => {
	const contextsDir = getLocalXCSHContextsDir(getProjectDir());
	fs.mkdirSync(contextsDir, { recursive: true });
	const active = getLocalXCSHActiveContextPath(getProjectDir());
	const first = getLocalXCSHContextPath("first", getProjectDir());
	const second = getLocalXCSHContextPath("second", getProjectDir());
	fs.writeFileSync(active, "first");
	fs.writeFileSync(first, JSON.stringify({ name: "first" }));
	fs.writeFileSync(second, JSON.stringify({ name: "second" }));

	const h = harness([]);
	const pending = h.controller.handle({ name: "context", args: "unlink", text: "/context unlink" });
	await waitFor(() => h.screens.length === 1);
	fs.writeFileSync(active, "second");
	h.input("\x1b[B");
	h.input("\r");
	await waitFor(() => h.text().includes("target changed"));
	expect(fs.readFileSync(active, "utf8")).toBe("second");
	expect(fs.existsSync(first)).toBe(true);
	expect(fs.existsSync(second)).toBe(true);
	h.input("\r");
	await pending;
});

test("a changed import bundle requires another review before writing", async () => {
	const service = ContextService.instance;
	const bundleFile = join(directory, "import.json");
	const makeBundle = (key: string) =>
		JSON.stringify({
			version: 2,
			tokensMasked: false,
			contexts: [
				savedContextFixture({
					name: "import-fixture",
					apiUrl: "https://import.example.invalid",
					apiToken: key,
					defaultNamespace: "default",
				}),
			],
		});
	fs.writeFileSync(bundleFile, makeBundle("original-fixture-key"));
	const h = harness([]);
	const pending = h.controller.handle({ name: "context", args: `import ${bundleFile}`, text: "/context import" });
	await waitFor(() => h.screens.length === 1);
	expect(h.screens[0]).not.toContain("original-fixture-key");
	fs.writeFileSync(bundleFile, makeBundle("edited-fixture-key"));
	h.input("\x1b[B");
	h.input("\r");
	await waitFor(() => h.text().includes("proposal changed"));
	expect(await service.listContexts()).toEqual([]);
	h.input("\r");
	await pending;
});

test("wizard validates and connects after entering the key", async () => {
	discoveryMock = withoutManagedTenants();
	const service = ContextService.instance;
	service.validateToken = vi.fn(async () => ({ status: "connected" as const, latencyMs: 1 }));
	const h = harness([]);
	await h.controller.handle({ name: "context", args: "create", text: "/context create" });
	h.input("https://demo.example.invalid");
	h.input("\r");
	h.input("token-value");
	expect(h.text()).not.toContain("token-value");
	expect(await service.listContexts()).toHaveLength(0);
	h.input("\r");
	await waitFor(() => service.getStatus().activeContextScope === "demo:default");
	expect(h.screens.filter(screen => screen.includes("Review connection"))).toHaveLength(0);
	expect(await service.listContexts()).toHaveLength(1);
});

test("explicit activation is immediate and leaves saved files unchanged", async () => {
	const service = ContextService.instance;
	service.validateToken = vi.fn(async () => ({ status: "connected" as const }));
	for (const name of ["first", "second"])
		await saveContextFixture(service, {
			name,
			apiUrl: `https://${name}.example.invalid`,
			apiToken: `${name}-token`,
			defaultNamespace: "default",
		});
	await service.activate({ name: fixtureContextId("first"), source: "global" });
	const before = fs.readFileSync(join(directory, "contexts", `${fixtureContextId("second")}.json`), "utf8");
	const h = harness([]);
	await h.controller.handle({ name: "context", args: "activate second", text: "/context activate second" });
	expect(service.getStatus().activeContextName).toBe(fixtureContextId("second"));
	expect(h.screens).toHaveLength(0);
	expect(fs.readFileSync(join(directory, "contexts", `${fixtureContextId("second")}.json`), "utf8")).toBe(before);
	expect(h.ctx.showStatus).not.toHaveBeenCalled();
	expect(h.ctx.updateEditorTopBorder).toHaveBeenCalled();
});

test("background validation reports one recovery action for the current failed selection", async () => {
	const service = ContextService.instance;
	const pending = Promise.withResolvers<Awaited<ReturnType<typeof service.validateToken>>>();
	vi.spyOn(service, "validateToken").mockReturnValue(pending.promise);
	await saveContextFixture(service, {
		name: "demo",
		apiUrl: "https://demo.example.invalid",
		apiToken: "fixture",
		defaultNamespace: "test",
	});
	const h = harness([]);
	await h.controller.handle({ name: "context", args: "activate demo", text: "/context activate demo" });
	expect(h.ctx.showStatus).not.toHaveBeenCalled();
	pending.resolve({ status: "auth_error", failureReason: "unauthorized" });
	await pending.promise;
	expect(h.ctx.showStatus).toHaveBeenCalledTimes(1);
	expect(h.ctx.showStatus).toHaveBeenCalledWith(expect.stringMatching(/HTTP 401[\s\S]*Ctrl\+O[\s\S]*\n\/context$/i), {
		dim: false,
	});
});

test("documented context delete confirmation still requires Cancel-first review", async () => {
	const service = ContextService.instance;
	await saveContextFixture(service, {
		name: "demo",
		apiUrl: "https://demo.example.invalid",
		apiToken: "token-value",
		defaultNamespace: "default",
	});
	const cancelled = harness([["\r"]]);
	await cancelled.controller.handle({
		name: "context",
		args: "delete demo --confirm",
		text: "/context delete demo --confirm",
	});
	expect(cancelled.screens[0]).toContain("Review context change");
	expect(cancelled.screens[0]).toMatch(/Permanently\s+│?\s*│?\s*removed/);
	expect((await service.listContexts()).map(context => context.name)).toContain(fixtureContextId("demo"));

	const confirmed = harness([["\x1b[B", "\r"]]);
	await confirmed.controller.handle({
		name: "context",
		args: "delete demo --confirm",
		text: "/context delete demo --confirm",
	});
	expect((await service.listContexts()).map(context => context.name)).not.toContain(fixtureContextId("demo"));
});

test("guided Platform setup offers saved contexts instead of reopening context creation", async () => {
	const service = ContextService.instance;
	for (const name of ["zeta", "alpha"])
		await saveContextFixture(service, {
			name,
			apiUrl: `https://${name}.example.invalid`,
			apiToken: `${name}-token`,
			defaultNamespace: `${name}-namespace`,
		});
	fs.mkdirSync(getLocalXCSHContextsDir(getProjectDir()), { recursive: true });
	fs.writeFileSync(
		join(getLocalXCSHContextsDir(getProjectDir()), `${fixtureContextId("alpha-local")}.json`),
		JSON.stringify(
			savedContextFixture({
				name: "alpha-local",
				apiUrl: "https://project.example.invalid",
				apiToken: "fixture",
				defaultNamespace: "project",
			}),
		),
	);
	const h = harness([]);

	await h.controller.handleGuidedSetup();

	for (const invocation of ["/context activate project", "/context activate alpha", "/context activate zeta"]) {
		expect(h.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining(invocation));
	}
	expect(h.ctx.editorContainer.addChild).not.toHaveBeenCalled();
});

test("wizard preserves rejected drafts, masks misplaced tokens, and shows each pending or failed operation once", async () => {
	discoveryMock = withoutManagedTenants();
	const validation = Promise.withResolvers<Awaited<ReturnType<ContextService["validateToken"]>>>();
	const save = Promise.withResolvers<void>();
	vi.spyOn(ContextService.instance, "validateToken").mockReturnValue(validation.promise);
	const wizard = new ContextAddWizard(
		() => save.promise,
		() => {},
		() => {},
	);
	const screen = () => Bun.stripANSI(wizard.render(100).join("\n"));
	const enter = () => wizard.handleInput("\r");
	const replace = (value: string) => {
		wizard.handleInput("\x01");
		wizard.handleInput("\x0b");
		wizard.handleInput(value);
	};
	replace("XCSH_API_TOKEN=fixture-do-not-display");
	enter();
	expect(screen()).toContain("Paste the tenant HTTPS URL");
	expect(screen()).not.toContain("fixture-do-not-display");
	replace("https://demo.example.test");
	enter();
	replace("fixture");
	enter();
	expect(screen().match(/Checking credentials/g)).toHaveLength(1);
	expect(screen()).not.toMatch(/Validating credentials|Esc: back|Enter: select/);
	validation.resolve({ status: "connected" });
	await waitFor(() => screen().includes("Saving connection"));
	expect(screen()).not.toMatch(/Enter: select|Review connection/);
	save.reject(new Error("Synthetic save failure"));
	await waitFor(() => screen().includes("Synthetic save failure"));
	expect(screen().match(/Synthetic save failure/g)).toHaveLength(1);
});

test("picker retains the global profile beside an unreadable project directory", async () => {
	await saveContextFixture(ContextService.instance, {
		name: "demo",
		apiUrl: "https://demo.example.test",
		apiToken: "fixture",
		defaultNamespace: "demo",
	});
	const dir = getLocalXCSHContextsDir(getProjectDir());
	fs.mkdirSync(join(dir, ".."), { recursive: true });
	fs.writeFileSync(dir, "invalid directory");
	const h = harness([["\x1b"]]);
	await h.controller.handle({ name: "context", args: "", text: "/context" });
	expect(h.screens[0]).toContain("demo · Global");
	expect(h.screens[0]).toContain("project profile directory");
});

test("wizard cancellation writes nothing and saved editing retains unrelated fields", async () => {
	discoveryMock = withoutManagedTenants();
	const service = ContextService.instance;
	const pending = Promise.withResolvers<Awaited<ReturnType<ContextService["validateToken"]>>>();
	const validate = vi.spyOn(service, "validateToken").mockResolvedValue({ status: "connected" });
	validate.mockReturnValueOnce(pending.promise);
	const cancelled = harness([]);
	await cancelled.controller.handle({ name: "context", args: "create", text: "/context create" });
	cancelled.input("https://draft.example.test");
	cancelled.input("\r");
	cancelled.input("synthetic-token");
	cancelled.input("\r");
	await waitFor(() => validate.mock.calls.length === 1);
	cancelled.input("\x1b");
	expect(validate.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
	pending.resolve({ status: "connected" });
	await pending.promise;
	expect((await service.listContexts()).length).toBe(0);
	await saveContextFixture(service, {
		name: "demo",
		apiUrl: "https://demo.example.test",
		apiToken: "synthetic-original",
		defaultNamespace: "default",
		env: { XCSH_REGION: "region" },
		includeSkills: ["demo"],
	});
	const before = service.resolveTarget({ name: fixtureContextId("demo"), source: "global" });
	const editor = harness([]);
	await editor.controller.handle({ name: "context", args: "edit demo", text: "/context edit demo" });
	editor.input("\r");
	expect(editor.text()).not.toContain("synthetic-original");
	editor.input("\r");
	await waitFor(() => editor.invalidateIntegration.mock.calls.length > 0);
	expect(service.activeTarget).toBeNull();
	const after = service.resolveTarget({ name: fixtureContextId("demo"), source: "global" });
	expect(after.apiToken).toBe(before.apiToken);
	expect(after.env).toEqual(before.env);
	expect(after.metadata).toEqual(before.metadata);
	expect(after.includeSkills).toEqual(before.includeSkills);
});

test("editing requires a replacement credential for a different endpoint", async () => {
	const service = ContextService.instance;
	await saveContextFixture(service, {
		name: "demo",
		apiUrl: "https://demo.example.invalid",
		apiToken: "original-fixture",
		defaultNamespace: "default",
	});
	const validate = vi.spyOn(service, "validateToken");
	const h = harness([]);
	await h.controller.handle({ name: "context", args: "edit demo", text: "/context edit demo" });
	h.input("\x15");
	h.input("https://replacement.example.invalid");
	h.input("\r");
	h.input("\r");
	expect(h.text()).toContain("API token is required");
	expect(validate).not.toHaveBeenCalled();
	h.input("\x1b");
	expect(service.resolveTarget({ name: fixtureContextId("demo"), source: "global" }).apiUrl).toBe(
		"https://demo.example.invalid",
	);
});

test("save and activate retries only activation after partial failure", async () => {
	discoveryMock = withoutManagedTenants();
	const service = ContextService.instance;
	service.validateToken = vi.fn(async () => ({ status: "connected" as const }));
	const activate = service.activate.bind(service);
	let calls = 0;
	service.activate = vi.fn(async (name, options) => {
		calls++;
		if (calls === 1) throw new Error("synthetic activation failure");
		return activate(name, options);
	});
	const h = harness([]);
	await h.controller.handle({ name: "context", args: "create", text: "/context create" });
	h.input("https://draft.example.test");
	h.input("\r");
	h.input("synthetic-token");
	h.input("\r");
	await waitFor(() => h.text().includes("synthetic activation failure"));
	const [draft] = await service.listContexts();
	const file = service.targetPath({ name: draft!.name, source: "global" });
	const saved = fs.readFileSync(file, "utf8");
	h.input("\r");
	await waitFor(() => service.getStatus().activeContextScope === "draft:default");
	expect(calls).toBe(2);
	expect(fs.readFileSync(file, "utf8")).toBe(saved);
});

const wafPath = "/api/config/namespaces/{namespace}/app_firewalls";
const wafNamespace = "default";
const wafCollection = wafPath.replace("{namespace}", wafNamespace);
const accountEmail = "account@example.com";
const accountUuid = "00000000-0000-4000-8000-8e0133588d70";
const account = { type: "USER", name: accountEmail, user_uuid: accountUuid };
const syntheticToken = "synthetic-waf-context-token";

function wafApi() {
	const tool = new XcshApiTool({ cwd: directory, settings: Settings.instance } as never, directory);
	return (filtered = true) =>
		tool.execute("waf", {
			method: "GET",
			path: wafPath,
			expandDiscovery: false,
			...(filtered ? { creator: "connected-account" } : {}),
		});
}

async function prepareWafContext() {
	const h = harness([]);
	const cwd = getProjectDir();
	const storage = await AgentStorage.open(join(directory, "directory-memory.db"));
	Object.assign(h.ctx.session, {
		settings: { getStorage: () => storage, getAgentDir: () => join(directory, "agent") },
	});
	Object.assign(h.ctx, { sessionManager: SessionManager.create(cwd, join(directory, "sessions")) });
	await h.controller.handle({ name: "context", args: "create", text: "/context create" });
	h.input("https://waf.example.test");
	h.input("\r");
	h.input(syntheticToken);
	expect(h.text()).not.toContain(syntheticToken);
	return { ...h, remembered: () => storage.getDirectoryContext(cwd) };
}

test("the first creator-filtered WAF request joins discovery started by connection setup", async () => {
	const original = globalThis.fetch;
	const discovery = Promise.withResolvers<Response>();
	const requests: string[] = [];
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const url = new URL(input);
		expect(url.origin).toBe("https://waf.example.test");
		expect(new Headers(init?.headers).get("Authorization")).toBe(`APIToken ${syntheticToken}`);
		if (url.pathname === "/api/web/namespaces/system/managed_tenants_by_user")
			return Response.json({ access_config: [] });
		if (url.pathname === "/api/web/namespaces" || url.pathname === "/api/config/namespaces") {
			return Response.json({ items: [] });
		}
		requests.push(url.pathname + url.search);
		if (url.pathname === WHOAMI_PATH) return discovery.promise;
		if (url.pathname === wafCollection && !url.search) {
			return Response.json({
				items: [
					{ name: "owned-by-name", namespace: wafNamespace, creator_id: accountEmail },
					{ name: "other-creator", namespace: wafNamespace, creator_id: accountEmail.toUpperCase() },
					{ name: "foreign-scope", namespace: "shared", creator_id: accountEmail },
				],
				next_page_token: "second & final",
			});
		}
		if (url.pathname === wafCollection && url.searchParams.get("page_token") === "second & final") {
			return Response.json({
				items: [
					{ name: "owned-by-uuid", namespace: wafNamespace },
					{ name: "unknown-creator", namespace: wafNamespace },
				],
			});
		}
		if (url.pathname === `${wafCollection}/owned-by-uuid`) {
			return Response.json({
				metadata: { name: "owned-by-uuid", namespace: wafNamespace },
				system_metadata: { creator_id: accountUuid },
			});
		}
		return new Response(null, { status: 403 });
	}) as typeof fetch;
	try {
		const h = await prepareWafContext();
		expect(requests).toEqual([]);
		h.input("\r");
		await waitFor(() => ContextService.instance.getStatus().authStatus === "connected");
		expect(h.remembered()).toEqual({
			name: ContextService.instance.activeTarget!.name,
			source: "global",
			origin: "https://waf.example.test",
		});
		const pending = wafApi()();
		expect(requests).toEqual([WHOAMI_PATH]);
		discovery.resolve(Response.json(account));
		const result = await pending;
		expect(result.isError).toBeUndefined();
		expect(result.content).toEqual([
			{
				type: "text",
				text: JSON.stringify({
					namespace: wafNamespace,
					items: [
						{ name: "owned-by-name", namespace: wafNamespace },
						{ name: "owned-by-uuid", namespace: wafNamespace },
					],
					complete: false,
					listingsComplete: true,
					unknownAttribution: 1,
				}),
			},
		]);
		expect(requests).toEqual([
			WHOAMI_PATH,
			wafCollection,
			`${wafCollection}?page_token=second+%26+final`,
			`${wafCollection}/owned-by-uuid`,
			`${wafCollection}/unknown-creator`,
		]);
	} finally {
		discovery.resolve(new Response(null, { status: 500 }));
		globalThis.fetch = original;
	}
});

test("Escape before saving skips account discovery", async () => {
	const original = globalThis.fetch;
	const requests: string[] = [];
	globalThis.fetch = (async (input: string) => {
		const pathname = new URL(input).pathname;
		requests.push(pathname);
		return Response.json(pathname.endsWith("/managed_tenants_by_user") ? { access_config: [] } : { items: [] });
	}) as typeof fetch;
	try {
		const canceled = await prepareWafContext();
		canceled.input("\x1b");
		expect(await ContextService.instance.listContexts()).toHaveLength(0);
		expect(ContextService.instance.getStatus().activeContextName).toBeNull();
		expect(canceled.remembered()).toBeUndefined();
		expect(requests).not.toContain(WHOAMI_PATH);
	} finally {
		globalThis.fetch = original;
	}
});

test.each([
	["service", () => Response.json({ ...account, type: "SERVICE" })],
	["debug", () => Response.json({ ...account, type: "DEBUG" })],
	["ambiguous", () => Response.json({ name: accountEmail, user_uuid: accountUuid })],
	["denied", () => new Response(null, { status: 403 })],
	[
		"timeout",
		() => {
			throw new DOMException("Request timed out", "TimeoutError");
		},
	],
] as const)("the %s WhoAmI result leaves ordinary inventory available", async (_label, whoamiResponse) => {
	const original = globalThis.fetch;
	const requests: string[] = [];
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const pathname = new URL(input).pathname;
		if (init?.method === "HEAD") return new Response(null);
		requests.push(pathname);
		if (pathname.endsWith("/managed_tenants_by_user")) return Response.json({ access_config: [] });
		return pathname === WHOAMI_PATH
			? whoamiResponse()
			: Response.json({ items: [{ name: "unfiltered-resource", namespace: wafNamespace }] });
	}) as typeof fetch;
	try {
		const h = await prepareWafContext();
		h.input("\r");
		await waitFor(() => ContextService.instance.getStatus().authStatus === "connected");
		const query = wafApi();
		const result = await query();
		expect(result.isError).toBe(true);
		expect(result.content[0]).toEqual({
			type: "text",
			text: "I couldn’t identify the account behind this API key. I can list all WAF policies in this namespace.",
		});
		expect(requests).not.toContain(wafCollection);
		expect(JSON.stringify((await query(false)).content)).toContain("unfiltered-resource");
	} finally {
		globalThis.fetch = original;
	}
});

test("an account lookup is scoped to a single activation across switches and key rotation", async () => {
	const original = globalThis.fetch;
	const obsolete = Promise.withResolvers<Response>();
	const requests: string[] = [];
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const url = new URL(input);
		const token = new Headers(init?.headers).get("Authorization");
		if (url.pathname === WHOAMI_PATH) {
			requests.push(`${url.hostname} ${token}`);
			if (token === "APIToken obsolete") return obsolete.promise;
			return Response.json({ ...account, name: token === "APIToken rotated" ? "new-user" : "other-user" });
		}
		return Response.json({
			items:
				url.pathname === wafCollection
					? [{ name: "fresh-owner-policy", namespace: wafNamespace, creator_id: "new-user" }]
					: [],
		});
	}) as typeof fetch;
	try {
		const service = ContextService.instance;
		const target = { name: fixtureContextId("before"), source: "global" } as const;
		const draft = {
			name: target.name,
			apiUrl: "https://waf.example.test",
			apiToken: "obsolete",
			defaultNamespace: wafNamespace,
		};
		await service.saveTarget(target, draft, null);
		await saveContextFixture(service, {
			...draft,
			name: "other",
			apiUrl: "https://other.example.test",
			apiToken: "other",
		});
		await service.activate(target);
		const query = wafApi();
		const firstTurn = captureContextExecution(Settings.instance);
		const pending = runWithContextExecution(firstTurn, () => query());
		await service.activate({ name: fixtureContextId("other"), source: "global" });
		expect((await query()).content[0]).toEqual({
			type: "text",
			text: JSON.stringify({
				namespace: wafNamespace,
				items: [],
				complete: true,
				listingsComplete: true,
				unknownAttribution: 0,
			}),
		});
		await service.saveTarget(
			target,
			{ ...draft, apiToken: "rotated" },
			fs.readFileSync(service.targetPath(target), "utf8"),
		);
		await service.activate(target);
		obsolete.resolve(Response.json({ ...account, name: "stale-user" }));
		expect((await pending).isError).toBe(true);
		expect((await runWithContextExecution(firstTurn, () => query())).isError).toBe(true);
		expect(JSON.stringify((await query()).content)).toContain("fresh-owner-policy");
		await service.activate(target);
		expect(JSON.stringify((await query()).content)).toContain("fresh-owner-policy");
		expect(requests).toEqual([
			"waf.example.test APIToken obsolete",
			"other.example.test APIToken other",
			"waf.example.test APIToken rotated",
			"waf.example.test APIToken rotated",
		]);
	} finally {
		obsolete.resolve(new Response(null, { status: 500 }));
		globalThis.fetch = original;
	}
});
