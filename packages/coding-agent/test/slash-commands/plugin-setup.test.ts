import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerLocales } from "@f5-sales-demo/pi-utils";
import { _resetSettingsForTest, Settings } from "../../src/config/settings";
import { locales } from "../../src/locales/index";
import { initTheme } from "../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../src/modes/types";
import { ContextService } from "../../src/services/xcsh-context";
import { executeBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";
import { fixtureContextId, saveContextFixture } from "../context-fixture";

registerLocales(locales);
beforeAll(() => initTheme());
let contextDirectory = "";

beforeEach(async () => {
	contextDirectory = mkdtempSync(join(tmpdir(), "xcsh-plugin-setup-context-"));
	ContextService._resetForTest();
	_resetSettingsForTest();
	await Settings.init({ inMemory: true });
	ContextService.init(contextDirectory);
});

afterEach(() => {
	ContextService._resetForTest();
	_resetSettingsForTest();
	rmSync(contextDirectory, { recursive: true, force: true });
});

describe("/plugins setup", () => {
	it("directs slash-command doctor users to the supported CLI instead of showing marketplace inventory", async () => {
		const showStatus = vi.fn();
		const showError = vi.fn();
		const ctx = {
			editor: { setText: vi.fn() },
			sessionManager: { getCwd: () => "/tmp" },
			showStatus,
			showError,
		} as unknown as InteractiveModeContext;

		expect(await executeBuiltinSlashCommand("/plugins doctor kvm", { ctx, handleBackgroundCommand() {} })).toBe(true);
		expect(showError).toHaveBeenCalledWith("Plugin health checks are CLI-only; run xcsh plugin doctor.", {
			plugin: true,
		});
		expect(showStatus).not.toHaveBeenCalled();
	});

	it("uses an active session context before opening the guided Platform wizard", async () => {
		const children: unknown[] = [];
		const setFocus = vi.fn();
		const verifyAfterSetup = vi.fn(async () => ({ state: "ready" as const }));
		const plan = {
			pluginDependencies: [],
			requiredEnvironment: ["XCSH_API_URL", "XCSH_API_TOKEN", "XCSH_TENANT"],
			profileFields: [],
			steps: [],
			verification: [],
			guidedAction: { kind: "context_wizard" as const },
		};
		const activeEnvironment = {
			XCSH_API_URL: "https://tenant.example.com",
			XCSH_API_TOKEN: "secret-token",
			XCSH_TENANT: "tenant",
		};
		await saveContextFixture(ContextService.instance, {
			name: "active-context",
			apiUrl: activeEnvironment.XCSH_API_URL,
			apiToken: activeEnvironment.XCSH_API_TOKEN,
			defaultNamespace: "demo",
			env: { XCSH_TENANT: activeEnvironment.XCSH_TENANT },
		});
		await ContextService.instance.activate({ name: fixtureContextId("active-context"), source: "global" });
		const showStatus = vi.fn();
		const ctx = {
			editor: { addToHistory: vi.fn(), setText: vi.fn() },
			editorContainer: { clear: vi.fn(), addChild: vi.fn((child: unknown) => children.push(child)) },
			ui: { setFocus, requestRender: vi.fn(), terminal: { rows: 24 } },
			settings: Settings.instance,
			sessionManager: { getCwd: () => "/tmp" },
			session: {
				extensionRunner: {
					getAllRegisteredIntegrations: () => [
						{
							id: "platform",
							name: "F5 Distributed Cloud Platform",
							plugin: "platform",
							setupPlan: plan,
							get: async () => ({ state: "setup_required" as const, reason: "not_authenticated" as const }),
							invalidate: vi.fn(),
							verifyAfterSetup,
						},
					],
				},
			},
			showHookCustom: vi.fn(async () => false),
			showStatus,
			showError: vi.fn(),
		} as unknown as InteractiveModeContext;

		expect(await executeBuiltinSlashCommand("/plugins setup platform", { ctx, handleBackgroundCommand() {} })).toBe(
			true,
		);
		expect(verifyAfterSetup).toHaveBeenCalledWith(plan);
		expect(ctx.showHookCustom).not.toHaveBeenCalled();
		expect(children).toEqual([]);
		expect(setFocus).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenCalledWith("platform: ready (setup is not required)", { plugin: true });
	});

	it("opens the native context wizard for a guided Platform setup without a no-op review", async () => {
		const children: unknown[] = [];
		const setFocus = vi.fn();
		let hookResult: Promise<unknown> | undefined;
		const showHookCustom = vi.fn(
			(factory: (ui: unknown, theme: unknown, keys: unknown, done: (result: unknown) => void) => unknown) => {
				const completion = Promise.withResolvers<unknown>();
				hookResult = completion.promise;
				const child = factory({ requestRender: vi.fn(), terminal: { rows: 24 } }, {}, {}, completion.resolve);
				children.push(child);
				setFocus(child);
				return completion.promise;
			},
		);
		const showError = vi.fn();
		const plan = {
			pluginDependencies: [],
			requiredEnvironment: ["XCSH_API_URL", "XCSH_API_TOKEN", "XCSH_TENANT"],
			profileFields: [],
			steps: [],
			verification: [],
			guidedAction: { kind: "context_wizard" as const },
		};
		const ctx = {
			editor: { addToHistory: vi.fn(), setText: vi.fn() },
			editorContainer: { clear: vi.fn(), addChild: vi.fn((child: unknown) => children.push(child)) },
			ui: { setFocus, requestRender: vi.fn(), terminal: { rows: 24 } },
			settings: { get: vi.fn(() => undefined) },
			sessionManager: { getCwd: () => "/tmp" },
			session: {
				extensionRunner: {
					getAllRegisteredIntegrations: () => [
						{
							id: "platform",
							name: "F5 Distributed Cloud Platform",
							plugin: "platform",
							setupPlan: plan,
							get: async () => ({ state: "setup_required" as const, reason: "not_authenticated" as const }),
							invalidate() {},
							verifyAfterSetup: vi.fn(),
						},
					],
				},
			},
			showHookCustom,
			showStatus: vi.fn(),
			showError,
		} as unknown as InteractiveModeContext;

		expect(await executeBuiltinSlashCommand("/plugins setup platform", { ctx, handleBackgroundCommand() {} })).toBe(
			true,
		);
		expect(showHookCustom).toHaveBeenCalledTimes(1);
		expect(showError.mock.calls).toEqual([]);
		expect(children.at(-1)?.constructor.name).toBe("ContextAddWizard");
		expect(setFocus).toHaveBeenCalledWith(children.at(-1));
		(children.at(-1) as { handleInput(input: string): void }).handleInput("\x1b");
		await expect(hookResult).resolves.toBeUndefined();
		expect(ContextService.instance.inspectChoices(contextDirectory).choices).toHaveLength(0);
		expect(ContextService.instance.getStatus().activeContextName).toBeNull();
		expect(showError).not.toHaveBeenCalled();
	});
});
