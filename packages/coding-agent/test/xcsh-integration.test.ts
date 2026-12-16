import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Snowflake } from "@f5-sales-demo/pi-utils";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { _resetShellSessionsForTest, executeBash } from "../src/exec/bash-executor";
import { ContextService } from "../src/services/xcsh-context";
import { fixtureContextId, saveContextFixture } from "./context-fixture";
import {
	TEST_XCSH_NAMESPACE as TEST_NAMESPACE,
	TEST_STAGING_NAMESPACE,
	TEST_STAGING_TOKEN,
	TEST_STAGING_URL,
	TEST_XCSH_TOKEN as TEST_TOKEN,
	TEST_XCSH_URL as TEST_URL,
} from "./xcsh-test-fixtures";

describe("xcsh authentication end-to-end integration", () => {
	let testDir: string;
	let xcshConfigDir: string;
	let xcshContextsDir: string;
	let projectDir: string;
	let agentDir: string;

	const savedEnv: Record<string, string | undefined> = {};

	beforeEach(async () => {
		_resetSettingsForTest();
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) {
				savedEnv[key] = process.env[key];
				delete process.env[key];
			}
		}

		testDir = path.join(os.tmpdir(), "test-xcsh-e2e", Snowflake.next());
		xcshConfigDir = path.join(testDir, "xcsh-config");
		xcshContextsDir = path.join(xcshConfigDir, "contexts");
		projectDir = path.join(testDir, "project");
		agentDir = path.join(testDir, "agent");

		fs.mkdirSync(projectDir, { recursive: true });
		fs.mkdirSync(path.join(projectDir, ".xcsh"), { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });

		await Settings.init({ cwd: projectDir, agentDir, inMemory: true });
	});

	afterEach(() => {
		_resetSettingsForTest();
		_resetShellSessionsForTest();
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value !== undefined) process.env[key] = value;
		}
		if (fs.existsSync(testDir)) {
			fs.rmSync(testDir, { recursive: true });
		}
	});

	it("context credentials are available in bash subprocess after loadActive", async () => {
		// Setup: create context and active_context
		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("production")}.json`),
			JSON.stringify({
				id: fixtureContextId("production"),
				version: 3,
				apiUrl: TEST_URL,
				apiToken: TEST_TOKEN,
				defaultNamespace: TEST_NAMESPACE,
			}),
			{ mode: 0o600 },
		);
		fs.writeFileSync(path.join(xcshConfigDir, "active_context"), fixtureContextId("production"));

		// Load context (simulates startup sequence)
		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		// Execute bash command — credentials should be in environment
		const urlResult = await executeBash("echo $XCSH_API_URL", {
			cwd: projectDir,
			timeout: 5000,
		});
		expect(urlResult.output.trim()).toBe(TEST_URL);

		const tokenResult = await executeBash("echo $XCSH_API_TOKEN", {
			cwd: projectDir,
			timeout: 5000,
		});
		expect(tokenResult.output.trim()).toBe(TEST_TOKEN);

		const nsResult = await executeBash("echo $XCSH_NAMESPACE", {
			cwd: projectDir,
			timeout: 5000,
		});
		expect(nsResult.output.trim()).toBe(TEST_NAMESPACE);
	});

	it("context switch updates bash subprocess environment", async () => {
		// Setup: two contexts
		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("production")}.json`),
			JSON.stringify({
				id: fixtureContextId("production"),
				version: 3,
				apiUrl: TEST_URL,
				apiToken: TEST_TOKEN,
				defaultNamespace: TEST_NAMESPACE,
			}),
			{ mode: 0o600 },
		);
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("staging")}.json`),
			JSON.stringify({
				id: fixtureContextId("staging"),
				version: 3,
				apiUrl: TEST_STAGING_URL,
				apiToken: TEST_STAGING_TOKEN,
				defaultNamespace: TEST_STAGING_NAMESPACE,
			}),
			{ mode: 0o600 },
		);
		fs.writeFileSync(path.join(xcshConfigDir, "active_context"), fixtureContextId("production"));

		// Load initial context
		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		// Verify production is active
		const result1 = await executeBash("echo $XCSH_API_URL", {
			cwd: projectDir,
			timeout: 5000,
		});
		expect(result1.output.trim()).toBe(TEST_URL);

		// Switch to staging
		await service.activate({ name: fixtureContextId("staging"), source: "global" });

		// Verify staging is now active in bash env
		const result2 = await executeBash("echo $XCSH_API_URL", {
			cwd: projectDir,
			timeout: 5000,
		});
		expect(result2.output.trim()).toBe(TEST_STAGING_URL);
	});

	it("saved context takes precedence over inherited environment", async () => {
		// Setup: context exists
		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("production")}.json`),
			JSON.stringify({
				id: fixtureContextId("production"),
				version: 3,
				apiUrl: TEST_URL,
				apiToken: TEST_TOKEN,
				defaultNamespace: TEST_NAMESPACE,
			}),
			{ mode: 0o600 },
		);
		fs.writeFileSync(path.join(xcshConfigDir, "active_context"), fixtureContextId("production"));

		// A saved context takes precedence over the inherited endpoint.
		process.env.XCSH_API_URL = "https://env-override.console.ves.volterra.io";

		const service = ContextService.init(xcshConfigDir);
		const result = await service.loadActive();

		expect(result?.name).toBe(fixtureContextId("production"));
		expect(service.getStatus().credentialSource).toBe("context");
		const bashEnv = Settings.instance.get("bash.environment") as Record<string, string>;
		expect(bashEnv.XCSH_API_URL).toBe(TEST_URL);
		expect(process.env.XCSH_API_URL).toBe("https://env-override.console.ves.volterra.io");
	});

	it("gracefully handles missing config directory at startup", async () => {
		// No xcsh config directory exists
		const service = ContextService.init(xcshConfigDir);
		const result = await service.loadActive();

		expect(result).toBeNull();

		// Bash should still work normally
		const bashResult = await executeBash("echo works", {
			cwd: projectDir,
			timeout: 5000,
		});
		expect(bashResult.output.trim()).toBe("works");
	});

	it("returns null when no active_context file exists (single-context auto-activate removed)", async () => {
		// FR-104 removed: loadActive no longer auto-activates a lone context.
		// Session bootstrap (createAgentSession) handles smart auto-binding instead.
		// Setup: one context, no active_context
		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("production")}.json`),
			JSON.stringify({
				id: fixtureContextId("production"),
				version: 3,
				apiUrl: TEST_URL,
				apiToken: TEST_TOKEN,
				defaultNamespace: TEST_NAMESPACE,
			}),
			{ mode: 0o600 },
		);
		// No active_context file

		const service = ContextService.init(xcshConfigDir);
		const result = await service.loadActive();

		// Must return null — no active_context pointer means no global default.
		expect(result).toBeNull();
		// active_context must NOT have been written.
		expect(fs.existsSync(path.join(xcshConfigDir, "active_context"))).toBe(false);

		// Bash still works normally — no credentials injected since nothing activated.
		const bashResult = await executeBash("echo works", {
			cwd: projectDir,
			timeout: 5000,
		});
		expect(bashResult.output.trim()).toBe("works");
	});

	it("T-005: active_context references missing JSON — no credentials injected", async () => {
		fs.mkdirSync(xcshConfigDir, { recursive: true });
		// active_context points to a context JSON that doesn't exist
		fs.writeFileSync(path.join(xcshConfigDir, "active_context"), "vanished");

		const service = ContextService.init(xcshConfigDir);
		const result = await service.loadActive();
		expect(result).toBeNull();
		expect(service.getStatus().credentialSource).toBe("none");

		// bash.environment should NOT contain any xcsh vars
		const bashEnv = Settings.instance.get("bash.environment") as Record<string, string>;
		expect(bashEnv.XCSH_API_URL).toBeUndefined();
		expect(bashEnv.XCSH_API_TOKEN).toBeUndefined();

		// Normal bash commands still work
		const echoResult = await executeBash("echo works", {
			cwd: projectDir,
			timeout: 5000,
		});
		expect(echoResult.output.trim()).toBe("works");
	});

	it("T-014: active_context file is plain text with no trailing newline", async () => {
		// Session-scoped change: auto-activation is removed; active_context is written by
		// /context activate (xcsh-context-command). This test validates that a correctly
		// written active_context file (no newline) is read back exactly by loadActive.
		// The format contract (no trailing newline) is still enforced — we just set it up explicitly.
		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("production")}.json`),
			JSON.stringify({
				id: fixtureContextId("production"),
				version: 3,
				apiUrl: TEST_URL,
				apiToken: TEST_TOKEN,
				defaultNamespace: TEST_NAMESPACE,
			}),
			{ mode: 0o600 },
		);
		// Write active_context without newline (as /context activate would do via writeActiveContextName)
		fs.mkdirSync(xcshConfigDir, { recursive: true });
		fs.writeFileSync(path.join(xcshConfigDir, "active_context"), fixtureContextId("production"), { mode: 0o644 });

		const service = ContextService.init(xcshConfigDir);
		const result = await service.loadActive();

		// Loads successfully from the explicit active_context pointer.
		expect(result).not.toBeNull();
		expect(result?.name).toBe(fixtureContextId("production"));

		// Verify the file itself has no trailing newline (VS Code extension compatibility).
		const raw = fs.readFileSync(path.join(xcshConfigDir, "active_context"));
		const text = raw.toString("utf-8");
		expect(text).toBe(fixtureContextId("production"));
		expect(text).not.toContain("\n");
		expect(text).not.toContain("\r");
	});

	it("context endpoint and token remain authoritative over inherited token", async () => {
		process.env.XCSH_API_TOKEN = "env-override-token";
		// XCSH_API_URL is NOT set — context loads

		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("production")}.json`),
			JSON.stringify({
				id: fixtureContextId("production"),
				version: 3,
				apiUrl: TEST_URL,
				apiToken: TEST_TOKEN,
				defaultNamespace: TEST_NAMESPACE,
			}),
			{ mode: 0o600 },
		);
		fs.writeFileSync(path.join(xcshConfigDir, "active_context"), fixtureContextId("production"));

		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		// URL should be injected into bash.environment from context
		const bashEnv = Settings.instance.get("bash.environment") as Record<string, string>;
		expect(bashEnv.XCSH_API_URL).toBe(TEST_URL);
		expect(bashEnv.XCSH_API_TOKEN).toBe(TEST_TOKEN);
		expect(process.env.XCSH_API_TOKEN).toBe("env-override-token");
		// Namespace should be injected from context
		expect(bashEnv.XCSH_NAMESPACE).toBe(TEST_NAMESPACE);

		// Verify URL is available in bash subprocess (from bash.environment)
		const urlResult = await executeBash("echo $XCSH_API_URL", {
			cwd: projectDir,
			timeout: 5000,
		});
		expect(urlResult.output.trim()).toBe(TEST_URL);
	});

	it("create then activate then verify credentials in bash subprocess", async () => {
		const service = ContextService.init(xcshConfigDir);
		await saveContextFixture(service, {
			name: "created-prof",
			apiUrl: TEST_URL,
			apiToken: TEST_TOKEN,
			defaultNamespace: TEST_NAMESPACE,
		});

		await service.activate({ name: fixtureContextId("created-prof"), source: "global" });

		const result = await executeBash("echo $XCSH_API_URL", {
			cwd: projectDir,
			timeout: 5000,
		});
		expect(result.output.trim()).toBe(TEST_URL);
	});

	it("special characters in env values do not break bash", async () => {
		const specialUrl = "https://test.console.ves.volterra.io/api?a=1&b=2";
		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("special")}.json`),
			JSON.stringify({
				id: fixtureContextId("special"),
				version: 3,
				apiUrl: specialUrl,
				apiToken: "tok-with=equals&amps",
				defaultNamespace: "ns with spaces",
			}),
			{ mode: 0o600 },
		);
		fs.writeFileSync(path.join(xcshConfigDir, "active_context"), fixtureContextId("special"));

		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		// apiUrl is intentionally reduced to its origin on read (normalizeApiUrl),
		// so XCSH_API_URL never carries the path/query — a pasted URL with a query
		// string is healed, not propagated. The special characters that must
		// survive the env → bash handoff live in the namespace (spaces) and token
		// (`=`, `&`), which are NOT normalized.
		const nsResult = await executeBash('echo "$XCSH_NAMESPACE"', {
			cwd: projectDir,
			timeout: 5000,
		});
		expect(nsResult.output.trim()).toBe("ns with spaces");

		const urlResult = await executeBash('echo "$XCSH_API_URL"', {
			cwd: projectDir,
			timeout: 5000,
		});
		expect(urlResult.output.trim()).toBe(new URL(specialUrl).origin);
	});

	it("env map vars are available in bash subprocess", async () => {
		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("production")}.json`),
			JSON.stringify({
				id: fixtureContextId("production"),
				version: 3,
				apiUrl: TEST_URL,
				apiToken: TEST_TOKEN,
				defaultNamespace: TEST_NAMESPACE,
				env: {
					XCSH_LB_NAME: "test-lb",
					XCSH_DOMAINNAME: "test.example.com",
					XCSH_EMAIL: "test@example.com",
				},
			}),
			{ mode: 0o600 },
		);
		fs.writeFileSync(path.join(xcshConfigDir, "active_context"), fixtureContextId("production"));

		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		const lbResult = await executeBash("echo $XCSH_LB_NAME", { cwd: projectDir, timeout: 5000 });
		expect(lbResult.output.trim()).toBe("test-lb");

		const domainResult = await executeBash("echo $XCSH_DOMAINNAME", { cwd: projectDir, timeout: 5000 });
		expect(domainResult.output.trim()).toBe("test.example.com");

		const emailResult = await executeBash("echo $XCSH_EMAIL", { cwd: projectDir, timeout: 5000 });
		expect(emailResult.output.trim()).toBe("test@example.com");
	});

	it("XCSH_TENANT is auto-derived and available in bash subprocess", async () => {
		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("production")}.json`),
			JSON.stringify({
				id: fixtureContextId("production"),
				version: 3,
				apiUrl: TEST_URL,
				apiToken: TEST_TOKEN,
				defaultNamespace: TEST_NAMESPACE,
			}),
			{ mode: 0o600 },
		);
		fs.writeFileSync(path.join(xcshConfigDir, "active_context"), fixtureContextId("production"));

		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		const tenantResult = await executeBash("echo $XCSH_TENANT", { cwd: projectDir, timeout: 5000 });
		expect(tenantResult.output.trim()).toBe("test-tenant");
	});

	it("token masking never exposes full token", async () => {
		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("production")}.json`),
			JSON.stringify({
				id: fixtureContextId("production"),
				version: 3,
				apiUrl: TEST_URL,
				apiToken: TEST_TOKEN,
				defaultNamespace: TEST_NAMESPACE,
			}),
			{ mode: 0o600 },
		);
		fs.writeFileSync(path.join(xcshConfigDir, "active_context"), fixtureContextId("production"));

		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		const masked = service.maskToken(TEST_TOKEN);
		expect(masked).toBe(`...${TEST_TOKEN.slice(-4)}`);
		expect(masked).not.toBe(TEST_TOKEN);
		expect(masked.length).toBeLessThan(TEST_TOKEN.length);
	});
});
