import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { invalidate } from "../../src/capability/fs";
import { clearXcshPluginRootsCache } from "../../src/discovery/helpers";
import { MarketplaceManager } from "../../src/extensibility/plugins/marketplace";
import { loadPluginClassifications } from "../../src/routing/plugin-classifications";
import { executePluginInstall, preparePluginInstall } from "../../src/slash-commands/plugin-reviewed-actions";

test("classifications follow effective installation, reload, disable and removal", async () => {
	const home = await mkdtemp(join(tmpdir(), "xcsh-classification-lifecycle-"));
	const cwd = join(home, "workspace");
	const source = join(home, "catalog");
	const registry = join(home, ".xcsh/marketplaces.json");
	const installs = join(home, ".xcsh/plugins/installed_plugins.json");
	const projectInstalls = join(cwd, ".xcsh/plugins/installed_plugins.json");
	const manager = new MarketplaceManager({
		includeBuiltinMarketplace: false,
		marketplacesRegistryPath: registry,
		installedRegistryPath: installs,
		projectInstalledRegistryPath: projectInstalls,
		marketplacesCacheDir: join(home, "cache/marketplaces"),
		pluginsCacheDir: join(home, "cache/plugins"),
		clearPluginRootsCache: () => {
			for (const file of [registry, installs, projectInstalls]) invalidate(file);
			clearXcshPluginRootsCache({ rewarm: false });
		},
	});
	const id = "hello-plugin@test-marketplace";
	try {
		await mkdir(join(cwd, ".xcsh"), { recursive: true });
		await cp(join(import.meta.dir, "fixtures/valid-marketplace"), source, { recursive: true });
		await writeFile(
			join(source, "plugins/hello-plugin/.xcsh-plugin/classifications.json"),
			JSON.stringify({
				version: 1,
				entries: [
					{
						id: "say-hello",
						intent: "Greet the user",
						examples: ["Run the greeting"],
						capability: { kind: "command", name: "hello" },
					},
				],
			}),
		);
		await manager.addMarketplace(source);
		const load = () =>
			loadPluginClassifications(
				cwd,
				() => [{ kind: "command", name: "hello-plugin:hello" }],
				undefined,
				manager,
				home,
			);
		expect((await load()).candidates.map(candidate => candidate.plugin?.state)).toEqual(["absent"]);
		const { target } = await preparePluginInstall(manager, "hello-plugin", "test-marketplace", "project", false);
		await expect(
			executePluginInstall(manager, target, () => {
				throw new Error("workspace changed");
			}),
		).rejects.toThrow("workspace changed");
		expect((await load()).candidates.map(candidate => candidate.plugin?.state)).toEqual(["absent"]);
		await executePluginInstall(manager, target);
		const installed = (await manager.listInstalledPlugins()).find(summary => summary.id === id)!.entries[0]!;
		const catalog = await load();
		expect(catalog.roots.get(id)?.scope).toBe("project");
		expect(catalog.candidates.find(candidate => candidate.id.endsWith(":say-hello"))?.capability).toEqual({
			kind: "command",
			name: "hello-plugin:hello",
		});
		await writeFile(join(installed.installPath, ".xcsh-plugin/classifications.json"), "{bad json");
		expect((await load()).candidates.map(candidate => candidate.id)).toEqual([
			`plugin:${id}`,
			`plugin:${id}:command:hello-plugin:hello`,
		]);
		await manager.setPluginEnabled(id, false, "project");
		expect((await load()).candidates.map(candidate => candidate.plugin?.state)).toEqual(["disabled"]);
		await manager.uninstallPlugin(id, "project");
		expect((await load()).candidates.map(candidate => candidate.plugin?.state)).toEqual(["absent"]);
	} finally {
		await rm(home, { recursive: true, force: true });
		for (const file of [registry, installs, projectInstalls]) invalidate(file);
		clearXcshPluginRootsCache({ rewarm: false });
	}
});
