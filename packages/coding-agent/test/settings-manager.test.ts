import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effort } from "@f5-sales-demo/pi-ai";
import { getProjectAgentDir, Snowflake } from "@f5-sales-demo/pi-utils";
import { YAML } from "bun";
import { _resetSettingsForTest, Settings } from "../src/config/settings";

describe("Settings", () => {
	let testDir: string;
	let agentDir: string;
	let projectDir: string;

	beforeEach(() => {
		// Reset global singleton so each test gets a fresh instance
		_resetSettingsForTest();

		// Use snowflake to isolate parallel test runs (SQLite files can't be shared)
		testDir = path.join(os.tmpdir(), "test-settings-tmp", Snowflake.next());
		agentDir = path.join(testDir, "agent");
		projectDir = path.join(testDir, "project");

		if (fs.existsSync(testDir)) {
			fs.rmSync(testDir, { recursive: true });
		}
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(getProjectAgentDir(projectDir), { recursive: true });
	});

	const getConfigPath = () => path.join(agentDir, "config.yml");

	const writeSettings = async (settings: Record<string, unknown>) => {
		await Bun.write(getConfigPath(), YAML.stringify(settings, null, 2));
	};

	const readSettings = async (): Promise<Record<string, unknown>> => {
		const file = Bun.file(getConfigPath());
		if (!(await file.exists())) return {};
		const content = await file.text();
		const parsed = YAML.parse(content);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as Record<string, unknown>;
	};

	afterEach(() => {
		if (fs.existsSync(testDir)) {
			fs.rmSync(testDir, { recursive: true });
		}
	});

	// Tests that SettingsManager merges with DB state on save rather than blindly overwriting.
	// This ensures external edits (via AgentStorage directly) aren't lost when the app saves.
	describe("preserves externally added settings", () => {
		it("should preserve enabledModels when changing thinking level", async () => {
			// Seed initial settings in config.yml
			await writeSettings({
				theme: "dark",
				modelRoles: { default: "claude-sonnet" },
			});

			// Settings loads the initial state
			const settings = await Settings.init({ cwd: projectDir, agentDir });

			// Simulate external edit (e.g., user modifying DB directly or another process)
			await writeSettings({
				theme: { dark: "xcsh-light" },
				modelRoles: { default: "claude-sonnet" },
				enabledModels: ["claude-opus-4-5", "gpt-5.2-codex"],
			});

			// Settings saves a change - should merge, not overwrite
			settings.set("defaultThinkingLevel", Effort.High);
			await settings.flush();

			const savedSettings = await readSettings();
			expect(savedSettings.enabledModels).toEqual(["claude-opus-4-5", "gpt-5.2-codex"]);
			expect(savedSettings.defaultThinkingLevel).toBe(Effort.High);
			expect(savedSettings.theme).toEqual({ dark: "xcsh-light" });
			expect((savedSettings.modelRoles as { default?: string } | undefined)?.default).toBe("claude-sonnet");
		});

		it("should preserve custom settings when changing theme", async () => {
			await writeSettings({
				modelRoles: { default: "claude-sonnet" },
			});

			const settings = await Settings.init({ cwd: projectDir, agentDir });

			await writeSettings({
				modelRoles: { default: "claude-sonnet" },
				shellPath: "/bin/zsh",
				extensions: ["/path/to/extension.ts"],
			});

			settings.set("theme.dark", "xcsh-light");
			await settings.flush();

			const savedSettings = await readSettings();
			expect(savedSettings.shellPath).toBe("/bin/zsh");
			expect(savedSettings.extensions).toEqual(["/path/to/extension.ts"]);
			expect(savedSettings.theme).toEqual({ dark: "xcsh-light" });
		});

		it("should let in-memory changes override file changes for same key", async () => {
			await writeSettings({
				theme: { dark: "xcsh-light" },
			});

			const settings = await Settings.init({ cwd: projectDir, agentDir });

			await writeSettings({
				theme: { dark: "xcsh-light" },
				defaultThinkingLevel: Effort.Low,
			});

			settings.set("defaultThinkingLevel", Effort.High);
			await settings.flush();

			const savedSettings = await readSettings();
			expect(savedSettings.defaultThinkingLevel).toBe(Effort.High);
		});
	});

	it("rejects prototype-sensitive runtime override paths", async () => {
		const settings = await Settings.init({ cwd: projectDir, agentDir, inMemory: true });
		const runtimeSettings = settings as unknown as {
			override(path: string, value: unknown): void;
			clearOverride(path: string): void;
		};

		expect(() => runtimeSettings.override("__proto__.polluted", true)).toThrow("Unsafe settings path");
		expect(() => runtimeSettings.clearOverride("constructor.prototype")).toThrow("Unsafe settings path");
		expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
	});

	it("persists the independent LiteLLM context tier", async () => {
		const settings = await Settings.init({ cwd: projectDir, agentDir });
		expect(settings.get("providers.litellmContextTier")).toBe("provider-max");

		settings.set("providers.litellmContextTier", "codex-max");
		settings.set("providers.openaiContextTier", "standard");
		await settings.flush();
		_resetSettingsForTest();

		const reloaded = await Settings.init({ cwd: projectDir, agentDir });
		expect(reloaded.get("providers.litellmContextTier")).toBe("codex-max");
		expect(reloaded.get("providers.openaiContextTier")).toBe("standard");
		expect((await readSettings()).providers).toMatchObject({ litellmContextTier: "codex-max" });
	});

	it("migrates the exact generated v8 LiteLLM roles and preserves custom roles", async () => {
		await writeSettings({
			modelRoles: {
				smol: "litellm/gpt-5.6-luna:low",
				default: "litellm/gpt-5.6-sol:medium",
				slow: "litellm/gpt-5.6-sol:high",
				plan: "litellm/gpt-5.6-sol:high",
			},
		});

		const settings = await Settings.init({ cwd: projectDir, agentDir });
		expect(settings.get("modelRoles")).toEqual({
			smol: "litellm/latest-luna:low",
			default: "litellm/latest-terra:medium",
			slow: "litellm/latest-sol:high",
			plan: "litellm/latest-sol:high",
		});
		expect((await readSettings()).modelRoles).toEqual(settings.get("modelRoles"));

		_resetSettingsForTest();
		const customRoles = {
			smol: "litellm/gpt-5.6-luna:low",
			default: "litellm/gpt-5.6-sol:medium",
			slow: "litellm/gpt-5.6-sol:high",
			plan: "anthropic/claude-opus-5:high",
		};
		await writeSettings({ modelRoles: customRoles });
		const customized = await Settings.init({ cwd: projectDir, agentDir });
		expect(customized.get("modelRoles")).toEqual(customRoles);
		expect((await readSettings()).modelRoles).toEqual(customRoles);
	});

	it("preserves explicitly pinned LiteLLM roles and efforts through migration", async () => {
		await writeSettings({
			modelRoles: {
				default: "litellm/gpt-6.1-sol:high",
				slow: "litellm/gpt-6.1-sol:xhigh",
				plan: "litellm/gpt-6.1-sol",
				reviewer: "litellm/gpt-6.1-sol:medium",
			},
		});
		const settings = await Settings.init({ cwd: projectDir, agentDir });
		expect(settings.getModelRoles()).toMatchObject({
			default: "litellm/gpt-6.1-sol:high",
			slow: "litellm/gpt-6.1-sol:xhigh",
			plan: "litellm/gpt-6.1-sol",
			reviewer: "litellm/gpt-6.1-sol:medium",
		});
		settings.setModelRole("default", "litellm/gpt-6.1-sol:medium");
		await settings.flush();
		_resetSettingsForTest();
		expect((await Settings.init({ cwd: projectDir, agentDir })).getModelRole("default")).toBe(
			"litellm/gpt-6.1-sol:medium",
		);
	});

	describe.skipIf(process.platform === "win32")("config file permissions", () => {
		it("restores owner-only permissions when rewriting config.yml", async () => {
			fs.writeFileSync(getConfigPath(), "modelRoles:\n  default: anthropic/claude-opus-5\n", { mode: 0o644 });
			const settings = await Settings.init({ cwd: projectDir, agentDir });

			settings.set("defaultThinkingLevel", Effort.High);
			await settings.flush();

			expect(fs.statSync(getConfigPath()).mode & 0o777).toBe(0o600);
		});
	});
});
