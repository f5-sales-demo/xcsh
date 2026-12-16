import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Snowflake } from "@f5-sales-demo/pi-utils";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { ContextError, ContextService } from "../src/services/xcsh-context";
import { handleContextCommand } from "../src/services/xcsh-context-command";
import {
	fixtureContextId,
	saveContextFixture,
	savedContextFixture,
	writeContextFixture as writeContext,
} from "./context-fixture";
import { TEST_CONTEXT, TEST_CONTEXT_WITH_ENV, TEST_LONG_TOKEN } from "./xcsh-test-fixtures";

function writeActiveContext(configDir: string, name: string): void {
	fs.writeFileSync(path.join(configDir, "active_context"), name.includes("/") ? name : fixtureContextId(name));
}

function createMockCtx() {
	const messages: { type: string; text: string }[] = [];
	return {
		messages,
		showStatus(msg: string) {
			messages.push({ type: "status", text: msg });
		},
		showError(msg: string) {
			messages.push({ type: "error", text: msg });
		},
		showWarning(msg: string) {
			messages.push({ type: "warning", text: msg });
		},
		editor: { setText(_text: string) {} },
		statusLine: { invalidate() {} },
		updateEditorTopBorder() {},
		ui: { requestRender() {} },
	};
}

describe("xcsh security: token never in output", () => {
	let testDir: string;
	let xcshConfigDir: string;
	let xcshContextsDir: string;
	let projectDir: string;
	let agentDir: string;

	beforeEach(async () => {
		_resetSettingsForTest();
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}

		testDir = path.join(os.tmpdir(), "test-xcsh-security", Snowflake.next());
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
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}
		if (fs.existsSync(testDir)) {
			fs.rmSync(testDir, { recursive: true });
		}
	});

	it("maskToken never returns the full token for any length", () => {
		const service = ContextService.init(xcshConfigDir);
		const cases = ["", "a", "ab", "abc", "abcd", "abcde", "0123456789", TEST_LONG_TOKEN];

		for (const token of cases) {
			const masked = service.maskToken(token);
			if (token.length > 0) {
				expect(masked).not.toBe(token);
			}
			// For longer tokens, the masked form must not contain the full token
			// and must be shorter than the original
			if (token.length > 8) {
				expect(masked).not.toContain(token);
				expect(masked.length).toBeLessThan(token.length);
			}
		}
	});

	it("/context show output never contains full token (128-char token)", async () => {
		const longTokenContext = { ...TEST_CONTEXT, name: "long-tok", apiToken: TEST_LONG_TOKEN };
		writeContext(xcshContextsDir, longTokenContext);
		writeActiveContext(xcshConfigDir, "long-tok");

		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "show", text: "/context show" }, ctx);

		expect(ctx.messages[0].type).toBe("status");
		expect(ctx.messages[0].text).not.toContain(TEST_LONG_TOKEN);
		// Masked suffix should be present
		expect(ctx.messages[0].text).toContain(`...${TEST_LONG_TOKEN.slice(-4)}`);
	});

	it("/context status output never contains full token", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "status", text: "/context status" }, ctx);

		expect(ctx.messages[0].type).toBe("status");
		expect(ctx.messages[0].text).not.toContain(TEST_CONTEXT.apiToken);
	});

	it("/context list output never contains any token", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "list", text: "/context list" }, ctx);

		expect(ctx.messages[0].text).not.toContain(TEST_CONTEXT.apiToken);
	});

	it("ContextError messages never contain token values", async () => {
		const service = ContextService.init(xcshConfigDir);

		// Trigger various error paths
		const errors: string[] = [];

		try {
			await service.activate("../../escape");
		} catch (e) {
			if (e instanceof ContextError) errors.push(e.message);
		}
		try {
			await service.activate({ name: fixtureContextId("nonexistent"), source: "global" });
		} catch (e) {
			if (e instanceof ContextError) errors.push(e.message);
		}
		try {
			await service.deleteContext("ghost");
		} catch (e) {
			if (e instanceof ContextError) errors.push(e.message);
		}
		try {
			writeContext(xcshContextsDir, TEST_CONTEXT);
			await saveContextFixture(service, { ...TEST_CONTEXT });
		} catch (e) {
			if (e instanceof ContextError) errors.push(e.message);
		}

		expect(errors.length).toBeGreaterThan(0);
		for (const msg of errors) {
			expect(msg).not.toContain(TEST_CONTEXT.apiToken);
		}
	});
});

describe("xcsh security: sensitive env var masking", () => {
	let testDir: string;
	let xcshConfigDir: string;
	let xcshContextsDir: string;
	let projectDir: string;
	let agentDir: string;

	beforeEach(async () => {
		_resetSettingsForTest();
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}

		testDir = path.join(os.tmpdir(), "test-xcsh-mask", Snowflake.next());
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
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}
		if (fs.existsSync(testDir)) {
			fs.rmSync(testDir, { recursive: true });
		}
	});

	it("XCSH_CONSOLE_PASSWORD is masked in /context show output", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT_WITH_ENV);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT_WITH_ENV.name);

		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "show", text: "/context show" }, ctx);

		const output = ctx.messages[0].text;
		// Full password must NOT appear
		expect(output).not.toContain("test-console-pass");
		// Masked suffix should be present
		expect(output).toContain("...pass");
		// Non-sensitive env vars should appear in full
		expect(output).toContain("test@example.com");
		expect(output).toContain("test-lb");
	});

	it("/context show displays tenant derived from URL", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT_WITH_ENV);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT_WITH_ENV.name);

		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "show", text: "/context show" }, ctx);

		const output = ctx.messages[0].text;
		// Table output has ANSI codes — strip them for content checks
		const plain = output.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toContain("XCSH_TENANT");
		expect(plain).toContain("test-tenant");
	});
});

describe("xcsh security: TUI sanitization", () => {
	let testDir: string;
	let xcshConfigDir: string;
	let xcshContextsDir: string;
	let projectDir: string;
	let agentDir: string;

	beforeEach(async () => {
		_resetSettingsForTest();
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}

		testDir = path.join(os.tmpdir(), "test-xcsh-tui", Snowflake.next());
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
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}
		if (fs.existsSync(testDir)) {
			fs.rmSync(testDir, { recursive: true });
		}
	});

	it("/context show strips control characters from context fields", async () => {
		// Write context with embedded control characters via direct file write
		const malicious = {
			name: "evil",
			apiUrl: "https://evil.io\n  INJECTED LINE",
			apiToken: "tok123",
			defaultNamespace: "ns\ttab\nnewline",
		};
		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("evil")}.json`),
			JSON.stringify(savedContextFixture(malicious)),
			{ mode: 0o600 },
		);
		writeActiveContext(xcshConfigDir, "evil");

		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "show", text: "/context show" }, ctx);

		const output = ctx.messages[0].text;
		// Control characters should be stripped — no tabs or carriage returns
		expect(output).not.toContain("\t");
		expect(output).toContain("https://evil.io");
		// The newline within the URL field should be stripped so it can't
		// break onto a separate line (the text remains but is harmless inline)
		const urlLine = output.split("\n").find((l: string) => l.includes("XCSH_API_URL"));
		expect(urlLine).toBeDefined();
		expect(urlLine).toContain("https://evil.io");
	});

	it("/context list strips control characters from context fields", async () => {
		const malicious = {
			name: "evil",
			apiUrl: "https://evil.io\r\nINJECTED",
			apiToken: "tok123",
			defaultNamespace: "ns",
		};
		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, `${fixtureContextId("evil")}.json`),
			JSON.stringify(savedContextFixture(malicious)),
			{ mode: 0o600 },
		);
		writeActiveContext(xcshConfigDir, "evil");

		const service = ContextService.init(xcshConfigDir);
		await service.loadActive();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "list", text: "/context list" }, ctx);

		const output = ctx.messages[0].text;
		const plain = output.replace(/\x1b\[[0-9;]*m/g, "");
		// \r\n stripped — "INJECTED" text remains inline but can't spoof a separate line.
		// The display may normalize the URL to lowercase, so match case-insensitively.
		expect(plain.toLowerCase()).toContain("https://evil.ioinjected");
		// The URL and injected text stay on the same line within the frame
		const contentLines = plain.split("\n").filter(l => l.includes("evil.io"));
		expect(contentLines.length).toBe(1);
	});
});

describe("xcsh security: path traversal prevention", () => {
	let testDir: string;
	let xcshConfigDir: string;
	let _xcshContextsDir: string;
	let projectDir: string;
	let agentDir: string;

	beforeEach(async () => {
		_resetSettingsForTest();
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}

		testDir = path.join(os.tmpdir(), "test-xcsh-security-pt", Snowflake.next());
		xcshConfigDir = path.join(testDir, "xcsh-config");
		_xcshContextsDir = path.join(xcshConfigDir, "contexts");
		projectDir = path.join(testDir, "project");
		agentDir = path.join(testDir, "agent");

		fs.mkdirSync(projectDir, { recursive: true });
		fs.mkdirSync(path.join(projectDir, ".xcsh"), { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });

		await Settings.init({ cwd: projectDir, agentDir, inMemory: true });
	});

	afterEach(() => {
		_resetSettingsForTest();
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}
		if (fs.existsSync(testDir)) {
			fs.rmSync(testDir, { recursive: true });
		}
	});

	it("createContext rejects dangerous names", async () => {
		const service = ContextService.init(xcshConfigDir);
		const dangerous = ["../escape", "sub/dir", "has spaces", ".hidden", "a".repeat(65)];

		for (const name of dangerous) {
			await expect(
				service.saveTarget(
					{ name, source: "global" },
					{ name, apiUrl: "https://x.io", apiToken: "t", defaultNamespace: "d" },
					null,
				),
			).rejects.toThrow(/Invalid saved context ID|not found/);
		}
	});

	it("deleteContext rejects dangerous names", async () => {
		const service = ContextService.init(xcshConfigDir);
		const dangerous = ["../escape", "sub/dir", "has spaces", ".hidden", "a".repeat(65)];

		for (const name of dangerous) {
			await expect(service.deleteContext(name)).rejects.toThrow(/Invalid saved context ID|not found/);
		}
	});

	it("active_context with path traversal content is rejected on load", async () => {
		fs.mkdirSync(xcshConfigDir, { recursive: true });
		writeActiveContext(xcshConfigDir, "../../etc/passwd");

		const service = ContextService.init(xcshConfigDir);
		const result = await service.loadActive();

		expect(result).toBeNull();
	});
});
