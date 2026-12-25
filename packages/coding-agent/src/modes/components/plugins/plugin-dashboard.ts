import * as os from "node:os";
import * as path from "node:path";
import { Container, Input, matchesKey, replaceTabs, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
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
	type ReviewedPluginUpgrade,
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
	selectorFrame,
	selectorFrameContentWidth,
	selectorProse,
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

type View = "browse" | "details" | "bulk-review" | "upgrade-review" | "upgrade-results";

const UPGRADE_PLUGIN = "Upgrade plugin";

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
		scrollOffset: 0,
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
	const state = plugin.readiness?.state;
	if (state !== "ready" && (state || plugin.lifecycle?.setupRequired)) {
		const label = {
			setup_required: "Setup required",
			unavailable: "Unavailable",
			degraded: "Degraded",
			rate_limited: "Rate limited",
			error: "Error",
		};
		return state ? label[state] : "Finish setup";
	}
	return plugin.hasUpdate ? "Ready · update available" : "Ready";
}

function hostEffects(plugin: DashboardPlugin) {
	return (
		plugin.lifecycle?.setupEffects?.filter(effect => !effect.platform || effect.platform === process.platform) ?? []
	);
}

function canUpgrade(plugin: DashboardPlugin): boolean {
	return plugin.installed && plugin.source === "marketplace" && plugin.hasUpdate;
}

function primaryAction(plugin: DashboardPlugin, reviewUpgrade: boolean): string {
	if (reviewUpgrade) return "Review upgrade";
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
	#shownInstall?: string;
	#live = false;
	#view: View = "browse";
	#actionIndex = 0;
	#detailOffset = 0;
	#operationInFlight = false;
	#upgradeReview: ReviewedPluginUpgrade[] = [];
	#upgradeReviewShown = false;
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
	) => Promise<DashboardPlugin["readiness"]>;
	onReloadContributions?: () => Promise<void>;
	onRequestRender?: () => void;

	private constructor(
		state: PluginDashboardState,
		operations: PluginDashboardOperations,
		rows: () => number,
		projectScopeAvailable: boolean,
	) {
		super();
		this.#state = state;
		this.#operations = operations;
		this.#rows = rows;
		this.#searchInput.setValue(state.searchQuery);
		this.#searchInput.setCursorToEnd();
		this.#projectScopeAvailable = projectScopeAvailable;
	}

	static async create(
		cwd: string,
		rows: number | (() => number) = () => process.stdout.rows || 24,
		initialTab: PluginTabId = "all",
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
				else await manager.uninstallPlugin(plugin.id, plugin.scope);
			},
			setEnabled: async (plugin, enabled) => {
				if (plugin.source === "npm") await npmManager.setEnabled(plugin.id.slice("npm:".length), enabled);
				else await manager.setPluginEnabled(plugin.id, enabled, plugin.scope);
			},
			upgrade: async plugin => {
				if (plugin.source !== "marketplace") throw new Error("Updates for package plugins use the package CLI.");
				const result = await manager.refreshMarketplaces(plugin.marketplace ? [plugin.marketplace] : undefined);
				setWarning(formatMarketplaceRefreshWarning(result) ?? null);
				if (!plugin.marketplace || result.failed.includes(plugin.marketplace))
					throw new Error(
						`Marketplace ${plugin.marketplace ?? "source"} could not be refreshed; upgrade was not started.`,
					);
				const update = (await manager.checkForUpdates()).find(
					candidate => candidate.pluginId === plugin.id && candidate.scope === plugin.scope,
				);
				if (!update || update.from !== plugin.version || update.to !== plugin.updateVersion)
					throw new StaleActionReviewError();
				await manager.upgradePlugin(plugin.id, plugin.scope, {
					validateCatalog: catalog =>
						validateInstallTarget(
							{ ...plugin, lifecycle: plugin.catalogLifecycle ?? plugin.lifecycle },
							plugin.scope ?? "user",
							catalog,
						),
				});
			},
			prepareUpgradeAll: plugins =>
				preparePluginUpgradeBatch(
					manager,
					plugins.map(plugin => ({
						pluginId: plugin.id,
						scope: plugin.scope ?? "user",
						from: plugin.version!,
						to: plugin.updateVersion!,
					})),
				),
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
		return this.#state.tabs[this.#state.activeTabIndex]?.id ?? "all";
	}

	#selectedPlugin(): DashboardPlugin | null {
		return this.#state.searchFiltered[this.#state.selectedIndex - Number(this.#hasUpgradeAll())] ?? null;
	}

	#hasBulkAction(): boolean {
		return this.#activeTabId() === "recommended" && this.#state.searchFiltered.length > 0 && !this.#state.searchQuery;
	}

	#hasUpgradeAll(): boolean {
		return this.#activeTabId() === "updates" && this.#state.tabFiltered.some(canUpgrade);
	}

	#upgradeAllSelected(): boolean {
		return this.#hasUpgradeAll() && this.#state.selectedIndex === 0;
	}

	#choiceCount(): number {
		return this.#state.searchFiltered.length + Number(this.#hasBulkAction() || this.#hasUpgradeAll());
	}

	#bulkSelected(): boolean {
		return this.#hasBulkAction() && this.#state.selectedIndex === this.#state.searchFiltered.length;
	}

	#applyFilters(selectionKey?: string): void {
		this.#state.searchQuery = this.#searchInput.getValue();
		this.#state.tabFiltered = filterByTab(this.#state.allPlugins, this.#activeTabId());
		this.#state.searchFiltered = applySearch(this.#state.tabFiltered, this.#state.searchQuery);
		if (selectionKey) {
			const index = this.#state.searchFiltered.findIndex(item => pluginSelectionKey(item) === selectionKey);
			if (index >= 0) this.#state.selectedIndex = index + Number(this.#hasUpgradeAll());
		}
		this.#clampSelection();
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
	}

	#clampSelection(): void {
		const count = this.#choiceCount();
		if (count === 0) {
			this.#state.selectedIndex = 0;
			this.#state.scrollOffset = 0;
			return;
		}
		this.#state.selectedIndex = Math.max(0, Math.min(this.#state.selectedIndex, count - 1));
	}

	#switchTab(delta: -1 | 1): void {
		this.#searchInput.focused = false;
		this.#state.activeTabIndex =
			(this.#state.activeTabIndex + delta + this.#state.tabs.length) % this.#state.tabs.length;
		this.#state.selectedIndex = 0;
		this.#state.scrollOffset = 0;
		this.#feedback = undefined;
		this.#applyFilters();
		this.#requestRender();
	}

	#moveSelection(delta: -1 | 1): void {
		const count = this.#choiceCount();
		if (!count) return;
		this.#state.selectedIndex = (this.#state.selectedIndex + delta + count) % count;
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

	#reviewsUpgradeOnEnter(plugin: DashboardPlugin): boolean {
		return this.#activeTabId() === "updates" && canUpgrade(plugin);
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
			...(canUpgrade(plugin) ? [UPGRADE_PLUGIN] : []),
			`Uninstall from ${pluginScope(plugin)} scope`,
		];
	}

	#openDetails(selectedAction?: string): void {
		if (this.#upgradeAllSelected()) {
			if (!this.#state.loading) void this.#openUpgradeReview();
			return;
		}
		if (this.#bulkSelected()) {
			this.#view = "bulk-review";
			this.#actionIndex = 0;
			return;
		}
		const plugin = this.#selectedPlugin();
		if (!plugin) return;
		this.#view = "details";
		this.#actionIndex = selectedAction ? Math.max(0, this.#detailsActions(plugin).indexOf(selectedAction)) : 0;
		this.#detailOffset = 0;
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
		++this.#refreshGeneration;
		this.#state.loading = false;
		this.#operationInFlight = true;
		this.#feedback = { kind: "progress", message: `${label} in progress… ${identity}` };
		this.#requestRender();
		try {
			await operation();
			this.#view = "browse";
			let match: DashboardPlugin | undefined;
			try {
				if (label !== "Setup" && label !== "Readiness check") await this.onReloadContributions?.();
				const plugins = await this.#operations.load();
				match = plugins.find(
					item =>
						item.source === target?.source &&
						item.id === target?.id &&
						(label === "Removal" ? !item.installed : item.scope === (destination ?? target?.scope)),
				);
				if (!match && label === "Removal")
					match = plugins.find(item => item.source === target?.source && item.id === target?.id && item.installed);
				if (match && !filterByTab([match], this.#activeTabId()).length) this.#state.activeTabIndex = 0;
				this.#replacePlugins(plugins, match ? pluginSelectionKey(match) : undefined);
				const upgraded = label === "Upgrade" && match;
				this.#feedback = {
					kind: "success",
					message: upgraded
						? `Upgrade completed. ${identity} · ${upgraded.version ?? "unknown version"} · ${pluginStatus(upgraded)}`
						: `${label} completed. ${identity}.`,
				};
			} catch {
				this.#feedback = {
					kind: "warning",
					message: `${label} completed. ${identity}. Status refresh failed; Ctrl+R: retry.`,
				};
			}
			if (afterSuccess && match?.installed) await afterSuccess(match);
		} catch (error) {
			if (error instanceof StaleActionReviewError) {
				this.#view = label === "Installation" || label === "Upgrade" ? "browse" : "details";
				this.#actionIndex = 0;
				try {
					this.#replacePlugins(await this.#operations.load(), target ? pluginSelectionKey(target) : undefined);
				} catch {
					/* Keep the stale-action error visible. */
				}
			}
			this.#feedback = {
				kind: "failure",
				message: `${label} failed for ${identity}: ${error instanceof Error ? error.message : String(error)}. Retry the action.`,
			};
		} finally {
			this.#operationInFlight = false;
			this.#requestRender();
		}
	}

	async #openUpgradeReview(): Promise<void> {
		const targets = this.#state.tabFiltered.filter(canUpgrade);
		this.#operationInFlight = true;
		this.#feedback = { kind: "progress", message: "Preparing plugin upgrade review…" };
		this.#requestRender();
		try {
			this.#upgradeReview = await this.#operations.prepareUpgradeAll(targets);
			if (!this.#upgradeReview.length) throw new StaleActionReviewError();
			this.#upgradePager.reset();
			this.#upgradeReviewShown = false;
			this.#view = "upgrade-review";
			this.#feedback = undefined;
		} catch (error) {
			await this.#handleUpgradeError(error);
		} finally {
			this.#operationInFlight = false;
			this.#requestRender();
		}
	}

	async #handleUpgradeError(error: unknown): Promise<void> {
		this.#view = "browse";
		if (error instanceof StalePluginUpgradeError || error instanceof StaleActionReviewError) {
			try {
				this.#replacePlugins(await this.#operations.load());
			} catch {
				// Keep the stale review message visible.
			}
		}
		this.#feedback = {
			kind: "failure",
			message: `Batch upgrade · ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	async #runUpgradeAll(): Promise<void> {
		if (!this.#upgradeReviewShown || this.#operationInFlight) return;
		this.#operationInFlight = true;
		const progress = (message: string) => {
			this.#feedback = { kind: "progress", message };
			this.#requestRender();
		};
		progress("Confirming plugin upgrades…");
		try {
			const result = await this.#operations.upgradeAll(this.#upgradeReview, progress);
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
				warnings.push("Plugin status refresh failed. Ctrl+R: retry from Updates.");
			}
			this.#feedback = warnings.length ? { kind: "warning", message: warnings.join(" ") } : undefined;
			this.#upgradePager.reset();
			this.#view = "upgrade-results";
		} catch (error) {
			await this.#handleUpgradeError(error);
		} finally {
			this.#upgradeReview = [];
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
				message: `Recommended setup failed: ${error instanceof Error ? error.message : String(error)}. Retry from the review.`,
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
		if (action === UPGRADE_PLUGIN)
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
			const review = installedAction.describe(plugin);
			void this.#runOperation(installedAction.label, () =>
				executeReviewedAction(
					review,
					async () => {
						const plugins = await this.#operations.load();
						const target = plugins.find(item => item.installed && pluginSelectionKey(item) === review.identity);
						return target ? { target, review: installedAction.describe(target) } : undefined;
					},
					target => installedAction.execute(target),
				),
			);
		}
	}

	async #setup(plugin: DashboardPlugin, probeOnly = false): Promise<void> {
		if (!this.onSetup || !plugin.lifecycle?.setupRequired || !plugin.enabled || plugin.shadowedBy) return;
		this.#setupAbort = new AbortController();
		const progress = (message: string) => {
			this.#feedback = { kind: "progress", message };
			this.#requestRender();
		};
		try {
			progress(`Checking ${plugin.displayName ?? plugin.name} readiness…`);
			plugin.readiness = (await this.onSetup(plugin, this.#setupAbort.signal, progress, probeOnly)) ?? {
				state: "ready",
			};
			this.#feedback =
				plugin.readiness.state === "ready"
					? { kind: "success", message: `${plugin.displayName ?? plugin.name} is ready.` }
					: {
							kind: "warning",
							message: [pluginStatus(plugin), plugin.readiness.reason, readinessGuidance(plugin)]
								.filter(Boolean)
								.join(" · "),
						};
		} catch (error) {
			this.#feedback = {
				kind: "warning",
				message: `${probeOnly ? "Readiness check" : "Finish setup"} · ${error instanceof Error ? error.message : String(error)}`,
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

	#metadata(plugin: DashboardPlugin, showStatus: boolean): string[] {
		const lifecycle = plugin.lifecycle;
		return [
			`Identifier: ${plugin.id}`,
			`Source: ${plugin.source}${plugin.marketplace ? ` · ${plugin.marketplace}` : ""}`,
			...(showStatus ? [`Status: ${pluginStatus(plugin)}`] : []),
			...(plugin.readiness?.reason ? [`Reason: ${plugin.readiness.reason}`] : []),
			...(readinessGuidance(plugin) ? [readinessGuidance(plugin)!] : []),
			`Scope: ${pluginScope(plugin)}`,
			...(plugin.installed && plugin.version ? [`Installed version: ${plugin.version}`] : []),
			...(plugin.catalogVersion ? [`Catalog version: ${plugin.catalogVersion}`] : []),
			...(plugin.updateVersion ? [`Available version: ${plugin.updateVersion}`] : []),
			...(plugin.shadowedBy ? [`Availability: shadowed by ${plugin.shadowedBy} scope`] : []),
			...(plugin.source === "marketplace" ? [`Dependency install order: ${dependencyPlanText(plugin)}`] : []),
			...(plugin.dependencyPlanError ? [`Dependency plan error: ${plugin.dependencyPlanError}`] : []),
			...hostEffects(plugin).map(effect => `${effect.description}: ${formatSetupCommand(effect.argv)}`),
			...(plugin.description ? [`Description: ${replaceTabs(plugin.description)}`] : []),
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

	#renderTabs(wide: boolean): string[] {
		const labels = this.#state.tabs.map((tab, index) => {
			const label = `${tab.label} (${tab.count})`;
			return index === this.#state.activeTabIndex
				? theme.bg("selectedBg", theme.fg("text", ` ${label} `))
				: theme.fg("muted", ` ${label} `);
		});
		return wide ? [labels.join("  ")] : [labels.slice(0, 2).join("  "), labels.slice(2).join("  ")];
	}

	#emptyMessage(): string {
		if (this.#state.searchQuery)
			return `No plugins match “${this.#state.searchQuery}”. Edit the search or press Esc to clear it.`;
		switch (this.#activeTabId()) {
			case "installed":
				return "No plugins are installed. Open Discover to review available plugins.";
			case "recommended":
				return "No recommended plugins need installation.";
			case "updates":
				return "Installed plugins are up to date.";
			default:
				return "No plugins are available. Add or refresh a marketplace, then retry.";
		}
	}

	#browseBody(inner: number, wide: boolean): { body: SelectorFrameLine[]; selectedBodyIndex?: number } {
		const body: SelectorFrameLine[] = [];
		let selectedBodyIndex: number | undefined;
		if (wide) body.push(selectorRow(["Plugin", "Status", "Scope"], [inner - 33, 18, 9], false, "muted"));
		const upgradeAll = this.#hasUpgradeAll();
		if (upgradeAll) {
			const count = this.#state.tabFiltered.filter(canUpgrade).length;
			const countLabel = installationCountLabel(count);
			const selected = this.#upgradeAllSelected();
			if (selected) selectedBodyIndex = body.length;
			body.push(
				selectorRow(
					wide ? ["Upgrade all plugins…", countLabel, ""] : [`Upgrade all plugins… (${count})`],
					wide ? [inner - 33, 18, 9] : [inner - 2],
					selected,
				),
			);
		}
		for (let index = 0; index < this.#state.searchFiltered.length; index++) {
			const plugin = this.#state.searchFiltered[index]!;
			const baseName = plugin.displayName || plugin.name;
			const duplicateName = this.#state.searchFiltered.some(
				(candidate, candidateIndex) =>
					candidateIndex !== index && (candidate.displayName || candidate.name) === baseName,
			);
			const name = duplicateName && plugin.marketplace ? `${baseName} · ${plugin.marketplace}` : baseName;
			const listName = this.#reviewsUpgradeOnEnter(plugin)
				? `${name} · ${plugin.version ?? "unknown"} → ${plugin.updateVersion ?? "latest"}`
				: name;
			const selected = index + Number(upgradeAll) === this.#state.selectedIndex;
			if (selected) selectedBodyIndex = body.length;
			body.push(
				selectorRow(
					wide ? [listName, pluginStatus(plugin), pluginScope(plugin)] : [`${listName} · ${pluginStatus(plugin)}`],
					wide ? [inner - 33, 18, 9] : [inner - 2],
					selected,
					plugin.installed && !plugin.enabled ? "muted" : "text",
				),
			);
		}
		if (this.#hasBulkAction()) {
			const selected = this.#bulkSelected();
			if (selected) selectedBodyIndex = body.length;
			body.push(
				selectorRow(
					wide
						? ["Review recommended setup…", `${this.#state.searchFiltered.length} plugins`, "user"]
						: ["Review recommended setup…"],
					wide ? [inner - 33, 18, 9] : [inner - 2],
					selected,
				),
			);
		}
		if (!this.#state.searchFiltered.length) body.push(selectorProse(this.#emptyMessage()));
		return { body, selectedBodyIndex };
	}

	override render(width: number): string[] {
		const rows = this.#rows();
		const inner = selectorFrameContentWidth(width);
		const wide = inner >= 68;
		const feedback = this.#feedbackLine();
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
		if (this.#view === "browse") {
			const { body, selectedBodyIndex } = this.#browseBody(inner, wide);
			const selected = this.#selectedPlugin();
			this.#shownInstall =
				selected && !selected.installed ? JSON.stringify(this.#reviewInstall(selected, "user")) : undefined;
			const details = [
				...(feedback ? [feedback] : []),
				...(selected
					? [
							`Enter: ${primaryAction(selected, this.#reviewsUpgradeOnEnter(selected))} · ${selected.displayName || selected.name}${selected.installed ? ` · ${pluginScope(selected)} scope` : ""}`,
							...hostEffects(selected).map(effect => effect.description),
							...(readinessGuidance(selected) ? [readinessGuidance(selected)!] : []),
							...(selected.dependencyPlan?.some(item => item.dependency)
								? [
										`Dependencies: ${selected.dependencyPlan
											.filter(item => item.dependency)
											.map(item => item.pluginId.split("@")[0])
											.join(", ")}`,
									]
								: []),
							...(selected.lifecycle?.setupRequired && !hostEffects(selected).length
								? [
										...(selected.lifecycle.setupNotes?.length
											? selected.lifecycle.setupNotes
											: [
													selected.installed
														? "Check installed setup plan."
														: "Review setup after installation.",
												]),
										...selected.lifecycle.requirements,
									]
								: []),
							selected.description ?? "",
						]
					: this.#upgradeAllSelected()
						? ["Enter: Review upgrades for every installation in Updates"]
						: this.#bulkSelected()
							? ["Review every recommended plugin and its prerequisite effects before installation."]
							: []),
				...(this.#state.warning ? [theme.fg("warning", this.#state.warning)] : []),
				...(this.#state.loading && !feedback ? [theme.fg("contentAccent", "Loading plugin information…")] : []),
				...(this.#state.loadError ? [theme.fg("error", `Unavailable: ${this.#state.loadError}`)] : []),
			];
			return selectorFrame(
				width,
				rows,
				"Plugin manager",
				"",
				[
					...this.#renderTabs(wide),
					`${this.#searchInput.focused ? "Editing search · ↑/↓ for results" : "Search plugins"} (${selected ? this.#state.selectedIndex + 1 - Number(this.#hasUpgradeAll()) : 0}/${this.#state.searchFiltered.length})`,
					...this.#searchInput.render(inner),
				],
				body,
				details,
				[
					"←/→ or Tab to switch filters",
					`F2: Details · Ctrl+R: ${this.#state.loadError || this.#state.warning ? "retry" : "refresh"} · Esc: ${this.#state.searchQuery ? "clear search" : "back"}`,
				],
				{ selectedBodyIndex, stickyBodyRows: Number(wide) + Number(this.#hasUpgradeAll()), minimumDetailRows: 1 },
			);
		}

		if (this.#view === "bulk-review") {
			const recommended = this.#state.allPlugins.filter(item => item.recommended && !item.installed);
			const review = this.#reviewBulk(recommended);
			const action = `Install ${recommended.length} plugins in user scope`;
			return selectorFrame(
				width,
				rows,
				"Recommended plugins",
				"",
				[],
				[selectorRow([action], [inner - 2], true)],
				[
					`Target: ${review.identity}`,
					...review.changes.map(change => `${change.field}: ${change.before} → ${change.after}`),
					review.consequence,
					...(feedback ? [feedback] : []),
				],
				["Esc: back"],
				{ selectedBodyIndex: 0 },
			);
		}

		if (this.#view === "upgrade-review" || this.#view === "upgrade-results") {
			const reviewing = this.#view === "upgrade-review";
			const labels = { upgraded: "Upgraded", failed: "Failed", skipped: "Skipped", current: "Already current" };
			const details = reviewing
				? this.#upgradeReview.flatMap(target => [
						`${target.pluginId} · ${target.scope} scope · ${target.from} → ${target.to}`,
						...(target.plan.error
							? [`Dependency plan unavailable · ${target.plan.error}`]
							: target.dependencies.length
								? target.dependencies
								: ["No dependency changes"]),
					])
				: this.#upgradeOutcomes.map(
						({ target, status, message }) =>
							`${labels[status]} · ${target.pluginId} · ${target.scope} scope · ${target.from} → ${target.to}${message ? ` · ${message}` : ""}`,
					);
			const footer = reviewing ? ["Enter: Upgrade all", "Esc: cancel"] : ["Enter / Esc: Updates"];
			const content = [...(feedback ? [feedback] : []), ...details];
			if (reviewing) content.push("Setup can be completed from plugin details after the upgrade.");
			const controls = footer.flatMap(line => wrapTextWithAnsi(line, inner)).length;
			const capacity = Math.max(1, rows - controls - (reviewing ? 7 : 5));
			const page = this.#upgradePager.render(content, inner, capacity);
			const paging = this.#upgradePager.pagingHint("↑/↓ or PgUp/PgDn");
			if (reviewing) this.#upgradeReviewShown = true;
			return selectorFrame(
				width,
				rows,
				reviewing ? "Review plugin upgrades" : "Plugin upgrade results",
				reviewing ? installationCountLabel(this.#upgradeReview.length) : "",
				[],
				[],
				page,
				[...footer, ...paging],
			);
		}

		const plugin = this.#selectedPlugin();
		if (!plugin) {
			this.#view = "browse";
			return this.render(width);
		}
		if (this.#view === "details") {
			const actions = this.#detailsActions(plugin);
			const selectedAction = actions[this.#actionIndex];
			const isUpgrade = selectedAction === UPGRADE_PLUGIN;
			const effect = this.#installedAction(selectedAction)?.describe(plugin);
			const review = effect
				? [
						`Scope: ${effect.scope}`,
						isUpgrade ? `Status: ${pluginStatus(plugin)}` : effect.consequence,
						...effect.changes.map(change => `${change.field}: ${change.before} → ${change.after}`),
						...(isUpgrade ? [effect.consequence] : []),
					]
				: [];
			const metadata = [...review, ...this.#metadata(plugin, !isUpgrade)].flatMap(value =>
				wrapTextWithAnsi(value, inner),
			);
			const feedbackRows = feedback ? wrapTextWithAnsi(feedback, inner).length : 0;
			const availableRows = Math.max(1, rows - actions.length - 9 - feedbackRows);
			const scrolling = metadata.length > availableRows;
			const capacity = Math.max(1, availableRows - (scrolling ? 2 : 0));
			const start = Math.min(this.#detailOffset, Math.max(0, metadata.length - capacity));
			const visible = metadata.slice(start, start + capacity);
			if (metadata.length > capacity)
				visible.push(`Details ${start + 1}–${start + visible.length} of ${metadata.length}`);
			return selectorFrame(
				width,
				rows,
				"Plugin details",
				plugin.displayName || plugin.name,
				[],
				actions.map((action, index) => selectorRow([action], [inner - 2], index === this.#actionIndex)),
				[...visible, ...(feedback ? [feedback] : [])],
				[
					...(isUpgrade ? ["Enter: Confirm upgrade"] : []),
					...(scrolling ? ["PgUp/PgDn: more details"] : []),
					"Esc: back",
				],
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
		if (this.#view === "browse") {
			if (matchesKey(data, "escape")) {
				if (this.#searchInput.getValue()) {
					this.#searchInput.focused = false;
					this.#searchInput.setValue("");
					this.#applyFilters();
					this.#requestRender();
				} else if (this.#operationInFlight) {
					this.#feedback = {
						kind: "warning",
						message: "The operation is still running. This view will stay open until its outcome is known.",
					};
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
				if (this.#searchInput.focused) {
					this.#searchInput.focused = false;
					this.#requestRender();
				} else this.#moveSelection(matchesSelectorKey(data, "up") ? -1 : 1);
			} else if (matchesKey(data, "f2")) {
				this.#openDetails();
				this.#requestRender();
			} else if (matchesSelectorKey(data, "confirm")) {
				const plugin = this.#selectedPlugin();
				this.#searchInput.focused = false;
				if (this.#state.loading) return;
				if (plugin && !plugin.installed) {
					if (!this.#live || this.#shownInstall === JSON.stringify(this.#reviewInstall(plugin, "user")))
						this.#install(plugin, "user");
				} else if (plugin && this.#reviewsUpgradeOnEnter(plugin)) this.#openDetails(UPGRADE_PLUGIN);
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
					this.#feedback = undefined;
					this.#applyFilters();
					this.#requestRender();
				}
			}
			return;
		}

		if (this.#view === "upgrade-review" || this.#view === "upgrade-results") {
			if (matchesKey(data, "escape") || (this.#view === "upgrade-results" && matchesSelectorKey(data, "confirm"))) {
				this.#view = "browse";
				this.#upgradeReview = [];
				this.#upgradeOutcomes = [];
				this.#feedback = undefined;
			} else if (matchesSelectorKey(data, "confirm")) void this.#runUpgradeAll();
			else if (!this.#upgradePager.handleInput(data)) {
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
			this.#detailOffset = 0;
			this.#requestRender();
		} else if (this.#view === "details" && matchesSelectorKey(data, "pageUp")) {
			this.#detailOffset = Math.max(0, this.#detailOffset - 3);
			this.#requestRender();
		} else if (this.#view === "details" && matchesSelectorKey(data, "pageDown")) {
			this.#detailOffset += 3;
			this.#requestRender();
		} else if (matchesSelectorKey(data, "confirm")) {
			if (this.#operationInFlight) return;
			if (this.#view === "details") this.#activateDetailAction();
			else void this.#runBulkInstall();
			this.#requestRender();
		}
	}
}
