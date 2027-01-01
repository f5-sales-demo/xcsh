import { afterEach, beforeAll, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Component } from "@f5-sales-demo/pi-tui";
import { getProjectDir, setProjectDir } from "@f5-sales-demo/pi-utils";
import { defaultEditorTheme } from "../../../../tui/test/test-themes";
import { _resetSettingsForTest, Settings } from "../../../src/config/settings";
import { ContextAddWizard } from "../../../src/modes/components/context-add-wizard";
import { CustomEditor } from "../../../src/modes/components/custom-editor";
import { StatusLineComponent } from "../../../src/modes/components/status-line";
import { ContextCommandController } from "../../../src/modes/controllers/context-command-controller";
import { NamespaceController } from "../../../src/modes/controllers/namespace-controller";
import { TenantSelectionController } from "../../../src/modes/controllers/tenant-selection-controller";
import { getThemeByName, setThemeInstance } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";
import { authenticatedClassificationContext } from "../../../src/routing/context-admission";
import { captureContextExecution, runWithContextExecution } from "../../../src/services/context-execution";
import { recentTenantSelections } from "../../../src/services/tenant-session";
import { WHOAMI_PATH } from "../../../src/services/xcsh-api-paths";
import { ContextService } from "../../../src/services/xcsh-context";
import { DELEGATED_ACCESS_STANDARD_PATH } from "../../../src/services/xcsh-delegated-access";
import type { AgentSession } from "../../../src/session/agent-session";
import { SessionManager } from "../../../src/session/session-manager";
import { executeBuiltinSlashCommand } from "../../../src/slash-commands/builtin-registry";
import { XcshApiTool } from "../../../src/tools/xcsh-api";
import {
	fixtureContextId,
	saveContextFixture,
	savedContextFixture,
	writeDefaultContextFixture,
} from "../../context-fixture";

beforeAll(async () => setThemeInstance((await getThemeByName("xcsh-dark"))!));
let directory = "";
let credentialFetchMock: { mockRestore(): void } | undefined;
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
	credentialFetchMock?.mockRestore();
	credentialFetchMock = undefined;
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
		sessionManager: {
			isPersisted: () => false,
			getSessionId: () => "test-session",
			ensureOnDisk: vi.fn(async () => {}),
			flush: vi.fn(async () => {}),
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
		namespace: NamespaceController.for(ctx),
		input: (value: string) => current?.handleInput?.(value),
		text: () => Bun.stripANSI(current?.render(80).join("\n") ?? ""),
		border: () => (editor instanceof CustomEditor ? Bun.stripANSI(editor.render(80).join("\n")) : ""),
	};
}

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
	await service.activate({ name: fixtureContextId("first") });
	await service.activate({ name: fixtureContextId("second") });
	const h = harness([["\x1b"]]);
	await h.controller.handle({ name: "context", args: "-", text: "/login -" });
	expect(service.getStatus().activeContextName).toBe(fixtureContextId("first"));
	expect(h.screens).toEqual([]);
	expect(h.invalidateIntegration).toHaveBeenCalledTimes(1);
});

test("refused namespace selection reports a normal status and leaves the controller usable", async () => {
	const h = harness([]);
	await expect(h.namespace.handle("default")).resolves.toBeUndefined();
	expect(h.ctx.showError).toHaveBeenCalledWith("Choose an F5 XC profile with /login first.");
	expect(ContextService.instance.getStatus().activeContextName).toBeNull();
});

function stubCredentialResponses(pending?: Promise<Response>, namespaces: readonly string[] = []) {
	const validate = vi.fn((_signal?: AbortSignal | null) =>
		Promise.resolve(Response.json({ items: namespaces.map(name => ({ name })) })),
	);
	if (pending) validate.mockReturnValueOnce(pending);
	credentialFetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
		const path = new URL(input instanceof Request ? input.url : input).pathname;
		if (path === "/api/web/namespaces") return validate(init?.signal);
		const namespace = path.match(/^\/api\/web\/namespaces\/([^/]+)$/)?.[1];
		if (namespace && namespaces.includes(namespace))
			return Response.json({ metadata: { name: namespace }, spec: {} });
		if (path.endsWith("/managed_tenants_by_user")) return Response.json({ access_config: [], next_page: "" });
		throw new Error(`Unexpected credential fixture path: ${path}`);
	}) as typeof fetch);
	return validate;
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
		text: "/login create",
	});
	expect(await ContextService.instance.listContexts()).toHaveLength(0);
	expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Use /login create"));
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
	await service.activate({ name: fixtureContextId("demo") });

	for (const action of ["set", "unset"]) {
		const h = harness([["\x1b"]]);
		await h.controller.handle({ name: "context", args: `env ${action}`, text: `/login env ${action}` });
		expect(h.screens[0]).toContain("Choose an F5 login profile");
		expect(h.screens[0]).toContain("demo · demo.example.invalid");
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
	await service.activate({ name: fixtureContextId("demo") });
	const secret = "SYNTHETIC_ENV_SECRET";
	const cancelled = harness([["\r"]]);
	await cancelled.controller.handle({
		name: "context",
		args: `env set API_TOKEN=${secret} REGION=ca`,
		text: "/login env set",
	});
	expect(cancelled.screens[0]).not.toContain(secret);
	expect((await service.listContexts())[0].env).toBeUndefined();

	const confirmed = harness([["\x1b[B", "\r"]]);
	await confirmed.controller.handle({
		name: "context",
		args: `env set API_TOKEN=${secret} REGION=ca`,
		text: "/login env set",
	});
	expect((await service.listContexts())[0].env).toEqual({ API_TOKEN: secret, REGION: "ca" });
});

test("context namespace selection distinguishes effective state from the unchanged saved default", async () => {
	stubCredentialResponses(undefined, ["runtime-only"]);
	const service = ContextService.instance;
	await saveContextFixture(service, {
		name: "demo",
		apiUrl: "https://demo.example.invalid",
		apiToken: "token-value",
		defaultNamespace: "saved-default",
	});
	await service.activate({ name: fixtureContextId("demo") });
	const h = harness([["\x1b[B", "\r"]]);
	await h.namespace.handle("runtime-only");

	expect(h.screens).toHaveLength(0);
	expect(h.ctx.showError).not.toHaveBeenCalled();
	expect(service.activeNamespace).toBe("runtime-only");
	expect(
		(await service.listContexts()).find(context => context.name === fixtureContextId("demo"))?.defaultNamespace,
	).toBe("default");
});

test("R2 inherited namespace yields to the applied context for future controller admissions", async () => {
	stubCredentialResponses(undefined, ["default"]);
	const service = ContextService.instance;
	await saveContextFixture(service, {
		name: "context-a",
		apiUrl: "https://tenant-a.example.invalid",
		apiToken: "synthetic-token",
		defaultNamespace: "ns-old",
	});
	await service.activate({ name: fixtureContextId("context-a") });
	process.env.XCSH_NAMESPACE = "ns-old";
	const saved = fs.readFileSync(join(directory, "login-profiles", `${fixtureContextId("context-a")}.json`), "utf8");
	const h = harness([]);
	await h.namespace.handle("default");
	expect(service.activeNamespace).toBe("default");
	expect(service.getStatus().activeContextNamespace).toBe("default");
	expect(captureContextExecution(Settings.instance).environment.XCSH_NAMESPACE).toBe("default");
	expect(h.ctx.showError).not.toHaveBeenCalled();
	expect(fs.readFileSync(join(directory, "login-profiles", `${fixtureContextId("context-a")}.json`), "utf8")).toBe(
		saved,
	);
	expect(process.env.XCSH_NAMESPACE).toBe("ns-old");
});

test("R1 R3 R8 explicit and guided namespace commands immediately refresh the stored editor border", async () => {
	stubCredentialResponses(undefined, ["default"]);
	const service = ContextService.instance;
	await saveContextFixture(service, {
		name: "context-a",
		apiUrl: "https://tenant-a.example.invalid",
		apiToken: "synthetic-token",
		defaultNamespace: "ns-old",
	});
	await service.activate({ name: fixtureContextId("context-a") });
	await service.validateToken();
	writeDefaultContextFixture(dirname(service.loginProfilesDir), fixtureContextId("context-a"));
	const saved = fs.readFileSync(join(directory, "login-profiles", `${fixtureContextId("context-a")}.json`), "utf8");
	for (const guided of [false, true]) {
		service.setNamespace("ns-old");
		if (guided) process.env.XCSH_NAMESPACE = "ns-old";
		const h = harness([], true);
		const ensureOnDisk = vi.fn(async () => {});
		const flush = vi.fn(async () => {});
		Object.assign(h.ctx, {
			sessionManager: { getCwd: () => directory, getSessionId: () => "test-session", ensureOnDisk, flush },
		});
		expect(h.border()).toContain("tenant-a:ns-old");
		Object.assign(h.ctx.session, {
			hasAuthenticatedXcContext: () =>
				authenticatedClassificationContext(service.getStatus(), captureContextExecution(Settings.instance)),
		});
		const selecting = executeBuiltinSlashCommand(guided ? "/namespace" : "/namespace default", {
			ctx: h.ctx,
			historyCwd: directory,
			handleBackgroundCommand() {},
		});
		if (guided) {
			await waitFor(() => h.text().includes("default · Built-in"));
			h.input("\r");
		}
		await expect(selecting).resolves.toBe(true);
		expect(h.border()).toContain("tenant-a:default");
		expect(h.border()).not.toContain("tenant-a:ns-old");
		expect(service.getStatus().activeContextNamespace).toBe("default");
		expect(ensureOnDisk).toHaveBeenCalledTimes(1);
		expect(flush).toHaveBeenCalledTimes(1);
		expect(h.ctx.showError).not.toHaveBeenCalled();
		expect(fs.readFileSync(join(directory, "login-profiles", `${fixtureContextId("context-a")}.json`), "utf8")).toBe(
			saved,
		);
		expect(JSON.parse(fs.readFileSync(service.defaultLoginProfilePath, "utf8")).id).toBe(
			fixtureContextId("context-a"),
		);
	}
});

test("R4 R11 failed namespace verification preserves auth, scope and listeners", async () => {
	const previousFetch = globalThis.fetch;
	try {
		for (const offline of [false, true]) {
			const request = vi.fn(async (_input: Parameters<typeof fetch>[0]) => {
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
			await service.activate({ name: fixtureContextId("context-a") });
			service.setNamespace("ns-old");
			await service.validateToken();
			const status = service.getStatus();
			expect(status.authStatus).toBe(offline ? "offline" : "auth_error");
			request.mockClear();
			const h = harness([]);
			const listener = vi.fn();
			ContextService.onContextChange(listener);
			try {
				await h.namespace.handle("default");
			} finally {
				ContextService.offContextChange(listener);
			}
			expect(listener).not.toHaveBeenCalled();
			expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Could not verify namespace default"));
			expect(service.getStatus()).toMatchObject({
				authStatus: status.authStatus,
				activeContextUrl: status.activeContextUrl,
				activeContextTenant: status.activeContextTenant,
				activeContextNamespace: "ns-old",
				credentialSource: "context",
			});
			expect(captureContextExecution(Settings.instance).environment.XCSH_NAMESPACE).toBe("ns-old");
			expect(request.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
				"/api/web/namespaces",
				"/api/web/namespaces/default",
			]);
		}
	} finally {
		globalThis.fetch = previousFetch;
	}
});

test("R9 repeated selection and guided cancellation preserve state; missing context fails safely", async () => {
	const service = ContextService.instance;
	expect(() => service.setNamespace("default")).toThrow("No active login profile");
	await saveContextFixture(service, {
		name: "context-a",
		apiUrl: "https://tenant-a.example.invalid",
		apiToken: "synthetic-token",
		defaultNamespace: "ns-old",
	});
	await service.activate({ name: fixtureContextId("context-a") });
	service.setNamespace("ns-old");
	const changed = vi.fn();
	ContextService.onContextChange(changed);
	try {
		await harness([]).namespace.handle("ns-old");
		await harness([["\x1b"]]).namespace.handle("");
		expect(service.activeNamespace).toBe("ns-old");
		expect(changed).not.toHaveBeenCalled();
	} finally {
		ContextService.offContextChange(changed);
	}
});

test("a changed import bundle requires another review before writing", async () => {
	const service = ContextService.instance;
	const bundleFile = join(directory, "import.json");
	const makeBundle = (key: string) =>
		JSON.stringify({
			version: 3,
			tokensMasked: false,
			profiles: [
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
	const pending = h.controller.handle({ name: "context", args: `import ${bundleFile}`, text: "/login import" });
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
	stubCredentialResponses();
	const service = ContextService.instance;
	service.validateToken = vi.fn(async () => ({ status: "connected" as const, latencyMs: 1 }));
	const h = harness([]);
	await h.controller.handle({ name: "context", args: "create", text: "/login create" });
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
	await service.activate({ name: fixtureContextId("first") });
	const before = fs.readFileSync(join(directory, "login-profiles", `${fixtureContextId("second")}.json`), "utf8");
	const h = harness([]);
	await h.controller.handle({ name: "context", args: "activate second", text: "/login activate second" });
	expect(service.getStatus().activeContextName).toBe(fixtureContextId("second"));
	expect(h.screens).toHaveLength(0);
	expect(fs.readFileSync(join(directory, "login-profiles", `${fixtureContextId("second")}.json`), "utf8")).toBe(
		before,
	);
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
	await h.controller.handle({ name: "context", args: "activate demo", text: "/login activate demo" });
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
		text: "/login delete demo --confirm",
	});
	expect(cancelled.screens[0]).toContain("Review context change");
	expect(cancelled.screens[0]).toMatch(/Permanently\s+│?\s*│?\s*removed/);
	expect((await service.listContexts()).map(context => context.name)).toContain(fixtureContextId("demo"));

	const confirmed = harness([["\x1b[B", "\r"]]);
	await confirmed.controller.handle({
		name: "context",
		args: "delete demo --confirm",
		text: "/login delete demo --confirm",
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
	fs.mkdirSync(join(getProjectDir(), ".xcsh", "login-profiles"), { recursive: true });
	fs.writeFileSync(
		join(join(getProjectDir(), ".xcsh", "login-profiles"), `${fixtureContextId("alpha-local")}.json`),
		JSON.stringify(
			savedContextFixture({
				name: "alpha-local",
				apiUrl: "https://project.example.invalid",
				apiToken: "fixture",
				defaultNamespace: "project",
			}),
		),
	);
	const h = harness([["\x1b"]]);
	await h.controller.handleGuidedSetup();
	expect(h.screens[0]).toContain("Choose an F5 login profile");
	expect(h.screens[0]).toContain("alpha · alpha.example.invalid");
	expect(h.screens[0]).toContain("zeta · zeta.example.invalid");
	expect(h.screens[0]).not.toMatch(/https:\/\/|project.example.invalid/);
	expect(h.ctx.editorContainer.addChild).not.toHaveBeenCalled();
});

test("wizard preserves rejected drafts, masks misplaced tokens, and shows each pending or failed operation once", async () => {
	const validation = Promise.withResolvers<Response>();
	const save = Promise.withResolvers<void>();
	stubCredentialResponses(validation.promise);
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
	validation.resolve(Response.json({ items: [] }));
	await waitFor(() => screen().includes("Saving profile"));
	expect(screen()).not.toMatch(/Enter: select|Review connection/);
	save.reject(new Error("Synthetic save failure"));
	await waitFor(() => screen().includes("Save failed"));
	expect(screen().match(/Save failed/g)).toHaveLength(1);
});

test("wizard cancellation writes nothing and saved editing retains unrelated fields", async () => {
	const service = ContextService.instance;
	const pending = Promise.withResolvers<Response>();
	const validate = stubCredentialResponses(pending.promise);
	const cancelled = harness([]);
	await cancelled.controller.handle({ name: "context", args: "create", text: "/login create" });
	cancelled.input("https://draft.example.test");
	cancelled.input("\r");
	cancelled.input("synthetic-token");
	cancelled.input("\r");
	await waitFor(() => validate.mock.calls.length === 1);
	cancelled.input("\x1b");
	expect(validate.mock.calls[0]?.[0]?.aborted).toBe(true);
	pending.resolve(Response.json({ items: [] }));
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
	const before = service.resolveTarget({ name: fixtureContextId("demo") });
	const editor = harness([]);
	await editor.controller.handle({ name: "context", args: "edit demo", text: "/login edit demo" });
	editor.input("\r");
	expect(editor.text()).not.toContain("synthetic-original");
	editor.input("\r");
	await waitFor(() => editor.invalidateIntegration.mock.calls.length > 0);
	expect(service.activeTarget).toBeNull();
	const after = service.resolveTarget({ name: fixtureContextId("demo") });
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
	const validate = stubCredentialResponses();
	const h = harness([]);
	await h.controller.handle({ name: "context", args: "edit demo", text: "/login edit demo" });
	h.input("\x15");
	h.input("https://replacement.example.invalid");
	h.input("\r");
	h.input("\r");
	expect(h.text()).toContain("API token is required");
	expect(validate).not.toHaveBeenCalled();
	h.input("\x1b");
	expect(service.resolveTarget({ name: fixtureContextId("demo") }).apiUrl).toBe("https://demo.example.invalid");
});

test("save and activate retries only activation after partial failure", async () => {
	stubCredentialResponses();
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
	await h.controller.handle({ name: "context", args: "create", text: "/login create" });
	h.input("https://draft.example.test");
	h.input("\r");
	h.input("synthetic-token");
	h.input("\r");
	await waitFor(() => h.text().includes("Save failed"));
	const [draft] = await service.listContexts();
	const file = service.targetPath({ name: draft!.name });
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
	const agentDir = join(directory, "agent");
	Object.assign(h.ctx.session, {
		settings: { getAgentDir: () => agentDir },
	});
	Object.assign(h.ctx, { sessionManager: SessionManager.create(cwd, join(directory, "sessions")) });
	await h.controller.handle({ name: "context", args: "create", text: "/login create" });
	h.input("https://waf.example.test");
	h.input("\r");
	h.input(syntheticToken);
	expect(h.text()).not.toContain(syntheticToken);
	return { ...h, remembered: () => recentTenantSelections(cwd, agentDir)[0] };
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
			scope: { kind: "operating" },
			target: { name: ContextService.instance.activeTarget!.name },

			origin: "https://waf.example.test",
		});
		const pending = wafApi()();
		expect(requests).toEqual([DELEGATED_ACCESS_STANDARD_PATH, WHOAMI_PATH]);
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
			DELEGATED_ACCESS_STANDARD_PATH,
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
		const target = { name: fixtureContextId("before") } as const;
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
		await service.activate({ name: fixtureContextId("other") });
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

test("an ephemeral session gives an actionable error before trying to switch tenants", async () => {
	const h = harness([]);
	await TenantSelectionController.for(h.ctx).handle("");
	expect(h.ctx.showError).toHaveBeenCalledWith(
		"Tenant switching requires a saved session. Restart xcsh without --no-session.",
	);
	expect(h.screens).toEqual([]);
});

test("context and tenant share the initial discovery page and cancel without a handoff", async () => {
	const service = ContextService.instance;
	const profile = await service.createContext({
		apiUrl: "https://operator.example.test",
		apiToken: "synthetic-delegation-key",
		delegatedAccess: true,
		defaultNamespace: "default",
	});
	const switchTenantContext = vi.fn(async () => {});
	const h = harness([["\u001b"], ["\u001b"]]);
	const sessionManager = SessionManager.create(getProjectDir(), join(directory, "sessions"));
	Object.assign(h.ctx, { switchTenantContext, sessionManager });
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async input =>
		new URL(String(input)).pathname === DELEGATED_ACCESS_STANDARD_PATH
			? Response.json({ state: "AS_SUBSCRIBED" })
			: Response.json({
					access_config: [{ name: "id-Alpha", link: { name: "alpha" } }],
					next_page: "second",
				})) as typeof globalThis.fetch);
	const discoveryCalls = () =>
		fetch.mock.calls.filter(([input]) => String(input).includes("/managed_tenants_by_user")).length;
	try {
		await h.controller.handle({
			name: "context",
			args: `activate ${profile.name}`,
			text: `/login activate ${profile.name}`,
		});
		expect(discoveryCalls()).toBe(1);
		expect(h.screens[0]).toContain("Operating tenant");
		expect(h.screens[0]).toContain("alpha");
		expect(h.screens[0]).toContain("Next page");
		expect(service.activeTarget).toBeNull();

		await service.activate(profile.name);
		await TenantSelectionController.for(h.ctx).handle("");
		expect(discoveryCalls()).toBe(2);
		expect(h.screens[1]).toBe(h.screens[0]);
		expect(switchTenantContext).not.toHaveBeenCalled();
	} finally {
		fetch.mockRestore();
		await sessionManager.close();
	}
});

test.each(["operating", "managed"] as const)(
	"%s selection uses the chosen scope after successful delegation discovery",
	async kind => {
		const service = ContextService.instance;
		const profile = await service.createContext({
			apiUrl: "https://operator.example.test",
			apiToken: "synthetic-operating-key",
			defaultNamespace: "default",
		});
		const target = { name: profile.name };
		const original = service.reviewTarget(target).raw;
		const h = harness([[]]);
		const switchTenantContext = vi.fn(async () => {});
		Object.assign(h.ctx, { switchTenantContext });
		const fixtureFetch = async (input: Parameters<typeof fetch>[0]) =>
			new URL(String(input)).pathname === DELEGATED_ACCESS_STANDARD_PATH
				? Response.json({ state: "AS_SUBSCRIBED" })
				: Response.json({ access_config: [{ name: "example-alpha-id", link: { name: "alpha" } }] });
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(Object.assign(fixtureFetch, { preconnect: () => {} }));
		try {
			const selecting = TenantSelectionController.for(h.ctx).applyProfile(service, target);
			await waitFor(() => h.text().includes("alpha"));
			if (kind === "managed") h.input("\x1b[B");
			h.input("\r");
			expect(await selecting).toBe(true);
			const scope = kind === "managed" ? { kind, routeName: "alpha", tenantId: "example-alpha-id" } : { kind };
			expect(switchTenantContext).toHaveBeenLastCalledWith({
				target,
				scope,
				expectedOrigin: profile.apiUrl,
				showOverview: true,
			});
			expect(service.reviewTarget(target).raw).toBe(original);
		} finally {
			fetch.mockRestore();
		}
	},
);

test("discovery failure and confirmed empty inventory leave the operating tenant usable", async () => {
	const service = ContextService.instance;
	const profile = await service.createContext({
		apiUrl: "https://operator.example.test",
		apiToken: "synthetic-delegation-key",
		delegatedAccess: true,
		defaultNamespace: "default",
	});
	const switchTenantContext = vi.fn(async () => {});
	const h = harness([]);
	Object.assign(h.ctx, { switchTenantContext });
	let denied = true;
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async input => {
		if (new URL(String(input)).pathname === DELEGATED_ACCESS_STANDARD_PATH)
			return Response.json({ state: "AS_SUBSCRIBED" });
		return denied ? new Response(null, { status: 403 }) : Response.json({ access_config: [] });
	}) as typeof globalThis.fetch);
	try {
		const controller = TenantSelectionController.for(h.ctx);
		const target = { name: profile.name };
		expect(await controller.applyProfile(service, target)).toBe(true);
		expect(h.screens).toHaveLength(0);
		expect(switchTenantContext).toHaveBeenLastCalledWith({
			target,
			expectedOrigin: profile.apiUrl,
			showOverview: true,
			scope: { kind: "operating" },
			statusMessage: expect.stringContaining("discovery was denied"),
		});

		denied = false;
		expect(await controller.applyProfile(service, target)).toBe(true);
		expect(h.screens).toHaveLength(0);
		expect(switchTenantContext).toHaveBeenLastCalledWith({
			target,
			expectedOrigin: profile.apiUrl,
			showOverview: true,
			scope: { kind: "operating" },
		});
	} finally {
		fetch.mockRestore();
	}
});

test("tenant routes require a unique live match and Tab pins the immutable ID", async () => {
	const service = ContextService.instance;
	const profile = await service.createContext({
		apiUrl: "https://operator.example.test",
		apiToken: "synthetic-delegation-key",
		delegatedAccess: true,
		defaultNamespace: "default",
	});
	await service.activate(profile.name);
	const switchTenantContext = vi.fn(async () => {});
	const h = harness([]);
	const sessionManager = SessionManager.create(getProjectDir(), join(directory, "sessions"));
	Object.assign(h.ctx, { switchTenantContext, sessionManager });
	const controller = TenantSelectionController.for(h.ctx);
	let id = "Alpha-1";
	let ambiguous = false;
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async input => {
		const url = new URL(String(input));
		if (url.pathname === DELEGATED_ACCESS_STANDARD_PATH) return Response.json({ state: "AS_SUBSCRIBED" });
		if (url.pathname.endsWith("/managed_tenants_by_user")) {
			const second = url.searchParams.has("page_start");
			return Response.json({
				access_config: [{ name: second ? "Other" : id, link: { name: "alpha" } }],
				next_page: ambiguous && !second ? "second" : undefined,
			});
		}
		return Response.json({ items: [] });
	}) as typeof globalThis.fetch);
	try {
		expect(controller.available).toBe(false);
		controller.refreshAvailability();
		await waitFor(() => controller.available);
		expect(await controller.complete("al")).toEqual([
			{ label: "alpha", value: "alpha@Alpha-1", description: "Alpha-1", unselectedEnter: "submit-typed" },
		]);

		id = "example-Alpha-2";
		await controller.handle("alpha@Alpha-1");
		expect(h.ctx.showError).toHaveBeenLastCalledWith(expect.stringContaining("route changed"));
		expect(switchTenantContext).not.toHaveBeenCalled();

		ambiguous = true;
		await controller.handle("alpha");
		expect(h.ctx.showError).toHaveBeenLastCalledWith(expect.stringContaining("ambiguous"));
		expect(switchTenantContext).not.toHaveBeenCalled();

		ambiguous = false;
		await controller.handle("alpha");
		expect(switchTenantContext).toHaveBeenCalledTimes(1);
		expect(switchTenantContext).toHaveBeenLastCalledWith(
			expect.objectContaining({
				scope: { kind: "managed", routeName: "alpha", tenantId: "example-Alpha-2" },
			}),
		);
		await controller.handle("--operating");
		expect(switchTenantContext).toHaveBeenCalledTimes(1);
		expect(h.ctx.showStatus).toHaveBeenLastCalledWith("Already using this tenant.");
	} finally {
		controller.dispose();
		fetch.mockRestore();
		await sessionManager.close();
	}
});

test("tenant completion started before a scope handoff cannot populate the replacement editor", async () => {
	const service = ContextService.instance;
	const profile = await service.createContext({
		apiUrl: "https://operator.example.test",
		apiToken: "synthetic-delegation-key",
		delegatedAccess: true,
		defaultNamespace: "default",
	});
	await service.activate(profile.name);
	const h = harness([]);
	const sessionManager = SessionManager.create(getProjectDir(), join(directory, "sessions"));
	Object.assign(h.ctx, { switchTenantContext: vi.fn(async () => {}), sessionManager });
	const controller = TenantSelectionController.for(h.ctx);
	const pendingSearch = Promise.withResolvers<Response>();
	const searchStarted = Promise.withResolvers<void>();
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async input => {
		const url = new URL(String(input));
		if (url.pathname === DELEGATED_ACCESS_STANDARD_PATH) return Response.json({ state: "AS_SUBSCRIBED" });
		if (url.searchParams.get("search_keyword") === "al") {
			searchStarted.resolve();
			return pendingSearch.promise;
		}
		if (url.pathname.endsWith("/managed_tenants_by_user"))
			return Response.json({ access_config: [{ name: "example-Alpha-ID", link: { name: "alpha" } }] });
		return Response.json({ items: [{ name: "default", tenant: "example-Alpha-ID" }] });
	}) as typeof globalThis.fetch);
	try {
		controller.refreshAvailability();
		await waitFor(() => controller.available);
		const completion = controller.complete("al");
		await searchStarted.promise;
		const staged = await service.prepareTenantContext(
			{ name: profile.name },
			{ kind: "managed", routeName: "alpha", tenantId: "example-Alpha-ID" },
			getProjectDir(),
			profile.apiUrl,
		);
		staged.commit();
		pendingSearch.resolve(Response.json({ access_config: [{ name: "example-Alpha-ID", link: { name: "alpha" } }] }));
		expect(await completion).toBeNull();
		expect(controller.available).toBe(false);
	} finally {
		pendingSearch.resolve(new Response(null, { status: 500 }));
		controller.dispose();
		fetch.mockRestore();
		await sessionManager.close();
	}
});

test("typing /tenant rechecks a failed startup probe and exposes command discovery after recovery", async () => {
	const service = ContextService.instance;
	const profile = await service.createContext({
		apiUrl: "https://operator.example.test",
		apiToken: "synthetic-delegation-key",
		defaultNamespace: "default",
	});
	await service.activate(profile.name);
	const h = harness([[]]);
	const sessionManager = SessionManager.create(getProjectDir(), join(directory, "sessions"));
	Object.assign(h.ctx, { switchTenantContext: vi.fn(async () => {}), sessionManager });
	const controller = TenantSelectionController.for(h.ctx);
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(new Response(null, { status: 503 }))
		.mockResolvedValueOnce(Response.json({ state: "AS_SUBSCRIBED" }))
		.mockResolvedValueOnce(Response.json({ access_config: [{ name: "example-Alpha-ID", link: { name: "alpha" } }] }));
	try {
		controller.refreshAvailability();
		expect(controller.available).toBe(false);
		const selecting = controller.handle("");
		await waitFor(() => controller.available && h.text().includes("alpha"));
		h.input("\x1b");
		await selecting;
		expect(h.ctx.switchTenantContext).not.toHaveBeenCalled();
		expect(controller.available).toBe(true);
	} finally {
		controller.dispose();
		fetch.mockRestore();
		await sessionManager.close();
	}
});

test("Support-only profile ignores a stale saved flag and rejects typed and completed tenant commands", async () => {
	const service = ContextService.instance;
	const profile = await service.createContext({
		apiUrl: "https://operator.example.test",
		apiToken: "synthetic-support-key",
		defaultNamespace: "default",
		delegatedAccess: true,
	});
	await service.activate(profile.name);
	const h = harness([]);
	const sessionManager = SessionManager.create(getProjectDir(), join(directory, "sessions"));
	Object.assign(h.ctx, { switchTenantContext: vi.fn(async () => {}), sessionManager });
	const controller = TenantSelectionController.for(h.ctx);
	const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ state: "AS_NONE" }));
	try {
		await controller.handle("");
		expect(controller.available).toBe(false);
		expect(await controller.complete("")).toBeNull();
		expect(h.screens).toHaveLength(0);
		expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Standard is inactive"));
		expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
			DELEGATED_ACCESS_STANDARD_PATH,
		]);
	} finally {
		controller.dispose();
		fetch.mockRestore();
		await sessionManager.close();
	}
});

test("an obsolete credential result cannot enable tenant switching after profile rotation", async () => {
	const service = ContextService.instance;
	const profile = await service.createContext({
		apiUrl: "https://operator.example.test",
		apiToken: "old-key",
		defaultNamespace: "default",
	});
	const target = { name: profile.name };
	await service.activate(target);
	const h = harness([]);
	const sessionManager = SessionManager.create(getProjectDir(), join(directory, "sessions"));
	Object.assign(h.ctx, { switchTenantContext: vi.fn(async () => {}), sessionManager });
	const controller = TenantSelectionController.for(h.ctx);
	const started = Promise.withResolvers<void>();
	const delayed = Promise.withResolvers<Response>();
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
		if (new Headers(init?.headers).get("Authorization") === "APIToken new-key")
			return Response.json({ state: "AS_NONE" });
		if (new URL(String(input)).pathname === DELEGATED_ACCESS_STANDARD_PATH)
			return Response.json({ state: "AS_SUBSCRIBED" });
		started.resolve();
		return delayed.promise;
	}) as typeof globalThis.fetch);
	try {
		const selecting = controller.handle("");
		await started.promise;
		const { raw } = service.reviewTarget(target);
		await service.saveTarget(target, { ...profile, apiToken: "new-key" }, raw);
		await service.activate(target);
		controller.refreshAvailability();
		delayed.resolve(Response.json({ access_config: [{ name: "alpha-1", link: { name: "alpha" } }] }));
		await selecting;
		expect(controller.available).toBe(false);
		expect(h.screens).toHaveLength(0);
		expect(h.ctx.switchTenantContext).not.toHaveBeenCalled();
		expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("active profile changed"));
	} finally {
		delayed.resolve(new Response(null, { status: 500 }));
		controller.dispose();
		fetch.mockRestore();
		await sessionManager.close();
	}
});
