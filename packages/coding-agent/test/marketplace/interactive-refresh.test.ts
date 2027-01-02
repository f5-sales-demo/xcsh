import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBuiltinMarketplaceSnapshot } from "../../src/extensibility/plugins/marketplace/builtin";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const FIXTURE_DIR = path.join(import.meta.dir, "fixtures", "valid-marketplace");
const tempRoots: string[] = [];

function makeEnvironment(): { home: string; source: string } {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-interactive-refresh-"));
	tempRoots.push(root);
	const home = path.join(root, "home");
	const source = path.join(root, "marketplace");
	fs.mkdirSync(home, { recursive: true });
	fs.cpSync(FIXTURE_DIR, source, { recursive: true });
	// Exercise the real Git fetch/promotion path without contacting GitHub.
	const builtin = path.join(root, "builtin");
	fs.mkdirSync(path.join(builtin, ".xcsh-plugin"), { recursive: true });
	fs.writeFileSync(path.join(builtin, ".xcsh-plugin", "marketplace.json"), getBuiltinMarketplaceSnapshot().json);
	fs.writeFileSync(path.join(builtin, "fixture-marker"), "local built-in catalog\n");
	git(builtin, "init", "--quiet");
	commitFixture(builtin);
	return { home, source };
}

function git(cwd: string, ...args: string[]): void {
	const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

function commitFixture(cwd: string): void {
	git(cwd, "add", ".");
	git(
		cwd,
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.com",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--quiet",
		"-m",
		"test: marketplace fixture",
	);
}

function setSourceVersion(source: string, version: string): void {
	const catalogPath = path.join(source, ".xcsh-plugin", "marketplace.json");
	const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as {
		plugins: Array<{ version?: string }>;
	};
	catalog.plugins[0].version = version;
	fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
}

async function runScript(
	code: string,
	home: string,
	source: string,
	timeoutMs = 10_000,
): Promise<{ stdout: string; stderr: string; code: number }> {
	const project = path.join(home, "..", "project");
	fs.mkdirSync(path.join(project, ".xcsh"), { recursive: true });
	const script = `await (await import("./src/modes/theme/theme")).setTheme("xcsh-dark");
		(await import("@f5-sales-demo/pi-utils")).setProjectDir(${JSON.stringify(project)});
		${code}`;
	const proc = Bun.spawn([process.execPath, "-e", script], {
		cwd: PACKAGE_ROOT,
		env: {
			...process.env,
			HOME: home,
			TEST_MARKETPLACE_SOURCE: source,
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: `url.file://${path.join(home, "..", "builtin")}.insteadOf`,
			GIT_CONFIG_VALUE_0: "https://github.com/f5-sales-demo/marketplace.git",
			GIT_CONFIG_KEY_1: `url.file://${source}.insteadOf`,
			GIT_CONFIG_VALUE_1: "https://example.test/marketplace-fixture.git",
			GIT_ALLOW_PROTOCOL: "file",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	let timedOut = false;
	const deadline = setTimeout(() => {
		timedOut = true;
		proc.kill();
	}, timeoutMs);
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (timedOut) throw new Error(`Marketplace fixture subprocess exceeded ${timeoutMs}ms: ${stderr || stdout}`);
		return { stdout, stderr, code: exitCode };
	} finally {
		clearTimeout(deadline);
	}
}

const ADD_MARKETPLACE = `
	import {
		getInstalledPluginsRegistryPath,
		getMarketplacesCacheDir,
		getMarketplacesRegistryPath,
		getPluginsCacheDir,
		MarketplaceManager,
	} from "./src/extensibility/plugins/marketplace";
	const manager = new MarketplaceManager({
		marketplacesRegistryPath: getMarketplacesRegistryPath(),
		installedRegistryPath: getInstalledPluginsRegistryPath(),
		marketplacesCacheDir: getMarketplacesCacheDir(),
		pluginsCacheDir: getPluginsCacheDir(),
	});
	await manager.addMarketplace(process.env.TEST_MARKETPLACE_SOURCE);
	await manager.setMarketplaceEnabled("f5-sales-demo-marketplace", false);
`;

afterEach(() => {
	for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("interactive marketplace refresh surfaces", () => {
	// Tests below launch up to four fresh CLI processes. Each child has a 10s deadline;
	// the 60s outer budget lets the helper stop/reap it before afterEach removes fixtures.
	it.each(["user", "project"] as const)(
		"discovers and reloads manifest-only integrations for a %s installation",
		async scope => {
			const { home, source } = makeEnvironment();
			const extensionSource = `export default async function (pi) {
  pi.integrations.register({
    id: "hello_ready",
    name: "Hello readiness",
    plugin: "hello-plugin",
    kind: "local",
    setup: {
      pluginDependencies: [],
      requiredEnvironment: [],
      profileFields: [],
      steps: [{ kind: "install", argv: ["true"], timeoutMs: 1000 }],
      verification: [{ argv: ["true"], timeoutMs: 1000 }],
    },
    async probe() { return { state: "ready", value: true }; },
  });
}`;
			const result = await runScript(
				`${ADD_MARKETPLACE}
			 import { getProjectDir } from "@f5-sales-demo/pi-utils";
			 import { readFile } from "./src/capability/fs";
			 import { getPreloadedPluginRoots, preloadPluginRoots, resolveOrDefaultProjectRegistryPath } from "./src/discovery/helpers";
			 import { discoverAndLoadExtensions } from "./src/extensibility/extensions/loader";
			 const pluginRoot = process.env.TEST_MARKETPLACE_SOURCE + "/plugins/hello-plugin";
				 await Bun.write(pluginRoot + "/package.json", JSON.stringify({
				   name: "hello-plugin",
				   version: "1.0.0",
				   xcsh: { extensions: ["src/index.ts"] },
				 }));
				 await Bun.write(pluginRoot + "/.xcsh-plugin/plugin.json", JSON.stringify({
				   name: "hello-plugin",
				   version: "1.0.0",
				   lifecycle: { integrations: ["hello_ready"] },
			 }));
			 await Bun.write(pluginRoot + "/src/index.ts", ${JSON.stringify(extensionSource)});
			 const cwd = getProjectDir();
			 const scope = ${JSON.stringify(scope)};
			 const projectInstalledRegistryPath = await resolveOrDefaultProjectRegistryPath(cwd);
			 const installedRegistryPath = getInstalledPluginsRegistryPath();
			 const installManager = new MarketplaceManager({
			   marketplacesRegistryPath: getMarketplacesRegistryPath(),
			   installedRegistryPath,
			   projectInstalledRegistryPath,
			   marketplacesCacheDir: getMarketplacesCacheDir(),
			   pluginsCacheDir: getPluginsCacheDir(),
			 });
			 const registryPath = scope === "project" ? projectInstalledRegistryPath : installedRegistryPath;
			 if (!registryPath || (await readFile(registryPath)) !== null) {
			   throw new Error("Fixture did not establish a cached registry miss");
			 }
			 await preloadPluginRoots(process.env.HOME, cwd);
			 await installManager.installPlugin("hello-plugin", "test-marketplace", { scope });
			 const loaded = await discoverAndLoadExtensions([], cwd);
			 const integrations = loaded.extensions.flatMap(extension => [...extension.integrations.keys()]);
			 const setup = loaded.extensions.flatMap(extension => [...extension.integrations.values()]).find(handle => handle.id === "hello_ready")?.setupPlan;
			 if (!integrations.includes("hello_ready") || !setup) {
			   throw new Error("freshly installed integration was not discovered: " + JSON.stringify({
			     integrations,
			     hasSetupPlan: Boolean(setup),
			     roots: getPreloadedPluginRoots(),
			     registry: await Bun.file(registryPath).text(),
			     errors: loaded.errors,
			   }));
			 }
			 const catalogPath = process.env.TEST_MARKETPLACE_SOURCE + "/.xcsh-plugin/marketplace.json";
			 const catalog = await Bun.file(catalogPath).json();
			 catalog.plugins[0].version = "2.0.0";
			 await Bun.write(catalogPath, JSON.stringify(catalog));
			 await installManager.refreshMarketplaces(["test-marketplace"]);
			 const upgraded = await installManager.upgradePlugin("hello-plugin@test-marketplace", scope);
			 const owners = loaded.extensions.map(extension => extension.resolvedPath);
			 const reloaded = await discoverAndLoadExtensions([], cwd, undefined, [], undefined, owners);
			 const replacement = reloaded.extensions
			   .find(extension => extension.resolvedPath.startsWith(upgraded.installPath + "/"))
			   ?.integrations.get("hello_ready");
			 if (upgraded.version !== "2.0.0" || (await replacement?.get())?.state !== "ready") {
			   throw new Error("Upgraded integration did not become ready: " + JSON.stringify(reloaded.errors));
			 }`,
				home,
				source,
			);
			if (result.code !== 0) throw new Error(result.stderr || result.stdout);
		},
		60_000,
	);

	it("reaps a stalled fixture subprocess before reporting its deadline", async () => {
		const { home, source } = makeEnvironment();
		await expect(runScript("await Bun.sleep(60_000);", home, source, 50)).rejects.toThrow("exceeded 50ms");
	});
	it("dashboard actions follow real installation, upgrade, and removal state", async () => {
		const { home, source } = makeEnvironment();
		const result = await runScript(
			`${ADD_MARKETPLACE}
			import { getProjectDir, pathIsWithin, registerLocales } from "@f5-sales-demo/pi-utils";
			import { discoverAndLoadExtensions } from "./src/extensibility/extensions/loader";
			import { locales } from "./src/locales/index";
			import { PluginDashboard } from "./src/modes/components/plugins/plugin-dashboard";
			registerLocales(locales);
			const dashboard = await PluginDashboard.create(getProjectDir(), 40, "all");
			dashboard.onReloadContributions = async upgraded => {
				if (!upgraded?.installPath) return;
				const { errors } = await discoverAndLoadExtensions([], getProjectDir());
				const error = errors.find(item => pathIsWithin(upgraded.installPath, item.path));
				if (error) throw new Error(error.error);
			};
			const render = () => Bun.stripANSI(dashboard.render(100).join("\\n"));
			const waitFor = async text => {
				for (let i = 0; i < 300; i++) {
					if (render().includes(text)) return;
					await Bun.sleep(10);
				}
				throw new Error("Missing " + text + "\\n" + render());
			};
			const key = value => dashboard.handleInput(value);
			await waitFor("Plugin information is up to date.");
			key("hello-plugin");
			await waitFor("Enter: Install");
			key("\\r");
			await waitFor("Installation completed.");
			let installed = await manager.listInstalledPlugins();
			if (installed[0]?.entries[0]?.version !== "1.0.0") throw new Error("Installation did not persist");
			if (!render().includes("Enter: Details")) throw new Error("Installed target was not retained");
			key("\\r");
			await waitFor("Uninstall from user scope");
			if (render().includes("Review installation") || render().includes("Upgrade plugin")) throw new Error("Installed actions wrong");
			key("\\r");
			await waitFor("Disable completed.");
			installed = await manager.listInstalledPlugins();
			if (installed[0]?.entries[0]?.enabled !== false) throw new Error("Disable did not persist");
			key("\\r"); await waitFor("Enable plugin"); key("\\r"); await waitFor("Enable completed.");
			const catalogPath = process.env.TEST_MARKETPLACE_SOURCE + "/.xcsh-plugin/marketplace.json";
			const catalog = await Bun.file(catalogPath).json();
			catalog.plugins[0].version = "2.0.0";
			await Bun.write(catalogPath, JSON.stringify(catalog));
			key("\\x12"); await waitFor("Plugin information is up to date.");
			await waitFor("Enter: Upgrade plugin");
			key("\\r");
			await waitFor("Upgrade completed.");
			installed = await manager.listInstalledPlugins();
			if (installed[0]?.entries[0]?.version !== "2.0.0") throw new Error("Upgrade did not persist");
			if (installed[0]?.effectiveEnabled !== true) throw new Error("Upgrade changed the enabled state");
			if (render().includes("Enter: Upgrade plugin")) throw new Error("Upgrade action remained after upgrade");
			if (render().includes("Contribution reload failed")) throw new Error("Content-only plugin failed to reload");
			key("\\x1b[A");
			await waitFor("Enter: Uninstall from user scope");
			key("\\r");
			await waitFor("Removal completed.");
			if ((await manager.listInstalledPlugins()).length !== 0) throw new Error("Removal did not persist");
			key("\\x1b");
			key("hello-plugin");
			await waitFor("Enter: Install");
		`,
			home,
			source,
		);
		if (result.code !== 0) throw new Error(result.stderr || result.stdout);
	}, 60_000);

	it("opening a fresh dashboard configures and discovers the built-in marketplace", async () => {
		const { home, source } = makeEnvironment();
		const result = await runScript(
			`import { registerLocales } from "@f5-sales-demo/pi-utils";
			 import { locales } from "./src/locales/index";
			 import { PluginDashboard } from "./src/modes/components/plugins/plugin-dashboard";
			 import {
			   getInstalledPluginsRegistryPath,
			   getMarketplacesCacheDir,
			   getMarketplacesRegistryPath,
			   getPluginsCacheDir,
			   MarketplaceManager,
			 } from "./src/extensibility/plugins/marketplace";
			 registerLocales(locales);
			 const dashboard = await PluginDashboard.create(process.cwd(), 24);
			 const render = () => Bun.stripANSI(dashboard.render(80).join("\\n"));
			 for (let i = 0; i < 300 && !render().includes("Plugin information is up to date."); i++) await Bun.sleep(10);
			 const manager = new MarketplaceManager({
			   marketplacesRegistryPath: getMarketplacesRegistryPath(),
			   installedRegistryPath: getInstalledPluginsRegistryPath(),
			   marketplacesCacheDir: getMarketplacesCacheDir(),
			   pluginsCacheDir: getPluginsCacheDir(),
			 });
			 const marketplaces = await manager.listMarketplaces();
			 if (marketplaces.length !== 1 || !marketplaces[0].builtIn) throw new Error("built-in marketplace missing");
			 if (!render().includes("Recommended")) throw new Error(render());
			 if (!render().includes("Plugin information is up to date.")) throw new Error(render());
			 const marker = await Bun.file(getMarketplacesCacheDir() + "/f5-sales-demo-marketplace/fixture-marker").text();
			 if (marker !== "local built-in catalog\\n") throw new Error("built-in catalog was not cloned from the local fixture");`,
			home,
			source,
		);
		if (result.code !== 0) throw new Error(result.stderr || result.stdout);
	}, 60_000);

	it("binds a Git-backed reviewed install to the commits' package contents", async () => {
		const { home, source } = makeEnvironment();
		git(source, "init", "--quiet");
		const marker = path.join(source, "plugins", "hello-plugin", "marker.txt");
		fs.writeFileSync(marker, "first reviewed contents");
		commitFixture(source);
		const result = await runScript(
			`import assert from "node:assert/strict";
		 import { execFileSync } from "node:child_process";
		 import { join } from "node:path";
		 import { MarketplaceManager } from "./src/extensibility/plugins/marketplace";
		 import { StaleActionReviewError } from "./src/modes/components/reviewed-action";
		 import { executePluginInstall, preparePluginInstall } from "./src/slash-commands/plugin-reviewed-actions";
		 const root = process.env.HOME;
		 const marketplace = join(root, "marketplaces.json");
		 const manager = new MarketplaceManager({
		   marketplacesRegistryPath: marketplace,
		   installedRegistryPath: join(root, "installed.json"),
		   marketplacesCacheDir: join(root, "marketplace-cache"),
		   pluginsCacheDir: join(root, "plugin-cache"),
		   includeBuiltinMarketplace: false,
		 });
		 const entry = await manager.addMarketplace("https://example.test/marketplace-fixture.git");
		 assert.equal(entry.sourceType, "git");
		 const registry = Bun.file(marketplace);
		 const before = await registry.text();
		 const inode = (await registry.stat()).ino;
		 const prepare = () => preparePluginInstall(manager, "hello-plugin", "test-marketplace", "user", false);
		 const old = await prepare();
		 const source = process.env.TEST_MARKETPLACE_SOURCE;
		 await Bun.write(join(source, "plugins", "hello-plugin", "marker.txt"), "second reviewed contents");
		 execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c",
		   "commit.gpgsign=false", "commit", "-qam", "test: change fixture text"], { cwd: source });
		 const latest = await prepare();
		 assert.equal(old.target.catalogRevision, latest.target.catalogRevision);
		 assert.notEqual(old.review.revision, latest.review.revision);
		 await assert.rejects(executePluginInstall(manager, old.target), StaleActionReviewError);
		 assert.equal(await registry.text(), before);
		 assert.equal((await registry.stat()).ino, inode);
		 assert.deepEqual(await manager.listInstalledPlugins({ readOnly: true }), []);
		 await executePluginInstall(manager, latest.target);
		 const [installed] = await manager.listInstalledPlugins({ readOnly: true });
		 assert.equal(installed.scope, "user");
		 assert.equal(await Bun.file(join(installed.entries[0].installPath, "marker.txt")).text(), "second reviewed contents");`,
			home,
			source,
		);
		if (result.code !== 0) throw new Error(result.stderr || result.stdout);
	}, 60_000);

	it("dashboard installation rejects a catalog version changed after review without writing", async () => {
		const { home, source } = makeEnvironment();
		const result = await runScript(
			`${ADD_MARKETPLACE}
			 import { registerLocales } from "@f5-sales-demo/pi-utils";
			 import { locales } from "./src/locales/index";
			 import { PluginDashboard } from "./src/modes/components/plugins/plugin-dashboard";
			 registerLocales(locales);
			 const dashboard = await PluginDashboard.create(process.cwd(), 30, "all");
			 const render = () => Bun.stripANSI(dashboard.render(100).join("\\n"));
			 const waitFor = async text => {
			   for (let i = 0; i < 300; i++) {
			     if (render().includes(text)) return;
			     await Bun.sleep(10);
			   }
			   throw new Error("Missing " + text + "\\n" + render());
			 };
			 await waitFor("Plugin information is up to date.");
			 dashboard.handleInput("hello-plugin");
			 await waitFor("Enter: Install");
			 const catalogPath = process.env.TEST_MARKETPLACE_SOURCE + "/.xcsh-plugin/marketplace.json";
			 const catalog = await Bun.file(catalogPath).json();
			 catalog.plugins[0].version = "2.0.0";
			 await Bun.write(catalogPath, JSON.stringify(catalog));
			 dashboard.handleInput("\\r");
			 await waitFor("target changed or is unavailable");
			 if ((await manager.listInstalledPlugins()).length !== 0) throw new Error("changed catalog was installed without renewed review");`,
			home,
			source,
		);
		if (result.code !== 0) throw new Error(result.stderr || result.stdout);
	}, 60_000);

	it("CLI discovery refreshes fresh catalogs and sends stale fallback warnings to stderr", async () => {
		const { home, source } = makeEnvironment();
		expect((await runScript(ADD_MARKETPLACE, home, source)).code).toBe(0);
		setSourceVersion(source, "2.0.0");

		const fresh = await runScript(
			`import { runPluginCommand } from "./src/cli/plugin-cli";
			 await runPluginCommand({ action: "discover", args: ["test-marketplace"], flags: {} });`,
			home,
			source,
		);
		expect(fresh.code).toBe(0);
		expect(fresh.stdout).toContain("hello-plugin@2.0.0");

		fs.rmSync(source, { recursive: true, force: true });
		const offline = await runScript(
			`import { runPluginCommand } from "./src/cli/plugin-cli";
			 await runPluginCommand({ action: "discover", args: ["test-marketplace"], flags: {} });`,
			home,
			source,
		);
		expect(offline.code).toBe(0);
		expect(offline.stdout).toContain("hello-plugin@2.0.0");
		expect(offline.stderr).toContain("Could not refresh marketplace: test-marketplace");
		expect(offline.stderr).toContain("last-known catalog data");
	}, 60_000);

	it.each(["cli", "slash", "slash-bare"] as const)(
		"CLI and slash direct installs fetch a newly published version (%s)",
		async command => {
			const { home, source } = makeEnvironment();
			expect((await runScript(ADD_MARKETPLACE, home, source)).code).toBe(0);
			setSourceVersion(source, "2.0.0");
			const code =
				command === "cli"
					? `import { runPluginCommand } from "./src/cli/plugin-cli";
				   await runPluginCommand({ action: "install", args: ["hello-plugin@test-marketplace"], flags: {} });`
					: `import { registerLocales } from "@f5-sales-demo/pi-utils";
					   import { locales } from "./src/locales/index";
					   import { executeBuiltinSlashCommand } from "./src/slash-commands/builtin-registry";
					   registerLocales(locales);
					   const statuses = [];
					   const ctx = {
					     editor: { setText() {} },
					     sessionManager: { getCwd: () => process.cwd() },
					     refreshSlashCommandState: async () => {},
					     showStatus: value => statuses.push(value),
					     showError: value => { throw new Error(value); },
					     showHookCustom(factory) {
					       return new Promise((resolve, reject) => {
					         const component = factory({ terminal: { rows: 24 }, requestRender() {} }, {}, {}, resolve);
					         void (async () => {
					           const registry = Bun.file(process.env.HOME + "/.xcsh/plugins/installed_plugins.json");
					           if (await registry.exists()) {
					             const state = await registry.json();
					             if (Object.keys(state.plugins ?? {}).length) throw new Error("Installed before review");
					           }
					           component.handleInput("\\x1b[B");
					           component.handleInput("\\r");
					         })().catch(reject);
					       });
					     },
					   };
					   await executeBuiltinSlashCommand("/plugins install ${command === "slash-bare" ? "hello-plugin" : "hello-plugin@test-marketplace"}", { ctx, handleBackgroundCommand() {} });
					   console.log(JSON.stringify(statuses));`;
			const result = await runScript(code, home, source);
			if (result.code !== 0) throw new Error(result.stderr || result.stdout);
			const registry = JSON.parse(
				fs.readFileSync(path.join(home, ".xcsh", "plugins", "installed_plugins.json"), "utf8"),
			) as { plugins: Record<string, Array<{ version: string }>> };
			expect(registry.plugins["hello-plugin@test-marketplace"]?.[0]?.version).toBe("2.0.0");
		},
		60_000,
	);

	it.each(["slash-discover", "install-selector"] as const)(
		"slash discovery and the install selector refresh a fresh marketplace snapshot (%s)",
		async surface => {
			const { home, source } = makeEnvironment();
			expect((await runScript(ADD_MARKETPLACE, home, source)).code).toBe(0);
			setSourceVersion(source, "2.0.0");
			const code =
				surface === "slash-discover"
					? `import { registerLocales } from "@f5-sales-demo/pi-utils";
				   import { locales } from "./src/locales/index";
				   import { executeBuiltinSlashCommand } from "./src/slash-commands/builtin-registry";
				   registerLocales(locales);
				   const statuses = [];
				   const ctx = { editor: { setText() {} }, sessionManager: { getCwd: () => process.cwd() }, showStatus: value => statuses.push(value) };
				   await executeBuiltinSlashCommand("/plugins discover test-marketplace", { ctx, handleBackgroundCommand() {} });
				   if (!statuses.some(value => value.includes("hello-plugin@2.0.0"))) throw new Error(JSON.stringify(statuses));`
					: `import { PluginDashboard } from "./src/modes/components/plugins/plugin-dashboard";
				   const dashboard = await PluginDashboard.create(process.cwd(), 24, "all");
				   const render = () => Bun.stripANSI(dashboard.render(80).join("\\n"));
				   for (let i = 0; i < 300 && !render().includes("Plugin information is up to date."); i++) await Bun.sleep(10);
				   if (!render().includes("Plugin information is up to date.")) throw new Error(render());
				   const cached = JSON.parse(await Bun.file(process.env.HOME + "/.xcsh/plugins/cache/marketplaces/test-marketplace/marketplace.json").text());
				   if (cached.plugins[0].version !== "2.0.0") throw new Error("plugin dashboard did not refresh");`;
			const result = await runScript(code, home, source);
			if (result.code !== 0) throw new Error(result.stderr || result.stdout);
		},
		60_000,
	);

	it("runs slash setup only for the selected active Marketplace scope", async () => {
		const { home, source } = makeEnvironment();
		const result = await runScript(
			`${ADD_MARKETPLACE}
			 import * as path from "node:path";
			 import { registerLocales } from "@f5-sales-demo/pi-utils";
			 import { createProjectMarketplaceManager } from "./src/extensibility/plugins/marketplace/project-manager";
			 import { locales } from "./src/locales/index";
			 import { executeBuiltinSlashCommand } from "./src/slash-commands/builtin-registry";
			 registerLocales(locales);
			 const cwd = path.join(process.env.HOME, "..", "project");
			 const scoped = await createProjectMarketplaceManager(cwd);
			 const id = "hello-plugin@test-marketplace";
			 const user = await scoped.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
			 const catalogFile = Bun.file(path.join(process.env.TEST_MARKETPLACE_SOURCE, ".xcsh-plugin", "marketplace.json"));
			 const catalog = await catalogFile.json();
			 catalog.plugins[0].version = "2.0.0";
			 await Bun.write(catalogFile, JSON.stringify(catalog));
			 await scoped.updateMarketplace("test-marketplace");
			 const project = await scoped.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
			 const probes = [];
			 const errors = [];
			 const handle = scope => ({
			   id: "hello_setup",
			   plugin: "hello-plugin",
			   setupPlan: { profileFields: [] },
			   get: async () => { probes.push(scope); return { state: "ready" }; },
			 });
			 const handles = new Map([[user.installPath, handle("user")], [project.installPath, handle("project")]]);
			 const ctx = {
			   editor: { setText() {} },
			   sessionManager: { getCwd: () => cwd },
			   session: { extensionRunner: { getAllRegisteredIntegrations: root => handles.has(root) ? [handles.get(root)] : [] } },
			   showStatus() {},
			   showError: error => errors.push(error),
			 };
			 const run = scope => executeBuiltinSlashCommand("/plugins setup " + id + " --scope " + scope, { ctx, handleBackgroundCommand() {} });
			 await run("user");
			 if (probes.length || !errors.pop()?.includes("disabled or shadowed")) throw new Error("User setup did not reject a shadowed copy");
			 await run("project");
			 await scoped.setPluginEnabled(id, false, "project");
			 await run("project");
			 if (!errors.pop()?.includes("disabled or shadowed")) throw new Error("Project setup did not reject a disabled copy");
			 await run("user");
			 if (errors.length || JSON.stringify(probes) !== '["project","user"]') throw new Error(JSON.stringify({ probes, errors }));
			`,
			home,
			source,
		);
		if (result.code !== 0) throw new Error(result.stderr || result.stdout);
	}, 60_000);

	it("installed-only CLI operations stay offline", async () => {
		const { home, source } = makeEnvironment();
		expect((await runScript(ADD_MARKETPLACE, home, source)).code).toBe(0);
		const install = await runScript(
			`import { runPluginCommand } from "./src/cli/plugin-cli";
			 await runPluginCommand({ action: "install", args: ["hello-plugin@test-marketplace"], flags: {} });`,
			home,
			source,
		);
		if (install.code !== 0) throw new Error(install.stderr || install.stdout);
		fs.rmSync(source, { recursive: true, force: true });

		const offline = await runScript(
			`import { runPluginCommand } from "./src/cli/plugin-cli";
			 await runPluginCommand({ action: "list", args: [], flags: { json: true } });
			 await runPluginCommand({ action: "disable", args: ["hello-plugin@test-marketplace"], flags: { json: true } });
			 await runPluginCommand({ action: "enable", args: ["hello-plugin@test-marketplace"], flags: { json: true } });
			 await runPluginCommand({ action: "uninstall", args: ["hello-plugin@test-marketplace"], flags: { json: true } });`,
			home,
			source,
		);
		if (offline.code !== 0) throw new Error(offline.stderr || offline.stdout);
		expect(offline.stderr).not.toContain("refresh");
		expect(offline.stdout).toContain('"disabled":"hello-plugin@test-marketplace"');
	}, 60_000);

	it("explicit missing marketplace uninstall never falls through to npm", async () => {
		const { home, source } = makeEnvironment();
		expect((await runScript(ADD_MARKETPLACE, home, source)).code).toBe(0);

		const result = await runScript(
			`import { runPluginCommand } from "./src/cli/plugin-cli";
			 await runPluginCommand({ action: "uninstall", args: ["ghost-plugin@test-marketplace"], flags: {} });`,
			home,
			source,
		);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('Plugin "ghost-plugin@test-marketplace" is not installed');
		expect(result.stderr).not.toContain("npm uninstall failed");
	}, 60_000);

	it("opens the dashboard and reports installed plugins through distinct commands", async () => {
		const { home, source } = makeEnvironment();
		const result = await runScript(
			`import { registerLocales } from "@f5-sales-demo/pi-utils";
			 import { locales } from "./src/locales/index";
			 import { BUILTIN_SLASH_COMMAND_DEFS, completeSubcommands, executeBuiltinSlashCommand } from "./src/slash-commands/builtin-registry";
			 registerLocales(locales);
				 const { subcommands } = BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "plugins");
				 for (const name of ["install", "uninstall"]) {
				   if (completeSubcommands(subcommands, name)[0].unselectedEnter !== "submit-typed" ||
				       completeSubcommands(subcommands, name.slice(0, -1))[0].unselectedEnter)
				     throw new Error("Only the exact subcommand should submit on Enter: " + name);
				 }
				 const opens = [];
				 const reports = [];
				 const ctx = { sessionManager: { getCwd: () => process.cwd() }, editor: { setText() {} },
				   showPluginDashboard(tab) { opens.push(tab ?? "installed"); }, showStatus(message) { reports.push(message); } };
				 await executeBuiltinSlashCommand("/plugins", { ctx, handleBackgroundCommand() {} });
				 await executeBuiltinSlashCommand("/plugins list", { ctx, handleBackgroundCommand() {} });
				 await executeBuiltinSlashCommand("/plugins install", { ctx, handleBackgroundCommand() {} });
				 await executeBuiltinSlashCommand("/plugins uninstall", { ctx, handleBackgroundCommand() {} });
				 if (JSON.stringify(opens) !== JSON.stringify(["installed", "all", "installed"]) || reports.length !== 1)
				   throw new Error("dashboard routes were not used: " + JSON.stringify(opens));`,
			home,
			source,
		);
		if (result.code !== 0) throw new Error(result.stderr || result.stdout);
	}, 60_000);

	it("upgrades both scopes through the production dashboard and installer", async () => {
		const { home, source } = makeEnvironment();
		const result = await runScript(
			`
			 import { mkdir } from "node:fs/promises";
			 import { getProjectDir, registerLocales } from "@f5-sales-demo/pi-utils";
			 import { locales } from "./src/locales/index";
			 import { resolveOrDefaultProjectRegistryPath } from "./src/discovery/helpers";
			 import { PluginDashboard } from "./src/modes/components/plugins/plugin-dashboard";
			 registerLocales(locales);
			 ${ADD_MARKETPLACE}
			 const cwd = getProjectDir();
			 await mkdir(cwd + "/.git");
			 const scoped = new MarketplaceManager({
			   marketplacesRegistryPath: getMarketplacesRegistryPath(),
			   installedRegistryPath: getInstalledPluginsRegistryPath(),
			   projectInstalledRegistryPath: await resolveOrDefaultProjectRegistryPath(cwd),
			   marketplacesCacheDir: getMarketplacesCacheDir(),
			   pluginsCacheDir: getPluginsCacheDir(),
			 });
			 const marketplace = "test-marketplace";
			 const hello = "hello-plugin@" + marketplace;
			 await scoped.installPlugin("hello-plugin", marketplace);
			 await scoped.setPluginEnabled(hello, false, "user");
			 await scoped.installPlugin("hello-plugin", marketplace, { scope: "project" });

			 const sourcePath = process.env.TEST_MARKETPLACE_SOURCE + "/.xcsh-plugin/marketplace.json";
			 const catalog = await Bun.file(sourcePath).json();
			 const base = catalog.plugins[0];
			 const first = { ...base, name: "first-plugin", version: "1.0.0" };
			 catalog.plugins.push(first);
			 await Bun.write(sourcePath, JSON.stringify(catalog));
			 await scoped.refreshMarketplaces([marketplace]);
			 await scoped.installPlugin("first-plugin", marketplace, { scope: "project" });
			 first.version = "2.0.0";
			 first.lifecycle = { ...base.lifecycle, pluginDependencies: ["hello-plugin"] };
			 base.version = "2.0.0";
			 base.lifecycle = { ...base.lifecycle, mode: "integrated", integrations: ["hello_ready"], setupRequired: true };
			 await Bun.write(sourcePath, JSON.stringify(catalog));

			 let reloads = 0;
			 let checkedAfterReload = false;
			 const dashboard = await PluginDashboard.create(cwd, 32, "installed", async plugin => {
			   if (plugin.id === hello && plugin.scope === "project" && plugin.version === "2.0.0")
			     checkedAfterReload = reloads === 1;
			   return { state: reloads ? "setup_required" : "ready" };
			 });
			 dashboard.onReloadContributions = async () => { reloads++; };
			 dashboard.onSetup = async () => { throw new Error("batch launched setup"); };
			 const render = () => Bun.stripANSI(dashboard.render(100).join("\\n"));
			 async function waitFor(label) {
			   for (let i = 0; i < 250; i++) {
			     const screen = render();
			     if (screen.includes(label)) return screen;
			     await Bun.sleep(10);
			   }
			   throw new Error("Missing " + label + " in " + render());
			 }
			 await waitFor("3 installations · user, project");
			 dashboard.handleInput("\\x1b[A");
			 dashboard.handleInput("\\x1b[A");
			 await waitFor("Enter: Upgrade all");
			 dashboard.handleInput("\\r");
			 dashboard.handleInput("\\r");
			 const outcome = await waitFor("Already current");
			 if (!outcome.includes("Upgraded") || reloads !== 1 || !checkedAfterReload)
			   throw new Error("Batch outcome or reload ordering is incorrect: " + outcome);
			 const installed = await scoped.listInstalledPlugins();
			 if (installed.length !== 3 || installed.some(p => p.entries[0].version !== "2.0.0") ||
			   installed.find(p => p.id === hello && p.scope === "user")?.effectiveEnabled !== false)
			   throw new Error("Scoped state was lost: " + JSON.stringify(installed));
			 dashboard.handleInput("\\x1b");
			 await waitFor("0 installations");
			`,
			home,
			source,
		);
		if (result.code !== 0) throw new Error(result.stderr || result.stdout);
	}, 60_000);

	it("revalidates sources before writing and isolates marketplace and installer failures", async () => {
		const { home, source } = makeEnvironment();
		const result = await runScript(
			String.raw`
			 import { cp, rename } from "node:fs/promises";
			 import { registerLocales } from "@f5-sales-demo/pi-utils";
			 import { locales } from "./src/locales/index";
			 import { PluginDashboard } from "./src/modes/components/plugins/plugin-dashboard";
			 registerLocales(locales);
			 ${ADD_MARKETPLACE}
			 const marketplace = "test-marketplace";
			 const source = process.env.TEST_MARKETPLACE_SOURCE;
			 const catalogPath = source + "/.xcsh-plugin/marketplace.json";
			 const offlineSource = source + "-offline";
			 await cp(source, offlineSource, { recursive: true });
			 const offlinePath = offlineSource + "/.xcsh-plugin/marketplace.json";
			 const offline = await Bun.file(offlinePath).json();
			 offline.name = "offline-fixture";
			 await Bun.write(offlinePath, JSON.stringify(offline));
			 await manager.addMarketplace(offlineSource);
			 await manager.installPlugin("hello-plugin", "offline-fixture");

			 const catalog = await Bun.file(catalogPath).json();
			 const [base] = catalog.plugins;
			 const broken = { ...base, name: "broken-plugin" };
			 const later = { ...base, name: "later-plugin" };
			 catalog.plugins.push(broken, later);
			 await Bun.write(catalogPath, JSON.stringify(catalog));
			 await manager.refreshMarketplaces([marketplace]);
			 for (const item of catalog.plugins) await manager.installPlugin(item.name, marketplace);
			 base.version = broken.version = offline.plugins[0].version = "2.0.0";
			 broken.source = "./plugins/missing";
			 await Bun.write(catalogPath, JSON.stringify(catalog));
			 await Bun.write(offlinePath, JSON.stringify(offline));

			 const dashboard = await PluginDashboard.create(process.cwd(), 32, "installed");
			 let reloads = 0;
			 dashboard.onReloadContributions = async () => { reloads++; };
			 async function waitFor(label) {
			   for (let i = 0; i < 250; i++) {
			     const screen = Bun.stripANSI(dashboard.render(100).join("\n"));
			     if (screen.includes(label)) return screen;
			     await Bun.sleep(10);
			   }
			   throw new Error("Missing " + label + " in " + Bun.stripANSI(dashboard.render(100).join("\n")));
			 }
			 await waitFor("3 installations");
			 dashboard.handleInput("\x1b[A");
			 dashboard.handleInput("\x1b[A");
			 await waitFor("Enter: Upgrade all");
			 base.source = "./plugins/hello-plugin/.";
			 await Bun.write(catalogPath, JSON.stringify(catalog));
			 dashboard.handleInput("\r");
			 await waitFor("Updates changed. Ctrl+R, then review and retry.");
			 const compact = Bun.stripANSI(dashboard.render(38).join("\n")).replace(/[│|]/g, "").replace(/\s+/g, " ");
			 if (!compact.includes("Updates changed. Ctrl+R, then review and retry."))
			   throw new Error("Narrow batch recovery was clipped: " + compact);
			 dashboard.handleInput("\r");
			 await Bun.sleep(0);
			 if (reloads || (await manager.checkForUpdates()).length !== 3)
			   throw new Error("a changed source allowed writes before the whole batch was revalidated");

			 dashboard.handleInput("\x12");
			 await waitFor("Enter: Upgrade all");
			 await rename(offlineSource, offlineSource + "-unavailable");
			 dashboard.handleInput("\r");
			 const results = await waitFor("Plugin upgrade results");
			 for (const label of ["Upgraded · hello-plugin@test-marketplace", "Failed · broken-plugin@test-marketplace",
			   "Skipped · hello-plugin@offline-fixture", "Marketplace could not be refreshed"])
			   if (!results.replace(/[│|]/g, "").replace(/\s+/g, " ").includes(label)) throw new Error("Missing " + label + ": " + results);
			 if (reloads !== 1) throw new Error("expected one contribution reload");
			 dashboard.handleInput("\x1b");
			 await waitFor("2 installations");
			 await waitFor("Enter: Upgrade all");
			 dashboard.handleInput("\r");
			 const retry = await waitFor("Plugin upgrade results");
			 if (!retry.includes("broken-plugin") || retry.includes("hello-plugin@test-marketplace"))
			   throw new Error("Retry did not use the remaining updates: " + retry);
			`,
			home,
			source,
		);
		if (result.code !== 0) throw new Error(result.stderr || result.stdout);
	}, 60_000);

	it("dashboard opening and Ctrl+R fetch remote data despite a fresh updatedAt", async () => {
		const { home, source } = makeEnvironment();
		expect((await runScript(ADD_MARKETPLACE, home, source)).code).toBe(0);
		setSourceVersion(source, "2.0.0");

		const result = await runScript(
			`import { PluginDashboard } from "./src/modes/components/plugins/plugin-dashboard";
			 const dashboard = await PluginDashboard.create(process.cwd(), 30);
			 const catalogPath = process.env.HOME + "/.xcsh/plugins/cache/marketplaces/test-marketplace/marketplace.json";
			 if (!Bun.stripANSI(dashboard.render(100).join("\\n")).includes("Loading plugin information"))
			   throw new Error("dashboard did not render its loading state immediately");
			 let catalog;
				 for (let i = 0; i < 300; i++) {
			   await Bun.sleep(10);
			   catalog = JSON.parse(await Bun.file(catalogPath).text());
			   if (catalog.plugins[0].version === "2.0.0") break;
			 }
			 if (catalog.plugins[0].version !== "2.0.0") throw new Error("dashboard open did not refresh");
			 const sourcePath = process.env.TEST_MARKETPLACE_SOURCE + "/.xcsh-plugin/marketplace.json";
			 catalog = JSON.parse(await Bun.file(sourcePath).text());
			 catalog.plugins[0].version = "3.0.0";
			 await Bun.write(sourcePath, JSON.stringify(catalog, null, 2) + "\\n");
			 dashboard.handleInput("\\x12");
				 for (let i = 0; i < 300; i++) {
			   await Bun.sleep(10);
			   const refreshed = JSON.parse(await Bun.file(catalogPath).text());
			   if (refreshed.plugins[0].version === "3.0.0") process.exit(0);
			 }
			 throw new Error("Ctrl+R did not refresh");`,
			home,
			source,
		);
		if (result.code !== 0) throw new Error(result.stderr || result.stdout);
	}, 60_000);
});
