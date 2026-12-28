import { describe, expect, test } from "bun:test";
import {
	ABLITERATION_ROUTE_IDS,
	ABLITERATION_ROUTES,
	createThinkingConfig,
	Effort,
	getBundledModel,
	type Model,
} from "@f5-sales-demo/pi-ai";
import {
	expandFableAlias,
	expandRoleAlias,
	getDefaultModelRefreshProvider,
	parseModelPattern,
	parseModelString,
	resolveAgentModelPatterns,
	resolveCliModel,
	resolveModelFromString,
	resolveModelOverride,
	resolveModelRoleValue,
	resolveProviderModelReference,
	restoreModelFromSession,
} from "../src/config/model-resolver";
import { Settings } from "../src/config/settings";

// Mock models for testing
const mockModels: Model<"anthropic-messages">[] = [
	{
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet 4.5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		thinking: createThinkingConfig([Effort.Minimal, Effort.Low, Effort.Medium, Effort.High], "budget"),
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 8192,
	},
	{
		id: "gpt-4o",
		name: "GPT-4o",
		api: "anthropic-messages", // Using same type for simplicity
		provider: "openai",
		baseUrl: "https://api.openai.com",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 5 },
		contextWindow: 128000,
		maxTokens: 4096,
	},
];

test("refreshes a selected hosted provider when its cached catalog is not selectable", () => {
	const cachedModel = { ...mockModels[1]!, provider: "litellm", id: "gpt-6.2-astra" };
	const registry = {
		find: () => cachedModel,
		getDiscoverableProviders: () => ["litellm"],
		getProviderInventory: () => ["litellm"],
		getProviderAccessState: () => ({ status: "unreachable", selectable: false }),
	} as unknown as Parameters<typeof getDefaultModelRefreshProvider>[1];
	expect(getDefaultModelRefreshProvider("litellm/gpt-6.2-astra", registry)).toBe("litellm");
});

test("rejects explicit and saved retired Abliteration selectors instead of fuzzy matching a current model", () => {
	const available: Model[] = ABLITERATION_ROUTE_IDS.flatMap(provider =>
		["abliterated-model-large-v2", "abliterated-model-large-flash"].map(id => ({
			...mockModels[0],
			...ABLITERATION_ROUTES[provider],
			id,
			name: id,
			provider,
		})),
	);
	const modelRegistry = { getAll: () => available };
	for (const cliProvider of ABLITERATION_ROUTE_IDS) {
		const cliModel = "abliterated-model-large:high";
		expect(resolveCliModel({ cliProvider, cliModel, modelRegistry })).toMatchObject({
			model: undefined,
			error: expect.stringMatching(/retired/i),
		});
		expect(resolveCliModel({ cliModel: `${cliProvider}/${cliModel}`, modelRegistry })).toMatchObject({
			model: undefined,
			error: expect.stringMatching(/retired/i),
		});
		expect(resolveModelRoleValue(`${cliProvider}/${cliModel}`, available)).toMatchObject({
			model: undefined,
			warning: expect.stringMatching(/retired/i),
		});
	}
	expect(resolveCliModel({ cliModel: "abliterated-model-large", modelRegistry })).toMatchObject({
		model: undefined,
		error: expect.stringMatching(/retired/i),
	});
	expect(resolveCliModel({ cliModel: "abliteration/abliterated-model-large-v2:high", modelRegistry })).toMatchObject({
		model: available[0],
		thinkingLevel: "high",
	});
});

test("resolves the newest available Sol within the requested provider and preserves effort", () => {
	const sol = (provider: string, id: string): Model => ({ ...mockModels[1], provider, id });
	const candidates = [
		sol("litellm", "gpt-6.2-sol"),
		sol("litellm", "gpt-6.10-sol"),
		sol("litellm", "gpt-7-astra"),
		sol("openai-codex", "gpt-7-sol"),
	];
	expect(parseModelPattern("litellm/latest-sol:high", candidates)).toMatchObject({
		model: { id: "gpt-6.10-sol", provider: "litellm" },
		thinkingLevel: "high",
		explicitThinkingLevel: true,
	});
	expect(parseModelPattern("openai/latest-sol:high", candidates).model).toBeUndefined();
	expect(parseModelPattern("litellm/gpt-6.2-sol", candidates).model?.id).toBe("gpt-6.2-sol");
});

test.each(["luna", "terra"])("resolves latest %s numerically within the eligible series", series => {
	const model = (id: string, provider = "litellm"): Model => ({ ...mockModels[1], provider, id });
	const selected = model(`gpt-6.10-${series}`);
	const chat = {
		...model(`gpt-7-${series}`),
		litellmAudit: { capability: "chat" as const, credential: "fixture", expiresAt: Date.now() + 60_000 },
	};
	const candidates = [model(`gpt-6.2-${series}`), selected, chat, model(`gpt-8-${series}`, "openai-codex")];
	expect(parseModelPattern(`litellm/latest-${series}:medium`, candidates)).toMatchObject({
		model: selected,
		thinkingLevel: "medium",
	});
	expect(parseModelPattern(`anthropic/latest-${series}`, candidates).model).toBeUndefined();
});

const fableModel = getBundledModel("anthropic", "claude-fable-5-1") as Model<"anthropic-messages">;

// Mock OpenRouter models with colons in IDs
const mockOpenRouterModels: Model<"anthropic-messages">[] = [
	{
		id: "qwen/qwen3-coder:exacto",
		name: "Qwen3 Coder Exacto",
		api: "anthropic-messages",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: true,
		thinking: createThinkingConfig([Effort.Minimal, Effort.Low, Effort.Medium, Effort.High], "budget"),
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
		contextWindow: 128000,
		maxTokens: 8192,
	},
	{
		id: "openai/gpt-4o:extended",
		name: "GPT-4o Extended",
		api: "anthropic-messages",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 5 },
		contextWindow: 128000,
		maxTokens: 4096,
	},
];

const mockProviderOverlapModels: Model<"anthropic-messages">[] = [
	{
		id: "kimi-k2.5",
		name: "Kimi K2.5",
		api: "anthropic-messages",
		provider: "kimi-code",
		baseUrl: "https://api.kimi.ai",
		reasoning: false,
		input: ["text"],
		cost: { input: 2, output: 6, cacheRead: 0.2, cacheWrite: 2 },
		contextWindow: 128000,
		maxTokens: 8192,
	},
	{
		id: "moonshotai/kimi-k2.5",
		name: "Kimi K2.5 (OpenRouter)",
		api: "anthropic-messages",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 2.2, output: 6.2, cacheRead: 0.22, cacheWrite: 2.2 },
		contextWindow: 128000,
		maxTokens: 8192,
	},
];

const mockCodexOverlapModels: Model<"anthropic-messages">[] = [
	{
		id: "gpt-5.3-codex",
		name: "GPT-5.3 Codex",
		api: "anthropic-messages",
		provider: "openai-codex",
		baseUrl: "https://api.openai.com",
		reasoning: true,
		thinking: createThinkingConfig([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]),
		input: ["text"],
		cost: { input: 1.5, output: 6, cacheRead: 0.15, cacheWrite: 1.5 },
		contextWindow: 200000,
		maxTokens: 8192,
	},
	{
		id: "gpt-5.3-codex-spark",
		name: "GPT-5.3 Codex Spark",
		api: "anthropic-messages",
		provider: "openai-codex",
		baseUrl: "https://api.openai.com",
		reasoning: true,
		thinking: createThinkingConfig([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]),
		input: ["text"],
		cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 },
		contextWindow: 200000,
		maxTokens: 8192,
	},
];

const allModels = [...mockModels, ...mockOpenRouterModels, ...mockProviderOverlapModels, ...mockCodexOverlapModels];

describe("parseModelPattern", () => {
	test("expands only the documented Fable aliases to Fable 5.1", () => {
		expect(expandFableAlias("fable")).toBe("anthropic/claude-fable-5-1");
		expect(expandFableAlias("anthropic/fable:max")).toBe("anthropic/claude-fable-5-1:max");
		expect(expandFableAlias("fable-5")).toBe("fable-5");
		expect(parseModelPattern("fable", [fableModel]).model?.id).toBe("claude-fable-5-1");
		expect(parseModelPattern("anthropic/fable", [fableModel]).model?.id).toBe("claude-fable-5-1");
	});
	describe("simple patterns without colons", () => {
		test("exact match returns model with undefined thinking level", () => {
			const result = parseModelPattern("claude-sonnet-4-5", allModels);
			expect(result.model?.id).toBe("claude-sonnet-4-5");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});

		test("partial match returns best model with undefined thinking level", () => {
			const result = parseModelPattern("sonnet", allModels);
			expect(result.model?.id).toBe("claude-sonnet-4-5");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});

		test("no match returns undefined model and thinking level", () => {
			const result = parseModelPattern("nonexistent", allModels);
			expect(result.model).toBeUndefined();
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});
	});

	describe("patterns with valid thinking levels", () => {
		test("sonnet:high returns sonnet with high thinking level", () => {
			const result = parseModelPattern("sonnet:high", allModels);
			expect(result.model?.id).toBe("claude-sonnet-4-5");
			expect(result.thinkingLevel).toBe(Effort.High);
			expect(result.warning).toBeUndefined();
		});

		test("gpt-4o:medium returns gpt-4o with medium thinking level", () => {
			const result = parseModelPattern("gpt-4o:medium", allModels);
			expect(result.model?.id).toBe("gpt-4o");
			expect(result.thinkingLevel).toBe(Effort.Medium);
			expect(result.warning).toBeUndefined();
		});

		test("all valid thinking levels work", () => {
			const levels = ["off", Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] as const;
			for (const level of levels) {
				const result = parseModelPattern(`sonnet:${level}`, allModels);
				expect(result.model?.id).toBe("claude-sonnet-4-5");
				expect(result.thinkingLevel).toBe(level);
				expect(result.warning).toBeUndefined();
			}
		});
	});

	describe("patterns with invalid thinking levels", () => {
		test("sonnet:random returns sonnet with undefined thinking level and warning", () => {
			const result = parseModelPattern("sonnet:random", allModels);
			expect(result.model?.id).toBe("claude-sonnet-4-5");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toContain("Invalid thinking level");
			expect(result.warning).toContain("random");
		});

		test("gpt-4o:invalid returns gpt-4o with undefined thinking level and warning", () => {
			const result = parseModelPattern("gpt-4o:invalid", allModels);
			expect(result.model?.id).toBe("gpt-4o");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toContain("Invalid thinking level");
		});
	});

	describe("OpenRouter models with colons in IDs", () => {
		test("qwen3-coder:exacto matches the model with undefined thinking level", () => {
			const result = parseModelPattern("qwen/qwen3-coder:exacto", allModels);
			expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});

		test("openrouter/qwen/qwen3-coder:exacto matches with provider prefix", () => {
			const result = parseModelPattern("openrouter/qwen/qwen3-coder:exacto", allModels);
			expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
			expect(result.model?.provider).toBe("openrouter");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});

		test("qwen3-coder:exacto:high matches model with high thinking level", () => {
			const result = parseModelPattern("qwen/qwen3-coder:exacto:high", allModels);
			expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
			expect(result.thinkingLevel).toBe(Effort.High);
			expect(result.explicitThinkingLevel).toBe(true);
			expect(result.warning).toBeUndefined();
		});

		test("openrouter/qwen/qwen3-coder:exacto:high matches with provider and thinking level", () => {
			const result = parseModelPattern("openrouter/qwen/qwen3-coder:exacto:high", allModels);
			expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
			expect(result.model?.provider).toBe("openrouter");
			expect(result.thinkingLevel).toBe(Effort.High);
			expect(result.explicitThinkingLevel).toBe(true);
			expect(result.warning).toBeUndefined();
		});

		test("gpt-4o:extended matches the extended model with undefined thinking level", () => {
			const result = parseModelPattern("openai/gpt-4o:extended", allModels);
			expect(result.model?.id).toBe("openai/gpt-4o:extended");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});
	});

	describe("invalid thinking levels with OpenRouter models", () => {
		test("qwen3-coder:exacto:random returns model with undefined thinking level and warning", () => {
			const result = parseModelPattern("qwen/qwen3-coder:exacto:random", allModels);
			expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toContain("Invalid thinking level");
			expect(result.warning).toContain("random");
		});

		test("qwen3-coder:exacto:high:random returns model with undefined thinking level and warning", () => {
			const result = parseModelPattern("qwen/qwen3-coder:exacto:high:random", allModels);
			expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toContain("Invalid thinking level");
			expect(result.warning).toContain("random");
		});
	});

	describe("edge cases", () => {
		test("empty pattern matches via partial matching", () => {
			// Empty string is included in all model IDs, so partial matching finds a match
			const result = parseModelPattern("", allModels);
			expect(result.model).not.toBeNull();
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
		});

		test("pattern ending with colon treats empty suffix as invalid", () => {
			const result = parseModelPattern("sonnet:", allModels);
			// Empty string after colon is not a valid thinking level
			// So it tries to match "sonnet:" which won't match, then tries "sonnet"
			expect(result.model?.id).toBe("claude-sonnet-4-5");
			expect(result.warning).toContain("Invalid thinking level");
		});
	});

	describe("preference logic", () => {
		test("prefers most recently used model when multiple providers match", () => {
			const result = parseModelPattern("k2.5", allModels, {
				usageOrder: ["kimi-code/kimi-k2.5"],
			});
			expect(result.model?.provider).toBe("kimi-code");
		});

		test("falls back to deprioritizing openrouter when no usage data", () => {
			const result = parseModelPattern("k2.5", allModels, { usageOrder: [] });
			expect(result.model?.provider).toBe("kimi-code");
		});

		test("respects most recently used provider even if openrouter", () => {
			const result = parseModelPattern("k2.5", allModels, {
				usageOrder: ["openrouter/moonshotai/kimi-k2.5"],
			});
			expect(result.model?.provider).toBe("openrouter");
			expect(result.model?.id).toBe("moonshotai/kimi-k2.5");
		});
	});
});

describe("resolveModelRoleValue", () => {
	test("rejects disabling always-on Fable thinking clearly", () => {
		const result = resolveModelRoleValue("anthropic/fable:off", [fableModel]);
		expect(result.model?.id).toBe("claude-fable-5-1");
		expect(result.explicitThinkingLevel).toBe(true);
		expect(result.warning).toBe("Cannot disable thinking for anthropic/claude-fable-5-1");
	});

	test("resolves pi/<role>:<thinking> by expanding role alias before parsing thinking", () => {
		const settings = {
			getModelRole: (role: string) => (role === "smol" ? "openrouter/qwen/qwen3-coder:exacto" : undefined),
		} as NonNullable<Parameters<typeof resolveModelRoleValue>[2]>["settings"];

		const result = resolveModelRoleValue("pi/smol:high", allModels, { settings });

		expect(result.model?.provider).toBe("openrouter");
		expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
		expect(result.thinkingLevel).toBe(Effort.High);
		expect(result.explicitThinkingLevel).toBe(true);
	});

	test("resolves pi/default through configured default role alias", () => {
		const settings = {
			getModelRole: (role: string) => (role === "default" ? "openrouter/qwen/qwen3-coder:exacto" : undefined),
		} as NonNullable<Parameters<typeof resolveModelRoleValue>[2]>["settings"];

		const result = resolveModelRoleValue("pi/default", allModels, { settings });

		expect(result.model?.provider).toBe("openrouter");
		expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
		expect(result.thinkingLevel).toBeUndefined();
		expect(result.explicitThinkingLevel).toBe(false);
		expect(result.warning).toBeUndefined();
	});

	test("does not resolve exact codex role values to codex-spark via substring matching", () => {
		const providerQualified = resolveModelRoleValue("openai-codex/gpt-5.3-codex:xhigh", allModels);
		expect(providerQualified.model?.provider).toBe("openai-codex");
		expect(providerQualified.model?.id).toBe("gpt-5.3-codex");
		expect(providerQualified.thinkingLevel).toBe(Effort.XHigh);
		expect(providerQualified.explicitThinkingLevel).toBe(true);

		const idOnly = resolveModelRoleValue("gpt-5.3-codex:xhigh", allModels);
		expect(idOnly.model?.provider).toBe("openai-codex");
		expect(idOnly.model?.id).toBe("gpt-5.3-codex");
		expect(idOnly.thinkingLevel).toBe(Effort.XHigh);
		expect(idOnly.explicitThinkingLevel).toBe(true);
	});

	test("surfaces unsupported explicit thinking selectors without clamping", () => {
		const result = resolveModelRoleValue("anthropic/claude-sonnet-4-5:xhigh", allModels);

		expect(result.model?.provider).toBe("anthropic");
		expect(result.model?.id).toBe("claude-sonnet-4-5");
		expect(result.thinkingLevel).toBeUndefined();
		expect(result.explicitThinkingLevel).toBe(true);
		expect(result.warning).toContain("not supported");
	});
});
describe("resolveAgentModelPatterns", () => {
	test("falls back to the active session model when pi/task is unset", () => {
		const settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
		});

		const result = resolveAgentModelPatterns({
			agentModel: "pi/task",
			settings,
			activeModelPattern: "openai/gpt-4o",
		});

		expect(result).toEqual(["openai/gpt-4o"]);
	});

	test("uses the configured task role before falling back to the session model", () => {
		const settings = Settings.isolated({
			modelRoles: {
				default: "openai/gpt-4o",
				task: "anthropic/claude-sonnet-4-5:high",
			},
		});

		const result = resolveAgentModelPatterns({
			agentModel: "pi/task",
			settings,
			activeModelPattern: "openai/gpt-4o",
		});

		expect(result).toEqual(["anthropic/claude-sonnet-4-5:high"]);
	});
});

describe("resolveModelFromString", () => {
	test("falls back to pattern parsing for provider/model:thinking when strict provider+id miss", () => {
		const resolved = resolveModelFromString("openrouter/qwen/qwen3-coder:exacto:high", allModels);
		expect(resolved?.provider).toBe("openrouter");
		expect(resolved?.id).toBe("qwen/qwen3-coder:exacto");
	});

	test("treats colon-containing model IDs without thinking suffix as exact IDs", () => {
		const resolved = resolveModelFromString("openrouter/qwen/qwen3-coder:exacto", allModels);
		expect(resolved?.provider).toBe("openrouter");
		expect(resolved?.id).toBe("qwen/qwen3-coder:exacto");
	});
});

describe("restoreModelFromSession", () => {
	test("falls back from a removed Vertex Gemini 3.7 session to the Argon provider default", async () => {
		const vertexDefault = getBundledModel("google-vertex", "gemini-4-argon");
		if (!vertexDefault) throw new Error("Expected bundled Gemini 4 Argon");
		const available = [vertexDefault];

		const result = await restoreModelFromSession("google-vertex", "gemini-3.7-flash", undefined, false, {
			find: (provider: string, id: string) =>
				available.find(model => model.provider === provider && model.id === id),
			getAvailable: () => available,
			getApiKey: async () => "authorized-test-token",
		} as never);

		expect(result.model).toBe(vertexDefault);
		expect(result.fallbackMessage).toContain(
			"Could not restore model google-vertex/gemini-3.7-flash (model no longer exists). Using google-vertex/gemini-4-argon.",
		);
	});
});

describe("resolveModelOverride", () => {
	test("surfaces unsupported explicit off without silently accepting it", () => {
		const registry = {
			getAvailable: () => allModels,
		} as Parameters<typeof resolveModelOverride>[1];

		const result = resolveModelOverride(["sonnet:off"], registry);

		expect(result.model?.id).toBe("claude-sonnet-4-5");
		expect(result.thinkingLevel).toBeUndefined();
		expect(result.explicitThinkingLevel).toBe(true);
		expect(result.warning).toContain("Cannot disable thinking");
	});

	test("resolves colon-containing model IDs with appended thinking suffix", () => {
		const registry = {
			getAvailable: () => allModels,
		} as Parameters<typeof resolveModelOverride>[1];

		const result = resolveModelOverride(["openrouter/qwen/qwen3-coder:exacto:high"], registry);

		expect(result.model?.provider).toBe("openrouter");
		expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
		expect(result.thinkingLevel).toBe(Effort.High);
		expect(result.explicitThinkingLevel).toBe(true);
	});
});
describe("resolveCliModel", () => {
	test.each(["fable", "anthropic/fable"])("resolves %s deterministically to Anthropic Fable 5.1", selector => {
		const fable5 = getBundledModel("anthropic", "claude-fable-5");
		const proxyFable = { ...fableModel, provider: "proxy" };
		const registry = {
			getAll: () => [fable5, fableModel, proxyFable],
			getAvailable: () => [fable5, fableModel, proxyFable],
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({ cliModel: selector, modelRegistry: registry });

		expect(result.error).toBeUndefined();
		expect(result.model?.provider).toBe("anthropic");
		expect(result.model?.id).toBe("claude-fable-5-1");
		expect(result.selector).toBe("anthropic/claude-fable-5-1");
	});

	test("keeps explicit Fable 5 selection", () => {
		const fable5 = getBundledModel("anthropic", "claude-fable-5");
		const registry = {
			getAll: () => [fable5, fableModel],
			getAvailable: () => [fable5, fableModel],
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		expect(resolveCliModel({ cliModel: "anthropic/claude-fable-5", modelRegistry: registry }).model?.id).toBe(
			"claude-fable-5",
		);
	});

	test("resolves --model provider/id without --provider", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliModel: "openai/gpt-4o",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.provider).toBe("openai");
		expect(result.model?.id).toBe("gpt-4o");
	});

	test("resolves fuzzy patterns within an explicit provider", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliProvider: "openai",
			cliModel: "4o",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.provider).toBe("openai");
		expect(result.model?.id).toBe("gpt-4o");
	});

	test("resolves an available provider-qualified model with a thinking suffix", () => {
		const model = { ...mockModels[0]!, provider: "litellm", id: "gpt-6.1-sol" };
		const registry = {
			getAll: () => [model],
			getAvailable: () => [model],
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];
		const result = resolveCliModel({ cliModel: "litellm/gpt-6.1-sol:medium", modelRegistry: registry });
		expect(result.error).toBeUndefined();
		expect(result.model?.id).toBe("gpt-6.1-sol");
		expect(result.model?.provider).toBe("litellm");
		expect(result.thinkingLevel).toBe(Effort.Medium);
	});

	test("rejects a provider-qualified thinking suffix when the model lacks authorization", () => {
		const model = { ...mockModels[0]!, provider: "litellm", id: "gpt-6.1-sol" };
		const registry = {
			getAll: () => [model],
			getAvailable: () => [],
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];
		const result = resolveCliModel({ cliModel: "litellm/gpt-6.1-sol:medium", modelRegistry: registry });
		expect(result.model).toBeUndefined();
		expect(result.error).toBe(
			'Run xcsh models audit --provider litellm --model "gpt-6.1-sol" to qualify the current gateway route.',
		);
	});

	test("reports an exact unavailable model instead of remapping it to a fuzzy provider match", () => {
		const registry = {
			getAll: () => mockCodexOverlapModels,
			getAvailable: () => [mockCodexOverlapModels[1]!],
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliProvider: "openai-codex",
			cliModel: "gpt-5.3-codex",
			modelRegistry: registry,
		});

		expect(result.model).toBeUndefined();
		expect(result.error).toBe(
			'Model "openai-codex/gpt-5.3-codex" is unavailable. Configure or sign in to provider "openai-codex".',
		);
	});

	test("supports --model <pattern>:<thinking> (without explicit --thinking)", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliModel: "sonnet:high",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.id).toBe("claude-sonnet-4-5");
		expect(result.thinkingLevel).toBe(Effort.High);
	});

	test("prefers exact model id match over provider inference (OpenRouter-style ids)", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliModel: "openai/gpt-4o:extended",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.provider).toBe("openrouter");
		expect(result.model?.id).toBe("openai/gpt-4o:extended");
	});

	test("does not strip invalid :suffix as thinking level in --model (fail fast)", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliProvider: "openai",
			cliModel: "gpt-4o:extended",
			modelRegistry: registry,
		});

		expect(result.model).toBeUndefined();
		expect(result.error).toContain("not found");
	});

	test("returns a clear error when there are no models", () => {
		const registry = {
			getAll: () => [],
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliProvider: "openai",
			cliModel: "gpt-4o",
			modelRegistry: registry,
		});

		expect(result.model).toBeUndefined();
		expect(result.error).toContain("No models available");
	});

	test("resolves provider-prefixed fuzzy patterns (openrouter/qwen -> openrouter model)", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliModel: "openrouter/qwen",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.provider).toBe("openrouter");
		expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
	});

	test("prefers decomposed provider+id over flat id match when ambiguous", () => {
		// Simulates the zai/glm-5 bug: vercel-ai-gateway has id="zai/glm-5",
		// zai has id="glm-5". Input "zai/glm-5" should resolve to provider=zai.
		const ambiguousModels: Model<"anthropic-messages">[] = [
			{
				id: "zai/glm-5",
				name: "GLM-5 (Vercel)",
				api: "anthropic-messages",
				provider: "vercel-ai-gateway",
				baseUrl: "https://vercel.ai",
				reasoning: false,
				input: ["text"],
				cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
				contextWindow: 128000,
				maxTokens: 4096,
			},
			{
				id: "glm-5",
				name: "GLM-5",
				api: "anthropic-messages",
				provider: "zai",
				baseUrl: "https://api.z.ai",
				reasoning: false,
				input: ["text"],
				cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
				contextWindow: 128000,
				maxTokens: 4096,
			},
		];
		const registry = {
			getAll: () => ambiguousModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliModel: "zai/glm-5",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.provider).toBe("zai");
		expect(result.model?.id).toBe("glm-5");
	});

	test("resolves a bare selector only when exactly one matching provider is usable", () => {
		const anthropic = mockModels[0];
		const litellm = { ...anthropic, provider: "litellm" };
		const registry = {
			getAll: () => [anthropic, litellm],
			getAvailable: () => [anthropic],
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({ cliModel: anthropic.id, modelRegistry: registry });

		expect(result.error).toBeUndefined();
		expect(result.selector).toBe(`anthropic/${anthropic.id}`);
	});

	test("rejects an ambiguous bare selector with qualified choices", () => {
		const anthropic = mockModels[0];
		const litellm = { ...anthropic, provider: "litellm" };
		const registry = {
			getAll: () => [anthropic, litellm],
			getAvailable: () => [anthropic, litellm],
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({ cliModel: anthropic.id, modelRegistry: registry });

		expect(result.model).toBeUndefined();
		expect(result.error).toContain("is ambiguous");
		expect(result.error).toContain(`anthropic/${anthropic.id}`);
		expect(result.error).toContain(`litellm/${anthropic.id}`);
		expect(result.deferToExtensions).toBeFalsy();
	});

	test("does not treat a stale cached implicit runtime as a usable bare-selector match", () => {
		const anthropic = mockModels[0];
		const staleLocal = { ...anthropic, provider: "lm-studio" };
		const registry = {
			getAll: () => [anthropic, staleLocal],
			getAvailable: () => [anthropic, staleLocal],
			getProviderAccessState: (provider: string) => ({
				provider,
				configured: provider === "anthropic",
				status: provider === "anthropic" ? "configured-unverified" : "unconfigured",
				catalogFreshness: provider === "anthropic" ? "none" : "stale",
				selectable: provider === "anthropic",
			}),
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({ cliModel: anthropic.id, modelRegistry: registry });

		expect(result.error).toBeUndefined();
		expect(result.selector).toBe(`anthropic/${anthropic.id}`);
	});

	test("rejects a fuzzy bare selector when more than one usable provider matches", () => {
		const anthropic = { ...mockModels[0], id: "claude-sonnet-4-5" };
		const litellm = { ...anthropic, provider: "litellm", id: "claude-sonnet-4-5-proxy" };
		const registry = {
			getAll: () => [anthropic, litellm],
			getAvailable: () => [anthropic, litellm],
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({ cliModel: "sonnet-4", modelRegistry: registry });

		expect(result.model).toBeUndefined();
		expect(result.error).toBe(
			'Model "sonnet-4" is ambiguous. Use a qualified selector: anthropic/claude-sonnet-4-5, litellm/claude-sonnet-4-5-proxy.',
		);
		expect(result.deferToExtensions).toBeFalsy();
	});

	test("rejects a fully qualified selector when that provider is unavailable", () => {
		const registry = {
			getAll: () => allModels,
			getAvailable: () => allModels.filter(model => model.provider !== "anthropic"),
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({ cliModel: "anthropic/claude-sonnet-4-5", modelRegistry: registry });

		expect(result.model).toBeUndefined();
		expect(result.error).toBe(
			'Model "anthropic/claude-sonnet-4-5" is unavailable. Configure or sign in to provider "anthropic".',
		);
		expect(result.deferToExtensions).toBeFalsy();
	});

	test("defers only an unknown bare selector for extension registration", () => {
		const registry = {
			getAll: () => allModels,
			getAvailable: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({ cliModel: "extension-model", modelRegistry: registry });

		expect(result.model).toBeUndefined();
		expect(result.deferToExtensions).toBe(true);
	});
});

describe("parseModelString", () => {
	test("parses standard provider/id format", () => {
		const result = parseModelString("anthropic/claude-sonnet-4-5");
		expect(result).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5" });
	});

	test("returns undefined for strings without a slash", () => {
		expect(parseModelString("claude-sonnet-4-5")).toBeUndefined();
		expect(parseModelString("")).toBeUndefined();
		expect(parseModelString("sonnet:high")).toBeUndefined();
	});

	test("returns undefined for strings starting with slash", () => {
		expect(parseModelString("/claude-sonnet-4-5")).toBeUndefined();
	});

	describe("thinking level suffix extraction", () => {
		test("extracts valid thinking level from provider/id:level", () => {
			const result = parseModelString("anthropic/claude-sonnet-4-5:high");
			expect(result).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5", thinkingLevel: Effort.High });
		});

		test("extracts all valid thinking levels", () => {
			const levels = ["off", Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] as const;
			for (const level of levels) {
				const result = parseModelString(`anthropic/claude-sonnet-4-5:${level}`);
				expect(result?.id).toBe("claude-sonnet-4-5");
				expect(result?.thinkingLevel).toBe(level);
			}
		});

		test("does NOT strip invalid suffix — treats it as part of model ID", () => {
			const result = parseModelString("openrouter/qwen/qwen3-coder:exacto");
			expect(result).toEqual({ provider: "openrouter", id: "qwen/qwen3-coder:exacto" });
		});

		test("handles model ID with colon followed by valid thinking level", () => {
			// e.g. "openrouter/qwen/qwen3-coder:exacto:high" — last colon is thinking level
			const result = parseModelString("openrouter/qwen/qwen3-coder:exacto:high");
			expect(result).toEqual({
				provider: "openrouter",
				id: "qwen/qwen3-coder:exacto",
				thinkingLevel: Effort.High,
			});
		});

		test("does not extract thinking level from model ID with invalid suffix", () => {
			const result = parseModelString("openrouter/openai/gpt-4o:extended");
			// :extended is not a valid thinking level, so it stays as part of the ID
			expect(result).toEqual({ provider: "openrouter", id: "openai/gpt-4o:extended" });
		});

		test("handles empty suffix after colon", () => {
			const result = parseModelString("anthropic/claude-sonnet-4-5:");
			// Empty string is not a valid thinking level, so colon stays as part of ID
			expect(result).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5:" });
		});
	});
});

describe("expandRoleAlias", () => {
	test("expands pi/vision to configured vision role", () => {
		const settings = Settings.isolated();
		settings.setModelRole("vision", "openai/gpt-4o");

		expect(expandRoleAlias("pi/vision", settings)).toBe("openai/gpt-4o");
	});

	test("keeps pi/vision alias when vision role is unset", () => {
		const settings = Settings.isolated();
		settings.setModelRole("default", "anthropic/claude-sonnet-4-5");

		expect(expandRoleAlias("pi/vision", settings)).toBe("pi/vision");
	});
});

describe("six-tier fixture selectors", () => {
	test("resolves each exact provider/model pair without crossing fixture providers", () => {
		const fixtures = [
			{ provider: "fixture-gpt", id: "sol-tier" },
			{ provider: "fixture-gpt", id: "terra-tier" },
			{ provider: "fixture-gpt", id: "luna-tier" },
			{ provider: "fixture-anthropic", id: "haiku-tier" },
			{ provider: "fixture-anthropic", id: "sonnet-tier" },
			{ provider: "fixture-anthropic", id: "opus-tier" },
		];
		const models = fixtures.map((fixture, index) => ({
			...mockModels[index % mockModels.length],
			...fixture,
			name: fixture.id,
		}));

		for (const fixture of fixtures) {
			expect(resolveProviderModelReference(fixture.provider, fixture.id, models)).toMatchObject(fixture);
		}
		expect(resolveProviderModelReference("fixture-gpt", "opus-tier", models)).toBeUndefined();
	});
});
