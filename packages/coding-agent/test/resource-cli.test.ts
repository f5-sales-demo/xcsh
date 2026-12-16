import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	exitCodeForResourceReport,
	formatResourceCliOutput,
	resolveResourceEnvironment,
} from "../src/cli/resource-cli";
import { contextlessCliFixture } from "./helpers/contextless-cli";

const contextless = contextlessCliFixture();
describe("resource CLI automation contract", () => {
	test("uses a verified project selection for standalone reads and export", async () => {
		const project = join(contextless.cwd, "delegated");
		const local = join(project, ".xcsh", "contexts");
		const global = join(project, "config", "xcsh", "contexts");
		mkdirSync(local, { recursive: true });
		mkdirSync(global, { recursive: true });
		const linkId = "c2f60c9f-720e-46c7-89b9-443c97b8fe3d";
		const globalId = "dc7f2fa8-c295-4529-a1b1-1ff068ae8c85";
		writeFileSync(join(local, "active_context"), linkId);
		writeFileSync(
			join(local, `${linkId}.json`),
			JSON.stringify({ id: linkId, profileId: globalId, overrides: { defaultNamespace: "shared" } }),
		);
		writeFileSync(
			join(global, `${globalId}.json`),
			JSON.stringify({
				id: globalId,
				apiUrl: "https://operating.example.invalid",
				apiToken: "synthetic-profile-token",
				defaultNamespace: "managed-only",
				version: 3,
				delegatedTenant: { routeName: "managed", tenantId: "example-managed-id" },
			}),
		);
		const resourceModule = new URL("../src/cli/resource-cli.ts", import.meta.url).pathname;
		const readModule = new URL("../src/cli/read-cli.ts", import.meta.url).pathname;
		const probe = `
			import { runResourceCli } from ${JSON.stringify(resourceModule)};
			const calls = [];
			globalThis.fetch = async (input, init) => {
				const { origin, pathname } = new URL(input);
				calls.push({ origin, pathname, profileToken: new Headers(init?.headers).get("Authorization") === "APIToken synthetic-profile-token" });
				if (pathname.endsWith("/api/web/namespaces")) {
					const tenant = process.argv[2] === "invalid" ? "changed-id" : "example-managed-id";
					return Response.json({ items: [{ name: "shared", tenant }] });
				}
				return Response.json({ items: [] });
			};
			if (process.argv[1] === "read") {
				const { runReadCommand } = await import(${JSON.stringify(readModule)});
				await runReadCommand({ path: "xcsh://api-catalog/namespace-inventory" });
			} else {
				await runResourceCli({
					operation: process.argv[1],
					kind: "app_firewall",
					namespace: process.argv[2] === "override" ? "explicit-ns" : undefined,
					outputFormat: "json",
					outputFile: "report.json",
				});
			}
			console.log(JSON.stringify(calls));
		`;
		const scoped = "/managed_tenant/managed";
		for (const [operation, mode, namespace] of [
			["get", "linked", "shared"],
			["export", "override", "explicit-ns"],
			["get", "invalid", undefined],
			["read", "linked", "shared"],
		] as const) {
			const result = Bun.spawn({
				cmd: [process.execPath, "--no-env-file", "--eval", probe, "--", operation, mode],
				cwd: project,
				env: {
					...process.env,
					XDG_CONFIG_HOME: join(project, "config"),
					PI_CODING_AGENT_DIR: join(project, "agent"),
					XCSH_API_URL: "https://inherited.example.invalid",
					XCSH_API_TOKEN: "synthetic-inherited-token",
					XCSH_NAMESPACE: "inherited-ns",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exit, stdout] = await Promise.all([result.exited, new Response(result.stdout).text()]);
			expect(exit).toBe(namespace ? 0 : 2);
			const calls = JSON.parse(stdout.trimEnd().split("\n").at(-1)!);
			if (operation === "read") {
				expect(calls.length).toBeGreaterThan(2);
				expect(
					calls.every(
						(call: { origin: string; pathname: string; profileToken: boolean }) =>
							call.origin === "https://operating.example.invalid" &&
							call.profileToken &&
							(call.pathname === `${scoped}/api/web/namespaces` ||
								call.pathname.startsWith(`${scoped}/api/config/namespaces/shared/`)),
					),
				).toBe(true);
				continue;
			}
			expect(calls).toEqual(
				[
					`${scoped}/api/web/namespaces`,
					...(namespace
						? [`${scoped}/api/web/namespaces`, `${scoped}/api/config/namespaces/${namespace}/app_firewalls`]
						: []),
				].map(pathname => ({ origin: "https://operating.example.invalid", pathname, profileToken: true })),
			);
		}
	}, 40_000);

	test("runs credential-free validation through the public CLI without starting an agent", () => {
		const result = Bun.spawnSync(
			[
				process.execPath,
				"--no-env-file",
				new URL("../src/cli.ts", import.meta.url).pathname,
				"validate",
				"-f",
				new URL("./fixtures/resource-manifest.yaml", import.meta.url).pathname,
				"-o",
				"json",
			],
			{
				cwd: contextless.cwd,
				env: { ...process.env, ...contextless.env },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		expect(result.exitCode).toBe(0);
		const report = JSON.parse(result.stdout.toString()) as { success: boolean; operation: string };
		expect(report).toMatchObject({ success: true, operation: "validate" });
	}, 40_000);

	test("routes manifest update through the public CLI without starting an agent", () => {
		const result = Bun.spawnSync(
			[
				process.execPath,
				"--no-env-file",
				new URL("../src/cli.ts", import.meta.url).pathname,
				"update",
				"-f",
				new URL("./fixtures/resource-manifest.yaml", import.meta.url).pathname,
				"--dry-run",
				"client",
				"-o",
				"json",
			],
			{
				cwd: contextless.cwd,
				env: { ...process.env, ...contextless.env },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		expect(result.exitCode).toBe(2);
		const report = JSON.parse(result.stdout.toString()) as {
			success: boolean;
			operation: string;
			counts: Record<string, number>;
			results: Array<{ error?: { kind?: string; message?: string } }>;
		};
		expect(report).toMatchObject({
			success: false,
			operation: "update",
			counts: { total: 1, succeeded: 0, failed: 1, error: 1 },
			results: [{ error: { kind: "validation", message: "API credentials are required for this operation." } }],
		});
	}, 40_000);

	test("maps validation failures to usage exit code 2", () => {
		expect(
			exitCodeForResourceReport({
				schemaVersion: 1,
				operation: "validate",
				success: false,
				counts: { total: 1, succeeded: 0, failed: 1, error: 1 },
				results: [{ index: 0, status: "error", error: { kind: "validation", message: "invalid" } }],
			}),
		).toBe(2);
	});

	test("maps API failures to exit code 1 and success to 0", () => {
		expect(
			exitCodeForResourceReport({
				schemaVersion: 1,
				operation: "apply",
				success: false,
				counts: { total: 1, succeeded: 0, failed: 1, error: 1 },
				results: [{ index: 0, status: "error", error: { kind: "api", message: "failed" } }],
			}),
		).toBe(1);
		expect(
			exitCodeForResourceReport({
				schemaVersion: 1,
				operation: "validate",
				success: true,
				counts: { total: 1, succeeded: 1, failed: 0, valid: 1 },
				results: [{ index: 0, status: "valid" }],
			}),
		).toBe(0);
	});

	test("reads direct automation credentials without requiring a context file", () => {
		expect(
			resolveResourceEnvironment({
				XCSH_API_URL: "https://tenant.example.com",
				XCSH_API_TOKEN: "token",
				XCSH_NAMESPACE: "demo",
			}),
		).toEqual({ apiUrl: "https://tenant.example.com", apiToken: "token", defaultNamespace: "demo" });
	});

	test("formats export output as reusable manifests while retaining aggregate result reports", () => {
		const report = {
			schemaVersion: 1 as const,
			operation: "export" as const,
			success: true,
			counts: { total: 1, succeeded: 1, failed: 0, exported: 1 },
			results: [
				{
					index: 0,
					status: "exported",
					manifest: {
						kind: "http_loadbalancer",
						metadata: { name: "example", namespace: "demo" },
						spec: { domains: ["app.example.com"] },
					},
				},
			],
		};

		expect(formatResourceCliOutput(report, "yaml")).toContain("kind: http_loadbalancer");
		expect(formatResourceCliOutput(report, "yaml")).not.toContain("schemaVersion");
		expect(JSON.parse(formatResourceCliOutput(report, "json"))).toMatchObject({ kind: "http_loadbalancer" });
	});
});
