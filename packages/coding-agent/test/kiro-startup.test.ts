import { expect, it, vi } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { createAgentSessionFixture as createAgentSession } from "../src/sdk";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

it("awaits the saved Kiro service default before selecting a startup fallback", async () => {
	const dir = await mkdtemp(join(tmpdir(), "kiro-startup-"));
	const auth = await AuthStorage.create(join(dir, "auth.db"));
	const settings = Settings.isolated({ defaultThinkingLevel: "inherit" });
	settings.setModelRole("default", "kiro/auto");
	const registry = new ModelRegistry(auth, join(dir, "models.yml"));
	const background = vi.spyOn(registry, "awaitBackgroundRefresh").mockImplementation(async () => {});
	const refresh = vi.spyOn(registry, "refreshProvider").mockImplementation(async provider => {
		expect(provider).toBe("kiro");
		registry.registerProvider(
			"kiro",
			{
				api: "kiro-api",
				baseUrl: "https://q.us-east-1.amazonaws.com/generateAssistantResponse",
				apiKey: "synthetic",
				models: [
					{
						id: "auto",
						name: "Kiro Auto",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 1000000,
						maxTokens: 64000,
					},
				],
			},
			"kiro-startup-test",
		);
	});
	try {
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			authStorage: auth,
			modelRegistry: registry,
			settings,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});
		try {
			expect(session.model).toMatchObject({ provider: "kiro", id: "auto" });
			expect(background).not.toHaveBeenCalled();
			expect(refresh).toHaveBeenCalled();
		} finally {
			await session.dispose();
		}
	} finally {
		auth.close();
		await rm(dir, { recursive: true, force: true });
	}
});

it.each(["kiro", "fixture"])(
	"a resumed %s model owns its catalog work",
	async provider => {
		const dir = await mkdtemp(join(tmpdir(), "resume-provider-"));
		const auth = await AuthStorage.create(join(dir, "auth.db"));
		const registry = new ModelRegistry(auth, join(dir, "models.yml"));
		const settings = Settings.isolated();
		const ready = Promise.withResolvers<void>();
		const catalog = Promise.withResolvers<void>();
		const register = (name: string, id: string) =>
			registry.registerProvider(name, {
				api: "openai-completions",
				apiKey: "fixture",
				baseUrl: "http://127.0.0.1:1",
				models: [
					{
						id,
						name: id,
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 16000,
						maxTokens: 1000,
					},
				],
			});
		register("fixture", "local");
		await auth.set("google-gemini-cli", {
			type: "oauth",
			access: "fixture-access",
			refresh: "fixture-refresh",
			expires: Date.now() + 3600000,
		});
		const all = vi.spyOn(registry, "refresh");
		const liveKey = vi.spyOn(registry, "getApiKeyForProvider");
		const discover = vi.spyOn(registry, "refreshProvider").mockImplementation(async name => {
			expect(name).toBe("kiro");
			await catalog.promise;
			register(name, "cold");
		});
		const manager = SessionManager.inMemory(dir);
		settings.setModelRole("default", provider === "kiro" ? "fixture/local" : "kiro/cold");
		manager.appendModelChange(provider === "kiro" ? "kiro/cold" : "fixture/local");
		try {
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				settings,
				authStorage: auth,
				modelRegistry: registry,
				sessionManager: manager,
				inputReady: ready.promise,
				disableExtensionDiscovery: true,
				toolNames: ["read"],
				enableLsp: false,
			});
			try {
				expect(discover).not.toHaveBeenCalled();
				ready.resolve();
				await Bun.sleep(0);
				if (provider === "kiro") {
					expect(discover).toHaveBeenCalledTimes(1);
					const staleWork = session.startupModelReady;
					await session.setModelTemporary(registry.find("fixture", "local")!);
					await staleWork;
					catalog.resolve();
					await Bun.sleep(0);
				} else expect(discover).not.toHaveBeenCalled();
				expect(session.model).toMatchObject({ provider: "fixture", id: "local" });
				expect(all).not.toHaveBeenCalled();
				expect(liveKey.mock.calls.map(([name]) => name)).not.toContain("google-gemini-cli");
			} finally {
				ready.resolve();
				catalog.resolve();
				await session.dispose();
			}
		} finally {
			auth.close();
			await rm(dir, { recursive: true, force: true });
		}
	},
	20000,
);
