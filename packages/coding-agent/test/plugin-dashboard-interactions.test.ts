import { beforeAll, describe, expect, it, vi } from "bun:test";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { registerLocales } from "@f5-sales-demo/pi-utils";
import { locales } from "../src/locales/index";
import { PluginDashboard } from "../src/modes/components/plugins/plugin-dashboard";
import type {
	DashboardPlugin,
	PluginDashboardOperations,
	PluginDashboardState,
} from "../src/modes/components/plugins/types";
import { getThemeByName, setSymbolPreset, setThemeInstance } from "../src/modes/theme/theme";

beforeAll(async () => {
	registerLocales(locales);
	setThemeInstance((await getThemeByName("xcsh-dark"))!);
	await setSymbolPreset("unicode");
});

function plugin(overrides: Partial<DashboardPlugin> & { id: string; name: string }): DashboardPlugin {
	return {
		source: "marketplace",
		marketplace: "catalog",
		installed: false,
		enabled: false,
		hasUpdate: false,
		...overrides,
	};
}

function state(items: DashboardPlugin[], activeTab: "all" | "recommended" | "updates" = "all") {
	const tabs = [
		{ id: "all" as const, label: "All", count: items.length },
		{
			id: "recommended" as const,
			label: "Recommended",
			count: items.filter(item => item.recommended && !item.installed).length,
		},
		{ id: "updates" as const, label: "Updates", count: items.filter(item => item.hasUpdate).length },
	];
	const activeTabIndex = tabs.findIndex(tab => tab.id === activeTab);
	const visible = items.filter(item => {
		if (activeTab === "recommended") return item.recommended && !item.installed;
		if (activeTab === "updates") return item.hasUpdate;
		return true;
	});
	return {
		tabs,
		activeTabIndex,
		allPlugins: items,
		tabFiltered: visible,
		searchFiltered: visible,
		searchQuery: "",
		selectedIndex: 0,
		scrollOffset: 0,
		notice: null,
		loading: false,
		loadError: null,
	} satisfies PluginDashboardState;
}

function create(
	items: DashboardPlugin[],
	activeTab: "all" | "recommended" | "updates" = "all",
	operations: Partial<PluginDashboardOperations> = {},
	rows = 24,
) {
	return PluginDashboard.createForTest(state(items, activeTab), { rows: () => rows, operations });
}

function text(dashboard: PluginDashboard, columns = 100): string {
	return Bun.stripANSI(dashboard.render(columns).join("\n"));
}

describe("PluginDashboard interaction contract", () => {
	it("uses Escape for back and only advertises paging when details overflow", () => {
		let rows = 40;
		const dashboard = PluginDashboard.createForTest(
			state([plugin({ id: "alpha@catalog", name: "alpha", description: "Long description. ".repeat(100) })]),
			{ rows: () => rows },
		);
		const close = vi.fn();
		dashboard.onClose = close;
		dashboard.handleInput("\x1bOQ");
		expect(text(dashboard)).not.toContain("PgUp/PgDn");
		expect(text(dashboard)).not.toContain("Enter:");
		expect(text(dashboard)).not.toContain("Up/Down:");
		dashboard.handleInput("\x03");
		expect(text(dashboard)).toContain("Plugin details");
		expect(close).not.toHaveBeenCalled();
		rows = 20;
		expect(text(dashboard, 60)).toContain("PgUp/PgDn: more details");
		dashboard.handleInput("\x1b");
		expect(text(dashboard)).toContain("Plugin manager");
		dashboard.handleInput("\x03");
		expect(close).not.toHaveBeenCalled();
		dashboard.handleInput("\x1b");
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("uses the shared input for spaces, Unicode, paste, and normal editing", () => {
		const dashboard = create([
			plugin({ id: "cloud-tools@catalog", name: "cloud-tools", displayName: "Cloud 工具 suite" }),
		]);
		dashboard.handleInput("cloud ");
		dashboard.handleInput("\x1b[200~工具\x1b[201~");
		expect(text(dashboard)).toContain("cloud 工具");
		dashboard.handleInput("\x1b[D");
		dashboard.handleInput("\x7f");
		expect(text(dashboard)).toContain("cloud 具");
	});

	it("opens details with F2 without immediately mutating the plugin", () => {
		const install = vi.fn(async () => {});
		const dashboard = create([plugin({ id: "alpha@catalog", name: "alpha" })], "all", { install });
		dashboard.handleInput("\x1bOQ");
		expect(install).not.toHaveBeenCalled();
		expect(text(dashboard)).toContain("Plugin details");
		expect(text(dashboard)).toContain("Install in project scope");
	});

	it("distinguishes duplicate catalog names by marketplace source", () => {
		const dashboard = create([
			plugin({ id: "kvm@first-catalog", name: "kvm", marketplace: "first-catalog" }),
			plugin({ id: "kvm@second-catalog", name: "kvm", marketplace: "second-catalog" }),
		]);
		const rendered = text(dashboard);
		expect(rendered).toContain("kvm · first-catalog");
		expect(rendered).toContain("kvm · second-catalog");
	});

	it("exposes setup-managed state and prepares setup from installed details", async () => {
		const dashboard = create(
			[
				plugin({
					id: "kvm@catalog",
					name: "kvm",
					installed: true,
					enabled: true,
					scope: "user",
					lifecycle: {
						mode: "integrated",
						integrations: ["kvm"],
						requirements: [],
						setupRequired: true,
						collectedData: [],
						pluginDependencies: ["platform"],
					},
				}),
			],
			"all",
		);
		const prepareSetup = vi.fn();
		dashboard.onSetup = prepareSetup;
		expect(text(dashboard)).toContain("Finish setup");
		dashboard.handleInput("\x1bOQ");
		expect(text(dashboard)).toContain("Finish setup");
		expect(text(dashboard)).toContain("Status: Finish setup");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		expect(prepareSetup).toHaveBeenCalledWith(
			expect.objectContaining({ id: "kvm@catalog", scope: "user" }),
			expect.any(AbortSignal),
			expect.any(Function),
			false,
		);
	});

	it("offers project scope from Details and binds it to the installation", async () => {
		const item = plugin({ id: "alpha@catalog", name: "alpha" });
		const install = vi.fn(async () => {});
		const dashboard = create([item], "all", { install });
		dashboard.handleInput("\x1bOQ");
		dashboard.handleInput("\x1b[B");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		expect(install).toHaveBeenCalledWith(item, "project");
	});

	it("shows the complete dependency plan in the row and Details", () => {
		const dashboard = create([
			plugin({
				id: "zoom@catalog",
				name: "zoom",
				dependencyPlan: [
					{ pluginId: "xorg@catalog", version: "1.0.1", scope: "user", dependency: true },
					{ pluginId: "zoom@catalog", version: "1.0.1", scope: "user", dependency: false },
				],
			}),
		]);
		expect(text(dashboard)).toContain("Dependencies: xorg");
		dashboard.handleInput("\x1bOQ");
		expect(text(dashboard)).toContain("Dependency install order: xorg@catalog@1.0.1 → zoom@catalog@1.0.1");
	});

	it("states when reviewed setup runs automatically during installation", () => {
		const dashboard = create([
			plugin({
				id: "kvm@catalog",
				name: "kvm",
				lifecycle: {
					mode: "integrated",
					integrations: ["kvm"],
					requirements: ["Terraform CLI"],
					setupRequired: true,
					setupAuthorization: "install",
					collectedData: [],
					pluginDependencies: [],
				},
			}),
		]);
		expect(text(dashboard)).toContain("Review setup after installation");
		expect(text(dashboard)).toContain("Terraform CLI");
	});

	it("starts install-authorized setup after a successful interactive installation", async () => {
		const available = plugin({
			id: "kvm@catalog",
			name: "kvm",
			catalogVersion: "2.0.0",
			lifecycle: {
				mode: "integrated",
				integrations: ["kvm"],
				requirements: ["Terraform CLI"],
				setupRequired: true,
				setupAuthorization: "install",
				collectedData: [],
				pluginDependencies: [],
			},
		});
		const install = vi.fn(async () => {});
		const load = vi
			.fn<() => Promise<DashboardPlugin[]>>()
			.mockResolvedValueOnce([available])
			.mockResolvedValue([{ ...available, installed: true, enabled: true, scope: "user", version: "2.0.0" }]);
		const dashboard = create([available], "all", {
			install,
			load,
		});
		const prepareSetup = vi.fn();
		dashboard.onSetup = prepareSetup;

		dashboard.handleInput("\r");
		dashboard.handleInput("\r");
		await Bun.sleep(0);

		expect(install).toHaveBeenCalledTimes(1);
		expect(prepareSetup).toHaveBeenCalledTimes(1);
		expect(prepareSetup).toHaveBeenCalledWith(
			expect.objectContaining({ id: available.id, scope: "user" }),
			expect.any(AbortSignal),
			expect.any(Function),
			false,
		);
	});

	it("includes dependency plans in recommended bulk review", () => {
		const dashboard = create(
			[
				plugin({
					id: "zoom@catalog",
					name: "zoom",
					recommended: true,
					dependencyPlan: [
						{ pluginId: "xorg@catalog", version: "1.0.1", scope: "user", dependency: true },
						{ pluginId: "zoom@catalog", version: "1.0.1", scope: "user", dependency: false },
					],
				}),
			],
			"recommended",
		);
		dashboard.handleInput("\x1b[B");
		dashboard.handleInput("\r");
		expect(text(dashboard)).toContain("zoom@catalog dependency order");
		expect(text(dashboard)).toContain("xorg@catalog@1.0.1 → zoom@catalog@1.0.1");
	});

	it("retries a Firecrawl outage without entering setup", async () => {
		const firecrawl = plugin({
			id: "firecrawl@catalog",
			name: "firecrawl",
			installed: true,
			enabled: true,
			scope: "user",
			readiness: { state: "unavailable", reason: "network" },
			lifecycle: {
				mode: "integrated",
				integrations: ["firecrawl"],
				requirements: ["Reachable local service"],
				setupRequired: true,
				collectedData: [],
				pluginDependencies: [],
				readiness: { kind: "integration", id: "firecrawl", action: "verify" },
			},
		});
		const dashboard = create([firecrawl]);
		const check = vi.fn(async () => ({ state: "ready" as const }));
		dashboard.onSetup = check;
		expect(text(dashboard)).toContain("Enter: Retry");
		expect(text(dashboard)).toContain("Check service availability");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		expect(check).toHaveBeenCalledWith(firecrawl, expect.any(AbortSignal), expect.any(Function), true);
		expect(text(dashboard)).toContain("firecrawl is ready.");
	});

	it("shows persistent changes and removes the selected scope with one Enter", async () => {
		const remove = vi.fn(async () => {});
		const dashboard = create(
			[
				plugin({
					id: "alpha@catalog",
					name: "alpha",
					installed: true,
					enabled: true,
					scope: "project",
					lifecycle: {
						mode: "on_demand",
						integrations: [],
						requirements: [],
						setupRequired: false,
						collectedData: [],
						pluginDependencies: [],
						persistentChanges: ["Shared CLI installation"],
					},
				}),
			],
			"all",
			{ remove },
			32,
		);
		dashboard.handleInput("\r");
		dashboard.handleInput("\x1b[A");
		expect(text(dashboard)).toContain("Uninstall from project scope");
		expect(text(dashboard)).toContain("Remains: Shared CLI installation");
		expect(remove).not.toHaveBeenCalled();
		dashboard.handleInput("\r");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		expect(remove).toHaveBeenCalledTimes(1);
		expect(remove).toHaveBeenCalledWith(expect.objectContaining({ id: "alpha@catalog", scope: "project" }));
	});

	it("applies the selected enabled state with one Enter", async () => {
		const setEnabled = vi.fn(async () => {});
		const dashboard = create(
			[plugin({ id: "alpha@catalog", name: "alpha", installed: true, enabled: true, scope: "user" })],
			"all",
			{ setEnabled },
		);
		dashboard.handleInput("\r");
		expect(text(dashboard)).toContain("Disable plugin");
		expect(text(dashboard)).toContain("Enabled → Disabled");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		expect(setEnabled).toHaveBeenCalledWith(expect.objectContaining({ id: "alpha@catalog", scope: "user" }), false);
	});
	it("rejects a stale installed version before toggling", async () => {
		const item = plugin({
			id: "alpha@catalog",
			name: "alpha",
			installed: true,
			enabled: true,
			scope: "user",
			version: "1.0",
		});
		const setEnabled = vi.fn(async () => {});
		const dashboard = create([item], "all", { setEnabled, load: async () => [{ ...item, version: "2.0" }] });
		dashboard.handleInput("\r");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		expect(setEnabled).not.toHaveBeenCalled();
		expect(text(dashboard)).toContain("changed");
		expect(text(dashboard)).toContain("Plugin details");
	});

	it.each([
		{ status: "Ready", enabled: true, scope: "user", readiness: { state: "ready" } },
		{
			status: "Unavailable",
			enabled: true,
			scope: "user",
			readiness: { state: "unavailable", reason: "dependency_missing" },
		},
		{ status: "Setup required", enabled: true, scope: "project", readiness: { state: "setup_required" } },
		{ status: "Disabled", enabled: false, scope: "project", readiness: undefined },
	] satisfies (Pick<DashboardPlugin, "enabled" | "scope" | "readiness"> & { status: string })[])(
		"reviews the scoped upgrade from Updates when the installed status is $status",
		async ({ status, ...installed }) => {
			const item = plugin({
				...installed,
				id: "alpha@catalog",
				name: "alpha",
				installed: true,
				version: "1.0.0",
				hasUpdate: true,
				updateVersion: "2.0.0",
				lifecycle: {
					mode: "integrated",
					integrations: ["alpha"],
					requirements: ["Old prerequisite"],
					setupRequired: true,
					collectedData: [],
					pluginDependencies: [],
				},
			});
			const otherScope = {
				...item,
				scope: item.scope === "user" ? ("project" as const) : ("user" as const),
			};
			let current = item;
			const upgrade = vi.fn(async () => {
				current = {
					...item,
					version: "2.0.0",
					hasUpdate: false,
					updateVersion: undefined,
					readiness: item.enabled ? { state: "degraded" } : undefined,
				};
			});
			const setup = vi.fn();
			const reload = vi.fn();
			const dashboard = create([item, otherScope], "updates", { upgrade, load: async () => [current, otherScope] });
			dashboard.handleInput("\x1b[B");
			dashboard.onSetup = setup;
			dashboard.onReloadContributions = reload;
			expect(text(dashboard)).toContain("Enter: Review upgrade");
			expect(text(dashboard)).toContain("1.0.0 → 2.0.0");

			dashboard.handleInput("\r");
			expect(text(dashboard)).toContain("❯ Upgrade plugin");
			expect(text(dashboard)).toContain("Enter: Confirm upgrade");
			expect(text(dashboard)).toContain(`Scope: ${item.scope} plugin registry`);
			expect(text(dashboard)).toContain("Installed version: 1.0.0 → 2.0.0");
			expect(text(dashboard)).toContain(`Status: ${status}`);
			expect(upgrade).not.toHaveBeenCalled();
			expect(setup).not.toHaveBeenCalled();

			dashboard.handleInput("\x1b");
			expect(text(dashboard)).toContain("Plugin manager");
			expect(upgrade).not.toHaveBeenCalled();

			dashboard.handleInput("\r");
			text(dashboard);
			dashboard.handleInput("\r");
			await Bun.sleep(0);
			expect(upgrade).toHaveBeenCalledTimes(1);
			expect(upgrade).toHaveBeenCalledWith(item);
			expect(reload).toHaveBeenCalledTimes(1);
			expect(setup).not.toHaveBeenCalled();
			expect(text(dashboard)).toContain(`2.0.0 · ${item.enabled ? "Degraded" : "Disabled"}`);
		},
	);

	it("reviews the full Updates list during search and pages outcomes in a narrow terminal", async () => {
		const items = Array.from({ length: 7 }, (_, index) =>
			plugin({
				id: `plugin-${index}@catalog`,
				name: `plugin-${index}`,
				scope: "user",
				installed: true,
				enabled: true,
				version: "1.0.0",
				updateVersion: "2.0.0",
				hasUpdate: true,
			}),
		);
		const prepareUpgradeAll = vi.fn<PluginDashboardOperations["prepareUpgradeAll"]>(async plugins =>
			plugins.map(item => ({
				pluginId: item.id,
				marketplace: "catalog",
				name: item.name,
				scope: "user",
				from: "1.0.0",
				to: "2.0.0",
				source: {
					name: "catalog",
					sourceType: "local",
					sourceUri: "/fixture",
					catalogPath: "/fixture/marketplace.json",
					addedAt: "2026-01-01",
					enabled: true,
					pluginsDisabledAt: undefined,
				},
				plan: { version: "2.0.0", steps: [], plugins: [], pluginRoot: undefined },
				installed: new Map(),
				dependencies: ["Install dependency prerequisite@catalog · user scope · 2.0.0"],
			})),
		);
		const upgradeAll = vi.fn<PluginDashboardOperations["upgradeAll"]>(async (targets, progress) => {
			progress("1 of 7 · plugin-0@catalog · user scope");
			await Bun.sleep(0);
			return {
				changed: true,
				outcomes: targets.map((target, index) =>
					index === 0
						? { target, status: "failed", message: "Fixture unavailable" }
						: { target, status: "upgraded" },
				),
			};
		});
		const setup = vi.fn();
		const reload = vi.fn(async () => {
			throw new Error("fixture reload failed");
		});
		const load = vi.fn(async () => items.slice(0, 1));
		const dashboard = create(items, "updates", { prepareUpgradeAll, upgradeAll, load }, 16);
		dashboard.onSetup = setup;
		dashboard.onReloadContributions = reload;
		const render = () => {
			const lines = dashboard.render(40);
			expect(lines.length).toBeLessThanOrEqual(16);
			expect(lines.every(line => visibleWidth(line) === 40)).toBe(true);
			return Bun.stripANSI(lines.join("\n"));
		};

		dashboard.handleInput("missing");
		expect(render()).toContain("Upgrade all plugins… (7)");
		expect(render()).toContain("No plugins match");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		expect(prepareUpgradeAll).toHaveBeenLastCalledWith(items);
		dashboard.handleInput("\r");
		expect(upgradeAll).not.toHaveBeenCalled();
		expect(render()).toContain("7 installations");
		expect(render()).toContain("Enter: Upgrade all");
		expect(render()).toContain("plugin-0@catalog");
		for (let index = 0; index < 6; index++) {
			dashboard.handleInput("\x1b[6~");
			render();
		}
		expect(render()).toContain("plugin-6@catalog");
		dashboard.handleInput("\x1b");
		expect(render()).toContain("Upgrade all plugins… (7)");
		expect(upgradeAll).not.toHaveBeenCalled();

		dashboard.handleInput("\r");
		await Bun.sleep(0);
		render();
		dashboard.handleInput("\r");
		dashboard.handleInput("\r");
		expect(render()).toContain("1 of 7");
		await Bun.sleep(10);
		expect(upgradeAll).toHaveBeenCalledTimes(1);
		expect(setup).not.toHaveBeenCalled();
		expect(reload).toHaveBeenCalledTimes(1);
		expect(load).toHaveBeenCalledTimes(1);
		expect(render()).toContain("Contribution reload failed");
		expect(render()).toContain("Failed · plugin-0@catalog");
		expect(render()).toContain("unavailable");
		dashboard.handleInput("\x1b");
		expect(render()).toContain("Upgrade all plugins… (1)");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		expect(prepareUpgradeAll).toHaveBeenLastCalledWith(items.slice(0, 1));
		expect(render()).toMatch(/\b1 installation\b/);
	});

	it("omits Upgrade all plugins when Updates is empty", () => {
		const dashboard = create([], "updates");
		expect(text(dashboard)).toContain("Installed plugins are up to date");
		expect(text(dashboard)).not.toContain("Upgrade all plugins");
	});

	it("revalidates installation, update, and removal reviews before mutation", async () => {
		const available = plugin({ id: "alpha@catalog", name: "alpha", catalogVersion: "1.0.0" });
		const install = vi.fn(async () => {});
		const installer = create([available], "all", {
			install,
			load: async () => [{ ...available, catalogVersion: "2.0.0" }],
		});
		installer.handleInput("\r");
		installer.handleInput("\r");
		installer.handleInput("\x1b[B");
		installer.handleInput("\r");
		await Bun.sleep(0);
		expect(install).not.toHaveBeenCalled();
		expect(text(installer)).toContain("changed");

		const installed = plugin({
			id: "alpha@catalog",
			name: "alpha",
			installed: true,
			enabled: true,
			scope: "user",
			version: "1.0.0",
			hasUpdate: true,
			updateVersion: "2.0.0",
		});
		const upgrade = vi.fn(async () => {});
		const updater = create([installed], "updates", {
			upgrade,
			load: async () => [{ ...installed, updateVersion: "3.0.0" }],
		});
		updater.handleInput("\x1b[B");
		updater.handleInput("\r");
		expect(text(updater)).toContain("Installed version: 1.0.0 → 2.0.0");
		updater.handleInput("\r");
		await Bun.sleep(0);
		expect(upgrade).not.toHaveBeenCalled();
		expect(text(updater)).toContain("changed");

		const remove = vi.fn(async () => {});
		const remover = create([installed], "all", {
			remove,
			load: async () => [{ ...installed, version: "1.1.0" }],
		});
		remover.handleInput("\r");
		remover.handleInput("\x1b[B");
		remover.handleInput("\x1b[B");
		remover.handleInput("\x1b[B");
		remover.handleInput("\r");
		await Bun.sleep(0);
		expect(remove).not.toHaveBeenCalled();
		expect(text(remover)).toContain("changed");
	});

	it("revalidates recommended bulk targets and hides unavailable project scope", async () => {
		const recommended = plugin({ id: "alpha@catalog", name: "alpha", recommended: true, catalogVersion: "1.0.0" });
		const installRecommended = vi.fn(async () => ({
			installed: 1,
			failed: 0,
			total: 1,
			setupRequired: [],
		}));
		const dashboard = PluginDashboard.createForTest(state([recommended], "recommended"), {
			projectScopeAvailable: false,
			operations: {
				installRecommended,
				load: async () => [{ ...recommended, catalogVersion: "2.0.0" }],
			},
		});
		dashboard.handleInput("\x1b[B");
		dashboard.handleInput("\r");
		dashboard.handleInput("\x1b[B");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		expect(installRecommended).not.toHaveBeenCalled();
		expect(text(dashboard)).toContain("changed");

		const installer = PluginDashboard.createForTest(state([recommended], "all"), {
			projectScopeAvailable: false,
		});
		installer.handleInput("\x1bOQ");
		expect(text(installer)).toContain("Install in user scope");
		expect(text(installer)).not.toContain("Install in project scope");
	});

	it("retains a source, identifier, and scope-qualified selection through refresh", async () => {
		const user = plugin({ id: "alpha@catalog", name: "alpha", installed: true, enabled: true, scope: "user" });
		const project = plugin({ id: "alpha@catalog", name: "alpha", installed: true, enabled: true, scope: "project" });
		const dashboard = create([user, project], "all", {
			refresh: async () => [plugin({ ...project, version: "2.0.0" }), plugin({ ...user, version: "2.0.0" })],
		});
		dashboard.handleInput("\x1b[B");
		dashboard.handleInput("\x12");
		await Bun.sleep(0);
		dashboard.handleInput("\r");
		expect(text(dashboard)).toContain("Scope: project");
	});

	it("retains the selected scoped installation while the terminal resizes", () => {
		const user = plugin({ id: "alpha@catalog", name: "alpha", installed: true, enabled: true, scope: "user" });
		const project = plugin({ id: "alpha@catalog", name: "alpha", installed: true, enabled: true, scope: "project" });
		const dashboard = create([user, project], "all");
		dashboard.handleInput("\x1b[B");
		expect(text(dashboard, 60)).toContain("project scope");
		expect(text(dashboard, 140)).toContain("project");
		dashboard.handleInput("\r");
		expect(text(dashboard, 80)).toContain("Scope: project");
	});

	it("keeps navigation and Retry visible after refresh failure", async () => {
		const dashboard = create([plugin({ id: "alpha@catalog", name: "alpha" })], "all", {
			refresh: async () => {
				throw new Error("catalog unavailable");
			},
		});
		dashboard.handleInput("\x12");
		await Bun.sleep(0);
		const rendered = text(dashboard);
		expect(rendered).toContain("catalog unavailable");
		expect(rendered).toContain("Ctrl+R: retry");
		expect(rendered).toContain("All (1)");
	});

	it("prevents a duplicate operation while the first one is pending", async () => {
		let finish!: () => void;
		const install = vi.fn(() => new Promise<void>(resolve => (finish = resolve)));
		const dashboard = create([plugin({ id: "alpha@catalog", name: "alpha" })], "all", { install });
		const close = vi.fn();
		dashboard.onClose = close;
		dashboard.handleInput("\r");
		dashboard.handleInput("\r");
		dashboard.handleInput("\x1b[B");
		dashboard.handleInput("\r");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		expect(install).toHaveBeenCalledTimes(1);
		expect(text(dashboard)).toContain("Installation in progress");
		dashboard.handleInput("\x03");
		expect(close).not.toHaveBeenCalled();
		expect(text(dashboard)).toContain("Installation in progress");
		finish();
		await Bun.sleep(0);
	});

	it("ignores stale refresh completions", async () => {
		let finishFirst!: (items: DashboardPlugin[]) => void;
		let finishSecond!: (items: DashboardPlugin[]) => void;
		let calls = 0;
		const dashboard = create([plugin({ id: "alpha@catalog", name: "alpha", displayName: "Initial" })], "all", {
			refresh: () =>
				new Promise(resolve => {
					calls++;
					if (calls === 1) finishFirst = resolve;
					else finishSecond = resolve;
				}),
		});
		dashboard.handleInput("\x12");
		dashboard.handleInput("\x12");
		finishSecond([plugin({ id: "alpha@catalog", name: "alpha", displayName: "Newest" })]);
		await Bun.sleep(0);
		finishFirst([plugin({ id: "alpha@catalog", name: "alpha", displayName: "Stale" })]);
		await Bun.sleep(0);
		expect(text(dashboard)).toContain("Newest");
		expect(text(dashboard)).not.toContain("Stale");
	});

	it("keeps a failed upgrade action available for retry and retains the updated target", async () => {
		const item = plugin({
			id: "alpha@catalog",
			name: "alpha",
			installed: true,
			enabled: false,
			scope: "user",
			version: "1.0.0",
			hasUpdate: true,
			updateVersion: "2.0.0",
		});
		let attempts = 0;
		const dashboard = create([item], "updates", {
			upgrade: async () => {
				if (++attempts === 1) throw new Error("offline");
				Object.assign(item, { version: "2.0.0", hasUpdate: false, updateVersion: undefined });
			},
			load: async () => [item],
		});
		dashboard.handleInput("\x1b[B");
		dashboard.handleInput("\r");
		expect(text(dashboard)).toContain("Status: Disabled");
		expect(attempts).toBe(0);
		expect(text(dashboard)).toContain("Installed version: 1.0.0 → 2.0.0");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		expect(text(dashboard)).toContain("Plugin details");
		expect(text(dashboard)).toContain("offline");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		expect(attempts).toBe(2);
		expect(text(dashboard)).toContain("Upgrade completed.");
		dashboard.handleInput("\r");
		expect(text(dashboard)).toContain("Installed version: 2.0.0");
		expect(text(dashboard)).not.toContain("Upgrade plugin");
	});

	it("reports lifecycle setup actions and partial bulk-operation outcomes", async () => {
		const dashboard = create(
			[
				plugin({
					id: "alpha@catalog",
					name: "alpha",
					recommended: true,
					lifecycle: {
						mode: "integrated",
						integrations: ["example"],
						requirements: ["Example CLI"],
						setupRequired: true,
						collectedData: ["accounts"],
						pluginDependencies: [],
					},
				}),
				plugin({ id: "beta@catalog", name: "beta", recommended: true }),
			],
			"recommended",
			{
				installRecommended: async () => ({
					installed: 1,
					failed: 1,
					total: 2,
					setupRequired: ["xcsh plugin setup alpha"],
				}),
			},
		);
		dashboard.handleInput("\x1b[B");
		dashboard.handleInput("\x1b[B");
		dashboard.handleInput("\r");
		expect(text(dashboard)).toContain("without launching authentication");
		expect(text(dashboard)).not.toContain("Cancel setup");
		dashboard.handleInput("\r");
		await Bun.sleep(0);
		const rendered = text(dashboard);
		expect(rendered).toContain("Installed 1 of 2 recommended plugins");
		expect(rendered).toContain("1 failed");
		expect(rendered).toContain("Setup required: xcsh plugin setup alpha");
	});

	it("keeps long detail metadata reachable at narrow widths", () => {
		const dashboard = create(
			[
				plugin({
					id: "long-name@catalog",
					name: "long-name",
					version: "1.0.0",
					catalogVersion: "2.0.0",
					description: "A long description that belongs in scrollable details.",
					author: "Example Maintainers",
				}),
			],
			"all",
			{},
			20,
		);
		dashboard.handleInput("\x1bOQ");
		expect(text(dashboard, 60)).toContain("Install in user scope");
		dashboard.handleInput("\x1b[6~");
		dashboard.handleInput("\x1b[6~");
		expect(text(dashboard, 60)).toContain("Description:");
	});

	it("renders bounded equal-width rows with visible controls across the required matrix", async () => {
		for (const themeName of ["xcsh-dark", "xcsh-light"])
			for (const symbols of ["unicode", "ascii"] as const)
				for (const [columns, rows] of [
					[60, 20],
					[80, 24],
					[100, 32],
					[140, 40],
				]) {
					setThemeInstance((await getThemeByName(themeName))!);
					await setSymbolPreset(symbols);
					const dashboard = create(
						[
							plugin({ id: "long@catalog", name: "a-very-long-plugin-name", recommended: true }),
							plugin({
								id: "installed@catalog",
								name: "all",
								installed: true,
								enabled: false,
								scope: "project",
							}),
						],
						"all",
						{},
						rows,
					);
					for (const screen of ["browse", "details"] as const) {
						const lines = dashboard.render(columns);
						expect(lines.length).toBeLessThanOrEqual(rows);
						expect(lines.every(line => visibleWidth(line) === Math.min(columns, 100))).toBe(true);
						const rendered = Bun.stripANSI(lines.join("\n"));
						if (screen === "browse") expect(rendered).toContain("Ctrl+R: refresh");
						else expect(rendered).toContain("Install in project scope");
						dashboard.handleInput("\x1bOQ");
					}
				}
	});
});

it("cycles filters from the list, preserves the query and starts a single installation on Enter", async () => {
	const available = plugin({ id: "azure@catalog", name: "Azure", recommended: true });
	const install = vi.fn(async () => {});
	const dashboard = create([available], "all", { install });
	expect(text(dashboard, 60)).toContain("←/→ or Tab to switch filters");
	dashboard.handleInput("azx");
	dashboard.handleInput("\x1b[D");
	dashboard.handleInput("u");
	dashboard.handleInput("\x1b[3~");
	dashboard.handleInput("\x1b[B");
	for (const key of ["\x1b[D", "\x1b[Z", "\t", "\x1b[C"]) {
		dashboard.handleInput(key);
		expect(text(dashboard)).toContain("azu");
	}
	expect(install).not.toHaveBeenCalled();
	expect(text(dashboard)).toContain("Install");
	dashboard.handleInput("\r");
	dashboard.handleInput("\r");
	await Bun.sleep(0);
	expect(install).toHaveBeenCalledTimes(1);
	expect(install).toHaveBeenCalledWith(expect.objectContaining({ id: available.id }), "user");
});
