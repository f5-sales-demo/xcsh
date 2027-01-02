import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Component } from "@f5-sales-demo/pi-tui";
import { invalidate } from "../../src/capability/fs";
import { clearXcshPluginRootsCache, listXcshPluginRoots } from "../../src/discovery/helpers";
import { MarketplaceManager } from "../../src/extensibility/plugins/marketplace";
import type { InteractiveModeContext } from "../../src/modes/types";
import { loadPluginClassifications } from "../../src/routing/plugin-classifications";
import { reviewInteractivePluginInstall } from "../../src/slash-commands/builtin-registry";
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
		let current = true;
		const ctx = {
			showHookCustom: () => {
				throw new Error("Unexpected confirmation overlay");
			},
			refreshSlashCommandState: async () => {},
		} as unknown as InteractiveModeContext;
		const observed: string[] = [];
		await expect(
			reviewInteractivePluginInstall(ctx, manager, {
				name: "hello-plugin",
				marketplace: "test-marketplace",
				catalogRevision: target.catalogRevision,
				scope: "project",
				isCurrent: () => current,
				onReview: review => {
					observed.push(review.identity);
					current = false;
				},
			}),
		).rejects.toThrow("target changed");
		expect(observed).toEqual([`plugin:${id}:project`]);
		expect(await Bun.file(projectInstalls).exists()).toBe(false);
		expect(await Bun.file(installs).exists()).toBe(false);

		await expect(
			executePluginInstall(manager, target, () => {
				throw new Error("workspace changed");
			}),
		).rejects.toThrow("workspace changed");
		expect((await load()).candidates.map(candidate => candidate.plugin?.state)).toEqual(["absent"]);
		current = true;
		const pendingDialogs: Component[] = [];
		const reviewed = {
			...ctx,
			showHookCustom: (
				factory: (ui: unknown, theme: unknown, keys: unknown, done: (result: unknown) => void) => Component,
			) =>
				new Promise(resolve => {
					pendingDialogs.push(factory({ terminal: { rows: 30 }, requestRender() {} }, {}, {}, resolve));
				}),
		} as unknown as InteractiveModeContext;
		let ready = 0;
		const request = {
			name: "hello-plugin",
			marketplace: "test-marketplace",
			catalogRevision: target.catalogRevision,
			scope: "project" as const,
			requireReview: true,
			isCurrent: () => current,
			onReady: () => {
				ready++;
			},
		};
		const reviewNext = async (index: number) => {
			for (let attempt = 0; !pendingDialogs[index] && attempt < 250; attempt++) await Bun.sleep(10);
			expect(pendingDialogs).toHaveLength(index + 1);
			expect(await Bun.file(projectInstalls).exists()).toBe(false);
			expect(await Bun.file(installs).exists()).toBe(false);
			const dialog = pendingDialogs[index]!;
			expect(dialog.handleInput).toBeFunction();
			return dialog;
		};
		const cancelled = reviewInteractivePluginInstall(reviewed, manager, request);
		(await reviewNext(0)).handleInput?.("\x1b");
		await expect(cancelled).resolves.toBeUndefined();
		expect(ready).toBe(0);
		expect((await load()).candidates.map(candidate => candidate.plugin?.state)).toEqual(["absent"]);

		const approved = reviewInteractivePluginInstall(reviewed, manager, request);
		const dialog = await reviewNext(1);
		dialog.handleInput?.("\x1b[B");
		dialog.handleInput?.("\r");
		const message = await approved;
		expect(message).toBeString();
		expect(message).not.toContain("Resubmit your original request");
		expect(ready).toBe(1);
		expect(await Bun.file(installs).exists()).toBe(false);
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

test("an upgraded runtime hides the installed first-party Cloudstatus without deleting it", async () => {
	const home = await mkdtemp(join(tmpdir(), "xcsh-cloudstatus-upgrade-"));
	const registry = join(home, ".xcsh/plugins/installed_plugins.json");
	const installedPath = join(home, "cloudstatus");
	const command = join(installedPath, "commands/cloud-status.md");
	const id = "cloudstatus@f5-sales-demo-marketplace";
	try {
		await mkdir(join(home, ".xcsh/plugins"), { recursive: true });
		await mkdir(join(installedPath, "commands"), { recursive: true });
		await writeFile(command, "legacy Cloudstatus command");
		await writeFile(
			registry,
			JSON.stringify({
				version: 2,
				plugins: {
					[id]: [{ scope: "user", installPath: installedPath, version: "1.9.4" }],
					"cloudstatus@private-market": [{ scope: "user", installPath: installedPath, version: "1.9.4" }],
				},
			}),
		);
		const { roots } = await listXcshPluginRoots(home, home);
		expect(roots.map(root => root.id)).toEqual(["cloudstatus@private-market"]);
		expect(await Bun.file(command).text()).toBe("legacy Cloudstatus command");
		expect((await Bun.file(registry).json()).plugins[id]).toHaveLength(1);
	} finally {
		clearXcshPluginRootsCache({ rewarm: false });
		await rm(home, { recursive: true, force: true });
	}
});
