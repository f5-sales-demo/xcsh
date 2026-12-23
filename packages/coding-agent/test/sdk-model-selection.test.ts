import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import { Snowflake } from "@f5-sales-demo/pi-utils";
import { generateModelsYml } from "../src/config/auto-config";
import { liteLLMGateway } from "../src/config/litellm-audit";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { createAgentSessionFixture as createAgentSession, type ExtensionFactory } from "../src/sdk";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { seedLiteLLMQualifications } from "./helpers/litellm-qualification";

describe("createAgentSession deferred model pattern resolution", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-sdk-model-selection-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	const providerExtension: ExtensionFactory = pi => {
		pi.registerProvider("runtime-provider", {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			models: [
				{
					id: "runtime-model",
					name: "Runtime Model",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
				{
					id: "runtime-reasoning-model",
					name: "Runtime Reasoning Model",
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
			],
		});
	};

	function buildSessionOptions(modelPattern: string) {
		return {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [providerExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			modelPattern,
		};
	}

	test("resolves explicit modelPattern after extension providers register", async () => {
		const { session, modelFallbackMessage } = await createAgentSession(
			buildSessionOptions("runtime-provider/runtime-model"),
		);

		expect(session.model).toBeDefined();
		expect(session.model?.provider).toBe("runtime-provider");
		expect(session.model?.id).toBe("runtime-model");
		expect(modelFallbackMessage).toBeUndefined();
	});

	test("discovers extension models from an explicit agent directory", async () => {
		const extensionsDir = path.join(tempDir, "extensions");
		fs.mkdirSync(extensionsDir, { recursive: true });
		fs.writeFileSync(
			path.join(extensionsDir, "agent-dir-provider.ts"),
			`export default function agentDirProvider(pi: any) {
	pi.registerProvider("agent-dir-provider", {
		baseUrl: "https://agent-dir.example.com/v1",
		apiKey: "fixture-key",
		api: "openai-completions",
		models: [{
			id: "agent-dir-model",
			name: "Agent directory model",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		}],
	});
}
`,
		);
		const { session, modelFallbackMessage } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			modelPattern: "agent-dir-provider/agent-dir-model",
		});

		try {
			expect(session.model).toMatchObject({ provider: "agent-dir-provider", id: "agent-dir-model" });
			expect(modelFallbackMessage).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test("restores a saved extension model and thinking level after provider registration", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.setRuntimeApiKey("runtime-provider", "fixture-key");
		authStorage.setRuntimeApiKey("openai", "fixture-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		const manager = SessionManager.inMemory(tempDir);
		manager.appendModelChange("runtime-provider/runtime-reasoning-model");
		manager.appendThinkingLevelChange("high");
		manager.appendMessage({ role: "user", content: "fixture context", timestamp: 1000 });
		const settings = Settings.isolated();
		settings.setModelRole("default", "openai/gpt-4o-mini");
		try {
			const { session, modelFallbackMessage } = await createAgentSession({
				...buildSessionOptions(""),
				modelPattern: undefined,
				authStorage,
				modelRegistry,
				settings,
				sessionManager: manager,
			});
			try {
				expect(session.model).toMatchObject({ provider: "runtime-provider", id: "runtime-reasoning-model" });
				expect(session.thinkingLevel).toBe(ThinkingLevel.High);
				expect(modelFallbackMessage).toBeUndefined();
			} finally {
				await session.dispose();
			}
		} finally {
			authStorage.close();
		}
	});

	test("refreshes only the named cold catalog before resolving an explicit modelPattern", async () => {
		const authStorage = await AuthStorage.create(path.join(tempDir, "discovery-auth.db"));
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		vi.spyOn(modelRegistry, "getDiscoverableProviders").mockReturnValue(["discovery-provider"]);
		authStorage.setRuntimeApiKey("discovery-provider", "fixture");
		const awaitDiscovery = vi.spyOn(modelRegistry, "refreshProvider").mockImplementation(async provider => {
			expect(provider).toBe("discovery-provider");
			modelRegistry.registerProvider(
				"discovery-provider",
				{
					baseUrl: "https://discovery.example.com/v1",
					apiKey: "DISCOVERY_KEY",
					api: "openai-completions",
					models: [
						{
							id: "discovered-model",
							name: "Discovered Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 8192,
						},
					],
				},
				"discovery",
			);
		});

		try {
			const { session, modelFallbackMessage } = await createAgentSession({
				...buildSessionOptions("discovery-provider/discovered-model"),
				authStorage,
				modelRegistry,
				extensions: [],
			});
			try {
				expect(awaitDiscovery).toHaveBeenCalledTimes(1);
				expect(session.model).toMatchObject({ provider: "discovery-provider", id: "discovered-model" });
				expect(modelFallbackMessage).toBeUndefined();
			} finally {
				await session.dispose();
			}
		} finally {
			authStorage.close();
		}
	});

	test.each([false, true])(
		"refreshes the selected automatic catalog and preserves explicit precedence (role alias %s)",
		async alias => {
			const modelsPath = path.join(tempDir, "models.yml");
			const authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
			const settings = Settings.isolated();
			settings.setModelRole("smol", "litellm/latest-sol");
			settings.setModelRole("default", alias ? "pi/smol:high" : "litellm/latest-sol:high");
			const ready = alias ? Promise.withResolvers<void>() : undefined;
			let catalogs = 0;
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: req => {
					if (new URL(req.url).pathname !== "/openai/v1/models") return new Response(null, { status: 404 });
					catalogs++;
					return Response.json({ data: ["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra"].map(id => ({ id })) });
				},
			});
			try {
				fs.writeFileSync(modelsPath, generateModelsYml(server.url.href, { apiKeyLiteral: "test-key" }));
				seedLiteLLMQualifications(tempDir, liteLLMGateway(new URL("/v1", server.url).href, "test-key"), [
					"gpt-6.1-sol",
					"gpt-6.2-sol",
					"gpt-6.2-astra",
				]);
				const modelRegistry = new ModelRegistry(authStorage, modelsPath);
				const sessionOptions = {
					...buildSessionOptions(""),
					modelPattern: undefined,
					inputReady: ready?.promise,
					toolNames: ["read"],
					authStorage,
					modelRegistry,
					settings,
					extensions: [],
				};
				const { session } = await createAgentSession(sessionOptions);
				try {
					if (ready) {
						expect(catalogs).toBe(0);
						ready.resolve();
						await session.startupModelReady;
					}
					expect(catalogs).toBe(1);
					expect(session.model?.id).toBe("gpt-6.2-sol");
					expect(session.thinkingLevel).toBe(ThinkingLevel.High);
				} finally {
					await session.dispose();
				}
				const { session: explicit } = await createAgentSession({
					...sessionOptions,
					sessionManager: SessionManager.inMemory(),
					model: modelRegistry.find("litellm", "gpt-6.1-sol"),
				});
				try {
					expect(explicit.model?.id).toBe("gpt-6.1-sol");
				} finally {
					await explicit.dispose();
				}
			} finally {
				server.stop(true);
				authStorage.close();
			}
		},
		15000,
	);

	test("does not silently fallback when explicit modelPattern is unresolved", async () => {
		const { session, modelFallbackMessage } = await createAgentSession(
			buildSessionOptions("missing-provider/missing-model"),
		);

		expect(session.model).toBeUndefined();
		expect(modelFallbackMessage).toBe(
			'Model "missing-provider/missing-model" not found. Qualify the provider or open /model. Use --list-models to discover available models.',
		);
	});

	test("does not apply default role thinking override when modelPattern is explicit", async () => {
		const settings = Settings.isolated({ defaultThinkingLevel: "off" });
		settings.setModelRole("smol", "runtime-provider/runtime-reasoning-model");
		settings.setModelRole("default", "pi/smol:high");

		const { session } = await createAgentSession({
			...buildSessionOptions("runtime-provider/runtime-reasoning-model"),
			settings,
		});

		expect(session.model?.provider).toBe("runtime-provider");
		expect(session.model?.id).toBe("runtime-reasoning-model");
		expect(session.thinkingLevel).toBe("off");
	});

	test.each(["google-vertex", "anthropic"])("resume keeps %s over a different configured default", async provider => {
		const auth = await AuthStorage.create(path.join(tempDir, "resume-auth.db"));
		const registry = new ModelRegistry(auth, path.join(tempDir, "models.yml"));
		const models = ["google-vertex", "anthropic"].map(id => registry.getAll().find(model => model.provider === id)!);
		const saved = models.find(model => model.provider === provider)!;
		const other = models.find(model => model.provider !== provider)!;
		auth.setRuntimeApiKey(saved.provider, "fixture-saved");
		auth.setRuntimeApiKey(other.provider, "fixture-default");
		const settings = Settings.isolated();
		settings.setModelRole("default", `${other.provider}/${other.id}`);
		const manager = SessionManager.inMemory(tempDir);
		manager.appendModelChange(`${saved.provider}/${saved.id}`);
		const live = vi.spyOn(registry, "getApiKey");
		const refresh = vi.spyOn(registry, "refreshProvider");
		try {
			const { session } = await createAgentSession({
				...buildSessionOptions(""),
				modelPattern: undefined,
				sessionManager: manager,
				settings,
				authStorage: auth,
				modelRegistry: registry,
				extensions: [],
				toolNames: ["read"],
			});
			try {
				expect(session.model).toMatchObject({ provider: saved.provider, id: saved.id });
				expect(live).not.toHaveBeenCalled();
				expect(refresh).not.toHaveBeenCalled();
				await session.setModelTemporary(other);
				expect(session.model?.provider).toBe(other.provider);
				expect(live.mock.calls.map(([model]) => model.provider)).toEqual([other.provider]);
			} finally {
				await session.dispose();
			}
		} finally {
			auth.close();
		}
	});

	test("selects the settings default model without synchronously validating auth", async () => {
		const defaultModel = getBundledModel("anthropic", "claude-sonnet-5-5");
		if (!defaultModel) {
			throw new Error("Expected bundled anthropic default model");
		}

		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorage.setRuntimeApiKey(defaultModel.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		const settings = Settings.isolated();
		settings.setModelRole("default", `${defaultModel.provider}/${defaultModel.id}`);

		const getApiKeySpy = vi
			.spyOn(modelRegistry, "getApiKey")
			.mockRejectedValue(new Error("settings default model should not validate auth during startup"));

		try {
			const { session } = await createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
			});

			try {
				expect(session.model?.provider).toBe(defaultModel.provider);
				expect(session.model?.id).toBe(defaultModel.id);
				expect(getApiKeySpy).not.toHaveBeenCalled();
			} finally {
				await session.dispose();
			}
		} finally {
			getApiKeySpy.mockRestore();
			authStorage.close();
		}
	});
});
