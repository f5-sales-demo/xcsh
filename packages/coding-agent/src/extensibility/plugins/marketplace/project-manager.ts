import { invalidate } from "../../../capability/fs";
import { clearXcshPluginRootsCache, resolveOrDefaultProjectRegistryPath } from "../../../discovery/helpers";
import { MarketplaceManager } from "./manager";
import {
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
} from "./registry";

export async function createProjectMarketplaceManager(cwd: string): Promise<MarketplaceManager> {
	const installedRegistryPath = getInstalledPluginsRegistryPath();
	return new MarketplaceManager({
		marketplacesRegistryPath: getMarketplacesRegistryPath(),
		installedRegistryPath,
		projectInstalledRegistryPath: await resolveOrDefaultProjectRegistryPath(cwd),
		marketplacesCacheDir: getMarketplacesCacheDir(),
		pluginsCacheDir: getPluginsCacheDir(),
		clearPluginRootsCache: extraPaths => {
			invalidate(installedRegistryPath);
			for (const file of extraPaths ?? []) invalidate(file);
			clearXcshPluginRootsCache();
		},
	});
}
