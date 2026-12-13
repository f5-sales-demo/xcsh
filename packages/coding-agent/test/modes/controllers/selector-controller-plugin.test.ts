import { expect, it, vi } from "bun:test";
import type { IntegrationSetupPlan } from "../../../src/integrations";
import type { DashboardPlugin } from "../../../src/modes/components/plugins/types";
import { catalogCoversSetup, runDashboardPluginSetup } from "../../../src/modes/controllers/dashboard-plugin-setup";
import type { InteractiveModeContext } from "../../../src/modes/types";

const steps = [
	{ kind: "install" as const, argv: ["fixture", "install"], timeoutMs: 1000 },
	{ kind: "login" as const, argv: ["fixture", "login"], timeoutMs: 1000 },
];
const plan: IntegrationSetupPlan = {
	steps,
	pluginDependencies: [],
	requiredEnvironment: [],
	profileFields: [],
	verification: [],
};
const plugin: DashboardPlugin = {
	id: "fixture@catalog",
	name: "fixture",
	source: "marketplace",
	scope: "user",
	version: "1",
	catalogVersion: "1",
	installPath: "/fixture",
	installed: true,
	enabled: true,
	hasUpdate: false,
	lifecycle: {
		mode: "integrated",
		integrations: ["fixture"],
		requirements: [],
		setupRequired: true,
		collectedData: [],
		pluginDependencies: [],
		setupEffects: steps.map(step => ({ description: step.kind, kind: step.kind, argv: step.argv })),
	},
};

it("binds prepared commands, version and execution order to the catalog effects", () => {
	expect(catalogCoversSetup(plugin, { ...plan, steps: steps.slice(1) })).toBe(true);
	expect(catalogCoversSetup(plugin, { ...plan, steps: [...steps].reverse() })).toBe(false);
	expect(catalogCoversSetup(plugin, { ...plan, steps: [{ ...steps[0], argv: ["different"] }] })).toBe(false);
	expect(catalogCoversSetup({ ...plugin, version: "old" }, plan)).toBe(false);
	expect(catalogCoversSetup(plugin, { ...plan, requiredEnvironment: ["UNREVIEWED"] })).toBe(false);
});

it("resumes a cancelled sign-in on the same installed copy and verifies readiness", async () => {
	let installed = false;
	let authenticated = false;
	const remaining = {
		...plan,
		steps: [
			{ ...steps[0], isSatisfied: async () => installed },
			{ ...steps[1], isSatisfied: async () => authenticated },
		],
	};
	const handle = {
		id: "fixture",
		name: "Fixture",
		setupPlan: remaining,
		invalidate: vi.fn(),
		get: async () => ({ state: authenticated ? "ready" : "setup_required" }),
		verifyAfterSetup: vi.fn(async () => ({ state: "ready" })),
	};
	const registrations = vi.fn(() => [handle]);
	const ctx = {
		session: { extensionRunner: { getAllRegisteredIntegrations: registrations } },
		settings: { get: () => undefined },
		refreshSlashCommandState: vi.fn(async () => {}),
		ui: { stop: vi.fn(), start: vi.fn(), requestRender: vi.fn() },
		showHookCustom: vi.fn(),
	};
	const calls: string[] = [];
	const run = () =>
		runDashboardPluginSetup(
			ctx as unknown as InteractiveModeContext,
			plugin,
			new AbortController().signal,
			() => {},
			async step => {
				calls.push(step.kind);
				if (step.kind === "install") installed = true;
				else if (calls.length === 2) return 1;
				else authenticated = true;
				return 0;
			},
		);
	await expect(run()).rejects.toThrow("login step failed");
	await run();
	expect(calls).toEqual(["install", "login", "login"]);
	expect(registrations).toHaveBeenCalledWith(plugin.installPath);
	expect(handle.verifyAfterSetup).toHaveBeenCalledTimes(1);
	expect(ctx.ui.stop).toHaveBeenCalledTimes(2);
	expect(ctx.ui.start).toHaveBeenCalledTimes(2);
	expect(ctx.showHookCustom).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32").each([
	["Escape", "\x1b"],
	["Ctrl+C", "\x03"],
])(
	"returns the terminal to the dashboard after %s interrupts a live login",
	async (_name, key) => {
		const module = new URL("../../../src/modes/controllers/dashboard-plugin-setup.ts", import.meta.url).pathname;
		const child = `
			import { runDashboardPluginSetup } from ${JSON.stringify(module)};
			const step = { kind: "login", argv: [process.execPath, "-e", "console.log('LOGIN_PROMPT'); setInterval(()=>{}, 1000)"], timeoutMs: 2500 };
			const plan = { steps: [step], pluginDependencies: [], requiredEnvironment: [], profileFields: [], verification: [] };
			const handle = {id: "fixture", name: "Fixture", setupPlan: plan, invalidate() {}, get: async () => ({state:"setup_required"})};
			const plugin = ${JSON.stringify(plugin)};
			plugin.lifecycle.setupEffects = [{ description: "Sign in", ...step }];
			process.stdin.setRawMode(true);
			const ui = { stop() { process.stdin.setRawMode(false); }, start() { process.stdin.setRawMode(true); }, requestRender() {} };
			const ctx = { settings: {get() {}}, ui, refreshSlashCommandState: async () => {}, session: {extensionRunner: {getAllRegisteredIntegrations: () => [handle]}} };
			try { await runDashboardPluginSetup(ctx, plugin, new AbortController().signal, () => {}); }
			catch { if (process.stdin.isRaw) console.log("DASHBOARD_RESTORED"); }
			process.exit(0);
		`;
		let output = "";
		const prompt = Promise.withResolvers<void>();
		const proc = Bun.spawn([process.execPath, "-e", child], {
			signal: AbortSignal.timeout(8000),
			terminal: {
				data(_term, bytes) {
					output += Buffer.from(bytes).toString();
					if (output.includes("LOGIN_PROMPT")) prompt.resolve();
				},
			},
		});
		try {
			await Promise.race([
				prompt.promise,
				proc.exited.then(() => {
					throw new Error("Login exited before prompt");
				}),
			]);
			const sent = performance.now();
			proc.terminal!.write(key);
			await proc.exited;
			expect(output).toContain("DASHBOARD_RESTORED");
			expect(performance.now() - sent).toBeLessThan(2000);
		} finally {
			proc.kill();
			proc.terminal?.close();
		}
	},
	12_000,
);
