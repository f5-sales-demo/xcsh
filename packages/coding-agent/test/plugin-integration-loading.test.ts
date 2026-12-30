import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

describe("plugin CLI integration loading", () => {
	let tempHome = "";
	let tempProject = "";

	afterEach(async () => {
		if (tempHome) await fs.rm(tempHome, { recursive: true, force: true });
		if (tempProject) await fs.rm(tempProject, { recursive: true, force: true });
	});

	test("loads Salesforce-shaped package extensions and setup plans in a fresh process", async () => {
		tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-plugin-cli-home-"));
		tempProject = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-plugin-cli-project-"));
		const pluginRoot = path.join(tempHome, "plugin-cache", "salesforce");
		await fs.mkdir(path.join(pluginRoot, "extensions"), { recursive: true });
		await fs.mkdir(path.join(pluginRoot, ".xcsh-plugin"), { recursive: true });
		await fs.mkdir(path.join(tempHome, ".xcsh", "plugins"), { recursive: true });
		await fs.writeFile(
			path.join(pluginRoot, "package.json"),
			JSON.stringify({ name: "salesforce", version: "1.5.0", xcsh: { extensions: ["extensions/integration.ts"] } }),
		);
		await fs.writeFile(
			path.join(pluginRoot, ".xcsh-plugin", "plugin.json"),
			JSON.stringify({
				name: "salesforce",
				version: "1.5.0",
				lifecycle: { integrations: ["salesforce"], setupRequired: true },
			}),
		);
		await fs.writeFile(
			path.join(pluginRoot, "extensions", "integration.ts"),
			`export default function (xcsh) {
				xcsh.integrations.register({
					id: "salesforce",
					name: "Salesforce",
					plugin: "salesforce@test-marketplace",
					kind: "network",
					setup: { pluginDependencies: [], requiredEnvironment: [], profileFields: [], steps: [], verification: [], guidedAction: { kind: "context_wizard" } },
					probe: async () => ({ state: "setup_required", reason: "Salesforce authentication is required" }),
				});
			}`,
		);
		await fs.writeFile(
			path.join(tempHome, ".xcsh", "plugins", "installed_plugins.json"),
			JSON.stringify({
				version: 2,
				plugins: {
					"salesforce@test-marketplace": [
						{
							scope: "user",
							installPath: pluginRoot,
							version: "1.5.0",
							installedAt: "2026-09-21T00:00:00Z",
							lastUpdated: "2026-09-21T00:00:00Z",
						},
					],
				},
			}),
		);

		const child = Bun.spawn(
			[
				process.execPath,
				new URL("../src/cli.ts", import.meta.url).pathname,
				"plugin",
				"status",
				"salesforce",
				"--json",
			],
			{
				cwd: tempProject,
				env: { ...process.env, HOME: tempHome },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);

		expect(exitCode, stderr).toBe(0);
		expect(JSON.parse(stdout)).toMatchObject({
			integrations: [{ id: "salesforce", plugin: "salesforce@test-marketplace", state: "setup_required" }],
		});

		// Integration registration belongs to the process that loads the plugin. Keep
		// this isolated-home check in its own process, just like the CLI check above.
		const probe = Bun.spawn(
			[
				process.execPath,
				"-e",
				`const {loadIntegrationHandles,selectSetupIntegration}=await import(${JSON.stringify(new URL("../src/cli/plugin-cli.ts", import.meta.url).pathname)});const handles=await loadIntegrationHandles(process.argv[1],process.argv[2]);console.log(JSON.stringify({id:selectSetupIntegration(handles,"salesforce").id}));`,
				tempHome,
				tempProject,
			],
			{ cwd: tempProject, env: { ...process.env, HOME: tempHome }, stdout: "pipe", stderr: "pipe" },
		);
		const [probeCode, probeOut, probeErr] = await Promise.all([
			probe.exited,
			new Response(probe.stdout).text(),
			new Response(probe.stderr).text(),
		]);
		expect(probeCode, probeErr).toBe(0);
		expect(JSON.parse(probeOut)).toEqual({ id: "salesforce" });
	}, 20_000);

	const loadFailureModes = ["unscoped", "scoped", "missing-entry"] as const;
	test.each(loadFailureModes)(
		"reports %s integration load errors",
		async mode => {
			tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-plugin-cli-home-"));
			tempProject = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-plugin-cli-project-"));
			const cache = path.join(await fs.realpath(tempHome), "plugin-cache");
			const cacheAlias = path.join(tempHome, "plugin-cache-alias");
			await fs.mkdir(cache);
			await fs.symlink(cache, cacheAlias, "dir");
			const plugins: Record<string, unknown[]> = {};
			const extensionPaths: string[] = [];
			for (const fixtureId of ["first", "first-other"]) {
				const pluginRoot = path.join(cache, fixtureId);
				const extensionPath = path.join(pluginRoot, "extensions", "integration.ts");
				extensionPaths.push(extensionPath);
				await fs.mkdir(path.dirname(extensionPath), { recursive: true });
				await fs.mkdir(path.join(pluginRoot, ".xcsh-plugin"), { recursive: true });
				await fs.writeFile(
					path.join(pluginRoot, ".xcsh-plugin", "plugin.json"),
					JSON.stringify({
						name: fixtureId,
						version: "1.0.0",
						extensions: ["extensions/integration.ts"],
						lifecycle: {
							mode: "integrated",
							integrations: [fixtureId],
							requirements: [],
							collectedData: [],
							pluginDependencies: [],
							setupRequired: false,
						},
					}),
				);
				if (mode !== "missing-entry" || fixtureId !== "first") {
					await fs.writeFile(
						extensionPath,
						`export default function () { throw new Error("${fixtureId} fixture import failed"); }`,
					);
				}
				plugins[`${fixtureId}@test-marketplace`] = [
					{ scope: "user", installPath: path.join(cacheAlias, fixtureId), version: "1.0.0" },
				];
			}
			await fs.mkdir(path.join(tempHome, ".xcsh", "plugins"), { recursive: true });
			await fs.writeFile(
				path.join(tempHome, ".xcsh", "plugins", "installed_plugins.json"),
				JSON.stringify({ version: 2, plugins }),
			);
			const scopeArgs = mode === "unscoped" ? [] : ["--scope", "user"];
			const child = Bun.spawn(
				[
					process.execPath,
					new URL("../src/cli.ts", import.meta.url).pathname,
					"plugin",
					"status",
					"first",
					"--json",
					...scopeArgs,
				],
				{ cwd: tempProject, env: { ...process.env, HOME: tempHome }, stdout: "pipe", stderr: "pipe" },
			);
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(exitCode).toBe(1);
			expect(stdout).toBe("");
			if (mode === "unscoped") {
				expect(stderr).toContain("Unable to load 2 plugin extension(s)");
				expect(stderr).toContain(extensionPaths[1]);
				expect(stderr).toContain("first-other fixture import failed");
			} else {
				expect(stderr).toContain("Unable to load 1 plugin extension(s)");
				expect(stderr).not.toContain("first-other");
			}
			if (mode === "missing-entry") {
				expect(stderr).toContain(path.join(cacheAlias, "first"));
				expect(stderr).toContain("no extension entrypoint could be loaded");
			} else {
				expect(stderr).toContain(extensionPaths[0]);
				expect(stderr).toContain("first fixture import failed");
			}
		},
		20_000,
	);

	test.each([
		{ enabled: true, statusScope: undefined },
		{ enabled: false, statusScope: undefined },
		{ enabled: true, statusScope: "project" },
	])(
		"project enabled=$enabled status scope=$statusScope selects one integration across different marketplaces",
		async ({ enabled, statusScope }) => {
			tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-plugin-cli-home-"));
			tempProject = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-plugin-cli-project-"));
			const cache = path.join(tempHome, "plugin-cache");
			const cacheAlias = path.join(tempHome, "plugin-cache-alias");
			await fs.mkdir(cache);
			await fs.symlink(cache, cacheAlias, "dir");
			for (const scope of ["user", "project"] as const) {
				const marketplace = scope === "user" ? "canonical" : "staging";
				const pluginRoot = path.join(cache, scope);
				await fs.mkdir(path.join(pluginRoot, "extensions"), { recursive: true });
				await fs.mkdir(path.join(pluginRoot, ".xcsh-plugin"), { recursive: true });
				await fs.writeFile(
					path.join(pluginRoot, ".xcsh-plugin", "plugin.json"),
					JSON.stringify({
						name: "scope-test",
						version: "1.0.0",
						extensions: ["extensions/integration.ts"],
						lifecycle: {
							mode: "integrated",
							integrations: ["scope-test"],
							requirements: [],
							collectedData: [],
							pluginDependencies: [],
							setupRequired: false,
						},
					}),
				);
				await fs.writeFile(
					path.join(pluginRoot, "extensions", "integration.ts"),
					`export default function (xcsh) {
					xcsh.integrations.register({
						id: "scope-test", name: "Scope Test", plugin: "scope-test@${marketplace}", kind: "network",
						probe: async () => ({ state: "setup_required", reason: "selected ${scope}" }),
					});
				}`,
				);
				const registryPath = path.join(
					scope === "user" ? tempHome : tempProject,
					".xcsh",
					"plugins",
					"installed_plugins.json",
				);
				await fs.mkdir(path.dirname(registryPath), { recursive: true });
				await fs.writeFile(
					registryPath,
					JSON.stringify({
						version: 2,
						plugins: {
							[`scope-test@${marketplace}`]: [
								{
									scope,
									installPath: path.join(cacheAlias, scope),
									version: "1.0.0",
									enabled: scope === "user" || enabled,
								},
							],
						},
					}),
				);
			}
			const child = Bun.spawn(
				[
					process.execPath,
					new URL("../src/cli.ts", import.meta.url).pathname,
					"plugin",
					"status",
					"scope-test",
					"--json",
					...(statusScope ? ["--scope", statusScope] : []),
				],
				{ cwd: tempProject, env: { ...process.env, HOME: tempHome }, stdout: "pipe", stderr: "pipe" },
			);
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(exitCode, stderr).toBe(0);
			expect(JSON.parse(stdout)).toMatchObject({
				integrations: [
					{
						id: "scope-test",
						plugin: `scope-test@${enabled ? "staging" : "canonical"}`,
						reason: `selected ${enabled ? "project" : "user"}`,
					},
				],
			});
		},
		20_000,
	);
});
