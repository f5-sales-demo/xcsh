import { afterEach, describe, expect, it, vi } from "bun:test";
import { type SettingPath, Settings } from "../../src/config/settings";
import { getDefault } from "../../src/config/settings-schema";
import * as packagedPython from "../../src/ipy/bundled-python";
import { createTools, HIDDEN_TOOLS, type ToolSession } from "../../src/tools";
import { buildDiscoverableToolSearchIndex } from "../../src/tools/discoverable-tool-metadata";

function createTestSession(overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		...overrides,
	};
}

function createSettingsWithOverrides(overrides: Partial<Record<SettingPath, unknown>> = {}): Settings {
	return Settings.isolated({
		"lsp.formatOnWrite": true,
		"bashInterceptor.enabled": true,
		...overrides,
	});
}

function createDiscoverySessionHooks(): Partial<ToolSession> {
	const selected: string[] = [];
	return {
		getDiscoverableTools: () => [],
		getDiscoverableToolSearchIndex: () => buildDiscoverableToolSearchIndex([]),
		getActiveTools: () => [...selected],
		activateDiscoveredTools: async toolNames => {
			const activated: string[] = [];
			for (const name of toolNames) {
				if (!selected.includes(name)) {
					selected.push(name);
					activated.push(name);
				}
			}
			return activated;
		},
	};
}

describe("createTools", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("creates all builtin tools by default", async () => {
		const session = createTestSession();
		const tools = await createTools(session);
		const names = tools.map(t => t.name);

		expect(names).not.toContain("python");
		expect(names).toContain("bash");
		expect(names).toContain("read");
		expect(names).toContain("edit");
		expect(names).toContain("write");
		expect(names).toContain("grep");
		expect(names).toContain("find");
		// lsp is opt-in (lsp.enabled, default off) — see dedicated test below.
		expect(names).not.toContain("lsp");
		expect(names).toContain("notebook");
		expect(names).toContain("task");
		expect(names).toContain("todo_write");
		expect(names).toContain("web_search");
		expect(names).not.toContain("exit_plan_mode");
		expect(names).not.toContain("fetch");
		expect(names).not.toContain("vim");
	});

	it("keeps edit visible when vim edit mode is active", async () => {
		const session = createTestSession({
			settings: createSettingsWithOverrides({
				"edit.mode": "vim",
			}),
		});
		const tools = await createTools(session);
		const names = tools.map(t => t.name);

		expect(names).toContain("edit");
		expect(names).not.toContain("vim");
	});

	it("includes bash and python when python mode is both", async () => {
		vi.spyOn(packagedPython, "bundledOneShotPython").mockResolvedValue({
			executable: "/packaged/python",
			worker: "/packaged/worker.py",
		});
		const session = createTestSession({
			settings: createSettingsWithOverrides({
				"python.toolMode": "both",
			}),
		});
		const tools = await createTools(session);
		const names = tools.map(t => t.name);

		expect(names).toContain("python");
		expect(names).toContain("bash");
	});

	it("includes bash when python mode is bash-only", async () => {
		const session = createTestSession({
			settings: createSettingsWithOverrides({
				"python.toolMode": "bash-only",
			}),
		});
		const tools = await createTools(session);
		const names = tools.map(t => t.name);

		expect(names).toContain("bash");
		expect(names).not.toContain("python");
	});

	it("verifies a requested Python tool without adding Bash", async () => {
		const session = createTestSession();
		const verify = vi.spyOn(packagedPython, "bundledOneShotPython").mockResolvedValue({
			executable: "/packaged/python",
			worker: "/packaged/worker.py",
		});
		const tools = await createTools(session, ["python"]);

		expect(verify).toHaveBeenCalledTimes(1);
		expect(tools.map(tool => tool.name)).toEqual(["python"]);
	});

	it("includes lsp tool when LSP is explicitly enabled", async () => {
		const session = createTestSession({ settings: Settings.isolated({ "lsp.enabled": true }) });
		const tools = await createTools(session);
		expect(tools.map(t => t.name)).toContain("lsp");
	});

	it("excludes lsp tool when session disables LSP", async () => {
		const session = createTestSession({ enableLsp: false });
		const tools = await createTools(session, ["read", "lsp", "write"]);
		const names = tools.map(t => t.name);

		expect(names).toEqual(["read", "write"]);
	});

	it("excludes lsp tool when disabled", async () => {
		const session = createTestSession({ enableLsp: false });
		const tools = await createTools(session);
		const names = tools.map(t => t.name);

		expect(names).not.toContain("lsp");
	});

	it("respects requested tool subset", async () => {
		const session = createTestSession();
		const tools = await createTools(session, ["read", "write"]);
		const names = tools.map(t => t.name);

		expect(names).toEqual(["read", "write"]);
	});

	it("ignores vim as an unknown requested tool even when vim edit mode is active", async () => {
		const session = createTestSession({
			settings: createSettingsWithOverrides({
				"edit.mode": "vim",
			}),
		});
		const tools = await createTools(session, ["read", "vim"]);
		const names = tools.map(t => t.name);

		expect(names).toEqual(["read"]);
	});

	it("lowercases requested tool subset", async () => {
		const session = createTestSession();
		const tools = await createTools(session, ["Read", "Write"]);
		const names = tools.map(t => t.name);

		expect(names).toEqual(["read", "write"]);
	});

	it("includes hidden tools when explicitly requested", async () => {
		const session = createTestSession();
		const tools = await createTools(session, ["report_finding"]);
		const names = tools.map(t => t.name);

		expect(names).toEqual(["report_finding"]);
	});

	it("includes submit_result tool when required", async () => {
		const session = createTestSession({ requireSubmitResultTool: true });
		const tools = await createTools(session);
		const names = tools.map(t => t.name);

		expect(names).toContain("submit_result");
	});

	it("includes session-owned questions when hasUI is false", async () => {
		const session = createTestSession({ hasUI: false });
		const tools = await createTools(session);
		const names = tools.map(t => t.name);

		expect(names).not.toContain("ask");
		expect(names).toContain("request_user_input_async");
	});

	it("includes session-owned questions when hasUI is true", async () => {
		const session = createTestSession({ hasUI: true });
		const tools = await createTools(session);
		const names = tools.map(t => t.name);

		expect(names).toContain("request_user_input");
		expect(names).toContain("request_user_input_async");
	});

	it("filters disabled builtin tools by settings", async () => {
		const session = createTestSession({
			settings: createSettingsWithOverrides({
				"find.enabled": false,
				"grep.enabled": false,
				"astGrep.enabled": false,
				"astEdit.enabled": false,
				"renderMermaid.enabled": false,
				"web_search.enabled": false,
				"notebook.enabled": false,
				"browser.enabled": false,
				"inspect_image.enabled": false,
				"calc.enabled": false,
			}),
		});
		const tools = await createTools(session);
		const names = tools.map(t => t.name);

		expect(names).not.toContain("find");
		expect(names).not.toContain("grep");
		expect(names).not.toContain("ast_grep");
		expect(names).not.toContain("ast_edit");
		expect(names).not.toContain("render_mermaid");
		expect(names).not.toContain("web_search");
		expect(names).not.toContain("notebook");
		expect(names).not.toContain("browser");
		expect(names).not.toContain("inspect_image");
		expect(names).not.toContain("calc");
	});

	it("includes search_tool_bm25 for progressive generic tool discovery", async () => {
		const session = createTestSession({
			settings: createSettingsWithOverrides({ "context.loadingMode": "progressive" }),
			...createDiscoverySessionHooks(),
		});
		const tools = await createTools(session);
		const names = tools.map(t => t.name);

		expect(names).toContain("search_tool_bm25");
	});

	it("web_search.enabled defaults to true", () => {
		expect(getDefault("web_search.enabled")).toBe(true);
	});

	it("includes web_search in default tools (enabled by default)", async () => {
		const session = createTestSession();
		const tools = await createTools(session);
		const names = tools.map(t => t.name);
		expect(names).toContain("web_search");
	});

	it("includes web_search when explicitly enabled via settings", async () => {
		const session = createTestSession({
			settings: createSettingsWithOverrides({
				"web_search.enabled": true,
			}),
		});
		const tools = await createTools(session);
		const names = tools.map(t => t.name);
		expect(names).toContain("web_search");
	});

	it("HIDDEN_TOOLS contains runtime-owned tools", () => {
		expect(Object.keys(HIDDEN_TOOLS).sort()).toEqual([
			"report_finding",
			"report_tool_issue",
			"resolve",
			"submit_result",
			"xcsh_ai_assistant",
			"xcsh_backup",
		]);
	});
});
