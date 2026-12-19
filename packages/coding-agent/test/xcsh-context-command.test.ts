import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerLocales, Snowflake } from "@f5-sales-demo/pi-utils";
import { locales } from "../src/locales/index";
import {
	fixtureContextId,
	savedContextFixture,
	writeContextFixture as writeContext,
	writeDefaultContextFixture,
} from "./context-fixture";

registerLocales(locales);

import { _resetSettingsForTest, Settings } from "../src/config/settings";
import {
	ContextService,
	CURRENT_SCHEMA_VERSION,
	contextProfileScope as contextScope,
	contextSelector,
} from "../src/services/xcsh-context";
import { handleContextCommand } from "../src/services/xcsh-context-command";
import { formatAuthIndicator, formatExpiration, formatRelativeTime, renderXCSHTable } from "../src/services/xcsh-table";
import { TEST_CONTEXT, TEST_CONTEXT_STAGING as TEST_CONTEXT_2 } from "./xcsh-test-fixtures";

describe("formatAuthIndicator", () => {
	it("includes latencyMs for offline results", () => {
		const result = formatAuthIndicator("offline", 342, "network");
		expect(result).toContain("342ms");
	});

	it("shows credential-specific text for auth_error", () => {
		const result = formatAuthIndicator("auth_error", 100, "credential");
		expect(result).toContain("check token");
	});

	it("shows network-specific text for offline", () => {
		const result = formatAuthIndicator("offline", undefined, "network");
		expect(result).toContain("network");
	});

	it("shows connected without errorClass", () => {
		const result = formatAuthIndicator("connected", 50);
		expect(result).toContain("Connected");
		expect(result).toContain("50ms");
	});
});

describe("formatRelativeTime", () => {
	const now = new Date("2026-04-23T12:00:00Z");

	it("returns 'just now' for less than 1 minute ago", () => {
		const recent = new Date(now.getTime() - 30_000).toISOString();
		expect(formatRelativeTime(recent, now)).toBe("just now");
	});

	it("returns '15 minutes ago'", () => {
		const t = new Date(now.getTime() - 15 * 60_000).toISOString();
		expect(formatRelativeTime(t, now)).toBe("15 minutes ago");
	});

	it("returns '3 hours ago'", () => {
		const t = new Date(now.getTime() - 3 * 3_600_000).toISOString();
		expect(formatRelativeTime(t, now)).toBe("3 hours ago");
	});

	it("returns '3 days ago'", () => {
		const t = new Date(now.getTime() - 3 * 86_400_000).toISOString();
		expect(formatRelativeTime(t, now)).toBe("3 days ago");
	});

	it("returns '3 months ago'", () => {
		const t = new Date(now.getTime() - 90 * 86_400_000).toISOString();
		expect(formatRelativeTime(t, now)).toBe("3 months ago");
	});

	it("uses singular '1 day ago'", () => {
		const t = new Date(now.getTime() - 1 * 86_400_000).toISOString();
		expect(formatRelativeTime(t, now)).toBe("1 day ago");
	});
});

describe("formatExpiration", () => {
	const now = new Date("2026-04-23T12:00:00Z");

	it("returns bare date string when more than 7 days away", () => {
		const future = "2026-05-10T00:00:00.000Z";
		const result = formatExpiration(future, now);
		expect(result).toBe("2026-05-10");
		expect(result).not.toContain("⚠");
		expect(result).not.toContain("expires");
	});

	it("shows warning when within 7 days", () => {
		const soon = "2026-04-28T00:00:00.000Z";
		const result = formatExpiration(soon, now);
		expect(result).toContain("expires in");
	});

	it("shows warning for today (0 days)", () => {
		const today = "2026-04-23T23:59:00.000Z";
		const result = formatExpiration(today, now);
		expect(result).toContain("expires in");
	});

	it("shows 'expired' warning for past dates", () => {
		const past = "2026-04-01T00:00:00.000Z";
		const result = formatExpiration(past, now);
		expect(result).toContain("expired");
	});

	it("uses singular '1 day' in warning", () => {
		// 20 hours after now — ceil((20h) / 24h) = 1 day
		const tomorrow = "2026-04-24T08:00:00.000Z";
		const result = formatExpiration(tomorrow, now);
		expect(result).toContain("1 day");
		expect(result).not.toMatch(/1 days/);
	});
});

describe("renderXCSHTable", () => {
	it("renders multiple labeled dividers", () => {
		const rows = [
			{ key: "A", value: "1" },
			{ key: "B", value: "2" },
			{ key: "C", value: "3" },
			{ key: "D", value: "4" },
		];
		const result = renderXCSHTable("test", rows, {
			dividers: [
				{ before: 2, label: "Section Two" },
				{ before: 3, label: "Section Three" },
			],
		});
		const plain = result.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toContain("Section Two");
		expect(plain).toContain("Section Three");
	});

	it("renders with no dividers (backwards compatible)", () => {
		const rows = [{ key: "A", value: "1" }];
		const result = renderXCSHTable("test", rows);
		expect(result).toContain("A");
		expect(result).not.toContain("Environment");
	});
});

function writeActiveContext(configDir: string, name: string): void {
	writeDefaultContextFixture(configDir, name.includes("/") ? name : fixtureContextId(name));
}

/** Minimal mock of InteractiveModeContext for slash command testing */
function createMockCtx() {
	const messages: { type: string; text: string }[] = [];
	const calls = { invalidate: 0, updateEditorTopBorder: 0, requestRender: 0 };
	return {
		messages,
		calls,
		showStatus(msg: string, _options?: { dim?: boolean }) {
			messages.push({ type: "status", text: msg });
		},
		showError(msg: string) {
			messages.push({ type: "error", text: msg });
		},
		showWarning(msg: string) {
			messages.push({ type: "warning", text: msg });
		},
		editor: { setText(_text: string) {} },
		statusLine: {
			invalidate() {
				calls.invalidate += 1;
			},
		},
		updateEditorTopBorder() {
			calls.updateEditorTopBorder += 1;
		},
		ui: {
			requestRender() {
				calls.requestRender += 1;
			},
		},
	};
}

describe("/context slash command handler", () => {
	let testDir: string;
	let xcshConfigDir: string;
	let xcshContextsDir: string;
	let projectDir: string;
	let agentDir: string;

	beforeEach(async () => {
		_resetSettingsForTest();
		ContextService._resetForTest();
		// Ensure xcsh env vars don't leak from system environment
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}

		testDir = path.join(os.tmpdir(), "test-xcsh-cmd", Snowflake.next());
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

	it("/context list shows saved defaults with a session namespace override", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_2);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();
		service.setNamespace("session-only");

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "list", text: "/context list" }, ctx);

		expect(ctx.messages.length).toBe(1);
		expect(ctx.messages[0].type).toBe("status");
		const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toContain("Saved profiles");
		expect(plain).not.toContain("https://");
		expect(plain).toContain("Active");
		expect(plain).not.toContain("Default namespace");
		expect(plain).not.toContain("✅");
		expect(plain).toContain(contextScope(TEST_CONTEXT));
		expect(plain).toContain(contextScope(TEST_CONTEXT_2));
		expect(plain).not.toContain("session-only");
	});

	it("/context list shows helpful message when no contexts", async () => {
		ContextService.init(xcshConfigDir);

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "list", text: "/context list" }, ctx);

		expect(ctx.messages[0].type).toBe("status");
		const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toContain("contexts");
		expect(plain).toContain("No F5 XC contexts found");
	});

	it("/context list shows env-only entry when XCSH_API_URL is set", async () => {
		process.env.XCSH_API_URL = "https://example-corp.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "FAKE-TOKEN";
		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "list", text: "/context list" }, ctx);

		expect(ctx.messages[0].type).toBe("status");
		const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toContain("Using environment credentials.");
	});

	it("/context activate switches context", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_2);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();

		const ctx = createMockCtx();
		await handleContextCommand(
			{ name: "context", args: `activate ${contextScope(TEST_CONTEXT_2)}`, text: "/context activate staging" },
			ctx,
		);

		expect(ctx.messages).toEqual([]);
		expect(service.activeTarget?.name).toBe(fixtureContextId(TEST_CONTEXT_2.name));

		const bashEnv = Settings.instance.get("bash.environment") as Record<string, string>;
		expect(bashEnv.XCSH_API_URL).toBe(TEST_CONTEXT_2.apiUrl);
	});

	it("/context activate with no arg shows error", async () => {
		ContextService.init(xcshConfigDir);

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "activate", text: "/context activate" }, ctx);

		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toContain("Usage");
	});

	it("/context show displays masked token", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		const loaded = await service.activateSavedSelection();
		expect(loaded).not.toBeNull(); // Ensure context actually loaded

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "show", text: "/context show" }, ctx);

		expect(ctx.messages[0].type).toBe("status");
		expect(ctx.messages[0].text).toContain("••••");
		// Full token must NEVER appear in output
		expect(ctx.messages[0].text).not.toContain(TEST_CONTEXT.apiToken);
	});

	it("/context status shows auth status", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "status", text: "/context status" }, ctx);

		expect(ctx.messages[0].type).toBe("status");
		expect(ctx.messages[0].text).toContain(contextScope(TEST_CONTEXT));
		expect(ctx.messages[0].text).toContain("Credentials: Saved profile");
	});

	// --- /context create ---

	it("retired credential-on-command-line create syntax reports the wizard and omits the credential", async () => {
		const ctx = createMockCtx();
		await handleContextCommand(
			{ name: "context", args: "create old https://tenant.example.test synthetic-secret", text: "" },
			ctx,
		);
		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toContain("xcsh context create URL --token-stdin");
		expect(ctx.messages[0].text).not.toContain("synthetic-secret");
	});

	it("/context (no subcommand) defaults to list", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "", text: "/context" }, ctx);

		expect(ctx.messages[0].type).toBe("status");
		const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toContain("Saved profiles");
		expect(plain).toContain(contextScope(TEST_CONTEXT));
	});

	it("/context activate unknown points to the saved profile list", async () => {
		ContextService.init(xcshConfigDir);

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "activate banana", text: "/context activate banana" }, ctx);

		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toContain("not found");
		expect(ctx.messages[0].text).toContain("/context list");
	});

	it("/context list reports an unavailable profile file", async () => {
		fs.mkdirSync(xcshContextsDir, { recursive: true });
		fs.writeFileSync(
			path.join(xcshContextsDir, "future.json"),
			JSON.stringify(
				{
					name: "future",
					apiUrl: "https://example.console.ves.volterra.io",
					apiToken: "tok",
					defaultNamespace: "default",
					version: CURRENT_SCHEMA_VERSION + 1,
				},
				null,
				2,
			),
			{ mode: 0o600 },
		);

		ContextService.init(xcshConfigDir);

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "list", text: "/context list" }, ctx);

		expect(ctx.messages[0].type).toBe("status");
		const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toContain("Unavailable");
		expect(plain).toContain("Invalid profile filename.");
	});

	describe("error message actionability", () => {
		it("/context activate with no name shows usage with /context list hint", async () => {
			ContextService.init(xcshConfigDir);
			const ctx = createMockCtx();
			await handleContextCommand({ name: "context", args: "activate", text: "/context activate" }, ctx);
			expect(ctx.messages[0].type).toBe("error");
			expect(ctx.messages[0].text).toContain("/context list");
		});

		it("/context show with no active context shows create/activate hint", async () => {
			ContextService.init(xcshConfigDir);
			const ctx = createMockCtx();
			await handleContextCommand({ name: "context", args: "show", text: "/context show" }, ctx);
			expect(ctx.messages[0].type).toBe("error");
			expect(ctx.messages[0].text).toContain("/context create");
			expect(ctx.messages[0].text).toContain("/context activate");
		});

		it("/context show with unknown context name shows /context list hint", async () => {
			ContextService.init(xcshConfigDir);
			const ctx = createMockCtx();
			await handleContextCommand({ name: "context", args: "show ghost", text: "/context show ghost" }, ctx);
			expect(ctx.messages[0].type).toBe("error");
			expect(ctx.messages[0].text).toContain("not found");
			expect(ctx.messages[0].text).toContain("/context list");
		});
	});

	// --- /context show metadata display ---

	describe("/context show metadata display", () => {
		it("shows metadata section when context has metadata", async () => {
			const metaContext = {
				name: "meta-test",
				apiUrl: TEST_CONTEXT.apiUrl,
				apiToken: TEST_CONTEXT.apiToken,
				defaultNamespace: TEST_CONTEXT.defaultNamespace,
				metadata: {
					createdAt: "2026-01-01T00:00:00.000Z",
					expiresAt: "2027-06-01T00:00:00.000Z",
					lastRotatedAt: "2026-03-01T00:00:00.000Z",
					rotateAfterDays: 90,
				},
			};
			writeContext(xcshContextsDir, metaContext);
			writeActiveContext(xcshConfigDir, "meta-test");

			const service = ContextService.init(xcshConfigDir);
			await service.activateSavedSelection();

			const ctx = createMockCtx();
			await handleContextCommand({ name: "context", args: "show", text: "/context show" }, ctx);

			const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
			expect(plain).toContain("Created");
			expect(plain).toContain("Expires");
			expect(plain).toContain("Last rotated");
			expect(plain).toContain("every 90 days");
		});

		it("does not show metadata section when context has no metadata", async () => {
			writeContext(xcshContextsDir, TEST_CONTEXT);
			writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

			const service = ContextService.init(xcshConfigDir);
			await service.activateSavedSelection();

			const ctx = createMockCtx();
			await handleContextCommand({ name: "context", args: "show", text: "/context show" }, ctx);

			const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
			expect(plain).not.toContain("Metadata");
			expect(plain).not.toContain("Created");
		});

		it("shows only createdAt when that is the only metadata field", async () => {
			const minMetaContext = {
				name: "min-meta",
				apiUrl: TEST_CONTEXT.apiUrl,
				apiToken: TEST_CONTEXT.apiToken,
				defaultNamespace: TEST_CONTEXT.defaultNamespace,
				metadata: { createdAt: "2026-01-01T00:00:00.000Z" },
			};
			writeContext(xcshContextsDir, minMetaContext);
			writeActiveContext(xcshConfigDir, "min-meta");

			const service = ContextService.init(xcshConfigDir);
			await service.activateSavedSelection();

			const ctx = createMockCtx();
			await handleContextCommand({ name: "context", args: "show", text: "/context show" }, ctx);

			const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
			expect(plain).toContain("Created");
			expect(plain).not.toContain("Expires");
			expect(plain).not.toContain("Last rotated");
		});
	});

	// --- /context validate ---

	it("/context validate with no arg shows error pointing at /context status", async () => {
		ContextService.init(xcshConfigDir);
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "validate", text: "/context validate" }, ctx);
		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toContain("Usage: /context validate SELECTOR");
		expect(ctx.messages[0].text).toContain("/context status");
	});

	it("/context validate <name> reports the scope of operating credential validation", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		const savedFetch = globalThis.fetch;
		globalThis.fetch = (() =>
			Promise.resolve(new Response("ok", { status: 200 }))) as unknown as typeof globalThis.fetch;
		try {
			ContextService.init(xcshConfigDir);
			const ctx = createMockCtx();
			await handleContextCommand(
				{
					name: "context",
					args: `validate ${contextScope(TEST_CONTEXT)}`,
					text: `/context validate ${TEST_CONTEXT.name}`,
				},
				ctx,
			);
			expect(ctx.messages[0].type).toBe("status");
			const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
			expect(plain).toContain(contextScope(TEST_CONTEXT));
			expect(plain).toContain("Checked: Operating tenant namespace access");
			expect(plain).toContain(
				`Selector: ${contextSelector({ ...TEST_CONTEXT, name: fixtureContextId(TEST_CONTEXT.name) })}`,
			);
			expect(plain).not.toContain("https://");
			expect(plain).not.toContain(TEST_CONTEXT.apiToken);
		} finally {
			globalThis.fetch = savedFetch;
		}
	});

	it("checks the selected managed route and tenant ID without applying the selection", async () => {
		writeContext(xcshContextsDir, { ...TEST_CONTEXT, delegatedAccess: true });
		const service = ContextService.init(xcshConfigDir);
		const target = { name: fixtureContextId(TEST_CONTEXT.name) };
		const managed = { routeName: "managed-demo", tenantId: "managed-id" };
		const ctx = createMockCtx();
		const savedFetch = globalThis.fetch;
		const requests: string[] = [];
		let tenant = managed.tenantId;
		globalThis.fetch = (async input => {
			requests.push(String(input));
			return Response.json({ items: [{ name: "demo", tenant }] });
		}) as typeof globalThis.fetch;
		try {
			const command = { name: "context", args: "validate", text: "/context validate" };
			await handleContextCommand(command, ctx, undefined, target, managed);
			expect(ctx.messages[0].text).toContain("Connected");
			expect(ctx.messages[0].text).toContain("Checked: Namespace access for managed tenant managed-demo");
			expect(ctx.messages[0].text).toContain("Operating connection: test-tenant");
			expect(ctx.messages[0].text.match(/managed-demo/g)).toHaveLength(1);
			expect(ctx.messages[0].text.match(/Selector:/g)).toHaveLength(1);
			expect(ctx.messages[0].text).not.toContain(TEST_CONTEXT.apiToken);
			tenant = "different-id";
			await handleContextCommand(command, ctx, undefined, target, managed);
			expect(ctx.messages[1].text).not.toContain("Connected");
			expect(requests).toEqual(
				Array(2).fill(`${TEST_CONTEXT.apiUrl}/managed_tenant/managed-demo/api/web/namespaces`),
			);
			expect(service.activeTarget).toBeNull();
		} finally {
			globalThis.fetch = savedFetch;
		}
	});

	it("/context validate <missing> surfaces ContextError via showError", async () => {
		ContextService.init(xcshConfigDir);
		const ctx = createMockCtx();
		await handleContextCommand(
			{ name: "context", args: "validate nonexistent", text: "/context validate nonexistent" },
			ctx,
		);
		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toMatch(/not found/i);
	});

	it("retired rename syntax reports the edit command", async () => {
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "rename old new", text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toContain("/context edit SELECTOR");
	});

	it("/context export emits a masked bundle by default", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "export", text: "/context export" }, ctx);
		expect(ctx.messages[0].type).toBe("status");
		const parsed = JSON.parse(ctx.messages[0].text);
		expect(parsed.version).toBe(2);
		expect(parsed.tokensMasked).toBe(true);
		expect(parsed.contexts[0].apiToken).toBe("••••");
	});

	it("/context export <name> filters to one context", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_2);
		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: `export ${contextScope(TEST_CONTEXT)}`, text: "" }, ctx);
		const parsed = JSON.parse(ctx.messages[0].text);
		expect(parsed.contexts.length).toBe(1);
		expect(parsed.contexts[0].id).toBe(fixtureContextId(TEST_CONTEXT.name));
	});

	it("/context export --include-token emits unmasked tokens", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "export --include-token", text: "" }, ctx);
		const parsed = JSON.parse(ctx.messages[0].text);
		expect(parsed.tokensMasked).toBe(false);
		expect(parsed.contexts[0].apiToken).toBe(TEST_CONTEXT.apiToken);
	});

	it("/context export surfaces not-found errors", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "export nonexistent", text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toMatch(/not found/);
	});

	it("/context import with no arg shows usage error", async () => {
		ContextService.init(xcshConfigDir);
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "import", text: "/context import" }, ctx);
		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toContain("Usage: /context import");
	});

	it("/context import <path> imports from a file", async () => {
		const bundlePath = path.join(testDir, "bundle.json");
		fs.writeFileSync(
			bundlePath,
			JSON.stringify({
				version: 2,
				exportedAt: new Date().toISOString(),
				tokensMasked: false,
				contexts: [savedContextFixture(TEST_CONTEXT)],
			}),
		);
		ContextService.init(xcshConfigDir);
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: `import ${bundlePath}`, text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("status");
		const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toContain("import");
		expect(plain).toMatch(/imported/i);
		expect(fs.existsSync(path.join(xcshContextsDir, `${fixtureContextId(TEST_CONTEXT.name)}.json`))).toBe(true);
	});

	it("/context import {inline JSON} parses inline", async () => {
		const inline = JSON.stringify({
			version: 2,
			exportedAt: "",
			tokensMasked: false,
			contexts: [savedContextFixture(TEST_CONTEXT)],
		});
		ContextService.init(xcshConfigDir);
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: `import ${inline}`, text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("status");
		expect(fs.existsSync(path.join(xcshContextsDir, `${fixtureContextId(TEST_CONTEXT.name)}.json`))).toBe(true);
	});

	it("/context import ~/file expands tilde", async () => {
		const savedHome = process.env.HOME;
		process.env.HOME = testDir;
		try {
			const bundlePath = path.join(testDir, "bundle.json");
			fs.writeFileSync(
				bundlePath,
				JSON.stringify({
					version: 2,
					exportedAt: "",
					tokensMasked: false,
					contexts: [savedContextFixture(TEST_CONTEXT)],
				}),
			);
			ContextService.init(xcshConfigDir);
			const ctx = createMockCtx();
			await handleContextCommand({ name: "context", args: "import ~/bundle.json", text: "" }, ctx);
			expect(ctx.messages[0].type).toBe("status");
		} finally {
			if (savedHome === undefined) delete process.env.HOME;
			else process.env.HOME = savedHome;
		}
	});

	it("/context import surfaces conflict error without --overwrite", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();
		const inline = JSON.stringify({
			version: 2,
			exportedAt: "",
			tokensMasked: false,
			contexts: [savedContextFixture({ ...TEST_CONTEXT, apiToken: "replacement-key" })],
		});
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: `import ${inline}`, text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toMatch(/--overwrite/i);
	});

	it("/context import --overwrite replaces conflicting contexts", async () => {
		writeContext(xcshContextsDir, { ...TEST_CONTEXT, apiToken: "old-fixture-key" });
		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();
		const inline = JSON.stringify({
			version: 2,
			exportedAt: "",
			tokensMasked: false,
			contexts: [savedContextFixture({ ...TEST_CONTEXT, apiToken: "new-fixture-key" })],
		});
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: `import ${inline} --overwrite`, text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("status");
		const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toMatch(/overwrote/i);
	});

	it("/context import --overwrite preserves the running session when a saved profile is replaced", async () => {
		writeContext(xcshContextsDir, { ...TEST_CONTEXT, apiToken: "old-fixture-key" });
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);
		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();
		const inline = JSON.stringify({
			version: 2,
			exportedAt: "",
			tokensMasked: false,
			contexts: [savedContextFixture({ ...TEST_CONTEXT, apiToken: "new-fixture-key" })],
		});
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: `import ${inline} --overwrite`, text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("status");
		expect(ctx.calls.invalidate).toBe(0);
		expect(ctx.calls.updateEditorTopBorder).toBe(0);
		expect(ctx.calls.requestRender).toBe(0);
	});

	it("/context import --overwrite does NOT refresh TUI chrome when the active context is untouched", async () => {
		// Symmetric guard: importing a new name (or overwriting a non-active
		// context) must not invalidate the chrome — matches the handleCreate /
		// handleExport no-op pattern.
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);
		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();
		// Overwrite the *staging* context — active is production.
		writeContext(xcshContextsDir, { ...TEST_CONTEXT_2, apiToken: "original-fixture-key" });
		const inline = JSON.stringify({
			version: 2,
			exportedAt: "",
			tokensMasked: false,
			contexts: [savedContextFixture({ ...TEST_CONTEXT_2, apiToken: "replaced-fixture-key" })],
		});
		const ctx = createMockCtx();
		// Reset the service's cache so the fresh listContexts sees staging too
		await service.listContexts();
		await handleContextCommand({ name: "context", args: `import ${inline} --overwrite`, text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("status");
		expect(ctx.calls.invalidate).toBe(0);
		expect(ctx.calls.updateEditorTopBorder).toBe(0);
		expect(ctx.calls.requestRender).toBe(0);
	});

	it("/context import rejects masked bundle", async () => {
		const inline = JSON.stringify({
			version: 2,
			exportedAt: "",
			tokensMasked: true,
			contexts: [savedContextFixture({ ...TEST_CONTEXT, apiToken: "...g7h8" })],
		});
		ContextService.init(xcshConfigDir);
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: `import ${inline}`, text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toMatch(/masked tokens/i);
	});

	it("/context import reports unreadable path cleanly", async () => {
		ContextService.init(xcshConfigDir);
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "import /nonexistent/nope.json", text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toMatch(/not found|no such/i);
	});

	it("/context import reports non-JSON file cleanly", async () => {
		const bundlePath = path.join(testDir, "garbage.json");
		fs.writeFileSync(bundlePath, "not actually json");
		ContextService.init(xcshConfigDir);
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: `import ${bundlePath}`, text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toMatch(/not valid JSON|missing required fields/i);
	});

	it("/context import preserves whitespace runs inside inline JSON string values", async () => {
		// Regression: prior implementation tokenized args on /\s+/ and rejoined
		// with single spaces, collapsing multi-space runs inside string values.
		// A token/password like "foo   bar" would become "foo bar" before JSON.parse,
		// importing a corrupted credential.
		const value = "password\twith   embedded\t\twhitespace";
		const contextWithWhitespace = {
			...TEST_CONTEXT,
			env: { XCSH_CONSOLE_PASSWORD: value },
		};
		const inline = JSON.stringify({
			version: 2,
			exportedAt: "",
			tokensMasked: false,
			contexts: [savedContextFixture(contextWithWhitespace)],
		});
		ContextService.init(xcshConfigDir);
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: `import ${inline}`, text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("status");
		// The imported context on disk must have the original environment value intact.
		const onDiskPath = path.join(xcshContextsDir, `${fixtureContextId(TEST_CONTEXT.name)}.json`);
		const onDisk = JSON.parse(fs.readFileSync(onDiskPath, "utf-8"));
		expect(onDisk.env.XCSH_CONSOLE_PASSWORD).toBe(value);
	});

	it("/context import accepts --overwrite as a leading flag", async () => {
		writeContext(xcshContextsDir, { ...TEST_CONTEXT, apiToken: "original-fixture-key" });
		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();
		const inline = JSON.stringify({
			version: 2,
			exportedAt: "",
			tokensMasked: false,
			contexts: [savedContextFixture({ ...TEST_CONTEXT, apiToken: "new-fixture-key" })],
		});
		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: `import --overwrite ${inline}`, text: "" }, ctx);
		expect(ctx.messages[0].type).toBe("status");
		const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toMatch(/overwrote/i);
	});

	it("/context activate <name> switches to a named context", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_2);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();

		const ctx = createMockCtx();
		await handleContextCommand(
			{
				name: "context",
				args: `activate ${contextScope(TEST_CONTEXT_2)}`,
				text: `/context activate ${contextScope(TEST_CONTEXT_2)}`,
			},
			ctx,
		);

		expect(ctx.messages).toEqual([]);
		expect(ctx.calls.invalidate).toBeGreaterThan(0);
	});

	it("/context activate <nonexistent> reports a missing profile", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();

		const ctx = createMockCtx();
		await handleContextCommand(
			{ name: "context", args: "activate nonexistent", text: "/context activate nonexistent" },
			ctx,
		);

		expect(ctx.messages.length).toBe(1);
		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toContain("not found");
	});

	it("/context activate - switches to previous context", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_2);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();
		await service.activate({ name: fixtureContextId(TEST_CONTEXT_2.name) });

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "activate -", text: "/context activate -" }, ctx);

		expect(ctx.messages).toEqual([]);
		expect(service.getStatus().activeContextName).toBe(fixtureContextId(TEST_CONTEXT.name));
		expect(ctx.calls.invalidate).toBeGreaterThan(0);
	});

	it("/context activate - with no previous shows error", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "activate -", text: "/context activate -" }, ctx);

		expect(ctx.messages.length).toBe(1);
		expect(ctx.messages[0].type).toBe("error");
		expect(ctx.messages[0].text).toContain("No previous context");
	});

	it("/context list still works after dispatch refactor (regression)", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "list", text: "/context list" }, ctx);

		expect(ctx.messages.length).toBe(1);
		expect(ctx.messages[0].type).toBe("status");
		const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toContain("Saved profiles");
		expect(plain).toContain(contextScope(TEST_CONTEXT));
	});

	it("/context (bare) still lists contexts (regression)", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();

		const ctx = createMockCtx();
		await handleContextCommand({ name: "context", args: "", text: "/context" }, ctx);

		expect(ctx.messages.length).toBe(1);
		expect(ctx.messages[0].type).toBe("status");
		const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toContain("Saved profiles");
		expect(plain).toContain(contextScope(TEST_CONTEXT));
	});

	it("/context env set KEY=VALUE saves env vars", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

		const service = ContextService.init(xcshConfigDir);
		await service.activateSavedSelection();

		const ctx = createMockCtx();
		await handleContextCommand(
			{ name: "context", args: "env set MY_VAR=hello", text: "/context env set MY_VAR=hello" },
			ctx,
		);

		expect(ctx.messages.length).toBe(1);
		expect(ctx.messages[0].type).toBe("status");
		const plain = ctx.messages[0].text.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toContain("MY_VAR");
	});

	describe("/context env set reserved key enforcement", () => {
		it("/context env set XCSH_NAMESPACE=x shows rejection message", async () => {
			writeContext(xcshContextsDir, TEST_CONTEXT);
			writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

			const service = ContextService.init(xcshConfigDir);
			await service.activateSavedSelection();

			const ctx = createMockCtx();
			await handleContextCommand(
				{ name: "context", args: "env set XCSH_NAMESPACE=my-ns", text: "/context env set XCSH_NAMESPACE=my-ns" },
				ctx,
			);
			expect(ctx.messages[0].type).toBe("error");
			expect(ctx.messages[0].text).toContain("XCSH_NAMESPACE");
			expect(ctx.messages[0].text).toContain("/namespace");
		});

		it("/context env set with multiple reserved keys shows all violations in one error", async () => {
			writeContext(xcshContextsDir, TEST_CONTEXT);
			writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);

			const service = ContextService.init(xcshConfigDir);
			await service.activateSavedSelection();

			const ctx = createMockCtx();
			await handleContextCommand(
				{
					name: "context",
					args: "env set XCSH_NAMESPACE=x XCSH_API_URL=y",
					text: "/context env set XCSH_NAMESPACE=x XCSH_API_URL=y",
				},
				ctx,
			);
			expect(ctx.messages[0].type).toBe("error");
			expect(ctx.messages[0].text).toContain("XCSH_NAMESPACE");
			expect(ctx.messages[0].text).toContain("XCSH_API_URL");
		});
	});
});
