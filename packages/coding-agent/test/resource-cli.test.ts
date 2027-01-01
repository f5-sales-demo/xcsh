import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { QUOTA_USAGE_PATH } from "@f5-sales-demo/xcsh-f5-core";
import {
	exitCodeForResourceReport,
	formatResourceCliOutput,
	resolveResourceEnvironment,
} from "../src/cli/resource-cli";
import { contextlessCliFixture } from "./helpers/contextless-cli";

const contextless = contextlessCliFixture();
describe("resource CLI automation contract", () => {
	test("uses the saved default and an explicit selector for standalone reads and export", async () => {
		const project = join(contextless.cwd, "delegated");
		const local = join(project, ".xcsh", "contexts");
		const config = join(project, "config", "xcsh");
		const contexts = join(config, "login-profiles");
		mkdirSync(local, { recursive: true });
		mkdirSync(contexts, { recursive: true });
		const localId = "c2f60c9f-720e-46c7-89b9-443c97b8fe3d";
		const globalId = "dc7f2fa8-c295-4529-a1b1-1ff068ae8c85";
		writeFileSync(join(local, "active_context"), localId);
		writeFileSync(
			join(local, `${localId}.json`),
			JSON.stringify({
				id: localId,
				kind: "connection",
				version: 5,
				apiUrl: "https://project.example.invalid",
				apiToken: "synthetic-local-token",
			}),
		);
		writeFileSync(
			join(contexts, `${globalId}.json`),
			JSON.stringify({
				id: globalId,
				apiUrl: "https://operating.example.invalid",
				apiToken: "synthetic-profile-token",
				version: 5,
				kind: "connection",
				delegatedAccess: true,
			}),
		);
		writeFileSync(
			join(config, "default-login-profile.json"),
			JSON.stringify({ id: globalId, origin: "https://operating.example.invalid" }),
		);
		const preload = join(project, "mock-api.ts");
		writeFileSync(
			preload,
			`
			import { writeFileSync } from "node:fs";
			const calls = [];
			globalThis.fetch = async (input, init) => {
				const { origin, pathname } = new URL(input);
				calls.push({ origin, pathname, profileToken: new Headers(init?.headers).get("Authorization") === "APIToken synthetic-profile-token" });
				if (pathname.endsWith("/api/web/namespaces")) {
					return Response.json({ items: [{ name: "default" }] });
				}
				return Response.json({ items: [] });
			};
			process.on("exit", () => writeFileSync(process.env.FIXTURE_CALLS, JSON.stringify(calls)));
		`,
		);
		const cli = new URL("../src/cli.ts", import.meta.url).pathname;
		for (const [args, namespace] of [
			[["get", "app_firewall", "-o", "json"], "default"],
			[["get", "app_firewall", "--login-profile", "operating", "-n", "explicit-ns", "-o", "json"], "explicit-ns"],
			[["export", "app_firewall", "--login-profile", "operating", "-n", "explicit-ns", "-o", "json"], "explicit-ns"],
			[["read", "xcsh://api-catalog/namespace-inventory"], "default"],
		] as const) {
			const callsFile = join(project, `${args[0]}-${namespace}-calls.json`);
			const result = Bun.spawn({
				cmd: [process.execPath, "--no-env-file", "--preload", preload, cli, ...args],
				cwd: project,
				env: {
					...process.env,
					XDG_CONFIG_HOME: join(project, "config"),
					PI_CODING_AGENT_DIR: join(project, "agent"),
					XCSH_API_URL: "https://inherited.example.invalid",
					XCSH_API_TOKEN: "synthetic-inherited-token",
					XCSH_NAMESPACE: "inherited-ns",
					FIXTURE_CALLS: callsFile,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exit, stdout, stderr] = await Promise.all([
				result.exited,
				new Response(result.stdout).text(),
				new Response(result.stderr).text(),
			]);
			expect(exit, stderr).toBe(0);
			const calls = await Bun.file(callsFile).json();
			if (args[0] === "read") {
				expect(stdout).toContain("Category not found: namespace-inventory");
				expect(calls).toEqual([]);
				continue;
			}
			expect(calls).toEqual(
				[
					`/api/web/namespaces`,
					"/api/web/custom/namespaces/system/whoami",
					`/api/config/namespaces/${namespace}/app_firewalls`,
				].map(pathname => ({ origin: "https://operating.example.invalid", pathname, profileToken: true })),
			);
		}
	}, 40_000);

	test("rejects read --login-profile through the public CLI", () => {
		const result = Bun.spawnSync(
			[
				process.execPath,
				"--no-env-file",
				new URL("../src/cli.ts", import.meta.url).pathname,
				"read",
				"xcsh://api-catalog/namespace-inventory",
				"--login-profile",
				"fixture",
			],
			{
				cwd: contextless.cwd,
				env: { ...process.env, ...contextless.env },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		expect(result.exitCode).toBe(2);
		expect(result.stderr.toString()).toMatch(/unknown option.*--login-profile/i);
		expect(result.stdout.toString()).not.toContain("Category not found");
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

	test.each(["create", "apply"] as const)(
		"standalone %s reports exhaustion without a create POST",
		async operation => {
			const cwd = join(contextless.cwd, `quota-${operation}`);
			mkdirSync(cwd, { recursive: true });
			const mock = join(cwd, "mock-api.ts");
			writeFileSync(
				mock,
				`
			const calls = [];
			globalThis.fetch = async (input, init) => {
				const pathname = new URL(String(input)).pathname;
				calls.push([init?.method ?? "GET", pathname]);
				if (pathname === "${QUOTA_USAGE_PATH}") {
					return Response.json({ objects: { http_loadbalancer: { usage: { current: 2 }, limit: { maximum: 2 } } } });
				}
				return Response.json({ code: 5, message: "not found" }, { status: 404 });
			};
			process.on("exit", () => Bun.write("${join(cwd, "calls.json")}", JSON.stringify(calls)));
		`,
			);
			const processResult = Bun.spawn({
				cmd: [
					process.execPath,
					"--no-env-file",
					"--preload",
					mock,
					new URL("../src/cli.ts", import.meta.url).pathname,
					operation,
					"-f",
					new URL("./fixtures/resource-manifest.yaml", import.meta.url).pathname,
					"-o",
					"json",
				],
				cwd,
				env: {
					...process.env,
					...contextless.env,
					XCSH_API_URL: "https://fixture.example.invalid",
					XCSH_API_TOKEN: "synthetic-only",
					XCSH_NAMESPACE: "example-namespace",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exit, stdout, stderr] = await Promise.all([
				processResult.exited,
				new Response(processResult.stdout).text(),
				new Response(processResult.stderr).text(),
			]);
			expect(stderr).not.toContain("synthetic-only");
			expect(exit).toBe(1);
			expect(JSON.parse(stdout)).toMatchObject({
				success: false,
				operation,
				results: [{ status: "error", error: { message: expect.stringContaining("Tenant quota exhausted") } }],
			});
			const calls = (await Bun.file(join(cwd, "calls.json")).json()) as [string, string][];
			expect(calls.filter(([, pathname]) => pathname === QUOTA_USAGE_PATH)).toEqual([["GET", QUOTA_USAGE_PATH]]);
			expect(calls.some(([method]) => method === "POST")).toBe(false);
		},
		40_000,
	);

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
