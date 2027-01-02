import * as os from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	Container,
	Input,
	isKeyRepeat,
	matchesKey,
	replaceTabs,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { APP_NAME, getConfigDirName } from "@f5-sales-demo/pi-utils";
import { invalidate as invalidateFsCache } from "../../../capability/fs";
import { clearXcshPluginRootsCache, resolveActiveProjectRegistryPath } from "../../../discovery/helpers";
import { PluginManager } from "../../../extensibility/plugins";
import {
	formatMarketplaceRefreshWarning,
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	MarketplaceManager,
	resolvePluginDependencyPlan,
} from "../../../extensibility/plugins/marketplace";
import {
	executePluginUpgradeBatch,
	type PluginUpgradeOutcome,
	preparePluginUpgradeBatch,
	StalePluginUpgradeError,
} from "../../../extensibility/plugins/marketplace/batch-upgrade";
import type { MarketplaceCatalog } from "../../../extensibility/plugins/marketplace/types";
import { formatSetupCommand } from "../../../integrations/setup";
import { theme } from "../../theme/theme";
import { type ActionReview, executeReviewedAction, StaleActionReviewError } from "../reviewed-action";
import {
	matchesSelectorKey,
	SelectorDetailPager,
	type SelectorFrameLine,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorRow,
} from "../selector-frame";
import { applySearch, buildTabs, filterByTab, loadAllPlugins, pluginSelectionKey } from "./state-manager";
import type {
	DashboardPlugin,
	PluginBulkResult,
	PluginDashboardOperations,
	PluginDashboardState,
	PluginTabId,
} from "./types";

type View = "browse" | "details" | "bulk-review" | "upgrade-results";
type BrowseFocus = "plugin" | "upgrade-all" | "uninstall" | "recommended";

const UPGRADE_PLUGIN = "Upgrade plugin";
const INSTALL_RECOMMENDED_PLUGINS = "Install recommended plugins";

interface InstalledAction {
	label: string;
	describe: (plugin: DashboardPlugin) => ActionReview;
	execute: (plugin: DashboardPlugin) => Promise<void>;
}
type FeedbackKind = "progress" | "success" | "warning" | "failure";

interface Feedback {
	kind: FeedbackKind;
	message: string;
}

interface TestOptions {
	rows?: () => number;
	operations?: Partial<PluginDashboardOperations>;
	projectScopeAvailable?: boolean;
}

const EMPTY_OPERATIONS: PluginDashboardOperations = {
	refresh: async () => [],
	load: async () => [],
	install: async () => {},
	remove: async () => {},
	setEnabled: async () => {},
	upgrade: async () => {},
	prepareUpgradeAll: async () => [],
	upgradeAll: async () => ({ outcomes: [], changed: false }),
	installRecommended: async plugins => ({
		installed: plugins.length,
		failed: 0,
		total: plugins.length,
		setupRequired: [],
	}),
};

function emptyState(initialTab: PluginTabId): PluginDashboardState {
	const tabs = buildTabs([]);
	return {
		tabs,
		activeTabIndex: Math.max(
			0,
			tabs.findIndex(tab => tab.id === initialTab),
		),
		allPlugins: [],
		tabFiltered: [],
		searchFiltered: [],
		searchQuery: "",
		selectedIndex: 0,
		notice: null,
		warning: null,
		loading: true,
		loadError: null,
	};
}

function readinessAction(plugin: DashboardPlugin): "Finish setup" | "Retry" | undefined {
	if (!plugin.enabled || plugin.shadowedBy || !plugin.lifecycle?.setupRequired) return;
	const status = plugin.readiness;
	if (status?.reason === "unsupported_host" || status?.reason === "permission_denied") return;
	if (status?.state === "ready") return;
	if (plugin.lifecycle.readiness?.kind === "integration" && plugin.lifecycle.readiness.action === "verify")
		return "Retry";
	if (status?.state === "rate_limited" || status?.reason === "network") return "Retry";
	if (!status || status.state === "setup_required" || status.state === "degraded") return "Finish setup";
	return "Retry";
}

function readinessGuidance(plugin: DashboardPlugin): string | undefined {
	if (plugin.readiness?.guidance) return plugin.readiness.guidance;
	switch (plugin.readiness?.reason) {
		case "unsupported_host":
			return `Use a supported host: ${plugin.lifecycle?.hosts?.join(", ") || "see Details"}.`;
		case "permission_denied":
			return "Confirm that the signed-in account has access to the required service.";
		case "network":
			return "Check service availability and connectivity, then retry.";
		case "invalid_configuration":
			return "Check the configuration shown in Details, then retry.";
		case "dependency_missing":
			return `Check prerequisites: ${plugin.lifecycle?.pluginDependencies.join(", ") || plugin.lifecycle?.requirements.join(", ") || "see Details"}.`;
		case "rate_limited":
			return plugin.readiness.retryAt
				? `Retry after ${new Date(plugin.readiness.retryAt).toISOString()}.`
				: "Wait for the service rate limit to reset, then retry.";
	}
}

function pluginStatus(plugin: DashboardPlugin): string {
	if (!plugin.installed) return "Available";
	if (!plugin.enabled) return "Disabled";
	if (plugin.shadowedBy) return "Shadowed";
	switch (plugin.readiness?.reason) {
		case "dependency_missing":
			return "Missing prerequisites";
		case "invalid_configuration":
		case "permission_denied":
			return "Configuration blocked";
		case "unsupported_host":
			return "Unsupported host";
	}
	switch (plugin.readiness?.state) {
		case "setup_required":
			return "Setup required";
		case "unavailable":
			return "Unavailable";
		case "degraded":
			return "Degraded";
		case "rate_limited":
			return "Rate limited";
		case "error":
			return "Error";
		case "ready":
			return "";
		default:
			return plugin.lifecycle?.setupRequired ? "Setup required" : "";
	}
}

const compactStatuses: Readonly<Record<string, string>> = {
	"Setup required": "Setup",
	"Missing prerequisites": "Missing",
	"Configuration blocked": "Blocked",
	"Unsupported host": "Host",
	Unavailable: "Offline",
	"Rate limited": "Limited",
	Available: "Avail.",
};

function fitPluginName(name: string, width: number): string {
	const columns = visibleWidth(name);
	if (columns <= width || width < 5) return truncateToWidth(name, width);
	const prefix = Math.ceil((width - 1) / 2);
	const suffix = width - prefix - 1;
	return `${sliceByColumn(name, 0, prefix, true)}…${sliceByColumn(name, columns - suffix, suffix, true)}`;
}

function hostEffects(plugin: DashboardPlugin) {
	return (
		plugin.lifecycle?.setupEffects?.filter(effect => !effect.platform || effect.platform === process.platform) ?? []
	);
}

function canUpgrade(plugin: DashboardPlugin): boolean {
	return (
		plugin.installed &&
		plugin.source === "marketplace" &&
		plugin.hasUpdate &&
		!!plugin.scope &&
		!!plugin.version &&
		!!plugin.updateVersion
	);
}

function upgradeAction(plugin: DashboardPlugin): string {
	return readinessAction(plugin) === "Finish setup" ? "Upgrade and set up" : UPGRADE_PLUGIN;
}

function primaryAction(plugin: DashboardPlugin): string {
	if (canUpgrade(plugin)) return upgradeAction(plugin);
	if (!plugin.installed) {
		if (plugin.lifecycle?.readiness?.kind === "integration" && plugin.lifecycle.readiness.action === "verify")
			return "Install and check readiness (user scope)";
		return plugin.lifecycle?.setupRequired ? "Install and set up (user scope)" : "Install (user scope)";
	}
	return readinessAction(plugin) ?? "Details";
}

function pluginScope(plugin: DashboardPlugin): string {
	return plugin.scope ?? (plugin.installed ? "user" : "—");
}

function installationCountLabel(count: number): string {
	return count === 1 ? "1 installation" : `${count} installations`;
}

function marketplacePluginName(plugin: DashboardPlugin): string {
	const separator = plugin.id.lastIndexOf("@");
	return separator > 0 ? plugin.id.slice(0, separator) : plugin.name;
}

function catalogReviewRevision(plugin: DashboardPlugin, scope: "user" | "project" = "user"): string {
	return JSON.stringify({
		catalogVersion: plugin.catalogVersion ?? plugin.version ?? null,
		lifecycle: plugin.lifecycle ?? null,
		dependencyPlan: plugin.dependencyPlan?.map(item => ({ ...item, scope })) ?? null,
		dependencyPlanError: plugin.dependencyPlanError ?? null,
	});
}

function validateInstallTarget(plugin: DashboardPlugin, scope: "user" | "project", catalog: MarketplaceCatalog): void {
	const name = marketplacePluginName(plugin);
	const current = catalog.plugins.find(entry => entry.name === name);
	if (
		!current ||
		catalogReviewRevision(
			{
				...plugin,
				catalogVersion: current.version,
				catalogLifecycle: current.lifecycle,
				version: current.version,
				lifecycle: current.lifecycle,
				dependencyPlan: resolvePluginDependencyPlan(catalog, name, scope),
				dependencyPlanError: undefined,
			},
			scope,
		) !== catalogReviewRevision(plugin, scope)
	)
		throw new StaleActionReviewError();
}

function dependencyPlanText(plugin: DashboardPlugin): string {
	return plugin.dependencyPlan?.map(item => `${item.pluginId}@${item.version}`).join(" → ") || "none";
}

export class PluginDashboard extends Container {
	#state: PluginDashboardState;
	#operations: PluginDashboardOperations;
	#rows: () => number;
	#searchInput = new Input();
	#setupAbort?: AbortController;
	#shownBrowseAction?: string;
	#browseFocus: BrowseFocus = "plugin";
	#selectAvailable: boolean;
	#confirmAfterNavigation = false;
	#live = false;
	#view: View = "browse";
	#actionIndex = 0;
	#detailsPager = new SelectorDetailPager();
	#operationInFlight = false;
	#upgradeOutcomes: PluginUpgradeOutcome[] = [];
	#upgradePager = new SelectorDetailPager();
	#refreshGeneration = 0;
	#closed = false;
	#feedback?: Feedback;
	#projectScopeAvailable: boolean;

	onClose?: () => void;
	onSetup?: (
		plugin: DashboardPlugin,
		signal: AbortSignal,
		progress: (message: string) => void,
		probeOnly?: boolean,
		contributionsReloaded?: boolean,
	) => Promise<DashboardPlugin["readiness"]>;
	onReloadContributions?: (upgraded?: DashboardPlugin) => Promise<void>;
	onRequestRender?: () => void;

	private constructor(
		state: PluginDashboardState,
		operations: PluginDashboardOperations,
		rows: () => number,
		projectScopeAvailable: boolean,
		selectAvailable = false,
	) {
		super();
		this.#state = state;
		this.#operations = operations;
		this.#rows = rows;
		this.#searchInput.setValue(state.searchQuery);
		this.#searchInput.setCursorToEnd();
		this.#projectScopeAvailable = projectScopeAvailable;
		this.#selectAvailable = selectAvailable;
	}

	static async create(
		cwd: string,
		rows: number | (() => number) = () => process.stdout.rows || 24,
		initialTab: PluginTabId = "installed",
		checkReady?: (plugin: DashboardPlugin) => Promise<DashboardPlugin["readiness"]>,
	): Promise<PluginDashboard> {
		const rowProvider = typeof rows === "function" ? rows : () => rows;
		const projectRegistryPath = (await resolveActiveProjectRegistryPath(cwd)) ?? undefined;
		const manager = new MarketplaceManager({
			marketplacesRegistryPath: getMarketplacesRegistryPath(),
			installedRegistryPath: getInstalledPluginsRegistryPath(),
			projectInstalledRegistryPath: projectRegistryPath,
			marketplacesCacheDir: getMarketplacesCacheDir(),
			pluginsCacheDir: getPluginsCacheDir(),
			clearPluginRootsCache: (extraPaths?: readonly string[]) => {
				const home = os.homedir();
				invalidateFsCache(path.join(home, getConfigDirName(), "plugins", "installed_plugins.json"));
				for (const registryPath of extraPaths ?? []) invalidateFsCache(registryPath);
				clearXcshPluginRootsCache();
			},
		});
		const npmManager = new PluginManager(cwd);
		let dashboard!: PluginDashboard;
		const operations = PluginDashboard.#productionOperations(
			manager,
			npmManager,
			warning => {
				if (dashboard) dashboard.#state.warning = warning;
			},
			checkReady,
		);
		dashboard = new PluginDashboard(
			emptyState(initialTab),
			operations,
			rowProvider,
			projectRegistryPath !== undefined,
			initialTab === "all",
		);
		dashboard.#live = true;
		void dashboard.#initialLoad(manager);
		return dashboard;
	}

	/** Deterministic construction for interaction tests and sanitized capture fixtures. */
	static createForTest(state: PluginDashboardState, options: TestOptions = {}): PluginDashboard {
		return new PluginDashboard(
			{ ...state, tabs: buildTabs(state.allPlugins) },
			{
				...EMPTY_OPERATIONS,
				load: async () => state.allPlugins,
				refresh: async () => state.allPlugins,
				...options.operations,
			},
			options.rows ?? (() => 24),
			options.projectScopeAvailable ?? true,
		);
	}

	static #productionOperations(
		manager: MarketplaceManager,
		npmManager: PluginManager,
		setWarning: (warning: string | null) => void,
		checkReady?: (plugin: DashboardPlugin) => Promise<DashboardPlugin["readiness"]>,
	): PluginDashboardOperations {
		const load = async () => {
			const plugins = await loadAllPlugins(manager, npmManager);
			if (checkReady)
				await Promise.all(
					plugins
						.filter(
							p =>
								p.installed &&
								p.enabled &&
								(p.lifecycle?.setupRequired || p.lifecycle?.readiness) &&
								!p.shadowedBy,
						)
						.map(async p => {
							p.readiness = await checkReady(p).catch(() => ({ state: "error", reason: "invalid_response" }));
						}),
				);
			return plugins;
		};
		const prepareUpgradeAll = async (plugins: readonly DashboardPlugin[]) => {
			const targets = await preparePluginUpgradeBatch(
				manager,
				plugins.map(plugin => ({
					pluginId: plugin.id,
					scope: plugin.scope!,
					from: plugin.version!,
					to: plugin.updateVersion!,
				})),
			);
			for (const [index, target] of targets.entries()) {
				const plugin = plugins[index]!;
				if (
					!isDeepStrictEqual(plugin.catalogSnapshot, { source: target.source, plan: target.plan }) ||
					!isDeepStrictEqual(plugin.installedEntries, target.installed.get(target.pluginId))
				)
					throw new StalePluginUpgradeError(target.pluginId, target.scope);
			}
			return targets;
		};
		return {
			load,
			refresh: async () => {
				try {
					const result = await manager.refreshMarketplaces();
					setWarning(formatMarketplaceRefreshWarning(result) ?? null);
				} catch (error) {
					setWarning(
						`Marketplace refresh failed. Showing last-known data. Retry when connectivity returns: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				}
				return load();
			},
			install: async (plugin, scope) => {
				if (!plugin.marketplace) throw new Error("This plugin has no marketplace source.");
				const result = await manager.refreshMarketplaces([plugin.marketplace]);
				setWarning(formatMarketplaceRefreshWarning(result) ?? null);
				if (result.failed.includes(plugin.marketplace))
					throw new Error(
						`Marketplace ${plugin.marketplace} could not be refreshed; installation was not started.`,
					);
				const sourceName = marketplacePluginName(plugin);
				await manager.installPlugin(sourceName, plugin.marketplace, {
					scope,
					validateCatalog: catalog => validateInstallTarget(plugin, scope, catalog),
				});
			},
			remove: async plugin => {
				if (plugin.source === "npm") await npmManager.uninstall(plugin.id.slice("npm:".length));
				else
					await manager.uninstallPlugin(plugin.id, plugin.scope, entries => {
						if (!isDeepStrictEqual(entries, plugin.installedEntries)) throw new StaleActionReviewError();
					});
			},
			setEnabled: async (plugin, enabled) => {
				if (plugin.source === "npm") await npmManager.setEnabled(plugin.id.slice("npm:".length), enabled);
				else await manager.setPluginEnabled(plugin.id, enabled, plugin.scope);
			},
			upgrade: async plugin => {
				const targets = await prepareUpgradeAll([plugin]);
				const { outcomes } = await executePluginUpgradeBatch(manager, targets, () => {});
				if (outcomes[0]?.status !== "upgraded") {
					if (outcomes[0]?.status === "skipped" && outcomes[0]?.message?.includes("changed"))
						throw new StaleActionReviewError();
					throw new Error(outcomes[0]?.message ?? "The upgrade did not complete.");
				}
			},
			prepareUpgradeAll,
			upgradeAll: (targets, progress) => executePluginUpgradeBatch(manager, targets, progress),
			installRecommended: async plugins => {
				let installed = 0;
				const marketplaces = [
					...new Set(plugins.flatMap(plugin => (plugin.marketplace ? [plugin.marketplace] : []))),
				];
				const refresh = await manager.refreshMarketplaces(marketplaces);
				setWarning(formatMarketplaceRefreshWarning(refresh) ?? null);
				let failed = plugins.filter(
					plugin => !plugin.marketplace || refresh.failed.includes(plugin.marketplace),
				).length;
				const setupRequired: string[] = [];
				for (const plugin of plugins) {
					if (!plugin.marketplace || refresh.failed.includes(plugin.marketplace)) continue;
					try {
						const sourceName = marketplacePluginName(plugin);
						await manager.installPlugin(sourceName, plugin.marketplace, {
							scope: "user",
							validateCatalog: catalog => validateInstallTarget(plugin, "user", catalog),
						});
						installed++;
						if (plugin.lifecycle?.setupRequired) setupRequired.push(`${APP_NAME} plugin setup ${sourceName}`);
					} catch {
						failed++;
					}
				}
				return { installed, failed, total: plugins.length, setupRequired };
			},
		};
	}

	async #initialLoad(manager: MarketplaceManager): Promise<void> {
		try {
			await manager.listMarketplaces();
			await this.#reload(true);
		} catch (error) {
			try {
				this.#replacePlugins(await this.#operations.load());
			} catch {
				// The actionable refresh error below remains authoritative.
			}
			this.#state.loading = false;
			this.#state.loadError = error instanceof Error ? error.message : String(error);
			this.#state.warning = "Marketplace data is unavailable. Previously loaded plugins remain visible.";
			this.#requestRender();
		}
	}

	#activeTabId(): PluginTabId {
		return this.#state.tabs[this.#state.activeTabIndex]?.id ?? "installed";
	}

	#selectedPlugin(): DashboardPlugin | null {
		return this.#state.searchFiltered[this.#state.selectedIndex] ?? null;
	}

	#upgradeTargets(): DashboardPlugin[] {
		return this.#state.allPlugins.filter(canUpgrade);
	}

	#browseActions(): BrowseFocus[] {
		const actions: BrowseFocus[] = [];
		if (this.#upgradeTargets().length) actions.push("upgrade-all");
		if (this.#selectedPlugin()?.installed) actions.push("uninstall");
		if (this.#activeTabId() === "recommended" && this.#state.searchFiltered.length && !this.#state.searchQuery)
			actions.push("recommended");
		return actions;
	}

	#applyFilters(selectionKey?: string): void {
		this.#state.searchQuery = this.#searchInput.getValue();
		this.#state.tabFiltered = filterByTab(this.#state.allPlugins, this.#activeTabId());
		this.#state.searchFiltered = applySearch(this.#state.tabFiltered, this.#state.searchQuery);
		const index = selectionKey
			? this.#state.searchFiltered.findIndex(item => pluginSelectionKey(item) === selectionKey)
			: -1;
		this.#state.selectedIndex = Math.max(
			0,
			Math.min(index >= 0 ? index : this.#state.selectedIndex, this.#state.searchFiltered.length - 1),
		);
		if (!this.#browseActions().includes(this.#browseFocus)) this.#browseFocus = "plugin";
	}

	#replacePlugins(plugins: DashboardPlugin[], selectionKey?: string): void {
		const activeTab = this.#activeTabId();
		this.#state.allPlugins = plugins;
		this.#state.tabs = buildTabs(plugins);
		this.#state.activeTabIndex = Math.max(
			0,
			this.#state.tabs.findIndex(tab => tab.id === activeTab),
		);
		this.#applyFilters(selectionKey);
		if (this.#selectAvailable) {
			const firstAvailable = this.#state.searchFiltered.findIndex(plugin => !plugin.installed);
			if (firstAvailable >= 0) this.#state.selectedIndex = firstAvailable;
			this.#selectAvailable = false;
		}
	}

	#switchTab(delta: -1 | 1): void {
		this.#searchInput.focused = false;
		this.#selectAvailable = false;
		this.#state.activeTabIndex =
			(this.#state.activeTabIndex + delta + this.#state.tabs.length) % this.#state.tabs.length;
		this.#state.selectedIndex = 0;
		this.#browseFocus = "plugin";
		this.#feedback = undefined;
		this.#applyFilters();
		this.#requestRender();
	}

	#moveSelection(delta: -1 | 1): void {
		const last = this.#state.searchFiltered.length - 1;
		if (
			this.#browseFocus === "plugin" &&
			this.#state.selectedIndex + delta >= 0 &&
			this.#state.selectedIndex + delta <= last
		) {
			this.#state.selectedIndex += delta;
		} else {
			const actions = this.#browseActions();
			const index = actions.indexOf(this.#browseFocus);
			const next = index < 0 ? (delta === 1 ? 0 : actions.length - 1) : index + delta;
			this.#browseFocus = actions[next] ?? "plugin";
			if (this.#browseFocus === "plugin") this.#state.selectedIndex = delta === 1 ? 0 : Math.max(0, last);
		}
		this.#feedback = undefined;
		this.#requestRender();
	}

	#requestRender(): void {
		this.invalidate();
		if (!this.#closed) this.onRequestRender?.();
	}

	async #reload(remote: boolean): Promise<void> {
		if (this.#operationInFlight) return;
		const generation = ++this.#refreshGeneration;
		const selected = this.#selectedPlugin();
		const selectionKey = selected ? pluginSelectionKey(selected) : undefined;
		this.#state.loading = true;
		this.#state.loadError = null;
		this.#feedback = {
			kind: "progress",
			message: remote ? "Refreshing plugin catalogs…" : "Refreshing plugin state…",
		};
		this.#requestRender();
		try {
			const plugins = await (remote ? this.#operations.refresh() : this.#operations.load());
			if (generation !== this.#refreshGeneration) return;
			this.#replacePlugins(plugins, selectionKey);
			this.#feedback = this.#state.warning
				? { kind: "warning", message: "Some catalog information could not be refreshed. Ctrl+R: retry." }
				: { kind: "success", message: "Plugin information is up to date." };
		} catch (error) {
			if (generation !== this.#refreshGeneration) return;
			this.#state.loadError = error instanceof Error ? error.message : String(error);
			this.#feedback = { kind: "failure", message: `Refresh failed: ${this.#state.loadError}` };
		} finally {
			if (generation === this.#refreshGeneration) {
				this.#state.loading = false;
				this.#requestRender();
			}
		}
	}

	#detailsActions(plugin: DashboardPlugin): string[] {
		if (!plugin.installed)
			return ["Install in user scope", ...(this.#projectScopeAvailable ? ["Install in project scope"] : [])];
		return [
			...(readinessAction(plugin) ? [readinessAction(plugin)!] : []),
			...(plugin.enabled &&
			!plugin.shadowedBy &&
			plugin.readiness?.state === "ready" &&
			plugin.readiness.canConfigure
				? ["Configure plugin"]
				: []),
			plugin.enabled ? "Disable plugin" : "Enable plugin",
			"Refresh plugin status",
			...(plugin.catalogVersion &&
			!this.#state.allPlugins.some(
				entry => entry.id === plugin.id && entry.installed && entry.scope !== plugin.scope,
			)
				? plugin.scope === "project"
					? ["Install in user scope"]
					: this.#projectScopeAvailable
						? ["Install in project scope"]
						: []
				: []),
			...(canUpgrade(plugin) ? [upgradeAction(plugin)] : []),
			`Uninstall from ${pluginScope(plugin)} scope`,
		];
	}

	#openDetails(): void {
		this.#detailsPager.reset();
		if (this.#browseFocus === "recommended") {
			this.#view = "bulk-review";
			this.#actionIndex = 0;
			return;
		}
		if (!this.#selectedPlugin()) return;
		this.#view = "details";
		this.#actionIndex = 0;
		this.#feedback = undefined;
	}

	async #runOperation(
		label: string,
		operation: () => Promise<void>,
		afterSuccess?: (installed: DashboardPlugin) => Promise<void>,
		destination?: "user" | "project",
	): Promise<void> {
		if (this.#operationInFlight) return;
		const target = this.#selectedPlugin();
		const scope = destination ?? (target ? pluginScope(target) : "user");
		const identity = target ? `${target.displayName || target.name} · ${scope} scope` : "plugin";
		const findInstalled = (plugins: DashboardPlugin[]) =>
			plugins.find(
				item =>
					item.installed &&
					item.source === target?.source &&
					item.id === target?.id &&
					item.scope === (destination ?? target?.scope),
			);
		++this.#refreshGeneration;
		this.#state.loading = false;
		this.#operationInFlight = true;
		this.#shownBrowseAction = undefined;
		this.#feedback = { kind: "progress", message: `${label} in progress… ${identity}` };
		this.#requestRender();
		let step = label;
		try {
			await operation();
			this.#view = "browse";
			this.#browseFocus = "plugin";
			this.#confirmAfterNavigation = label === "Removal" || label === "Installation";
			if (label === "Upgrade") {
				step = "Reading the upgraded installation";
				const plugins = await this.#operations.load();
				const installed = findInstalled(plugins);
				this.#replacePlugins(plugins, target ? pluginSelectionKey(target) : undefined);
				if (!installed || installed.version !== target?.updateVersion)
					throw new Error("The displayed version could not be verified.");
				step = "Contribution reload";
				await this.onReloadContributions?.(installed);
			} else if (label !== "Setup" && label !== "Readiness check") {
				step = "Contribution reload";
				await this.onReloadContributions?.();
			}
			step = "Status refresh";
			const plugins = await this.#operations.load();
			const match = findInstalled(plugins);
			if (match?.installed && label === "Installation" && this.#activeTabId() === "recommended")
				this.#state.activeTabIndex = 0;
			this.#replacePlugins(plugins, match ? pluginSelectionKey(match) : undefined);
			this.#feedback = {
				kind: "success",
				message: `${label} completed. ${identity}${label === "Upgrade" && match?.version ? ` · ${match.version}` : ""}.`,
			};
			if (afterSuccess) {
				step = "Setup";
				if (label === "Upgrade" && (!match || match.version !== target?.updateVersion))
					throw new Error("The upgraded installation changed.");
				if (match) await afterSuccess(match);
			}
		} catch (error) {
			if (error instanceof StaleActionReviewError || error instanceof StalePluginUpgradeError) {
				this.#view = label === "Enable" || label === "Disable" ? "details" : "browse";
				this.#actionIndex = 0;
				this.#confirmAfterNavigation = true;
				try {
					this.#replacePlugins(await this.#operations.load(), target ? pluginSelectionKey(target) : undefined);
				} catch {
					/* Keep the stale-action error visible. */
				}
				if (step === "Upgrade") {
					this.#feedback = { kind: "failure", message: "Plugin changed. Ctrl+R, then review and retry." };
					return;
				}
			}
			this.#feedback = {
				kind: "failure",
				message: [
					step === label ? undefined : `${label} completed.`,
					`${step} failed: ${error instanceof Error ? error.message : String(error)}.`,
					step === "Contribution reload" || step === "Status refresh" ? "Ctrl+R: refresh." : "Retry the action.",
				]
					.filter(Boolean)
					.join(" "),
			};
		} finally {
			this.#operationInFlight = false;
			this.#requestRender();
		}
	}

	async #handleUpgradeError(error: unknown): Promise<void> {
		this.#view = "browse";
		if (error instanceof StalePluginUpgradeError || error instanceof StaleActionReviewError) {
			this.#confirmAfterNavigation = true;
			try {
				this.#replacePlugins(await this.#operations.load());
			} catch {
				// Keep the stale review message visible.
			}
			this.#feedback = { kind: "failure", message: "Updates changed. Ctrl+R, then review and retry." };
			return;
		}
		this.#feedback = {
			kind: "failure",
			message: `Batch upgrade · ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	async #runUpgradeAll(plugins: readonly DashboardPlugin[]): Promise<void> {
		if (this.#operationInFlight || !plugins.length) return;
		++this.#refreshGeneration;
		this.#operationInFlight = true;
		const progress = (message: string) => {
			this.#feedback = { kind: "progress", message };
			this.#requestRender();
		};
		progress("Preparing plugin upgrades…");
		try {
			const targets = await this.#operations.prepareUpgradeAll(plugins);
			if (targets.length !== plugins.length) throw new StaleActionReviewError();
			const result = await this.#operations.upgradeAll(targets, progress);
			this.#upgradeOutcomes = result.outcomes;
			const warnings: string[] = [];
			if (result.changed) {
				progress("Reloading plugin contributions…");
				try {
					await this.onReloadContributions?.();
				} catch {
					warnings.push("Contribution reload failed. Restart to load the installed versions.");
				}
			}
			try {
				this.#replacePlugins(await this.#operations.load());
			} catch {
				warnings.push("Plugin status refresh failed. Ctrl+R: refresh.");
			}
			this.#feedback = warnings.length ? { kind: "warning", message: warnings.join(" ") } : undefined;
			this.#upgradePager.reset();
			this.#view = "upgrade-results";
		} catch (error) {
			await this.#handleUpgradeError(error);
		} finally {
			this.#operationInFlight = false;
			this.#requestRender();
		}
	}

	async #runBulkInstall(): Promise<void> {
		if (this.#operationInFlight) return;
		const plugins = this.#state.allPlugins.filter(plugin => plugin.recommended && !plugin.installed);
		const review = this.#reviewBulk(plugins);
		this.#operationInFlight = true;
		this.#feedback = { kind: "progress", message: `Recommended setup in progress for ${plugins.length} plugins…` };
		this.#requestRender();
		try {
			let result!: PluginBulkResult;
			await executeReviewedAction(
				review,
				async () => {
					const current = await this.#operations.load();
					const targets = current.filter(plugin => plugin.recommended && !plugin.installed);
					return targets.length ? { review: this.#reviewBulk(targets), target: targets } : undefined;
				},
				async targets => {
					result = await this.#operations.installRecommended(targets);
				},
			);
			this.#feedback = { kind: result.failed ? "warning" : "success", message: this.#bulkOutcome(result) };
			this.#view = "browse";
			try {
				await this.onReloadContributions?.();
				this.#replacePlugins(await this.#operations.load());
			} catch {
				// Preserve the reported partial outcome if the follow-up read fails.
			}
		} catch (error) {
			this.#feedback = {
				kind: "failure",
				message: `Recommended setup failed: ${error instanceof Error ? error.message : String(error)}. Retry the installation.`,
			};
		} finally {
			this.#operationInFlight = false;
			this.#requestRender();
		}
	}

	#bulkOutcome(result: PluginBulkResult): string {
		const parts = [`Installed ${result.installed} of ${result.total} recommended plugins`];
		if (result.failed) parts.push(`${result.failed} failed`);
		if (result.setupRequired.length) parts.push(`Setup required: ${result.setupRequired.join(", ")}`);
		return `${parts.join(". ")}.`;
	}

	#installedAction(action: string | undefined): InstalledAction | undefined {
		if (action === "Enable plugin" || action === "Disable plugin") {
			const enabled = action === "Enable plugin";
			return {
				label: enabled ? "Enable" : "Disable",
				describe: plugin => this.#reviewEnabled(plugin, enabled),
				execute: plugin => this.#operations.setEnabled(plugin, enabled),
			};
		}
		if (action === UPGRADE_PLUGIN || action === "Upgrade and set up")
			return {
				label: "Upgrade",
				describe: plugin => this.#reviewUpgrade(plugin),
				execute: plugin => this.#operations.upgrade(plugin),
			};
		if (action?.startsWith("Uninstall from "))
			return {
				label: "Removal",
				describe: plugin => this.#reviewRemoval(plugin),
				execute: plugin => this.#operations.remove(plugin),
			};
	}

	#activateDetailAction(): void {
		const plugin = this.#selectedPlugin();
		if (!plugin) return;
		const action = this.#detailsActions(plugin)[this.#actionIndex];
		if (action === "Install in user scope" || action === "Install in project scope") {
			this.#install(plugin, action === "Install in project scope" ? "project" : "user");
		} else if (action === "Finish setup" || action === "Retry" || action === "Configure plugin") {
			this.#resumeSetup(plugin, action === "Retry");
		} else if (action === "Refresh plugin status") {
			if (plugin.enabled && !plugin.shadowedBy && plugin.lifecycle?.setupRequired) this.#resumeSetup(plugin, true);
			else void this.#reload(false);
		} else {
			const installedAction = this.#installedAction(action);
			if (!installedAction) return;
			this.#runInstalledAction(plugin, installedAction);
		}
	}

	#runInstalledAction(plugin: DashboardPlugin, action: InstalledAction): void {
		const review = action.describe(plugin);
		const setup = action.label === "Upgrade" && upgradeAction(plugin) === "Upgrade and set up";
		void this.#runOperation(
			action.label,
			() =>
				executeReviewedAction(
					review,
					async () => {
						const plugins = await this.#operations.load();
						const target = plugins.find(item => item.installed && pluginSelectionKey(item) === review.identity);
						return target ? { target, review: action.describe(target) } : undefined;
					},
					target => action.execute(target),
				),
			setup
				? async upgraded => {
						if (readinessAction(upgraded) === "Finish setup") {
							await this.#setup(upgraded, false, true);
						} else if (pluginStatus(upgraded)) {
							this.#feedback = {
								kind: "warning",
								message: ["Upgrade completed.", pluginStatus(upgraded), readinessGuidance(upgraded)]
									.filter(Boolean)
									.join(" "),
							};
						}
					}
				: undefined,
		);
	}

	async #setup(plugin: DashboardPlugin, probeOnly = false, contributionsReloaded = false): Promise<void> {
		if (!this.onSetup || !plugin.lifecycle?.setupRequired || !plugin.enabled || plugin.shadowedBy) return;
		this.#setupAbort = new AbortController();
		const progress = (message: string) => {
			this.#feedback = { kind: "progress", message };
			this.#requestRender();
		};
		try {
			progress(`Checking ${plugin.displayName ?? plugin.name} readiness…`);
			const readiness = contributionsReloaded
				? await this.onSetup(plugin, this.#setupAbort.signal, progress, probeOnly, true)
				: await this.onSetup(plugin, this.#setupAbort.signal, progress, probeOnly);
			plugin.readiness = readiness ?? { state: "ready" };
			this.#feedback =
				plugin.readiness.state === "ready"
					? {
							kind: "success",
							message: [
								`${contributionsReloaded ? "Upgrade completed. " : ""}${plugin.displayName ?? plugin.name} is ready.`,
								readinessGuidance(plugin),
							]
								.filter(Boolean)
								.join(" "),
						}
					: {
							kind: "warning",
							message: [
								contributionsReloaded ? "Upgrade completed. Setup needs attention." : undefined,
								pluginStatus(plugin),
								plugin.readiness.reason,
								readinessGuidance(plugin),
							]
								.filter(Boolean)
								.join(" · "),
						};
		} catch (error) {
			this.#feedback = {
				kind: "warning",
				message: `${contributionsReloaded ? "Upgrade completed. " : ""}${probeOnly ? "Readiness check" : "Setup"} failed: ${error instanceof Error ? error.message : String(error)}. Retry setup.`,
			};
		} finally {
			this.#setupAbort = undefined;
		}
	}

	#resumeSetup(plugin: DashboardPlugin, probeOnly = false) {
		const key = pluginSelectionKey(plugin);
		void this.#runOperation(
			probeOnly ? "Readiness check" : "Setup",
			async () => {
				const plugins = await this.#operations.load();
				const current = plugins.find(item => pluginSelectionKey(item) === key);
				if (
					!current?.enabled ||
					current.shadowedBy ||
					current.version !== plugin.version ||
					current.installPath !== plugin.installPath ||
					catalogReviewRevision(current) !== catalogReviewRevision(plugin)
				)
					throw new StaleActionReviewError();
			},
			async current => {
				if (
					current.installPath !== plugin.installPath ||
					current.version !== plugin.version ||
					catalogReviewRevision(current) !== catalogReviewRevision(plugin)
				)
					throw new StaleActionReviewError();
				await this.#setup(current, probeOnly);
			},
		);
	}

	#install(plugin: DashboardPlugin, scope: "user" | "project") {
		const catalogTarget = (row: DashboardPlugin) =>
			row.installed
				? { ...row, lifecycle: row.catalogLifecycle ?? row.lifecycle, version: row.catalogVersion }
				: row;
		const requested = catalogTarget(plugin);
		const review = this.#reviewInstall(requested, scope);
		void this.#runOperation(
			"Installation",
			() =>
				executeReviewedAction(
					review,
					async () => {
						const plugins = await this.#operations.load();
						if (plugins.some(item => item.id === plugin.id && item.installed && item.scope === scope))
							return undefined;
						const row = plugins.find(item => pluginSelectionKey(item) === pluginSelectionKey(plugin));
						if (!row) return undefined;
						const target = catalogTarget(row);
						return { target, review: this.#reviewInstall(target, scope) };
					},
					target => this.#operations.install(target, scope),
				),
			async installed => {
				if (plugin.catalogVersion && installed.version !== plugin.catalogVersion)
					throw new StaleActionReviewError();
				if (catalogReviewRevision(installed) !== catalogReviewRevision(requested))
					throw new StaleActionReviewError();
				await this.#setup(installed);
			},
			scope,
		);
	}

	#reviewEnabled(plugin: DashboardPlugin, enabled: boolean): ActionReview {
		return {
			identity: pluginSelectionKey(plugin),
			scope: pluginScope(plugin),
			revision: JSON.stringify({ version: plugin.version, enabled: plugin.enabled, path: plugin.installPath }),
			changes: [
				{
					field: "Enabled state",
					before: plugin.enabled ? "Enabled" : "Disabled",
					after: enabled ? "Enabled" : "Disabled",
				},
			],
			consequence: "Saves this installation's enabled state. Running plugin processes may require a restart.",
		};
	}

	#reviewInstall(plugin: DashboardPlugin, scope: "user" | "project"): ActionReview {
		const setupConsequence = !plugin.lifecycle?.setupRequired
			? "No setup required."
			: hostEffects(plugin)
					.map(effect => effect.description)
					.concat(plugin.lifecycle.setupNotes ?? [])
					.join(". ") || "Review the installed setup plan.";
		return {
			identity: `${pluginSelectionKey(plugin)}\0${scope}`,
			scope: `${scope} plugin registry`,
			revision: catalogReviewRevision(plugin, scope),
			changes: [
				{
					field: "Installed version",
					before: "Not installed",
					after: plugin.catalogVersion ?? plugin.version ?? "resolved manifest version",
				},
				{ field: "Destination", before: "Absent", after: `${scope} scope` },
				{ field: "Dependency install order", before: "None", after: dependencyPlanText(plugin) },
			],
			consequence: `Lifecycle: ${plugin.lifecycle?.mode ?? "unknown"}. Requirements: ${plugin.lifecycle?.requirements.join(", ") || "none"}. ${plugin.dependencyPlanError ? `Dependency plan error: ${plugin.dependencyPlanError}. ` : ""}${setupConsequence}`,
		};
	}

	#reviewUpgrade(plugin: DashboardPlugin): ActionReview {
		return {
			identity: pluginSelectionKey(plugin),
			scope: `${pluginScope(plugin)} plugin registry and versioned cache`,
			revision: JSON.stringify({
				installed: plugin.version ?? null,
				available: plugin.updateVersion ?? null,
				setup: upgradeAction(plugin),
				installedEntries: plugin.installedEntries,
				catalogSnapshot: plugin.catalogSnapshot,
				lifecycle: plugin.catalogLifecycle ?? plugin.lifecycle,
				path: plugin.installPath,
				enabled: plugin.enabled,
				dependencyPlan: plugin.dependencyPlan ?? null,
				dependencyPlanError: plugin.dependencyPlanError ?? null,
			}),
			changes: [
				{
					field: "Installed version",
					before: plugin.version ?? "unknown",
					after: plugin.updateVersion ?? "latest",
				},
				{
					field: "Dependency upgrade order",
					before: "Current installed graph",
					after: dependencyPlanText(plugin),
				},
			],
			consequence: plugin.dependencyPlanError
				? `Dependency plan error: ${plugin.dependencyPlanError}.`
				: `Upgrade order: ${dependencyPlanText(plugin)}. Preserves enabled state.`,
		};
	}

	#reviewRemoval(plugin: DashboardPlugin): ActionReview {
		return {
			identity: pluginSelectionKey(plugin),
			scope: `${pluginScope(plugin)} plugin registry and unreferenced cache`,
			revision: JSON.stringify({
				version: plugin.version ?? null,
				enabled: plugin.enabled,
				path: plugin.installPath,
				installedEntries: plugin.installedEntries,
				catalogSnapshot: plugin.catalogSnapshot,
				catalog: catalogReviewRevision(plugin),
				effects: hostEffects(plugin),
				persistentChanges: plugin.lifecycle?.persistentChanges,
			}),
			changes: [
				{ field: "Installed version", before: plugin.version ?? "unknown", after: "Removed" },
				{ field: "Enabled state", before: plugin.enabled ? "Enabled" : "Disabled", after: "Absent" },
			],
			consequence: [
				"Removes this scoped copy and its unreferenced cache.",
				...new Set([
					...hostEffects(plugin).flatMap(effect => (effect.persists ? [`Remains: ${effect.persists}.`] : [])),
					...(plugin.lifecycle?.persistentChanges ?? []).map(change => `Remains: ${change}.`),
				]),
			].join(" "),
		};
	}

	#reviewBulk(plugins: DashboardPlugin[]): ActionReview {
		const targets = plugins
			.map(plugin => ({
				identity: `plugin:${plugin.source}:${plugin.id}:${plugin.scope ?? "catalog"}`,
				version: plugin.catalogVersion ?? plugin.version ?? null,
				lifecycle: plugin.lifecycle ?? null,
				dependencyPlan: plugin.dependencyPlan ?? null,
				dependencyPlanError: plugin.dependencyPlanError ?? null,
			}))
			.sort((a, b) => a.identity.localeCompare(b.identity));
		return {
			identity: `plugins:recommended:${targets.map(target => target.identity).join(",")}`,
			scope: "User plugin registry and versioned cache",
			revision: JSON.stringify(targets),
			changes: targets.flatMap(target => [
				{
					field: target.identity.replaceAll("\0", " · "),
					before: "Not installed",
					after: `${target.version ?? "resolved manifest version"} (user scope)`,
				},
				{
					field: `${target.identity.split(":").at(-2)} dependency order`,
					before: "None",
					after:
						target.dependencyPlan?.map(item => `${item.pluginId}@${item.version}`).join(" → ") ??
						`Unavailable${target.dependencyPlanError ? `: ${target.dependencyPlanError}` : ""}`,
				},
			]),
			consequence: `Installs exactly the reviewed recommended entries without launching authentication. Plugins that require setup remain enabled and report the canonical ${APP_NAME} plugin setup <plugin> action. Partial results remain explicit; retry reviews only entries still unresolved.`,
		};
	}

	#metadata(plugin: DashboardPlugin, review: string[]): string[] {
		const lifecycle = plugin.lifecycle;
		const status = pluginStatus(plugin);
		return [
			`Scope: ${pluginScope(plugin)}`,
			...(plugin.installed && plugin.version ? [`Installed version: ${plugin.version}`] : []),
			...(plugin.updateVersion ? [`Available version: ${plugin.updateVersion}`] : []),
			...(status ? [`Status: ${status}`] : []),
			...review,
			...(plugin.description ? [`Description: ${replaceTabs(plugin.description)}`] : []),
			`Identifier: ${plugin.id}`,
			`Source: ${plugin.source}${plugin.marketplace ? ` · ${plugin.marketplace}` : ""}`,
			...(plugin.catalogVersion ? [`Catalog version: ${plugin.catalogVersion}`] : []),
			...(plugin.readiness?.reason ? [`Reason: ${plugin.readiness.reason}`] : []),
			...(readinessGuidance(plugin) ? [readinessGuidance(plugin)!] : []),
			...(plugin.shadowedBy ? [`Availability: shadowed by ${plugin.shadowedBy} scope`] : []),
			...(plugin.source === "marketplace" ? [`Dependency install order: ${dependencyPlanText(plugin)}`] : []),
			...(plugin.dependencyPlanError ? [`Dependency plan error: ${plugin.dependencyPlanError}`] : []),
			...hostEffects(plugin).map(effect => `${effect.description}: ${formatSetupCommand(effect.argv)}`),
			...(plugin.author ? [`Author: ${replaceTabs(plugin.author)}`] : []),
			...(plugin.license ? [`License: ${replaceTabs(plugin.license)}`] : []),
			...(plugin.homepage ? [`Homepage: ${replaceTabs(plugin.homepage)}`] : []),
			...(plugin.category ? [`Category: ${replaceTabs(plugin.category)}`] : []),
			...(plugin.tags?.length ? [`Tags: ${plugin.tags.map(tag => replaceTabs(tag)).join(", ")}`] : []),
			...(lifecycle
				? [
						`Lifecycle: ${lifecycle.mode}`,
						`Setup: ${lifecycle.setupRequired ? `required · ${APP_NAME} plugin setup ${plugin.id}${plugin.scope ? ` --scope ${plugin.scope}` : ""}` : "not required"}`,
						`Supported hosts: ${lifecycle.hosts?.join(", ") || "see plugin requirements"}`,
						...(lifecycle.readiness?.check ? [`Readiness check: ${lifecycle.readiness.check}`] : []),
						...(lifecycle.setupNotes ?? []),
						`Requirements: ${lifecycle.requirements.join(", ") || "none"}`,
						`Required input: ${lifecycle.setupInput?.join(", ") || "none declared"}`,
						`Persists after uninstall: ${[...(lifecycle.persistentChanges ?? []), ...hostEffects(plugin).flatMap(effect => (effect.persists ? [effect.persists] : []))].join(", ") || "none declared"}`,
						`Plugin dependencies: ${lifecycle.pluginDependencies.join(", ") || "none"}`,
						`Collected data: ${lifecycle.collectedData.join(", ") || "none"}`,
					]
				: []),
		];
	}

	#feedbackLine(): string | undefined {
		if (!this.#feedback) return undefined;
		const color =
			this.#feedback.kind === "success"
				? "success"
				: this.#feedback.kind === "failure"
					? "error"
					: this.#feedback.kind === "warning"
						? "warning"
						: "contentAccent";
		return theme.fg(color, this.#feedback.message);
	}

	#renderTabs(inner: number): string[] {
		const labels = this.#state.tabs.map((tab, index) => {
			const label = ` ${tab.label} (${tab.count}) `;
			return index === this.#state.activeTabIndex ? theme.selected(label, "text") : theme.fg("muted", label);
		});
		return inner >= 56 ? [labels.join(" ")] : [labels[0]!, labels.slice(1).join(" ")];
	}

	#emptyMessage(): string {
		if (this.#state.loading) return "Loading plugin information…";
		if (this.#state.searchQuery) return "No plugins match this search.";
		switch (this.#activeTabId()) {
			case "installed":
				return "No plugins installed. Open All to browse.";
			case "recommended":
				return "No recommended plugins need installation.";
			default:
				return "No plugins available. Add or refresh a marketplace.";
		}
	}

	#browseBody(width: number): SelectorFrameLine[] {
		const installed = this.#activeTabId() !== "recommended";
		const compact = width < 56;
		const updateWidth = compact ? 3 : 6;
		const statusWidth = compact ? 8 : 22;
		const nameWidth = Math.max(2, width - 15 - updateWidth - statusWidth);
		const widths = [nameWidth, 7, updateWidth, statusWidth];
		const row = (cells: string[], selected = false, muted = false) =>
			selectorRow(
				installed ? cells : [cells[0]!],
				installed ? widths : [width - 2],
				selected,
				muted ? "muted" : "text",
			);
		const plugins = this.#state.searchFiltered;
		const body: SelectorFrameLine[] = [row(["Plugin", "Scope", compact ? "Upd" : "Update", "Status"], false, true)];
		for (const [index, plugin] of plugins.entries()) {
			const baseName = plugin.displayName || plugin.name;
			const duplicateName = plugins.some(
				candidate => candidate.id !== plugin.id && (candidate.displayName || candidate.name) === baseName,
			);
			const name = duplicateName && plugin.marketplace ? `${baseName} · ${plugin.marketplace}` : baseName;
			const status = pluginStatus(plugin);
			body.push(
				row(
					[
						fitPluginName(name, installed ? nameWidth : width - 2),
						plugin.installed ? pluginScope(plugin) : "",
						canUpgrade(plugin) ? "Yes" : "",
						compact ? (compactStatuses[status] ?? status) : status,
					],
					this.#browseFocus === "plugin" && index === this.#state.selectedIndex,
					plugin.installed && !plugin.enabled,
				),
			);
		}
		if (!plugins.length) body.push(selectorCompactRow(theme.fg("muted", this.#emptyMessage())));
		return body;
	}

	#canConfirmBrowse(): boolean {
		if (!this.#confirmAfterNavigation) return true;
		const plugin = this.#selectedPlugin();
		return this.#browseFocus === "plugin" && !!plugin?.installed && primaryAction(plugin) === "Details";
	}

	#browseActionKey(): string | undefined {
		const selected = this.#selectedPlugin();
		switch (this.#browseFocus) {
			case "upgrade-all":
				return JSON.stringify(this.#upgradeTargets().map(plugin => this.#reviewUpgrade(plugin)));
			case "uninstall":
				return selected?.installed ? JSON.stringify(this.#reviewRemoval(selected)) : undefined;
			case "recommended":
				return JSON.stringify(this.#reviewBulk(this.#state.searchFiltered));
			case "plugin":
				if (!selected) return undefined;
				if (!selected.installed) return JSON.stringify(this.#reviewInstall(selected, "user"));
				if (canUpgrade(selected)) return JSON.stringify(this.#reviewUpgrade(selected));
				return JSON.stringify([
					pluginSelectionKey(selected),
					selected.version,
					selected.installPath,
					readinessAction(selected),
				]);
		}
	}

	#renderBrowse(width: number, rows: number, inner: number, feedback?: string): string[] {
		const selected = this.#selectedPlugin();
		const name = selected?.displayName || selected?.name;
		const targets = this.#upgradeTargets();
		const scopes = [...new Set(targets.map(pluginScope))].sort().reverse();
		const scopeLabel = scopes.length ? ` · ${scopes.join(", ")}` : "";
		const count = inner >= 54 ? installationCountLabel(targets.length) : String(targets.length);
		const fullBatchLabel = `Upgrade all plugins… · ${count}${scopeLabel}`;
		const batchLabel =
			visibleWidth(fullBatchLabel) <= inner - 2 ? fullBatchLabel : `Upgrade all (${targets.length})${scopeLabel}`;
		const scope = selected?.installed ? pluginScope(selected) : "";
		const fullRemovalLabel = scope ? `Uninstall ${name} · ${scope} scope` : "";
		const removalLabel =
			scope && name && visibleWidth(fullRemovalLabel) > inner - 2
				? `Uninstall ${fitPluginName(name, Math.max(1, inner - 15 - scope.length))} · ${scope}`
				: fullRemovalLabel;
		const recommended = this.#browseActions().includes("recommended");
		const actionRow = (label: string, focus: BrowseFocus, enabled: boolean) =>
			selectorRow([label], [inner - 2], this.#browseFocus === focus, enabled ? "text" : "muted");
		const actions = [
			actionRow(batchLabel, "upgrade-all", targets.length > 0),
			recommended
				? actionRow(INSTALL_RECOMMENDED_PLUGINS, "recommended", true)
				: actionRow(removalLabel, "uninstall", !!removalLabel),
		];
		let enter = "";
		let overflowTarget: string | undefined;
		if (!this.#state.loading && !this.#operationInFlight && this.#canConfirmBrowse()) {
			switch (this.#browseFocus) {
				case "upgrade-all":
					enter = inner >= 45 ? "Enter: Upgrade all listed installations" : "Enter: Upgrade all";
					break;
				case "uninstall":
					enter = `Enter: Uninstall from ${scope}${inner >= 36 ? " scope" : ""}`;
					if (removalLabel !== fullRemovalLabel) overflowTarget = name;
					break;
				case "recommended":
					enter = `Enter: ${INSTALL_RECOMMENDED_PLUGINS}`;
					break;
				case "plugin":
					if (selected) {
						const action = `Enter: ${primaryAction(selected)}`;
						const label = `${action} · ${name}`;
						if (visibleWidth(label) <= inner) enter = label;
						else {
							enter = action;
							overflowTarget = name;
						}
					}
			}
		}
		this.#shownBrowseAction = this.#operationInFlight || this.#state.loading ? undefined : this.#browseActionKey();
		const status =
			feedback ??
			(this.#state.loadError ? theme.fg("error", `Unavailable: ${this.#state.loadError}`) : undefined) ??
			(this.#state.warning ? theme.fg("warning", this.#state.warning) : "");
		const statusText = status || overflowTarget;
		const statusLines = statusText ? wrapTextWithAnsi(statusText.replace(/[\r\n]+/g, " "), inner) : [];
		const sideWidth = inner >= 85 ? Math.floor(inner * 0.3) : 0;
		const sideLines =
			sideWidth && name
				? [
						theme.bold(theme.fg("muted", "Description")),
						...wrapTextWithAnsi(name, sideWidth),
						...(selected?.description ? wrapTextWithAnsi(replaceTabs(selected.description), sideWidth) : []),
					]
				: [];
		const body = this.#browseBody(inner - (sideWidth ? sideWidth + 3 : 0));
		const searchLabel = "Search plugins: ";
		const search = this.#searchInput.focused
			? this.#searchInput.render(inner, searchLabel)
			: [truncateToWidth(searchLabel + this.#state.searchQuery, inner)];
		const cancel = this.#state.searchQuery ? (inner >= 45 ? "clear search" : "clear") : "back";
		return selectorFrame(
			width,
			rows,
			"Plugin manager",
			"",
			[...this.#renderTabs(inner), ...search],
			body,
			[enter, statusLines[0] ?? "", statusLines[1] ?? ""],
			[
				this.#setupAbort
					? "Esc: interrupt setup"
					: inner >= 53
						? "←/→ or Tab: switch tabs · ↑/↓: select · F2: Details"
						: "Tabs ←/→ · ↑/↓ · F2: Details",
				`Ctrl+R: ${this.#state.loadError || this.#state.warning ? "retry" : "refresh"} · Esc: ${cancel}`,
			],
			{
				actions,
				fullWidth: true,
				selectedBodyIndex: selected ? this.#state.selectedIndex + 1 : undefined,
				stickyBodyRows: 1,
				fixedBrowse: {
					sidePane: sideWidth
						? { width: sideWidth, lines: sideLines, overflowHint: "F2: full description" }
						: undefined,
				},
			},
		);
	}

	override render(width: number): string[] {
		const rows = this.#rows();
		const inner = selectorFrameContentWidth(width, this.#view === "browse");
		const feedback = this.#feedbackLine();
		if (this.#view === "browse") return this.#renderBrowse(width, rows, inner, feedback);
		if (this.#operationInFlight) {
			return selectorFrame(
				width,
				rows,
				"Plugin operation",
				"",
				[],
				[],
				[feedback ?? "Working…", this.#setupAbort ? "Esc: interrupt setup" : ""],
				[],
			);
		}

		if (this.#view === "bulk-review") {
			const recommended = this.#state.allPlugins.filter(item => item.recommended && !item.installed);
			const review = this.#reviewBulk(recommended);
			const action = `Install ${recommended.length} plugins in user scope`;
			const changes = review.changes.map(change => {
				const field = change.field.replace(/^plugin:marketplace:(.*):catalog$/, "$1");
				return `${field}: ${change.before} → ${change.after}`;
			});
			const feedbackRows = feedback ? wrapTextWithAnsi(feedback, inner).length : 0;
			const page = this.#detailsPager.render(
				[...changes, review.consequence],
				inner,
				Math.max(1, rows - 10 - feedbackRows),
			);
			return selectorFrame(
				width,
				rows,
				"Recommended plugins",
				"",
				[],
				[selectorRow([action], [inner - 2], true)],
				[...(feedback ? [feedback] : []), ...page],
				["Enter: Install", ...this.#detailsPager.pagingHint("PgUp/PgDn"), "Esc: back"],
				{ selectedBodyIndex: 0 },
			);
		}

		if (this.#view === "upgrade-results") {
			const labels = { upgraded: "Upgraded", failed: "Failed", skipped: "Skipped", current: "Already current" };
			const details = this.#upgradeOutcomes.map(
				({ target, status, message }) =>
					`${labels[status]} · ${target.pluginId} · ${target.scope} scope · ${target.from} → ${target.to}${message ? ` · ${message}` : ""}`,
			);
			const footer = ["Enter / Esc: back"];
			const content = [...(feedback ? [feedback] : []), ...details];
			const capacity = Math.max(1, rows - 6);
			const page = this.#upgradePager.render(content, inner, capacity);
			const paging = this.#upgradePager.pagingHint("↑/↓ or PgUp/PgDn");
			return selectorFrame(width, rows, "Plugin upgrade results", "", [], [], page, [...footer, ...paging]);
		}

		const plugin = this.#selectedPlugin();
		if (!plugin) {
			this.#view = "browse";
			return this.render(width);
		}
		if (this.#view === "details") {
			const actions = this.#detailsActions(plugin);
			const selectedAction = actions[this.#actionIndex];
			const isUpgrade = selectedAction === UPGRADE_PLUGIN || selectedAction === "Upgrade and set up";
			const effect = this.#installedAction(selectedAction)?.describe(plugin);
			const review = effect
				? [
						`Target: ${effect.scope}`,
						...effect.changes.map(change => `${change.field}: ${change.before} → ${change.after}`),
						effect.consequence,
					]
				: [];
			const feedbackRows = feedback ? wrapTextWithAnsi(feedback, inner).length : 0;
			const titleRows = Math.min(2, wrapTextWithAnsi(plugin.displayName || plugin.name, inner).length);
			const capacity = Math.max(1, rows - actions.length - titleRows - 8 - feedbackRows);
			const visible = this.#detailsPager.render(this.#metadata(plugin, review), inner, capacity);
			const paging = this.#detailsPager.pagingHint("PgUp/PgDn");
			return selectorFrame(
				width,
				rows,
				"Plugin details",
				plugin.displayName || plugin.name,
				[],
				actions.map((action, index) => selectorRow([action], [inner - 2], index === this.#actionIndex)),
				[...visible, ...(feedback ? [feedback] : [])],
				[...(isUpgrade ? [`Enter: ${selectedAction}`] : []), ...paging, "Esc: back"],
				{ selectedBodyIndex: this.#actionIndex, minimumDetailRows: 3 },
			);
		}

		return [];
	}

	handleInput(data: string): void {
		if (this.#operationInFlight) {
			if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) this.#setupAbort?.abort();
			return;
		}
		if (matchesKey(data, "ctrl+c")) {
			// Ctrl+C belongs to interruption, never to menu navigation.
			return;
		}
		const confirm = matchesSelectorKey(data, "confirm");
		if (confirm && isKeyRepeat(data)) return;
		if (!confirm) this.#confirmAfterNavigation = false;
		if (this.#view === "browse") {
			if (matchesKey(data, "escape")) {
				if (this.#searchInput.getValue()) {
					this.#searchInput.focused = false;
					this.#searchInput.setValue("");
					this.#browseFocus = "plugin";
					this.#state.selectedIndex = 0;
					this.#applyFilters();
					this.#requestRender();
				} else {
					this.#closed = true;
					this.onClose?.();
				}
			} else if (matchesKey(data, "tab") || (!this.#searchInput.focused && matchesKey(data, "right")))
				this.#switchTab(1);
			else if (matchesKey(data, "shift+tab") || (!this.#searchInput.focused && matchesKey(data, "left")))
				this.#switchTab(-1);
			else if (matchesSelectorKey(data, "up") || matchesSelectorKey(data, "down")) {
				this.#searchInput.focused = false;
				this.#moveSelection(matchesSelectorKey(data, "up") ? -1 : 1);
			} else if (matchesKey(data, "f2")) {
				this.#openDetails();
				this.#requestRender();
			} else if (confirm) {
				this.#searchInput.focused = false;
				if (this.#state.loading || !this.#canConfirmBrowse()) return;
				if (this.#live && this.#shownBrowseAction !== this.#browseActionKey()) {
					this.#requestRender();
					return;
				}
				const plugin = this.#selectedPlugin();
				if (this.#browseFocus === "upgrade-all") void this.#runUpgradeAll(this.#upgradeTargets());
				else if (this.#browseFocus === "uninstall" && plugin?.installed)
					this.#runInstalledAction(plugin, this.#installedAction(`Uninstall from ${pluginScope(plugin)} scope`)!);
				else if (this.#browseFocus === "recommended") void this.#runBulkInstall();
				else if (plugin && !plugin.installed) this.#install(plugin, "user");
				else if (plugin && canUpgrade(plugin))
					this.#runInstalledAction(plugin, this.#installedAction(UPGRADE_PLUGIN)!);
				else if (plugin && readinessAction(plugin)) this.#resumeSetup(plugin, readinessAction(plugin) === "Retry");
				else this.#openDetails();
				this.#requestRender();
			} else if (matchesKey(data, "ctrl+r")) void this.#reload(true);
			else {
				const before = this.#searchInput.getValue();
				this.#searchInput.handleInput(data);
				if (this.#searchInput.focused) this.#requestRender();
				if (this.#searchInput.getValue() !== before) {
					this.#searchInput.focused = true;
					this.#state.selectedIndex = 0;
					this.#browseFocus = "plugin";
					this.#feedback = undefined;
					this.#applyFilters();
					this.#requestRender();
				}
			}
			return;
		}

		if (this.#view === "upgrade-results") {
			if (matchesKey(data, "escape") || confirm) {
				this.#view = "browse";
				this.#upgradeOutcomes = [];
				this.#feedback = undefined;
				this.#confirmAfterNavigation = confirm;
			} else if (!this.#upgradePager.handleInput(data)) {
				if (matchesSelectorKey(data, "up")) this.#upgradePager.page(-1);
				else if (matchesSelectorKey(data, "down")) this.#upgradePager.page(1);
				else return;
			}
			this.#requestRender();
			return;
		}

		if (matchesKey(data, "escape")) {
			this.#view = "browse";
			this.#actionIndex = 0;
			this.#requestRender();
			return;
		}

		const plugin = this.#selectedPlugin();
		const actionCount = this.#view === "details" && plugin ? this.#detailsActions(plugin).length : 0;
		if (matchesSelectorKey(data, "up") || matchesSelectorKey(data, "down")) {
			if (actionCount)
				this.#actionIndex =
					(this.#actionIndex + (matchesSelectorKey(data, "up") ? -1 : 1) + actionCount) % actionCount;
			this.#detailsPager.reset();
			this.#requestRender();
		} else if (this.#detailsPager.handleInput(data)) {
			this.#requestRender();
		} else if (matchesSelectorKey(data, "confirm")) {
			if (this.#operationInFlight) return;
			if (this.#view === "details") this.#activateDetailAction();
			else void this.#runBulkInstall();
			this.#requestRender();
		}
	}
}
