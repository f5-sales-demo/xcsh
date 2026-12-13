import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { VERSION } from "@f5-sales-demo/pi-utils";
import type { InstalledPluginSummary, MarketplacePluginLifecycle } from "./types";
export function assertRuntimeRequirement(
	plugin: { name: string; minimumRuntimeVersion?: string },
	current = VERSION,
): void {
	if (plugin.minimumRuntimeVersion === undefined) return;
	if (!/^\d+\.\d+\.\d+$/.test(plugin.minimumRuntimeVersion)) throw new Error("Invalid minimum xcsh runtime version");
	if (Bun.semver.order(current, plugin.minimumRuntimeVersion) < 0)
		throw new Error(`${plugin.name} requires xcsh ${plugin.minimumRuntimeVersion} or later; upgrade xcsh first`);
}

/** Read lifecycle data for the selected installed version, including versions absent from the catalog. */
export async function readInstalledLifecycle(
	summary: InstalledPluginSummary,
): Promise<MarketplacePluginLifecycle | undefined> {
	const entry = summary.entries[0];
	if (!entry) return undefined;
	const manifest = await readFile(path.join(entry.installPath, ".xcsh-plugin", "plugin.json"), "utf8")
		.then(content => JSON.parse(content))
		.catch(() => undefined);
	return manifest?.name === summary.id.split("@")[0] && manifest.version === entry.version
		? manifest.lifecycle
		: undefined;
}
