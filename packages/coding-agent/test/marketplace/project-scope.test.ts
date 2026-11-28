/**
 * Tests for project-scope registry resolution contracts.
 *
 * resolveActiveProjectRegistryPath: walk-up, .git fallback, null return, canonical path.
 * listXcshPluginRoots: enabled project entries shadow user entries for the same plugin name.
 *
 * Note: helpers.ts imports @f5-sales-demo/pi-natives (Rust addon via glob).
 * This file imports from helpers.ts directly — the native addon IS present in the
 * test environment (verified: `bun run import-helpers.ts` succeeds).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	clearXcshPluginRootsCache,
	listXcshPluginRoots,
	resolveActiveProjectRegistryPath,
} from "../../src/discovery/helpers";
import type { InstalledPluginEntry } from "../../src/extensibility/plugins/marketplace";
import {
	addInstalledPlugin,
	buildPluginId,
	readInstalledPluginsRegistry,
	writeInstalledPluginsRegistry,
} from "../../src/extensibility/plugins/marketplace";

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeEntry(installPath: string, scope: InstalledPluginEntry["scope"] = "user"): InstalledPluginEntry {
	return {
		scope,
		installPath,
		version: "1.0.0",
		installedAt: "2025-01-01T00:00:00.000Z",
		lastUpdated: "2025-01-01T00:00:00.000Z",
	};
}

// ── resolveActiveProjectRegistryPath ─────────────────────────────────────────

describe("resolveActiveProjectRegistryPath", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-proj-scope-"));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("walk-up finds nearest .xcsh/ directory", async () => {
		// Layout: tmpDir/.xcsh/   +   tmpDir/sub/nested/  (cwd)
		// Resolver must climb from cwd → sub → tmpDir and find .xcsh/ there.
		fs.mkdirSync(path.join(tmpDir, ".xcsh"), { recursive: true });
		const cwd = path.join(tmpDir, "sub", "nested");
		fs.mkdirSync(cwd, { recursive: true });

		const result = await resolveActiveProjectRegistryPath(cwd);

		expect(result).toBe(path.join(tmpDir, ".xcsh", "plugins", "installed_plugins.json"));
	});

	it("walk-up stops at the nearest .xcsh/ — does not skip to a more distant one", async () => {
		// Layout: tmpDir/.xcsh/   +   tmpDir/sub/.xcsh/   +   tmpDir/sub/nested/  (cwd)
		// Resolver must stop at tmpDir/sub/.xcsh/, not climb further to tmpDir/.xcsh/.
		fs.mkdirSync(path.join(tmpDir, ".xcsh"), { recursive: true });
		fs.mkdirSync(path.join(tmpDir, "sub", ".xcsh"), { recursive: true });
		const cwd = path.join(tmpDir, "sub", "nested");
		fs.mkdirSync(cwd, { recursive: true });

		const result = await resolveActiveProjectRegistryPath(cwd);

		expect(result).toBe(path.join(tmpDir, "sub", ".xcsh", "plugins", "installed_plugins.json"));
	});

	it("falls back to .git root when no .xcsh/ exists", async () => {
		// Layout: tmpDir/.git/   +   tmpDir/sub/  (cwd)
		// No .xcsh/ anywhere → second pass finds .git/ at tmpDir.
		// Returned path is relative to the .git root, not .git itself.
		fs.mkdirSync(path.join(tmpDir, ".git"), { recursive: true });
		const cwd = path.join(tmpDir, "sub");
		fs.mkdirSync(cwd, { recursive: true });

		const result = await resolveActiveProjectRegistryPath(cwd);

		expect(result).toBe(path.join(tmpDir, ".xcsh", "plugins", "installed_plugins.json"));
	});

	it("returns null when neither .xcsh/ nor .git/ found anywhere in the tree", async () => {
		// Start at the filesystem root — guaranteed to have no .xcsh/ or .git/ ancestors.
		const result = await resolveActiveProjectRegistryPath(path.sep);

		expect(result).toBeNull();
	});

	it("does not treat ~/.git as a project root (pass-2 home-dir guard)", async () => {
		const isolatedHome = path.join(tmpDir, "isolated-home");
		const fakeHomeGit = path.join(isolatedHome, ".git");
		const nestedCwd = path.join(isolatedHome, "work");
		fs.mkdirSync(fakeHomeGit, { recursive: true });
		fs.mkdirSync(nestedCwd, { recursive: true });
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`const {resolveActiveProjectRegistryPath}=await import(${JSON.stringify(new URL("../../src/discovery/helpers.ts", import.meta.url).pathname)});console.log(JSON.stringify(await resolveActiveProjectRegistryPath(process.cwd())));`,
			],
			{ cwd: nestedCwd, env: { ...process.env, HOME: isolatedHome }, stdout: "pipe", stderr: "pipe" },
		);
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(code, stderr).toBe(0);
		expect(JSON.parse(stdout)).toBeNull();
		expect(fs.existsSync(fakeHomeGit)).toBe(true);
	}, 20_000);

	it("canonical path — /repo and /repo/src resolve to the same registry file", async () => {
		// Both sub-directories of the same project must produce identical paths.
		fs.mkdirSync(path.join(tmpDir, ".xcsh"), { recursive: true });
		const src = path.join(tmpDir, "src");
		fs.mkdirSync(src, { recursive: true });

		const fromRoot = await resolveActiveProjectRegistryPath(tmpDir);
		const fromSrc = await resolveActiveProjectRegistryPath(src);

		expect(fromRoot).not.toBeNull();
		expect(fromRoot).toBe(fromSrc);
	});

	it("keeps project storage under .xcsh when PI_CONFIG_DIR redirects isolated user storage", async () => {
		const previous = process.env.PI_CONFIG_DIR;
		process.env.PI_CONFIG_DIR = "../../tmp/disposable-user-config";
		try {
			fs.mkdirSync(path.join(tmpDir, ".xcsh"), { recursive: true });
			const cwd = path.join(tmpDir, "nested");
			fs.mkdirSync(cwd, { recursive: true });
			expect(await resolveActiveProjectRegistryPath(cwd)).toBe(
				path.join(tmpDir, ".xcsh", "plugins", "installed_plugins.json"),
			);
		} finally {
			if (previous === undefined) delete process.env.PI_CONFIG_DIR;
			else process.env.PI_CONFIG_DIR = previous;
		}
	});
});

// ── listXcshPluginRoots: project shadows user ───────────────────────────────

describe("listXcshPluginRoots — project shadows user", () => {
	let tmpHome: string;
	let tmpProject: string;
	/** Path where listXcshPluginRoots reads the user OMP registry. */
	let userRegPath: string;
	/** Path where listXcshPluginRoots reads the project registry (resolved from tmpProject). */
	let projectRegPath: string;

	beforeEach(() => {
		tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-shadow-home-"));
		tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-shadow-proj-"));

		// Create .xcsh/ in project so resolveActiveProjectRegistryPath finds it.
		fs.mkdirSync(path.join(tmpProject, ".xcsh", "plugins"), { recursive: true });

		userRegPath = path.join(tmpHome, ".xcsh", "plugins", "installed_plugins.json");
		fs.mkdirSync(path.dirname(userRegPath), { recursive: true });

		projectRegPath = path.join(tmpProject, ".xcsh", "plugins", "installed_plugins.json");
	});

	afterEach(() => {
		// Cache is keyed by home:projectPath — must clear between tests.
		clearXcshPluginRootsCache();
		fs.rmSync(tmpHome, { recursive: true, force: true });
		fs.rmSync(tmpProject, { recursive: true, force: true });
	});

	it("project entry shadows user entry when plugin IDs match", async () => {
		const pluginId = buildPluginId("shared-plugin", "test-mkt");

		// User registry has the plugin at a user-side install path.
		let userReg = await readInstalledPluginsRegistry(userRegPath);
		userReg = addInstalledPlugin(userReg, pluginId, makeEntry("/user/install/shared-plugin"));
		await writeInstalledPluginsRegistry(userRegPath, userReg);

		// Project registry has the same plugin ID at a project-side install path.
		let projReg = await readInstalledPluginsRegistry(projectRegPath);
		projReg = addInstalledPlugin(projReg, pluginId, makeEntry("/project/install/shared-plugin", "project"));
		await writeInstalledPluginsRegistry(projectRegPath, projReg);

		const { roots } = await listXcshPluginRoots(tmpHome, tmpProject);
		const matching = roots.filter(r => r.id === pluginId);

		// Exactly one entry survives — the user entry is suppressed.
		expect(matching).toHaveLength(1);
		expect(matching[0]?.path).toBe("/project/install/shared-plugin");
		expect(matching[0]?.scope).toBe("project");
	});

	it("both entries appear when project and user registries have distinct plugin IDs", async () => {
		const userPluginId = buildPluginId("user-only-plugin", "test-mkt");
		const projectPluginId = buildPluginId("project-only-plugin", "test-mkt");

		let userReg = await readInstalledPluginsRegistry(userRegPath);
		userReg = addInstalledPlugin(userReg, userPluginId, makeEntry("/user/install/user-only"));
		await writeInstalledPluginsRegistry(userRegPath, userReg);

		let projReg = await readInstalledPluginsRegistry(projectRegPath);
		projReg = addInstalledPlugin(projReg, projectPluginId, makeEntry("/project/install/project-only", "project"));
		await writeInstalledPluginsRegistry(projectRegPath, projReg);

		const { roots } = await listXcshPluginRoots(tmpHome, tmpProject);
		const ids = new Set(roots.map(r => r.id));

		expect(ids.has(userPluginId)).toBe(true);
		expect(ids.has(projectPluginId)).toBe(true);
	});

	it.each([true, false])("project enabled=%s shadows the same plugin name across catalogs", async enabled => {
		const userId = buildPluginId("shared-plugin", "canonical");
		const projectId = buildPluginId("shared-plugin", "staging");
		await writeInstalledPluginsRegistry(
			userRegPath,
			addInstalledPlugin(await readInstalledPluginsRegistry(userRegPath), userId, makeEntry("/user/shared-plugin")),
		);
		await writeInstalledPluginsRegistry(
			projectRegPath,
			addInstalledPlugin(await readInstalledPluginsRegistry(projectRegPath), projectId, {
				...makeEntry("/project/shared-plugin", "project"),
				enabled,
			}),
		);
		const { roots } = await listXcshPluginRoots(tmpHome, tmpProject);
		expect(roots.filter(root => root.plugin === "shared-plugin")).toEqual([
			expect.objectContaining({
				id: enabled ? projectId : userId,
				path: enabled ? "/project/shared-plugin" : "/user/shared-plugin",
				scope: enabled ? "project" : "user",
			}),
		]);
	});
});
