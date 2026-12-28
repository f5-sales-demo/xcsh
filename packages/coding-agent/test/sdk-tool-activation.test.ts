import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import { Snowflake } from "@f5-sales-demo/pi-utils";
import { Type } from "@sinclair/typebox";
import { Settings } from "../src/config/settings";
import { createAgentSessionFixture as createAgentSession, type ExtensionFactory } from "../src/sdk";
import { prepareBranchEntries } from "../src/session/compaction/branch-summarization";
import { DEFAULT_COMPACTION_SETTINGS, prepareCompaction } from "../src/session/compaction/compaction";
import { SessionManager } from "../src/session/session-manager";

const toolActivationExtension: ExtensionFactory = pi => {
	pi.registerTool({
		name: "default_inactive_tool",
		label: "Default Inactive Tool",
		description: "Tool hidden from the initial active set unless explicitly requested.",
		parameters: Type.Object({}),
		defaultInactive: true,
		async execute() {
			return { content: [{ type: "text", text: "inactive" }] };
		},
	});
	pi.registerTool({
		name: "default_active_tool",
		label: "Default Active Tool",
		description: "Tool included in the initial active set.",
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: "active" }] };
		},
	});
};

describe("createAgentSession defaultInactive tool activation", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const tempDir of tempDirs.splice(0)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("excludes defaultInactive extension tools from the initial active set unless explicitly requested", async () => {
		const tempDir = path.join(os.tmpdir(), `pi-sdk-tool-activation-${Snowflake.next()}`);
		tempDirs.push(tempDir);
		fs.mkdirSync(tempDir, { recursive: true });

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "context.loadingMode": "eager" }),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [toolActivationExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});

		try {
			expect(session.getAllToolNames()).toEqual(
				expect.arrayContaining(["default_active_tool", "default_inactive_tool"]),
			);
			expect(session.getActiveToolNames()).toContain("default_active_tool");
			expect(session.getActiveToolNames()).not.toContain("default_inactive_tool");
			expect(session.systemPrompt).toContain("default_active_tool");
			expect(session.systemPrompt).not.toContain("default_inactive_tool");
		} finally {
			await session.dispose();
		}
	});

	it("allows explicitly requested defaultInactive extension tools into the initial active set", async () => {
		const tempDir = path.join(os.tmpdir(), `pi-sdk-tool-activation-${Snowflake.next()}`);
		tempDirs.push(tempDir);
		fs.mkdirSync(tempDir, { recursive: true });

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [toolActivationExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			toolNames: ["read", "default_inactive_tool"],
		});

		try {
			expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "default_inactive_tool"]));
			expect(session.getActiveToolNames()).not.toContain("default_active_tool");
			expect(session.systemPrompt).toContain("default_inactive_tool");
			expect(session.systemPrompt).not.toContain("default_active_tool");
		} finally {
			await session.dispose();
		}
	});

	it("does not register the bundled image tool when the explicit tool scope is empty", async () => {
		const tempDir = path.join(os.tmpdir(), `pi-sdk-tool-activation-${Snowflake.next()}`);
		tempDirs.push(tempDir);
		fs.mkdirSync(tempDir, { recursive: true });
		const savedGeminiApiKey = Bun.env.GEMINI_API_KEY;
		Bun.env.GEMINI_API_KEY = "benchmark-scope-test";

		try {
			const { session } = await createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated(),
				model: getBundledModel("openai", "gpt-4o-mini"),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
				toolNames: [],
			});
			try {
				expect(session.getAllToolNames()).not.toContain("generate_image");
				expect(session.getActiveToolNames()).not.toContain("generate_image");
			} finally {
				await session.dispose();
			}
		} finally {
			if (savedGeminiApiKey === undefined) {
				delete Bun.env.GEMINI_API_KEY;
			} else {
				Bun.env.GEMINI_API_KEY = savedGeminiApiKey;
			}
		}
	});
});

it("resumes saved Autoresearch journals without restoring the bundled behavior", async () => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-retired-autoresearch-")));
	const cwd = path.join(root, "project");
	const sessions = path.join(root, "sessions");
	const agentDir = path.join(root, "agent");
	const experimentFiles = ["autoresearch.jsonl", ".autoresearch/state", "autoresearch.md"];
	const retiredTools = ["init_experiment", "run_experiment", "log_experiment"];
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString();
	};
	try {
		fs.mkdirSync(path.join(cwd, ".autoresearch"), { recursive: true });
		git("init", "-q", "-b", "fixture");
		for (const file of experimentFiles)
			await Bun.write(
				path.join(cwd, file),
				`legacy ${file}
`,
			);
		const manager = SessionManager.create(cwd, sessions);
		manager.appendModelChange("openai/gpt-4o-mini");
		manager.appendMessage({
			role: "user",
			content: "Ordinary history mentioning autoresearch-resume.",
			timestamp: 1,
		});
		manager.appendCustomEntry("autoresearch-control", { mode: "on", goal: "Synthetic goal" });
		manager.appendCustomMessageEntry("autoresearch-resume", "Retired hidden instructions.", false);
		manager.appendCustomMessageEntry("autoresearch-resume-notes", "Ordinary extension context.", false);
		manager.appendToolSelection(["read", ...retiredTools]);
		manager.appendMessage({ role: "user", content: "Current question", timestamp: 2 });
		await manager.rewriteEntries();
		const file = manager.getSessionFile()!;
		const journal = await Bun.file(file).text();
		const branch = git("symbolic-ref", "HEAD");
		const status = git("status", "--porcelain");
		const resumed = await SessionManager.open(file);
		const dispatched: string[] = [];
		const extension: ExtensionFactory = pi => {
			pi.registerCommand("fixture", {
				handler: async args => {
					dispatched.push(args);
				},
			});
		};
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: resumed,
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [extension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			toolNames: ["read", ...retiredTools],
		});
		try {
			await session.prompt("/fixture preserved");
			expect(dispatched).toEqual(["preserved"]);
			expect(session.extensionRunner?.getCommand("autoresearch")).toBeUndefined();
			expect(session.extensionRunner?.getCommand("experiment")).toBeUndefined();
			for (const name of retiredTools) {
				expect(session.getAllToolNames()).not.toContain(name);
				expect(session.getActiveToolNames()).not.toContain(name);
			}
			const messages = await session.convertMessagesToLlm(session.messages);
			const context = JSON.stringify(messages);
			expect(context).toContain("Ordinary history mentioning autoresearch-resume.");
			expect(context).toContain("Ordinary extension context.");
			expect(context).not.toContain("Retired hidden instructions.");
			const entries = resumed.getBranch();
			const prepared = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 });
			expect(prepared).toBeDefined();
			expect(JSON.stringify(prepared)).toContain("Ordinary extension context.");
			expect(JSON.stringify(prepared)).not.toContain("Retired hidden instructions.");
			const branchSummary = JSON.stringify(prepareBranchEntries(entries));
			expect(branchSummary).toContain("Ordinary extension context.");
			expect(branchSummary).not.toContain("Retired hidden instructions.");
		} finally {
			await session.dispose();
		}
		expect(git("symbolic-ref", "HEAD")).toBe(branch);
		expect(git("status", "--porcelain")).toBe(status);
		for (const file of experimentFiles)
			expect(await Bun.file(path.join(cwd, file)).text()).toBe(`legacy ${file}
`);
		expect(await Bun.file(file).text()).toBe(journal);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
