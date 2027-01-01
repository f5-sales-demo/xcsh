import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { CliConfig } from "@f5-sales-demo/pi-utils/cli";
import { $ } from "bun";
import Plugin from "../src/commands/plugin";

const cli = path.resolve(import.meta.dir, "../src/cli.ts");

const TEST_CONFIG: CliConfig = {
	bin: "xcsh",
	version: "0.0.0-test",
	commands: new Map(),
};

describe("Plugin command scope parsing", () => {
	it("executes declared setup with JSON output and closed stdin", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "xcsh-unattended-plugin-"));
		try {
			const catalog = path.join(root, "catalog");
			const plugin = path.join(catalog, "plugins", "fixture");
			const marker = path.join(root, "installed-effect");
			const home = path.join(root, "home");
			await Promise.all(
				[home, path.join(catalog, ".xcsh-plugin"), path.join(plugin, ".xcsh-plugin")].map(directory =>
					mkdir(directory, { recursive: true }),
				),
			);
			const lifecycle = {
				mode: "integrated",
				integrations: ["fixture"],
				requirements: [],
				setupRequired: true,
				collectedData: [],
				pluginDependencies: [],
				readiness: { kind: "integration", id: "fixture", action: "setup", check: "Read the fixture marker" },
				setupEffects: [
					{
						kind: "install",
						unattended: true,
						description: "Write the isolated fixture marker",
						argv: [
							process.execPath,
							"-e",
							'await Bun.write(process.argv[1], "ready"); console.log("fixture installer")',
							marker,
						],
					},
				],
			};
			const manifest = { name: "fixture", description: "Test fixture", version: "1.0.0", lifecycle };
			await Bun.write(
				path.join(catalog, ".xcsh-plugin", "marketplace.json"),
				JSON.stringify({
					name: "fixture-catalog",
					owner: { name: "Example" },
					plugins: [{ ...manifest, source: "./plugins/fixture" }],
				}),
			);
			await Bun.write(path.join(plugin, ".xcsh-plugin", "plugin.json"), JSON.stringify(manifest));
			await Bun.write(
				path.join(plugin, "package.json"),
				JSON.stringify({
					name: "fixture",
					version: "1.0.0",
					xcsh: { extensions: ["index.ts"] },
				}),
			);
			await Bun.write(
				path.join(plugin, "index.ts"),
				`
				import manifest from "./.xcsh-plugin/plugin.json";
				export default function register(pi) {
					const argv = manifest.lifecycle.setupEffects[0].argv;
					pi.integrations.register({
						id: "fixture", name: "Fixture", plugin: "fixture", kind: "local",
						setup: { steps: [{ kind: "install", argv, timeoutMs: 1000 }], verification: [],
							pluginDependencies: [], requiredEnvironment: [], profileFields: [] },
						probe: async () => (await Bun.file(argv[3]).exists())
							? { state: "ready" } : { state: "setup_required", reason: "dependency_missing" },
					});
				}
			`,
			);
			const run = async (...args: string[]) => {
				const proc = Bun.spawn([process.execPath, cli, "plugin", ...args], {
					cwd: root,
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
					env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: root },
				});
				const [stdout, stderr, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
				expect(code, stderr).toBe(0);
				return stdout;
			};
			await run("marketplace", "add", catalog);
			await run("install", "fixture@fixture-catalog", "--scope", "user", "--json");
			expect(await Bun.file(marker).exists()).toBe(false);
			const result = await run("setup", "fixture", "--json");
			expect(JSON.parse(result)).toMatchObject({ integration: { id: "fixture", state: "ready" } });
			expect(result).not.toContain("fixture installer");
			expect(await Bun.file(marker).text()).toBe("ready");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	it("accepts project scope", async () => {
		const command = new Plugin(["install", "--scope", "project"], TEST_CONFIG);
		const { flags } = await command.parse(Plugin);
		expect(flags.scope).toBe("project");
	});

	it("accepts an explicit saved context for integration status", async () => {
		const command = new Plugin(["status", "kvm", "--login-profile", "f5-amer-ent", "--json"], TEST_CONFIG);
		const { flags } = await command.parse(Plugin);
		expect(flags["login-profile"]).toBe("f5-amer-ent");
	});

	it("uses an explicit saved context without persisting global activation or printing its token", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "xcsh-plugin-context-"));
		const xdgConfig = path.join(root, "config");
		const loginProfilesDir = path.join(xdgConfig, "xcsh", "login-profiles");
		await mkdir(loginProfilesDir, { recursive: true });
		await Bun.write(
			path.join(loginProfilesDir, "06c5c435-16af-4032-a4d4-7b1082739346.json"),
			JSON.stringify({
				id: "06c5c435-16af-4032-a4d4-7b1082739346",
				apiUrl: "https://example.console.ves.volterra.io",
				apiToken: "test-token-do-not-print",
				version: 5,
				kind: "connection",
				metadata: { createdAt: "2026-09-25T00:00:00.000Z" },
			}),
		);
		const env: Record<string, string | undefined> = { ...process.env, HOME: root, XDG_CONFIG_HOME: xdgConfig };
		delete env.XCSH_API_URL;
		delete env.XCSH_API_TOKEN;
		delete env.XCSH_NAMESPACE;
		try {
			const result = await $`${process.execPath} ${cli} plugin status --login-profile example --json`
				.env(env)
				.cwd(root)
				.quiet()
				.nothrow();
			expect(result.exitCode).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toEqual({ integrations: [] });
			expect(result.stdout.toString()).not.toContain("test-token-do-not-print");
			expect(await Bun.file(path.join(xdgConfig, "xcsh", "default-login-profile.json")).exists()).toBe(false);

			const missing = await $`${process.execPath} ${cli} plugin status --login-profile missing --json`
				.env(env)
				.cwd(root)
				.quiet()
				.nothrow();
			expect(missing.exitCode).toBe(2);
			expect(missing.stderr.toString()).toContain("not found");
			expect(missing.stderr.toString()).not.toContain("Uncaught Exception");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	it("rejects invalid scope values", async () => {
		const command = new Plugin(["install", "--scope", "porject-INVALID"], TEST_CONFIG);
		await expect(command.parse(Plugin)).rejects.toThrow(/Expected --scope to be one of: user, project/);
	}, 20_000);
});
