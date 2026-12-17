import { beforeAll, expect, test } from "bun:test";
import { getKeybindings, setKeybindings, type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { KeybindingsManager } from "../src/config/keybindings";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { initTheme, theme } from "../src/modes/theme/theme";
import type { ContextStatus } from "../src/services/xcsh-context";

const connected: ContextStatus = {
	activeContextName: "profile-id",
	activeContextSelector: "tenant-a",
	activeContextSource: "global",
	activeContextScope: "tenant-a:default",
	activeContextRestoreIdentity: "https://tenant-a.example.test",
	activeContextUrl: "https://tenant-a.example.test",
	activeContextTenant: "tenant-a",
	activeContextNamespace: "default",
	credentialSource: "context",
	authStatus: "connected",
	isConfigured: true,
	authLatencyMs: 42,
	authCheckedAt: 1_765_000_000_000,
	tokenHealth: "ok",
	activationGeneration: 2,
	contextRevision: 3,
	activeContextBinding: {
		projectRoot: "/test/project",
		profileId: "profile-id",
		origin: "https://tenant-a.example.test",
		tenant: { kind: "operating" },
	},
};

type Args = { action: "status" | "list" | "activate"; selector?: string; source?: "local" | "global" };

function tool(args: Args): ToolExecutionComponent {
	return new ToolExecutionComponent("xcsh_context", args, {}, undefined, { requestRender() {} } as TUI);
}

function result(component: ToolExecutionComponent, content: unknown, details?: unknown, isError = false): void {
	component.updateResult({
		content: [{ type: "text", text: typeof content === "string" ? content : JSON.stringify(content) }],
		details,
		isError,
	});
}

function plain(component: ToolExecutionComponent, width = 120): string[] {
	return component.render(width).map(line => Bun.stripANSI(line).trimEnd());
}

beforeAll(async () => {
	await initTheme(false, "unicode", false, undefined, undefined, "dark");
});

test.each([
	["activate", "Verified", "Applied the saved profile and checked the connection."],
	["status", "Connected (last check)", "Read the active selection and its cached connection check."],
] as const)("%s renders one line and expands complete context details", (action, status, description) => {
	const component = tool(action === "activate" ? { action, selector: "tenant-a", source: "global" } : { action });
	result(component, connected, action === "activate" ? connected : undefined);
	const collapsed = plain(component);
	expect(collapsed).toHaveLength(1);
	expect(collapsed[0]).toContain(`Tenant context: ${status} · tenant-a:default`);
	expect(collapsed[0]).toContain("Ctrl+O");
	component.setExpanded(true);
	const expanded = plain(component).join("\n");
	for (const value of [
		description,
		"Request",
		"Selection",
		"Connection check",
		"Session binding",
		"tenant-a:default",
		"https://tenant-a.example.test",
		"default",
		"global",
		"42 ms",
		"2025-",
		"Token health",
		"Activation generation",
		"Context revision",
		"/test/project",
		"profile-id",
		"Restore identity",
		"operating",
	]) {
		expect(expanded).toContain(value);
	}
	component.setExpanded(false);
	expect(plain(component)).toEqual(collapsed);
});

test("list keeps all saved profiles inside one red frame and reflows at narrow widths", async () => {
	const contexts = Array.from({ length: 12 }, (_, i) => ({
		selector: `profile-${i}`,
		source: i % 2 ? "global" : "local",
		apiUrl: `https://tenant-${i}.example.test`,
		namespace: `namespace-${i}`,
		managedTenant: i === 11 ? "managed-b" : undefined,
	}));
	const component = tool({ action: "list" });
	result(component, { contexts }, { contextCount: contexts.length });
	try {
		for (const appearance of ["dark", "light"] as const) {
			await initTheme(false, "unicode", false, undefined, undefined, appearance);
			const collapsed = plain(component);
			expect(collapsed).toEqual(["Tenant context: 12 saved profiles (Ctrl+O for details)"]);
			component.setExpanded(true);
			for (const width of [120, 38, 120]) {
				const styled = component.render(width);
				expect(styled.every(line => visibleWidth(line) <= width)).toBe(true);
				expect(styled[0]).toContain(
					theme.fg("border", theme.boxSharp.topLeft + theme.boxSharp.horizontal.repeat(3)),
				);
				const expanded = plain(component, width);
				expect(expanded[0]).toStartWith(theme.boxSharp.topLeft);
				expect(expanded.at(-1)).toStartWith(theme.boxSharp.bottomLeft);
				expect(expanded.some(line => /^│\s*[│|](?!$)/.test(line))).toBe(false);
				const output = expanded.join("\n");
				for (const label of [
					"Request",
					"Saved profiles",
					"Selector",
					"Storage source",
					"Endpoint",
					"Namespace",
					"Managed tenant",
				])
					expect(output).toContain(label);
				for (const profile of contexts) {
					expect(output).toContain(profile.selector);
					expect(output).toContain(profile.apiUrl);
					expect(output).toContain(profile.namespace);
				}
				expect(output).toContain("managed-b");
			}
			component.setExpanded(false);
			expect(plain(component)).toEqual(collapsed);
			expect(plain(component, 34)).toEqual(["Tenant context: 12 saved profiles"]);
		}
	} finally {
		await initTheme(false, "unicode", false, undefined, undefined, "dark");
	}
});

test("shows configured shortcuts, including an explicit empty binding", () => {
	const original = getKeybindings();
	const component = tool({ action: "list" });
	result(component, { contexts: [] });
	try {
		setKeybindings(KeybindingsManager.inMemory({ "app.tools.expand": "ctrl+y" }));
		expect(plain(component)).toEqual(["Tenant context: 0 saved profiles (Ctrl+Y for details)"]);
		setKeybindings(KeybindingsManager.inMemory({ "app.tools.expand": [] }));
		expect(plain(component)).toEqual(["Tenant context: 0 saved profiles"]);
	} finally {
		setKeybindings(original);
	}
});

test("uses the managed tenant and the effective namespace from the status result", () => {
	const component = tool({ action: "status" });
	const status = {
		...connected,
		activeManagedTenant: "managed-b",
		activeContextNamespace: "override",
		activeContextRestoreIdentity: `https://tenant-a.example.test/managed_tenant/managed-b#${"a".repeat(64)}`,
		activeContextBinding: { ...connected.activeContextBinding, tenant: { kind: "managed", tenantId: "managed-id" } },
	};
	result(component, status, status);
	expect(plain(component)[0]).toContain("Connected (last check) · managed-b:override");
	component.setExpanded(true);
	const expanded = plain(component, 160).join("\n");
	for (const value of ["Operating tenant", "Managed tenant", "managed-id", status.activeContextRestoreIdentity])
		expect(expanded).toContain(value);
});

test.each([
	["unknown", "Unverified"],
	["offline", "Offline"],
	["auth_error", "Authentication failed"],
] as const)("renders %s environment context without a saved profile", (authStatus, label) => {
	const component = tool({ action: "status" });
	result(component, {
		isConfigured: true,
		activeContextName: null,
		activeContextUrl: "https://tenant-environment.example.test",
		activeContextTenant: "tenant-environment",
		activeContextNamespace: "example",
		activeContextSource: "global",
		credentialSource: "environment",
		authStatus,
	});
	expect(plain(component)[0]).toContain(`Tenant context: ${label} · tenant-environment:example`);
	component.setExpanded(true);
	const expanded = plain(component).join("\n");
	expect(expanded).toContain("environment");
	expect(expanded).not.toContain("Storage source");
});

test("distinguishes pending, unselected, error and unavailable results", () => {
	const component = tool({ action: "activate", selector: "private-argument" });
	expect(plain(component)).toEqual(["Tenant context: Pending…"]);
	result(component, { authStatus: "unknown", isConfigured: false, credentialSource: "none" });
	expect(plain(component)[0]).toContain("No active context");
	result(
		component,
		"Context 'private-argument' not found. Run /context list to inspect available contexts.",
		undefined,
		true,
	);
	expect(plain(component)[0]).toContain("Tool error");
	component.setExpanded(true);
	expect(plain(component).join("\n")).toContain("The saved profile was not found");
	expect(plain(component).join("\n")).not.toContain("private-argument");
	component.setExpanded(false);
	result(component, "unrecognized");
	expect(plain(component)[0]).toContain("Details unavailable");
	component.setExpanded(true);
	expect(plain(component).join("\n")).toContain("does not contain recognized tenant context details");
});

test("keeps credentials and terminal control sequences out of expanded results", () => {
	const component = tool({ action: "status" });
	const legacy = {
		...connected,
		activeContextUrl: "https://private-user:private-password@tenant-a.example.test/?token=private-token",
		activeContextNamespace: "\x1b]0;private-title\x07default\n\x1b[31moverride",
		apiToken: "private-token",
		env: { XCSH_API_TOKEN: "private-token" },
	};
	result(component, legacy);
	expect(plain(component)[0]).toContain("tenant-a:default override");
	component.setExpanded(true);
	const expanded = plain(component).join("\n");
	expect(expanded).toContain("https://tenant-a.example.test");
	expect(expanded).not.toContain("private-");
});
