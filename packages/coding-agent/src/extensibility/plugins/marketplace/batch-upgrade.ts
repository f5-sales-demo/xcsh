import { isDeepStrictEqual } from "node:util";
import {
	type MarketplaceManager,
	type PluginDependencyPlanItem,
	type PluginUpdate,
	resolvePluginDependencyPlan,
} from "./manager";
import {
	type InstalledPluginEntry,
	isInstalledPluginEffectivelyEnabled,
	type MarketplaceCatalog,
	type MarketplaceRegistryEntry,
	parsePluginId,
} from "./types";

export class StalePluginUpgradeError extends Error {
	constructor(pluginId: string, scope: PluginUpdate["scope"]) {
		super(`${pluginId} in ${scope} scope changed. Review the current updates before confirming again.`);
	}
}

type ReadInstallation = (id: string, scope: PluginUpdate["scope"]) => readonly InstalledPluginEntry[] | undefined;

export interface ReviewedPluginUpgrade extends PluginUpdate {
	marketplace: string;
	name: string;
	source: ReturnType<typeof sourceIdentity>;
	plan: ReturnType<typeof inspectPlan>;
	installed: ReadonlyMap<string, readonly InstalledPluginEntry[] | undefined>;
	dependencies: readonly string[];
}

export interface PluginUpgradeOutcome {
	target: PluginUpdate;
	status: "upgraded" | "failed" | "skipped" | "current";
	message?: string;
}

export interface PluginUpgradeBatchResult {
	outcomes: PluginUpgradeOutcome[];
	changed: boolean;
}

function scopedKey(id: string, scope: PluginUpdate["scope"]): string {
	return `${scope}:${id}`;
}

function sourceIdentity(entry: MarketplaceRegistryEntry) {
	const { name, sourceType, sourceUri, catalogPath, addedAt, enabled, pluginsDisabledAt } = entry;
	return { name, sourceType, sourceUri, catalogPath, addedAt, enabled, pluginsDisabledAt };
}

function inspectPlan(catalog: MarketplaceCatalog, name: string, scope: PluginUpdate["scope"]) {
	const root = catalog.plugins.find(plugin => plugin.name === name);
	const version = root?.version;
	try {
		const steps = resolvePluginDependencyPlan(catalog, name, scope);
		const plugins = steps.map(
			step => catalog.plugins.find(plugin => plugin.name === parsePluginId(step.pluginId)?.name)!,
		);
		return { version, steps, plugins, pluginRoot: catalog.metadata?.pluginRoot };
	} catch (error) {
		return { version, error: errorMessage(error), root, pluginRoot: catalog.metadata?.pluginRoot };
	}
}

export function snapshotPluginUpgrade(
	entry: MarketplaceRegistryEntry,
	catalog: MarketplaceCatalog,
	name: string,
	scope: PluginUpdate["scope"],
): Pick<ReviewedPluginUpgrade, "source" | "plan"> {
	return { source: sourceIdentity(entry), plan: inspectPlan(catalog, name, scope) };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function dependencyEffect(
	step: PluginDependencyPlanItem,
	entries: readonly InstalledPluginEntry[] | undefined,
	marketplace: MarketplaceRegistryEntry,
	defaultEnabled: boolean | undefined,
): string {
	const current = entries?.[0];
	const identity = `${step.pluginId} · ${step.scope} scope`;
	if (!current)
		return `Install dependency ${identity} · ${step.version}${defaultEnabled === false ? " (disabled)" : ""}`;
	const enable = !entries?.some(entry => isInstalledPluginEffectivelyEnabled(entry, marketplace));
	const action = current.version === step.version ? (enable ? "Enable" : "Synchronize") : "Upgrade";
	const version = current.version === step.version ? step.version : `${current.version} → ${step.version}`;
	return `${action} dependency ${identity} · ${version}${enable && action !== "Enable" ? " and enable" : ""}`;
}

async function readInstallations(manager: MarketplaceManager) {
	const entries = new Map(
		(await manager.listInstalledPlugins()).map(item => [scopedKey(item.id, item.scope), item.entries]),
	);
	return (id: string, scope: PluginUpdate["scope"]) => entries.get(scopedKey(id, scope));
}

async function readSources(manager: MarketplaceManager, names: readonly string[]) {
	const entries = (await manager.listMarketplaces()).filter(entry => entry.enabled && names.includes(entry.name));
	return new Map(
		await Promise.all(
			entries.map(
				async entry => [entry.name, { entry, catalog: await manager.readMarketplaceCatalog(entry) }] as const,
			),
		),
	);
}

export async function preparePluginUpgradeBatch(
	manager: MarketplaceManager,
	updates: readonly PluginUpdate[],
): Promise<ReviewedPluginUpgrade[]> {
	const targets = updates.map(update => {
		const parsed = parsePluginId(update.pluginId);
		if (!parsed) throw new StalePluginUpgradeError(update.pluginId, update.scope);
		return { ...update, ...parsed };
	});
	const [sources, installation] = await Promise.all([
		readSources(
			manager,
			targets.map(target => target.marketplace),
		),
		readInstallations(manager),
	]);
	return targets.map(target => {
		const source = sources.get(target.marketplace);
		const root = installation(target.pluginId, target.scope);
		if (!source || root?.[0]?.version !== target.from)
			throw new StalePluginUpgradeError(target.pluginId, target.scope);
		const { entry, catalog } = source;
		const { source: sourceSnapshot, plan } = snapshotPluginUpgrade(entry, catalog, target.name, target.scope);
		if (plan.version !== target.to) throw new StalePluginUpgradeError(target.pluginId, target.scope);
		const installed = new Map<string, readonly InstalledPluginEntry[] | undefined>([[target.pluginId, root]]);
		const dependencies = (plan.steps ?? []).flatMap((step, index) => {
			if (!step.dependency) return [];
			const entries = installation(step.pluginId, step.scope);
			installed.set(step.pluginId, entries);
			return [dependencyEffect(step, entries, entry, plan.plugins?.[index]?.defaultEnabled)];
		});
		return { ...target, source: sourceSnapshot, plan, installed, dependencies };
	});
}

function validate(
	target: ReviewedPluginUpgrade,
	entry: MarketplaceRegistryEntry,
	catalog: MarketplaceCatalog,
	installation: ReadInstallation,
	written?: ReadonlyMap<string, InstalledPluginEntry[]>,
): void {
	if (
		!isDeepStrictEqual(target.source, sourceIdentity(entry)) ||
		!isDeepStrictEqual(target.plan, inspectPlan(catalog, target.name, target.scope))
	) {
		throw new StalePluginUpgradeError(target.pluginId, target.scope);
	}
	for (const [id, reviewed] of target.installed) {
		const expected = written?.get(scopedKey(id, target.scope)) ?? reviewed;
		if (!isDeepStrictEqual(expected, installation(id, target.scope)))
			throw new StalePluginUpgradeError(target.pluginId, target.scope);
	}
}

export async function executePluginUpgradeBatch(
	manager: MarketplaceManager,
	targets: readonly ReviewedPluginUpgrade[],
	progress: (message: string) => void,
): Promise<PluginUpgradeBatchResult> {
	const marketplaces = [...new Set(targets.map(target => target.marketplace))];
	progress("Refreshing reviewed marketplaces…");
	const refresh = await manager.refreshMarketplaces(marketplaces);
	const [sources, installation] = await Promise.all([
		readSources(manager, refresh.successful),
		readInstallations(manager),
	]);
	// A stale healthy target invalidates the whole confirmation before any installation writes.
	for (const target of targets) {
		if (!refresh.successful.includes(target.marketplace)) continue;
		const source = sources.get(target.marketplace);
		if (!source) throw new StalePluginUpgradeError(target.pluginId, target.scope);
		validate(target, source.entry, source.catalog, installation);
	}

	const written = new Map<string, InstalledPluginEntry[]>();
	const outcomes: PluginUpgradeOutcome[] = [];
	for (const [index, target] of targets.entries()) {
		const { pluginId, scope, marketplace, to } = target;
		const update = { pluginId, scope, from: target.from, to };
		progress(`${index + 1} of ${targets.length} · ${pluginId} · ${scope} scope`);
		if (!refresh.successful.includes(marketplace)) {
			outcomes.push({ target: update, status: "skipped", message: "Marketplace could not be refreshed." });
			continue;
		}
		try {
			if (target.plan.error) throw new Error(target.plan.error);
			if (written.get(scopedKey(pluginId, scope))?.[0]?.version === to) {
				const source = (await readSources(manager, [marketplace])).get(marketplace);
				if (!source) throw new StalePluginUpgradeError(target.pluginId, target.scope);
				validate(target, source.entry, source.catalog, await readInstallations(manager), written);
				outcomes.push({ target: update, status: "current", message: "Upgraded as a dependency." });
				continue;
			}
			await manager.upgradePlugin(pluginId, scope, {
				review: {
					validate: (entry, catalog, installed) => validate(target, entry, catalog, id => installed[id], written),
					record: installed => {
						for (const [id, entry] of installed) written.set(scopedKey(id, scope), [entry]);
					},
				},
			});
			outcomes.push({ target: update, status: "upgraded" });
		} catch (error) {
			outcomes.push({
				target: update,
				status: error instanceof StalePluginUpgradeError ? "skipped" : "failed",
				message: errorMessage(error),
			});
		}
	}
	return { outcomes, changed: written.size > 0 };
}
