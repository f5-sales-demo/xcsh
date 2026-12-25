import type { PluginManager } from "../../../extensibility/plugins/manager";
import { type MarketplaceManager, resolvePluginDependencyPlan } from "../../../extensibility/plugins/marketplace";
import { snapshotPluginUpgrade } from "../../../extensibility/plugins/marketplace/batch-upgrade";
import { isPluginVersionNewer } from "../../../extensibility/plugins/marketplace/manager";
import { readInstalledLifecycle } from "../../../extensibility/plugins/marketplace/runtime";
import type { InstalledPluginSummary, MarketplacePluginEntry } from "../../../extensibility/plugins/marketplace/types";
import type { DashboardPlugin, PluginDashboardState, PluginTab, PluginTabId } from "./types";

export { normalizePluginDisplayName } from "./utils";

import { t } from "@f5-sales-demo/pi-utils";
import { normalizePluginDisplayName } from "./utils";

function npmToDashboard(npm: { name: string; version: string; enabled: boolean; path: string }): DashboardPlugin {
	return {
		id: `npm:${npm.name}`,
		name: normalizePluginDisplayName(npm.name),
		source: "npm",
		version: npm.version,
		installPath: npm.path,
		installed: true,
		enabled: npm.enabled !== false,
		hasUpdate: false,
	};
}

function installedToDashboard(summary: InstalledPluginSummary): DashboardPlugin {
	const entry = summary.entries[0];
	const atIdx = summary.id.lastIndexOf("@");
	const name = atIdx > 0 ? summary.id.slice(0, atIdx) : summary.id;
	const marketplace = atIdx > 0 ? summary.id.slice(atIdx + 1) : undefined;

	return {
		id: summary.id,
		name: normalizePluginDisplayName(name),
		marketplace,
		source: "marketplace",
		scope: summary.scope,
		version: entry?.version,
		installPath: entry?.installPath,
		installedEntries: summary.entries,
		installed: true,
		enabled: summary.effectiveEnabled ?? entry?.enabled !== false,
		shadowedBy: summary.shadowedBy,
		hasUpdate: false,
	};
}

function catalogToDashboard(
	entry: MarketplacePluginEntry,
	marketplace: string,
	available: MarketplacePluginEntry[],
): DashboardPlugin {
	let dependencyPlan: DashboardPlugin["dependencyPlan"];
	let dependencyPlanError: string | undefined;
	try {
		dependencyPlan = resolvePluginDependencyPlan(
			{ name: marketplace, owner: { name: marketplace }, plugins: available },
			entry.name,
			"user",
		);
	} catch (error) {
		dependencyPlanError = error instanceof Error ? error.message : String(error);
	}
	return {
		id: `${entry.name}@${marketplace}`,
		name: normalizePluginDisplayName(entry.name),
		displayName: entry.displayName,
		marketplace,
		source: "marketplace",
		version: entry.version,
		catalogVersion: entry.version,
		description: entry.description,
		category: entry.category,
		tags: entry.tags,
		author: entry.author?.name,
		homepage: entry.homepage,
		license: entry.license,
		installed: false,
		enabled: false,
		hasUpdate: false,
		recommended: entry.recommended,
		lifecycle: entry.lifecycle,
		dependencyPlan,
		dependencyPlanError,
	};
}

export async function loadAllPlugins(mgr: MarketplaceManager, npmMgr: PluginManager): Promise<DashboardPlugin[]> {
	const [npmPlugins, installedSummaries] = await Promise.all([
		npmMgr.list().catch(() => []),
		mgr.listInstalledPlugins().catch(() => []),
	]);

	const plugins: DashboardPlugin[] = [];

	for (const p of npmPlugins) {
		plugins.push(npmToDashboard(p));
	}

	const installedIds = new Set<string>();
	for (const plugin of await Promise.all(
		installedSummaries.map(async summary => {
			const installed = installedToDashboard(summary);
			installed.lifecycle = await readInstalledLifecycle(summary);
			return installed;
		}),
	)) {
		installedIds.add(plugin.id);
		plugins.push(plugin);
	}

	const marketplaces = await mgr.listMarketplaces().catch(() => []);
	for (const mkt of marketplaces) {
		if (!mkt.enabled) continue;
		const snapshot = await mgr.readMarketplaceCatalog(mkt).catch(() => undefined);
		if (!snapshot) continue;
		for (const entry of snapshot.plugins) {
			const catalog = catalogToDashboard(entry, mkt.name, snapshot.plugins);
			const pluginId = `${entry.name}@${mkt.name}`;
			if (installedIds.has(pluginId)) {
				for (const existing of plugins.filter(p => p.source === "marketplace" && p.id === pluginId)) {
					existing.displayName = existing.displayName || entry.displayName;
					existing.recommended = existing.recommended || entry.recommended;
					existing.catalogLifecycle = entry.lifecycle;
					if (!existing.lifecycle && existing.version === entry.version) existing.lifecycle = entry.lifecycle;
					existing.description = existing.description || entry.description;
					existing.category = existing.category || entry.category;
					existing.tags = existing.tags || entry.tags;
					existing.author = existing.author || entry.author?.name;
					existing.homepage = existing.homepage || entry.homepage;
					existing.license = existing.license || entry.license;
					existing.catalogVersion = entry.version;
					if (existing.scope)
						existing.catalogSnapshot = snapshotPluginUpgrade(mkt, snapshot, entry.name, existing.scope);
					if (entry.version && existing.version && isPluginVersionNewer(entry.version, existing.version)) {
						existing.hasUpdate = true;
						existing.updateVersion = entry.version;
					}
					existing.dependencyPlan = catalog.dependencyPlan;
					existing.dependencyPlanError = catalog.dependencyPlanError;
				}
				continue;
			}
			plugins.push(catalog);
		}
	}

	plugins.sort((a, b) => {
		if (a.installed !== b.installed) return a.installed ? -1 : 1;
		if (a.installed && b.installed) {
			if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
		}
		return a.name.localeCompare(b.name);
	});

	return plugins;
}

export function buildTabs(plugins: DashboardPlugin[]): PluginTab[] {
	const recommendedCount = plugins.filter(p => !p.installed && p.recommended).length;
	return [
		{ id: "installed", label: t("plugins.tabs.installed"), count: plugins.filter(p => p.installed).length },
		{ id: "recommended", label: t("plugins.tabs.recommended"), count: recommendedCount },
		{ id: "all", label: t("plugins.tabs.all"), count: plugins.length },
	];
}

export function pluginSelectionKey(plugin: DashboardPlugin): string {
	return `${plugin.source}\u0000${plugin.id}\u0000${plugin.scope ?? ""}`;
}

export function filterByTab(plugins: DashboardPlugin[], tabId: PluginTabId): DashboardPlugin[] {
	switch (tabId) {
		case "installed":
			return plugins.filter(p => p.installed);
		case "recommended":
			return plugins.filter(p => !p.installed && p.recommended);
		default:
			return plugins;
	}
}

export function applySearch(plugins: DashboardPlugin[], query: string): DashboardPlugin[] {
	if (!query) return plugins;
	const q = query.toLowerCase();
	const relevance = (plugin: DashboardPlugin): number | undefined => {
		const names = [plugin.name, plugin.displayName]
			.filter((value): value is string => !!value)
			.map(value => value.toLowerCase());
		if (names.some(value => value === q)) return 0;
		if (names.some(value => value.includes(q))) return 1;
		if (plugin.tags?.some(tag => tag.toLowerCase().includes(q))) return 2;
		if (plugin.category?.toLowerCase().includes(q) || plugin.description?.toLowerCase().includes(q)) return 3;
		if (plugin.author?.toLowerCase().includes(q) || plugin.marketplace?.toLowerCase().includes(q)) return 4;
		return undefined;
	};
	return plugins
		.map((plugin, index) => ({ plugin, index, relevance: relevance(plugin) }))
		.filter((item): item is typeof item & { relevance: number } => item.relevance !== undefined)
		.sort((left, right) => left.relevance - right.relevance || left.index - right.index)
		.map(item => item.plugin);
}

export async function createInitialState(
	mgr: MarketplaceManager,
	npmMgr: PluginManager,
): Promise<PluginDashboardState> {
	const allPlugins = await loadAllPlugins(mgr, npmMgr);
	const tabs = buildTabs(allPlugins);
	const activeTab = tabs[0];
	const tabFiltered = filterByTab(allPlugins, activeTab?.id ?? "installed");

	return {
		tabs,
		activeTabIndex: 0,
		allPlugins,
		tabFiltered,
		searchFiltered: tabFiltered,
		searchQuery: "",
		selectedIndex: 0,
		notice: null,
		loading: false,
		loadError: null,
	};
}

export async function refreshState(
	state: PluginDashboardState,
	mgr: MarketplaceManager,
	npmMgr: PluginManager,
): Promise<PluginDashboardState> {
	const selectedKey = state.searchFiltered[state.selectedIndex]
		? pluginSelectionKey(state.searchFiltered[state.selectedIndex]!)
		: undefined;
	const allPlugins = await loadAllPlugins(mgr, npmMgr);
	const tabs = buildTabs(allPlugins);
	const prevTabId = state.tabs[state.activeTabIndex]?.id ?? "installed";
	const nextTabIndex = Math.max(
		0,
		tabs.findIndex(t => t.id === prevTabId),
	);
	const activeTab = tabs[nextTabIndex] ?? tabs[0];
	const tabFiltered = filterByTab(allPlugins, activeTab?.id ?? "installed");
	const searchFiltered = applySearch(tabFiltered, state.searchQuery);

	const nextState = {
		...state,
		tabs,
		activeTabIndex: nextTabIndex,
		allPlugins,
		tabFiltered,
		searchFiltered,
		notice: state.notice,
		loading: false,
		loadError: null,
	};
	if (selectedKey) {
		const selectedIndex = searchFiltered.findIndex(plugin => pluginSelectionKey(plugin) === selectedKey);
		if (selectedIndex >= 0) nextState.selectedIndex = selectedIndex;
	}
	if (searchFiltered.length === 0) {
		nextState.selectedIndex = 0;
	} else {
		nextState.selectedIndex = Math.max(0, Math.min(nextState.selectedIndex, searchFiltered.length - 1));
	}
	return nextState;
}
