import { afterEach, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const cli = resolve(import.meta.dir, "../src/cli.ts");
async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "plugin-doctor-cli-"));
	roots.push(root);
	const config = join(root, "config"),
		project = join(root, "project"),
		plugin = join(root, "cached-plugin");
	await mkdir(join(config, "plugins"), { recursive: true });
	await mkdir(join(project, ".xcsh/plugins"), { recursive: true });
	await mkdir(join(plugin, ".xcsh-plugin"), { recursive: true });
	await mkdir(join(plugin, "runtime"));
	const manifest = {
		name: "example",
		version: "1.0.0",
		extensions: ["runtime/index.js"],
		lifecycle: {
			mode: "integrated",
			integrations: ["example"],
			requirements: [],
			setupRequired: false,
			collectedData: [],
			pluginDependencies: [],
		},
	};
	await writeFile(join(plugin, ".xcsh-plugin/plugin.json"), JSON.stringify(manifest));
	await writeFile(join(plugin, "runtime/index.js"), "export default function(){}\n");
	const catalog = join(root, "catalog.json");
	await writeFile(
		catalog,
		JSON.stringify({ name: "fixture", owner: { name: "fixture" }, plugins: [{ ...manifest, source: "./plugin" }] }),
	);
	await writeFile(
		join(config, "marketplaces.json"),
		JSON.stringify({
			version: 2,
			marketplaces: [
				{
					name: "fixture",
					catalogPath: catalog,
					sourceType: "local",
					sourceUri: root,
					enabled: true,
					builtIn: false,
					addedAt: "2026-11-13T00:00:00Z",
					updatedAt: "2026-11-13T00:00:00Z",
				},
			],
		}),
	);
	await writeFile(
		join(project, ".xcsh/plugins/installed_plugins.json"),
		JSON.stringify({
			version: 2,
			plugins: {
				"example@fixture": [
					{
						scope: "project",
						installPath: plugin,
						version: "1.0.0",
						installedAt: "2026-11-13T00:00:00Z",
						lastUpdated: "2026-11-13T00:00:00Z",
					},
				],
			},
		}),
	);
	const env = {
		...process.env,
		PI_CONFIG_DIR: relative(homedir(), config),
		PI_CODING_AGENT_DIR: join(config, "agent"),
	};
	const run = async (...flags: string[]) => {
		const child = Bun.spawn([process.execPath, cli, "plugin", "doctor", ...flags], {
			cwd: project,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { stdout, stderr, code };
	};
	return { root, config, project, plugin, run };
}
it("normal doctor diagnoses a marketplace project without phantom npm-root warnings", async () => {
	const f = await fixture();
	const result = await f.run("--json");
	expect(result.code).toBe(0);
	const checks = JSON.parse(result.stdout) as Array<{ name: string; status: string }>;
	expect(checks.some(c => c.name.includes("project:example@fixture") && c.status === "ok")).toBe(true);
	expect(checks.filter(c => c.status !== "ok")).toEqual([]);
});
it("JSON and text doctor both fail on missing marketplace entrypoints", async () => {
	const f = await fixture();
	await rm(join(f.plugin, "runtime/index.js"));
	const json = await f.run("--json"),
		text = await f.run();
	expect(json.code).toBe(1);
	expect(text.code).toBe(1);
	expect(
		(JSON.parse(json.stdout) as Array<{ name: string; status: string }>).some(
			c => c.status === "error" && c.name.includes("entrypoint"),
		),
	).toBe(true);
});
it("mixed installation retains legacy failures alongside marketplace diagnostics", async () => {
	const f = await fixture();
	await writeFile(
		join(f.config, "plugins/package.json"),
		JSON.stringify({ dependencies: { "missing-legacy-plugin": "1.0.0" } }),
	);
	const result = await f.run("--json");
	expect(result.code).toBe(1);
	const checks = JSON.parse(result.stdout) as Array<{ name: string; status: string }>;
	expect(checks.some(c => c.name.includes("example@fixture"))).toBe(true);
	expect(checks.some(c => c.name === "node_modules" && c.status === "error")).toBe(true);
});

it("mixed doctor preserves installed marketplace configuration and fixes only actual orphans", async () => {
	const f = await fixture();
	await mkdir(join(f.config, "plugins/node_modules"), { recursive: true });
	await writeFile(join(f.config, "plugins/package.json"), JSON.stringify({ dependencies: {} }));
	await writeFile(
		join(f.plugin, "package.json"),
		JSON.stringify({
			name: "@example/marketplace",
			version: "1.0.0",
			xcsh: { extensions: ["runtime/index.js"] },
		}),
	);
	const state = { version: "1.0.0", enabled: false, enabledFeatures: null };
	const lock = join(f.config, "plugins/xcsh-plugins.lock.json");
	await writeFile(
		lock,
		JSON.stringify({
			plugins: { example: state, "@example/marketplace": state, "actually-missing": state },
			settings: {
				example: { preserved: true },
				"@example/marketplace": { preserved: true },
				"actually-missing": { expired: true },
			},
		}),
	);
	const report = await f.run("--json");
	const checks = JSON.parse(report.stdout) as Array<{ name: string; status: string }>;
	expect(checks.filter(c => c.name.startsWith("orphan:")).map(c => c.name)).toEqual(["orphan:actually-missing"]);
	const repaired = await f.run("--fix", "--json");
	expect(repaired.code).toBe(0);
	const saved = JSON.parse(await readFile(lock, "utf8"));
	expect(saved.plugins.example).toEqual(state);
	expect(saved.plugins["@example/marketplace"]).toEqual(state);
	expect(saved.settings.example).toEqual({ preserved: true });
	expect(saved.settings["@example/marketplace"]).toEqual({ preserved: true });
	expect(saved.plugins["actually-missing"]).toBeUndefined();
});

it("doctor does not erase uncertain config while installed package inspection fails", async () => {
	const f = await fixture();
	await mkdir(join(f.config, "plugins/node_modules"), { recursive: true });
	await writeFile(join(f.config, "plugins/package.json"), JSON.stringify({ dependencies: {} }));
	await writeFile(join(f.plugin, "package.json"), "{");
	const lock = join(f.config, "plugins/xcsh-plugins.lock.json");
	const original = JSON.stringify({
		plugins: { "possibly-installed": { version: "1.0.0", enabled: false, enabledFeatures: null } },
		settings: { "possibly-installed": { preserved: true } },
	});
	await writeFile(lock, original);
	const result = await f.run("--fix", "--json");
	expect(result.code).toBe(1);
	expect(await readFile(lock, "utf8")).toBe(original);
});
