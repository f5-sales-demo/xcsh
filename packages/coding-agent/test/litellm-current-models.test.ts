import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Api, calculateCost, completeSimple, Effort, writeModelCache } from "@f5-sales-demo/pi-ai";
import { streamOpenAIResponses } from "@f5-sales-demo/pi-ai/providers/openai-responses";
import type { Context, Model } from "@f5-sales-demo/pi-ai/types";
import { Type } from "@sinclair/typebox";
import { YAML } from "bun";
import { generateModelsYml } from "../src/config/auto-config";
import { liteLLMGateway } from "../src/config/litellm-audit";
import { ModelRegistry } from "../src/config/model-registry";
import { resolveModelRoleValue, restoreModelFromSession } from "../src/config/model-resolver";
import { DEFAULT_MODEL_ROLE, SETTINGS_SCHEMA } from "../src/config/settings-schema";
import { AuthStorage } from "../src/session/auth-storage";
import { DEFAULT_COMPACTION_SETTINGS, shouldCompact } from "../src/session/compaction/compaction";
import { seedLiteLLMQualifications } from "./helpers/litellm-qualification";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const LEGACY_OPENAI_IDS = [
	"gpt-6-luna",
	"gpt-5.6-terra",
	"gpt-6.1-sol",
	"gpt-6-sol",
	"gpt-6-astra",
	"gpt-5.6-luna",
	"gpt-5.6-sol",
	"gpt-5.5",
];
const CLAUDE_IDS = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-sonnet-5-6", "claude-opus-5-6"];
const CURRENT_OPENAI_IDS = [...LEGACY_OPENAI_IDS, "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra"];
const CATALOG = [...CURRENT_OPENAI_IDS, ...CLAUDE_IDS];

describe("current internal LiteLLM model contract", () => {
	let tempDir: string;
	let modelsPath: string;
	let authStorage: AuthStorage;
	let previousBaseUrl: string | undefined;
	let previousApiKey: string | undefined;

	beforeEach(async () => {
		previousBaseUrl = Bun.env.LITELLM_BASE_URL;
		previousApiKey = Bun.env.LITELLM_API_KEY;
		delete Bun.env.LITELLM_BASE_URL;
		delete Bun.env.LITELLM_API_KEY;
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-litellm-current-"));
		modelsPath = path.join(tempDir, "models.yml");
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		fs.writeFileSync(
			modelsPath,
			generateModelsYml("https://proxy.example.com", {
				apiBasePath: "/api/v1",
				apiKeyLiteral: "synthetic-test-key",
			}),
		);
	});

	afterEach(() => {
		authStorage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
		if (previousBaseUrl === undefined) delete Bun.env.LITELLM_BASE_URL;
		else Bun.env.LITELLM_BASE_URL = previousBaseUrl;
		if (previousApiKey === undefined) delete Bun.env.LITELLM_API_KEY;
		else Bun.env.LITELLM_API_KEY = previousApiKey;
	});

	function mockFetch(handler: (input: Request | URL | string) => Promise<Response>) {
		return spyOn(globalThis, "fetch").mockImplementation(Object.assign(handler, { preconnect: fetch.preconnect }));
	}

	function mockCatalog(ids = CATALOG, status = 200, openAIInput = 922_000) {
		return mockFetch(async input => {
			expect(String(input)).toBe("https://proxy.example.com/openai/v1/models");
			return Response.json(
				{
					data: ids.map(id => ({
						id,
						mode: "chat",
						max_input_tokens: id.startsWith("claude-") ? 1_000_000 : openAIInput,
						max_output_tokens: 128_000,
					})),
				},
				{ status },
			);
		});
	}

	function seedReceipts(ids: readonly string[], catalogBase?: string, useCompletions = false) {
		seedLiteLLMQualifications(
			tempDir,
			liteLLMGateway("https://proxy.example.com/api/v1", "synthetic-test-key"),
			ids,
			{ catalogBase, transport: useCompletions ? "openai-completions" : undefined },
		);
	}

	async function discover(ids = CATALOG) {
		seedReceipts(ids.filter(id => !["gpt-6.2-embedding", "text-embedding-3-small", "claude-fable-5"].includes(id)));
		const registry = new ModelRegistry(authStorage, modelsPath);
		const fetch = mockCatalog(ids);
		try {
			await registry.refreshProviders(["litellm", "anthropic"]);
		} finally {
			fetch.mockRestore();
		}
		return registry;
	}

	it("keeps the two gateway providers distinct and uses limits from the live catalog", async () => {
		const registry = new ModelRegistry(authStorage, modelsPath);
		expect(registry.find("litellm", "gpt-6.2-sol")).toBeUndefined();
		expect(registry.find("anthropic", "claude-opus-5-5")).toBeUndefined();

		const live = await discover([...CATALOG, "gpt-6.2-embedding", "text-embedding-3-small", "claude-fable-5"]);
		for (const id of ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra"]) {
			const model = live.find("litellm", id);
			expect(model).toMatchObject({
				api: "openai-responses",
				baseUrl: "https://proxy.example.com/openai/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: ZERO_COST,
				contextWindow: 922_000,
				maxInputTokens: 922_000,
				maxTokens: 128_000,
			});
			expect(model?.headers?.Authorization).toBeUndefined();
			expect(model?.thinking?.supportedLevels.map(level => level.effort)).toContain(Effort.High);
		}
		for (const id of CLAUDE_IDS) {
			expect(live.find("anthropic", id)).toMatchObject({
				api: "anthropic-messages",
				baseUrl: "https://proxy.example.com/anthropic",
				cost: ZERO_COST,
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				input: ["text", "image"],
				thinking: { mode: "anthropic-adaptive" },
			});
			const model = live.find("litellm", id)!;
			expect(model.api).toBe("anthropic-messages");
			expect(
				shouldCompact(850_000, model.contextWindow, DEFAULT_COMPACTION_SETTINGS, model.autoCompactTokenLimit),
			).toBe(false);
			expect(
				shouldCompact(850_001, model.contextWindow, DEFAULT_COMPACTION_SETTINGS, model.autoCompactTokenLimit),
			).toBe(true);
		}
	});

	it("sends High adaptive reasoning for the qualified Fable Plan model through Messages", async () => {
		const registry = await discover([...CATALOG, "claude-fable-5-2"]);
		const model = registry.find("anthropic", "claude-fable-5-2")!;
		expect(model?.thinking?.mode).toBe("anthropic-adaptive");
		let sent: unknown;
		await completeSimple(
			model,
			{ messages: [{ role: "user", content: "Plan a sample report.", timestamp: 1 }] },
			{
				apiKey: "synthetic-test-key",
				reasoning: Effort.High,
				maxRetries: 0,
				fetch: async (url, init) => {
					expect(String(url)).toBe("https://proxy.example.com/anthropic/v1/messages");
					sent = JSON.parse(String(init?.body));
					return Response.json({ error: { type: "authentication_error", message: "fixture" } }, { status: 401 });
				},
			},
		);
		expect(sent).toMatchObject({
			model: "claude-fable-5-2",
			thinking: { type: "adaptive" },
			output_config: { effort: "high" },
		});
	});

	it("ignores an obsolete profile and its warm cache without rewriting YAML", async () => {
		const legacy = YAML.parse(
			generateModelsYml("https://proxy.example.com", {
				apiBasePath: "/api/v1",
				apiKeyLiteral: "synthetic-test-key",
			}),
		) as Record<string, any>;
		legacy.configVersion = 13;
		legacy.providers.litellm.discovery = { type: "openai-compat" };
		legacy.providers.litellm.modelAllowlist = LEGACY_OPENAI_IDS;
		legacy.providers.litellm.models = [
			{
				id: "gpt-6.1-sol",
				name: "GPT-6.1 Sol",
				api: "openai-responses",
				baseUrl: "https://proxy.example.com/openai/v1",
			},
		];
		legacy.providers.anthropic.modelAllowlist = ["claude-opus-5-5"];
		legacy.providers.anthropic.headers = { "X-Gateway-Policy": "custom" };
		fs.writeFileSync(
			modelsPath,
			`# Auto-generated by xcsh for LiteLLM proxy\n# kept comment\n${YAML.stringify(legacy)}`,
		);
		writeModelCache<Api>(
			"litellm",
			Date.now(),
			LEGACY_OPENAI_IDS.map(id => ({
				id,
				name: id,
				provider: "litellm",
				api: "openai-completions",
				baseUrl: "https://proxy.example.com/api/v1",
				headers: { Authorization: "Bearer synthetic-test-key" },
				reasoning: true,
				input: ["text"],
				cost: ZERO_COST,
				contextWindow: 922_000,
				maxTokens: 128_000,
			})),
			true,
			path.join(tempDir, "models.db"),
		);

		const original = fs.readFileSync(modelsPath, "utf-8");
		const registry = new ModelRegistry(authStorage, modelsPath);
		expect(registry.find("litellm", "gpt-6.1-sol")).toBeUndefined();
		expect(registry.find("litellm", "gpt-6.2-sol")).toBeUndefined();
		const fetch = mockCatalog(["gpt-6.2-sol", "claude-opus-5-5"]);
		try {
			await registry.refreshProviders(["litellm", "anthropic"], "online-if-uncached");
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
		expect(fs.readFileSync(modelsPath, "utf-8")).toBe(original);
		expect(registry.find("litellm", "gpt-6.1-sol")).toBeUndefined();
		expect(registry.find("litellm", "gpt-6.2-sol")).toBeUndefined();
	});

	it("uses environment credentials and both gateway transports without creating models.yml", async () => {
		fs.rmSync(modelsPath, { force: true });
		Bun.env.LITELLM_BASE_URL = "https://proxy.example.com";
		Bun.env.LITELLM_API_KEY = "synthetic-test-key";
		seedLiteLLMQualifications(tempDir, liteLLMGateway("https://proxy.example.com/v1", "synthetic-test-key"), [
			"gpt-6.2-sol",
			"claude-opus-5-5",
		]);
		const fetch = mockCatalog(["gpt-6.2-sol", "claude-opus-5-5"]);
		try {
			const registry = new ModelRegistry(authStorage, modelsPath);
			await registry.refreshProviders(["litellm"], "online");
			expect(registry.find("litellm", "gpt-6.2-sol")?.api).toBe("openai-responses");
			expect(registry.find("litellm", "claude-opus-5-5")?.api).toBe("anthropic-messages");
		} finally {
			fetch.mockRestore();
		}
		expect(fs.existsSync(modelsPath)).toBe(false);
	});

	it("requires live membership and excludes unavailable or revoked models", async () => {
		const registry = await discover(["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.3-sol", "gpt-7-astra"]);
		const selected = () => resolveModelRoleValue("litellm/latest-sol:high", registry.getAvailable());
		expect(selected()).toMatchObject({ model: { id: "gpt-6.3-sol" }, thinkingLevel: "high" });
		for (const [ids, status, expected] of [
			[[], 503, undefined],
			[["gpt-6.2-sol", "gpt-7-astra"], 200, "gpt-6.2-sol"],
			[[], 403, undefined],
			[[], 503, undefined],
		] as const) {
			const fetch = mockCatalog([...ids], status);
			try {
				await registry.refreshProvider("litellm");
				expect(selected().model?.id).toBe(expected);
			} finally {
				fetch.mockRestore();
			}
		}
	});

	it("uses the audited completion URL when the proxy has no split catalog", async () => {
		seedReceipts(["gpt-6.2-sol"], "https://proxy.example.com/api/v1", true);
		const fetch = mockFetch(async input => {
			if (String(input).endsWith("/openai/v1/models")) return new Response(null, { status: 404 });
			expect(String(input)).toBe("https://proxy.example.com/api/v1/models");
			return Response.json({ data: [{ id: "gpt-6.2-sol" }] });
		});
		try {
			const registry = new ModelRegistry(authStorage, modelsPath);
			await registry.refreshProvider("litellm");
			expect(registry.find("litellm", "gpt-6.2-sol")).toMatchObject({
				api: "openai-completions",
				baseUrl: "https://proxy.example.com/api/v1",
			});
		} finally {
			fetch.mockRestore();
		}
	});

	it("keeps internal Haiku pricing zero above its public long-context tier", async () => {
		const registry = await discover();
		const model = registry.find("anthropic", "claude-haiku-5-5")!;
		const usage = {
			input: 120000,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120010,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		calculateCost(model, usage);
		expect(usage.cost.total).toBe(0);
	});

	it("builds GPT-6.2 requests as OpenAI Responses payloads", async () => {
		const registry = await discover();
		const model = registry.find("litellm", "gpt-6.2-sol") as Model<"openai-responses">;
		const controller = new AbortController();
		controller.abort();
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();

		streamOpenAIResponses(
			model,
			{
				messages: [{ role: "user", content: "Reply with PONG", timestamp: 1 }],
				tools: [{ name: "probe", description: "Run a probe", parameters: Type.Object({}) }],
			},
			{
				apiKey: "synthetic-test-key",
				reasoning: "high",
				sessionId: "stable-session",
				metadata: { source: "xcsh", attempt: 1 },
				signal: controller.signal,
				onPayload: payload => resolve(payload as unknown as Record<string, unknown>),
			},
		);

		const payload = await promise;
		expect(model).toMatchObject({
			api: "openai-responses",
			baseUrl: "https://proxy.example.com/openai/v1",
		});
		expect(payload).toMatchObject({
			model: "gpt-6.2-sol",
			stream: true,
			store: false,
			reasoning: { effort: "high" },
			include: ["reasoning.encrypted_content"],
			prompt_cache_key: "stable-session",
		});
		expect(payload).toHaveProperty("input");
		expect(payload).not.toHaveProperty("messages");
	});

	it("applies the existing tool-result truncation policy on LiteLLM Responses", async () => {
		const registry = await discover();
		const model = {
			...(registry.find("litellm", "gpt-6-sol") as Model<"openai-responses">),
			truncationPolicy: { mode: "tokens" as const, limit: 10 },
		};
		const callId = "call_1";
		const context: Context = {
			messages: [
				{ role: "user", content: "Run the probe", timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "toolCall", id: callId, name: "probe", arguments: {} }],
					api: "openai-responses",
					provider: "litellm",
					model: "gpt-6-sol",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: callId,
					toolName: "probe",
					content: [{ type: "text", text: "a".repeat(60) }],
					isError: false,
					timestamp: 3,
				},
			],
		};
		const controller = new AbortController();
		controller.abort();
		const { promise, resolve } = Promise.withResolvers<{ input?: Array<Record<string, unknown>> }>();
		streamOpenAIResponses(model, context, {
			apiKey: "synthetic-test-key",
			signal: controller.signal,
			onPayload: payload => resolve(payload as { input?: Array<Record<string, unknown>> }),
		});

		const output = (await promise).input?.find(item => item.type === "function_call_output")?.output;
		expect(output).toBe(`${"a".repeat(20)}…5 tokens truncated…${"a".repeat(20)}`);
	});

	it("restores sessions for every configured GPT-5.6 variant", async () => {
		const registry = await discover();
		for (const [provider, id] of [
			["litellm", "gpt-5.6-luna"],
			["litellm", "gpt-5.6-sol"],
			["anthropic", "claude-opus-5-5"],
		] as const) {
			const restored = await restoreModelFromSession(provider, id, undefined, false, registry);
			expect(restored.model).toMatchObject({ provider, id });
			expect(restored.fallbackMessage).toBeUndefined();
		}
	});

	it("keeps current LiteLLM role defaults", () => {
		expect(DEFAULT_MODEL_ROLE).toBe("litellm/latest-terra:medium");
		expect(SETTINGS_SCHEMA.modelRoles.default).toEqual({
			smol: "litellm/latest-luna:low",
			default: "litellm/latest-terra:medium",
			slow: "litellm/latest-sol:high",
			plan: "litellm/latest-sol:high",
		});
	});

	it("clamps all tiers to the live input limit and keeps the derived budgets", async () => {
		const registry = await discover();
		const ids = ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6.2-sol"];
		for (const [tier, windows] of [
			["standard", [272_000, 500_000, 500_000, 500_000]],
			["codex-max", [872_000, 872_000, 872_000, 872_000]],
			["provider-max", [922_000, 922_000, 922_000, 922_000]],
		] as const) {
			registry.setLiteLLMContextTier(tier);
			for (const [index, id] of ids.entries()) {
				const window = windows[index];
				expect(registry.find("litellm", id)).toMatchObject({
					contextWindow: window,
					effectiveContextWindow: Math.floor(window * 0.95),
					autoCompactTokenLimit: Math.floor(window * 0.9),
				});
			}
		}
		const fetch = mockCatalog(ids, 200, 240_000);
		try {
			await registry.refreshProvider("litellm", "online");
			for (const tier of ["standard", "codex-max", "provider-max"] as const) {
				registry.setLiteLLMContextTier(tier);
				for (const id of ids) {
					expect(registry.find("litellm", id)).toMatchObject({
						contextWindow: 240_000,
						effectiveContextWindow: 228_000,
						autoCompactTokenLimit: 216_000,
					});
				}
			}
		} finally {
			fetch.mockRestore();
		}
	});

	it("keeps maximum-context controls independent across discovery refreshes", async () => {
		expect(SETTINGS_SCHEMA["providers.litellmContextTier"]).toMatchObject({
			type: "enum",
			default: "provider-max",
			ui: { tab: "providers", label: "LiteLLM Context Tier" },
		});
		expect(SETTINGS_SCHEMA["providers.openaiContextTier"].default).toBe("standard");

		const registry = await discover();
		for (const id of CURRENT_OPENAI_IDS) expect(registry.find("litellm", id)?.contextWindow).toBe(922_000);
		expect(registry.find("anthropic", "claude-opus-5-5")?.contextWindow).toBe(1_000_000);
		await registry.refreshProvider("litellm", "offline");
		for (const id of LEGACY_OPENAI_IDS) expect(registry.find("litellm", id)).toBeUndefined();
		const fetch = mockCatalog();
		try {
			await registry.refreshProvider("litellm", "online");
		} finally {
			fetch.mockRestore();
		}

		registry.setLiteLLMContextTier("codex-max");
		for (const id of LEGACY_OPENAI_IDS) {
			expect(registry.find("litellm", id)?.contextWindow).toBe(id === "gpt-5.5" ? 272_000 : 872_000);
		}
		registry.setLiteLLMContextTier("provider-max");
		for (const id of LEGACY_OPENAI_IDS) {
			expect(registry.find("litellm", id)?.contextWindow).toBe(922_000);
		}
		expect(registry.find("anthropic", "claude-opus-5-5")?.contextWindow).toBe(1_000_000);
	});
});
