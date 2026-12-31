import type {
	PluginUpgradeBatchResult,
	ReviewedPluginUpgrade,
} from "../../../extensibility/plugins/marketplace/batch-upgrade";
import type { PluginDependencyPlanItem } from "../../../extensibility/plugins/marketplace/manager";
import type {
	InstalledPluginEntry,
	MarketplacePluginLifecycle,
} from "../../../extensibility/plugins/marketplace/types";
import type { IntegrationStatus } from "../../../integrations";

export interface PluginReadinessStatus extends Pick<IntegrationStatus, "state" | "reason" | "retryAt" | "guidance"> {
	canConfigure?: boolean;
}

export interface DashboardPlugin {
	installPath?: string;
	installedEntries?: readonly InstalledPluginEntry[];
	catalogSnapshot?: Pick<ReviewedPluginUpgrade, "source" | "plan">;
	readiness?: PluginReadinessStatus;
	id: string;
	name: string;
	displayName?: string;
	marketplace?: string;
	source: "npm" | "marketplace";
	scope?: "user" | "project";
	version?: string;
	catalogVersion?: string;
	description?: string;
	category?: string;
	tags?: string[];
	author?: string;
	homepage?: string;
	license?: string;
	installed: boolean;
	enabled: boolean;
	shadowedBy?: "project";
	hasUpdate: boolean;
	updateVersion?: string;
	recommended?: boolean;
	lifecycle?: MarketplacePluginLifecycle;
	catalogLifecycle?: MarketplacePluginLifecycle;
	dependencyPlan?: PluginDependencyPlanItem[];
	dependencyPlanError?: string;
}

export type PluginTabId = "installed" | "recommended" | "all";

export interface PluginTab {
	id: PluginTabId;
	label: string;
	count: number;
}

export interface PluginDashboardState {
	tabs: PluginTab[];
	activeTabIndex: number;
	allPlugins: DashboardPlugin[];
	tabFiltered: DashboardPlugin[];
	searchFiltered: DashboardPlugin[];
	searchQuery: string;
	selectedIndex: number;
	notice: string | null;
	warning?: string | null;
	loading: boolean;
	loadError: string | null;
}

export interface PluginBulkResult {
	installed: number;
	failed: number;
	total: number;
	setupRequired: string[];
}

/** Persistent operations exposed by the plugin backends to the interactive manager. */
export interface PluginDashboardOperations {
	refresh: () => Promise<DashboardPlugin[]>;
	load: () => Promise<DashboardPlugin[]>;
	install: (plugin: DashboardPlugin, scope: "user" | "project") => Promise<void>;
	remove: (plugin: DashboardPlugin) => Promise<void>;
	setEnabled: (plugin: DashboardPlugin, enabled: boolean) => Promise<void>;
	upgrade: (plugin: DashboardPlugin) => Promise<void>;
	prepareUpgradeAll: (plugins: readonly DashboardPlugin[]) => Promise<ReviewedPluginUpgrade[]>;
	upgradeAll: (
		targets: readonly ReviewedPluginUpgrade[],
		progress: (message: string) => void,
	) => Promise<PluginUpgradeBatchResult>;
	installRecommended: (plugins: DashboardPlugin[]) => Promise<PluginBulkResult>;
}
