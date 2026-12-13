import { enrichCloudflareModel } from "./providers/cloudflare-route";
import { resolveOpenAICompat } from "./providers/openai-completions-compat";
import { SOL_API_COST, SOL_API_THINKING, SOL_MODEL_ID } from "./sol-model";
import type { Api, Model as ApiModel, ThinkingConfig } from "./types";

/**
 * User-facing thinking levels, ordered least to most intensive.
 *
 * `Minimal` is xcsh-only — no provider accepts it on the wire (Anthropic rejects
 * it with `output_config.effort: Input should be 'low', 'medium', 'high', 'xhigh'
 * or 'max'`), so every mapper must translate it down.
 */
export const enum Effort {
	Minimal = "minimal",
	Low = "low",
	Medium = "medium",
	High = "high",
	XHigh = "xhigh",
	Max = "max",
	Ultra = "ultra",
}

/** Public reasoning preset enum. `none` is distinct from inheriting the provider default. */
export const ReasoningEffort = {
	None: "none",
	Minimal: Effort.Minimal,
	Low: Effort.Low,
	Medium: Effort.Medium,
	High: Effort.High,
	XHigh: Effort.XHigh,
	Max: Effort.Max,
	Ultra: Effort.Ultra,
} as const;
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

/**
 * Anthropic's `output_config.effort` enum, verbatim. Authority is the API's own
 * validation error: `Input should be 'low', 'medium', 'high', 'xhigh' or 'max'`.
 * Deliberately excludes xcsh's `minimal`, which the API rejects.
 */
export type AnthropicAdaptiveEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** Effort levels for providers whose wire enum stops at `xhigh` (no `max`). */
export type EffortThroughXHigh = "minimal" | "low" | "medium" | "high" | "xhigh";

/**
 * Clamp an effort to a provider whose wire enum has no `max` (OpenAI-compat
 * reasoning_effort, GitLab Duo, Kimi, Synthetic, …). `requireSupportedEffort`
 * already keeps `Max` out of those providers at runtime — because their
 * supported-effort lists exclude it — but the wire types can't prove that, and
 * clamping is the safe direction if a caller bypasses the range check.
 */
export function clampEffortThroughXHigh(effort: Effort): EffortThroughXHigh {
	return effort === Effort.Max || effort === Effort.Ultra ? Effort.XHigh : effort;
}

/** Order is load-bearing: `indexOf` drives expandEffortRange/requireSupportedEffort. */
export const THINKING_EFFORTS: readonly Effort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
	Effort.Ultra,
];

export const REASONING_EFFORTS: readonly ReasoningEffort[] = [ReasoningEffort.None, ...THINKING_EFFORTS];

const EFFORT_DESCRIPTIONS: Readonly<Record<ReasoningEffort, string>> = {
	[ReasoningEffort.None]: "No reasoning",
	[ReasoningEffort.Minimal]: "Very brief reasoning",
	[ReasoningEffort.Low]: "Light reasoning",
	[ReasoningEffort.Medium]: "Balanced reasoning",
	[ReasoningEffort.High]: "Deep reasoning",
	[ReasoningEffort.XHigh]: "Very deep reasoning",
	[ReasoningEffort.Max]: "Maximum reasoning",
	[ReasoningEffort.Ultra]: "Maximum reasoning with automatic task delegation",
};

/** Build explicit metadata for custom models and programmatic registries. */
export function createThinkingConfig(
	supportedLevels: readonly ReasoningEffort[],
	mode: ThinkingConfig["mode"] = "effort",
	defaultLevel: ReasoningEffort = supportedLevels.includes(ReasoningEffort.Medium)
		? ReasoningEffort.Medium
		: supportedLevels[0]!,
): ThinkingConfig {
	if (supportedLevels.length === 0 || !supportedLevels.includes(defaultLevel)) {
		throw new Error("Thinking metadata requires supported levels and an exact supported default");
	}
	return {
		mode,
		defaultLevel,
		supportedLevels: supportedLevels.map(effort => ({ effort, description: EFFORT_DESCRIPTIONS[effort] })),
	};
}

const DEFAULT_REASONING_EFFORTS: readonly Effort[] = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
const DEFAULT_REASONING_EFFORTS_WITH_XHIGH: readonly Effort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
];
/**
 * Anthropic 4.6+/5-era range. These models accept the full API enum, including
 * `xhigh` (Anthropic's recommended setting for coding/agentic work) and `max`.
 */
const ANTHROPIC_ADAPTIVE_EFFORTS: readonly Effort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
];
/**
 * Anthropic Messages API versions MEASURED to accept the full adaptive enum
 * (`xhigh` and `max`) with no fallback chain to be capped against.
 *
 * Probed 2026-07-30 against the live gateway with a bogus control value, which
 * was rejected everywhere — so the accepts mean something (#2630).
 *
 * Adding a version here without a probe is the defect this set exists to
 * prevent: an unprobed model must fail closed to DEFAULT_REASONING_EFFORTS.
 */
const ANTHROPIC_EXTENDED_EFFORT_MODELS: ReadonlySet<string> = new Set([
	"fable-5.0",
	"fable-5.1",
	"opus-5.0",
	"opus-5.5",
	"sonnet-5.0",
]);
const ANTHROPIC_OPUS_55_EFFORTS: readonly Effort[] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];

const GEMINI_3_PRO_EFFORTS: readonly Effort[] = [Effort.Low, Effort.Medium, Effort.High];
const GEMINI_3_FLASH_EFFORTS: readonly Effort[] = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
const GPT_5_2_PLUS_EFFORTS: readonly Effort[] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
const GPT_5_1_CODEX_MINI_EFFORTS: readonly Effort[] = [Effort.Medium, Effort.High];
const CLOUDFLARE_AI_GATEWAY_BASE_URL = "https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic";

type SemVer = {
	major: number;
	minor: number;
	patch: number;
};

type GeminiKind = "pro" | "flash";
type AnthropicKind = "fable" | "opus" | "sonnet" | "haiku";
type OpenAIVariant = "base" | "codex" | "codex-max" | "codex-mini" | "codex-spark" | "mini" | "max" | "nano";

const CODEX_GPT_5_4_PRIORITY_BY_VARIANT: Partial<Record<OpenAIVariant, number>> = {
	base: 0,
	mini: 1,
	nano: 2,
};

interface GeminiModel {
	family: "gemini";
	kind: GeminiKind;
	version: SemVer;
}

interface AnthropicModel {
	family: "anthropic";
	kind: AnthropicKind;
	version: SemVer;
}

interface OpenAIModel {
	family: "openai";
	variant: OpenAIVariant;
	version: SemVer;
}

interface UnknownModel {
	family: "unknown";
	id: string;
}

type ParsedModel = GeminiModel | AnthropicModel | OpenAIModel | UnknownModel;

/**
 * Static fallback model injected when Cloudflare AI Gateway discovery
 * returns no results. Ensures the provider always has at least one usable
 * model entry in the catalog.
 */
export const CLOUDFLARE_FALLBACK_MODEL: ApiModel<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "cloudflare-ai-gateway",
	baseUrl: CLOUDFLARE_AI_GATEWAY_BASE_URL,
	reasoning: true,
	input: ["text", "image"],
	cost: {
		input: 3,
		output: 15,
		cacheRead: 0.3,
		cacheWrite: 3.75,
	},
	contextWindow: 200000,
	maxTokens: 64000,
};

/**
 * Returns a copy of the model with canonical thinking metadata attached.
 *
 * This helper belongs to catalog enrichment only. Runtime consumers should
 * trust `model.thinking` and avoid inferring capabilities on demand.
 */
export function enrichModelThinking<TApi extends Api>(model: ApiModel<TApi>): ApiModel<TApi> {
	model = enrichCloudflareModel(model);
	if (
		model.provider === "baseten" &&
		["zai-org/GLM-5.2", "zai-org/GLM-5.2-Fast", "moonshotai/Kimi-K2.6"].includes(model.id)
	) {
		model = { ...model };
		applyGeneratedModelPolicy(model);
	}
	const normalizedThinking = normalizeThinkingConfig(model.thinking);
	if (!model.reasoning) {
		return normalizedThinking === undefined && model.thinking === undefined
			? model
			: { ...model, thinking: undefined };
	}

	const thinking = normalizedThinking ?? inferModelThinking(model);
	if (thinkingsEqual(normalizedThinking, thinking)) {
		return model;
	}
	return { ...model, thinking };
}

/**
 * Returns a copy of the model with thinking metadata recomputed from the
 * canonical rules, replacing any existing `thinking`.
 */
export function refreshModelThinking<TApi extends Api>(model: ApiModel<TApi>): ApiModel<TApi> {
	if (!model.reasoning) {
		const normalizedThinking = normalizeThinkingConfig(model.thinking);
		return normalizedThinking === undefined && model.thinking === undefined
			? model
			: { ...model, thinking: undefined };
	}
	return { ...model, thinking: inferModelThinking(model) };
}

/**
 * Apply upstream metadata corrections to a mutable array of models.
 *
 * Each model is first normalized through `refreshModelThinking()` so generated
 * catalogs keep canonical thinking metadata and policy fixes in one pass.
 */
export function applyGeneratedModelPolicies(
	models: ApiModel<Api>[],
	options: { preserveDiscoveredThinking?: boolean } = {},
): void {
	for (let index = 0; index < models.length; index++) {
		const source = models[index]!;
		// Subscription discovery is authoritative for the effort enum. Re-inferring
		// it from a model family can add values rejected by the backing model.
		const model =
			options.preserveDiscoveredThinking &&
			(source.api === "openai-codex-responses" || source.thinking !== undefined)
				? enrichModelThinking(source)
				: refreshModelThinking(source);
		applyGeneratedModelPolicy(model);
		models[index] = enrichCloudflareModel(model);
	}
}

/**
 * Link `-spark` model variants to their base models for context promotion.
 *
 * When a spark model's context is exhausted, the agent can promote to the
 * corresponding full model. This sets `contextPromotionTarget` on each
 * spark variant that has a matching base model.
 */
export function linkSparkPromotionTargets(models: ApiModel<Api>[]): void {
	for (const candidate of models) {
		const parsedCandidate = parseKnownModel(candidate.id);
		if (parsedCandidate.family !== "openai" || parsedCandidate.variant !== "codex-spark") continue;
		const baseId = candidate.id.slice(0, -"-spark".length);
		const fallback = models.find(
			model => model.provider === candidate.provider && model.api === candidate.api && model.id === baseId,
		);
		if (!fallback) continue;
		candidate.contextPromotionTarget = `${fallback.provider}/${fallback.id}`;
	}
}

/**
 * Returns supported thinking efforts from canonical model rules constrained by
 * explicit model metadata.
 *
 * @throws Error when a reasoning-capable model is missing thinking metadata
 */
export function getSupportedEfforts<TApi extends Api>(model: ApiModel<TApi>): readonly Effort[] {
	return getSupportedReasoningEfforts(model).filter((effort): effort is Effort => effort !== ReasoningEffort.None);
}

/** Returns the exact service-advertised list, including an explicit `none` preset. */
export function getSupportedReasoningEfforts<TApi extends Api>(model: ApiModel<TApi>): readonly ReasoningEffort[] {
	if (!model.reasoning) {
		return [];
	}
	if (!model.thinking) {
		throw new Error(`Model ${model.provider}/${model.id} is missing thinking metadata`);
	}
	return model.thinking.supportedLevels.map(level => level.effort);
}

export function requireSupportedReasoningEffort<TApi extends Api>(
	model: ApiModel<TApi>,
	effort: ReasoningEffort,
): ReasoningEffort {
	const levels = getSupportedReasoningEfforts(model);
	if (!levels.includes(effort)) {
		throw new Error(
			`Reasoning effort ${effort} is not supported by ${model.provider}/${model.id}. Supported efforts: ${levels.join(", ")}`,
		);
	}
	return effort;
}

/**
 * Clamps a requested thinking level against explicit model metadata.
 *
 * Non-reasoning models always resolve to `undefined`.
 */
export function clampThinkingLevelForModel<TApi extends Api>(
	model: ApiModel<TApi> | undefined,
	requested: Effort | undefined,
): Effort | undefined {
	if (!model) {
		return requested;
	}
	if (!model.reasoning || requested === undefined) {
		return undefined;
	}

	const levels = getSupportedEfforts(model);
	if (levels.includes(requested)) {
		return requested;
	}

	throw new Error(
		`Thinking effort ${requested} is not supported by ${model.provider}/${model.id}. Supported efforts: ${levels.join(", ")}`,
	);
}

export function requireSupportedEffort<TApi extends Api>(model: ApiModel<TApi>, effort: Effort): Effort {
	if (!model.reasoning) {
		throw new Error(`Model ${model.provider}/${model.id} does not support thinking`);
	}
	const levels = getSupportedEfforts(model);
	if (!levels.includes(effort)) {
		throw new Error(
			`Thinking effort ${effort} is not supported by ${model.provider}/${model.id}. Supported efforts: ${levels.join(", ")}`,
		);
	}
	return effort;
}

/** Maps a normalized thinking effort to Google's `thinkingLevel` enum values. */
export function mapEffortToGoogleThinkingLevel<TApi extends Api>(
	model: ApiModel<TApi>,
	effort: Effort,
): "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH" {
	switch (requireSupportedEffort(model, effort)) {
		case Effort.Minimal:
			return "MINIMAL";
		case Effort.Low:
			return "LOW";
		case Effort.Medium:
			return "MEDIUM";
		case Effort.XHigh:
			return "XHIGH";
		case Effort.High:
		case Effort.Max:
		case Effort.Ultra:
			return "HIGH";
	}
}

/**
 * Maps a normalized thinking effort to Anthropic adaptive effort values.
 *
 * The API enum is `low | medium | high | xhigh | max` (per its own validation
 * error). `Minimal` has no wire equivalent and is translated down to `low` —
 * sending `"minimal"` is a 400.
 */
export function mapEffortToAnthropicAdaptiveEffort<TApi extends Api>(
	model: ApiModel<TApi>,
	effort: Effort,
): AnthropicAdaptiveEffort {
	switch (requireSupportedEffort(model, effort)) {
		case Effort.Minimal:
		case Effort.Low:
			return "low";
		case Effort.Medium:
			return "medium";
		case Effort.High:
			return "high";
		case Effort.XHigh:
			return "xhigh";
		case Effort.Max:
		case Effort.Ultra:
			return "max";
	}
}

function applyGeneratedModelPolicy(model: ApiModel<Api>): void {
	if (model.provider === "fireworks") {
		const completion = model.id.includes("glm-") || model.id.includes("kimi-k3");
		model.api = completion ? "openai-completions" : "anthropic-messages";
		model.baseUrl = model.baseUrl.replace(/\/v1\/?$/, "") + (completion ? "/v1" : "");
		model.compat = {
			...model.compat,
			supportsStore: false,
			supportsDeveloperRole: false,
			sendSessionAffinityHeaders: true,
			...(!completion ? { allowEmptySignature: true, supportsCacheControlOnTools: false } : {}),
		} as ApiModel<Api>["compat"];
		if (!completion && model.compat?.forceAdaptiveThinking && model.thinking)
			model.thinking = { ...model.thinking, mode: "anthropic-adaptive" };
	}
	if (model.provider === "xai") model.api = "openai-responses";
	if (model.provider === "xiaomi" && /api\.xiaomimimo\.com/.test(model.baseUrl)) {
		model.api = "openai-completions";
		model.baseUrl = model.baseUrl.replace(/\/anthropic\/?$/, "/v1");
	}
	if (
		model.provider === "baseten" &&
		["zai-org/GLM-5.2", "zai-org/GLM-5.2-Fast", "moonshotai/Kimi-K2.6"].includes(model.id)
	) {
		const glm = model.id.startsWith("zai-org/GLM-5.2");
		model.compat = {
			...model.compat,
			thinkingFormat: "baseten",
			supportsReasoningEffort: glm,
			supportsStore: false,
			supportsDeveloperRole: false,
			maxTokensField: "max_tokens",
			sendSessionAffinityHeaders: true,
			chatTemplateArgs: { enable_thinking: { $var: "thinking.enabled" } },
		} as ApiModel<Api>["compat"];
		model.thinking = {
			mode: "effort",
			defaultLevel: "high",
			supportedLevels: (glm ? [Effort.High, Effort.Max] : [Effort.High]).map(effort => ({
				effort,
				description: EFFORT_DESCRIPTIONS[effort],
			})),
		};
		if (glm) model.input = ["text"];
	}
	if (model.provider === "ant-ling" && model.id.startsWith("Ring-")) {
		model.thinking = {
			mode: "effort",
			defaultLevel: "high",
			supportedLevels: [
				{ effort: "high", description: "Deep reasoning" },
				{ effort: "xhigh", description: "Very deep reasoning" },
			],
		};
		model.compat = {
			...model.compat,
			thinkingFormat: "ant-ling",
			supportsReasoningEffort: false,
		} as ApiModel<Api>["compat"];
	}
	if (model.provider === "mistral") model.api = "mistral-conversations";
	const parsedModel = parseKnownModel(model.id);
	if (parsedModel.family === "anthropic") {
		applyAnthropicCatalogPolicy(model, parsedModel);
	}
	if (parsedModel.family === "openai") {
		applyOpenAICatalogPolicy(model, parsedModel);
	}
}

function applyAnthropicCatalogPolicy(model: ApiModel<Api>, parsedModel: AnthropicModel): void {
	if (model.provider === "anthropic" && parsedModel.kind === "opus" && semverEqual(parsedModel.version, "5.5")) {
		model.name = "Claude Opus 5.5";
		model.input = ["text", "image"];
		model.cost = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
		model.contextWindow = 1_000_000;
		model.maxTokens = 128_000;
	}
	// Claude Opus 4.5: models.dev reports 3x the correct cache pricing.
	if (model.provider === "anthropic" && parsedModel.kind === "opus" && semverEqual(parsedModel.version, "4.5")) {
		model.cost.cacheRead = 0.5;
		model.cost.cacheWrite = 6.25;
	}

	// Bedrock Opus 4.6: upstream metadata is stale for cache pricing and context.
	if (model.provider === "amazon-bedrock" && parsedModel.kind === "opus" && semverEqual(parsedModel.version, "4.6")) {
		model.cost.cacheRead = 0.5;
		model.cost.cacheWrite = 6.25;
		model.contextWindow = 1000000;
		model.maxTokens = 128000;
	}
}

function applyOpenAICatalogPolicy(model: ApiModel<Api>, parsedModel: OpenAIModel): void {
	if (model.id === SOL_MODEL_ID) {
		model.name = "GPT-6.1 Sol";
		if (model.provider === "openai")
			model.compat = {
				supportsExplicitPromptCacheMode: true,
				supportsAdditionalTools: true,
				supportsToolSearch: true,
				supportsOpenAIGrammarTools: true,
				supportsCachedReasoningUpdates: true,
				...model.compat,
			} as ApiModel<Api>["compat"];
		model.input = ["text", "image"];
		model.maxInputTokens = Math.min(model.maxInputTokens ?? 922_000, 922_000);
		model.maxTokens = Math.min(model.maxTokens, 128_000);
		if (model.provider === "openai") {
			model.api = "openai-responses";
			model.contextWindow = 1_050_000;
			model.cost = SOL_API_COST;
		}
	}
	// The ChatGPT Codex subscription transport defaults to the lower-cost
	// short-context tier. The coding-agent registry can opt Luna and Sol into
	// their full published window without changing generated catalog defaults.
	if (model.provider === "openai-codex" && /^gpt-6-(?:astra|luna|sol)$/.test(model.id)) {
		model.contextWindow = 272000;
		model.maxTokens = 128000;
		model.input = ["text", "image"];
		if (model.id === "gpt-6-luna") {
			model.cost = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };
		} else if (model.id === "gpt-6-sol") {
			model.cost = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 };
		}
	}

	// LiteLLM's GPT-5.6 Sol route accepts image input, but upstream catalog
	// metadata currently reports text only. Keep this correction exact so other
	// providers and GPT-5.6 variants retain their advertised capabilities.
	if (model.provider === "litellm" && model.id === "gpt-5.6-sol") {
		model.input = ["text", "image"];
	}

	// Codex models: 400K figure includes output budget; input window is 272K.
	if (parsedModel.variant.startsWith("codex") && parsedModel.variant !== "codex-spark") {
		model.contextWindow = 272000;
		return;
	}
	// GPT-5.4 mini/nano use plain OpenAI IDs on the Codex transport, but Codex still
	// enforces the lower prompt budget for these variants. Codex discovery can also
	// report inconsistent priorities for the GPT-5.4 family, so normalize by parsed
	// variant instead of special-casing raw model ids.
	if (model.api === "openai-codex-responses" && semverEqual(parsedModel.version, "5.4")) {
		const normalizedPriority = CODEX_GPT_5_4_PRIORITY_BY_VARIANT[parsedModel.variant];
		if (normalizedPriority !== undefined) {
			model.priority = normalizedPriority;
		}
		if (parsedModel.variant === "mini" || parsedModel.variant === "nano") {
			model.contextWindow = 272000;
		}
	}
}

function inferModelThinking<TApi extends Api>(model: ApiModel<TApi>): ThinkingConfig {
	const parsedModel = parseKnownModel(model.id);
	const efforts = inferSupportedEfforts(parsedModel, model);
	if (efforts.length === 0) {
		throw new Error(`Model ${model.provider}/${model.id} resolved to no thinking presets`);
	}
	const thinking: ThinkingConfig = {
		mode: inferThinkingControlMode(model, parsedModel),
		supportedLevels: efforts.map(effort => ({ effort, description: EFFORT_DESCRIPTIONS[effort] })),
		defaultLevel: efforts.includes(ReasoningEffort.Medium) ? ReasoningEffort.Medium : efforts[0]!,
	};
	if (parsedModel.family === "anthropic" && parsedModel.kind === "fable") {
		thinking.defaultLevel = Effort.High;
	}
	if (
		model.provider === "google-vertex" &&
		parsedModel.family === "gemini" &&
		!model.id.toLowerCase().includes("lite")
	) {
		thinking.defaultLevel = Effort.High;
	}
	return thinking;
}

function normalizeThinkingConfig(thinking: ThinkingConfig | undefined): ThinkingConfig | undefined {
	if (!thinking || !Array.isArray(thinking.supportedLevels) || thinking.supportedLevels.length === 0) {
		return undefined;
	}
	const supportedLevels = thinking.supportedLevels.filter(
		(level, index, levels) =>
			REASONING_EFFORTS.includes(level.effort) && levels.findIndex(value => value.effort === level.effort) === index,
	);
	if (supportedLevels.length === 0 || !supportedLevels.some(level => level.effort === thinking.defaultLevel)) {
		return undefined;
	}
	return { ...thinking, supportedLevels };
}

function thinkingsEqual(left: ThinkingConfig | undefined, right: ThinkingConfig | undefined): boolean {
	if (left === right) return true;
	if (!left || !right) return false;
	return (
		left.mode === right.mode &&
		left.defaultLevel === right.defaultLevel &&
		left.supportedLevels.length === right.supportedLevels.length &&
		left.supportedLevels.every(
			(level, index) =>
				level.effort === right.supportedLevels[index]?.effort &&
				level.description === right.supportedLevels[index]?.description,
		)
	);
}

function inferSupportedEfforts<TApi extends Api>(
	parsedModel: ParsedModel,
	model: ApiModel<TApi>,
): readonly ReasoningEffort[] {
	switch (parsedModel.family) {
		case "openai":
			return inferOpenAISupportedEfforts(parsedModel, model);
		case "gemini":
			return inferGeminiSupportedEfforts(parsedModel);
		case "anthropic":
			return inferAnthropicSupportedEfforts(parsedModel, model);
		case "unknown":
			return inferFallbackEfforts(model);
	}
}

function inferOpenAISupportedEfforts<TApi extends Api>(
	model: OpenAIModel,
	catalogModel: ApiModel<TApi>,
): readonly ReasoningEffort[] {
	if (catalogModel.id === SOL_MODEL_ID) return SOL_API_THINKING.supportedLevels.map(level => level.effort);
	if (semverGte(model.version, "5.6") && catalogModel.api === "openai-codex-responses") {
		return [ReasoningEffort.None, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
	}
	if (model.variant === "codex-mini" && semverEqual(model.version, "5.1")) {
		return GPT_5_1_CODEX_MINI_EFFORTS;
	}
	if (semverGte(model.version, "5.2")) {
		return GPT_5_2_PLUS_EFFORTS;
	}
	return DEFAULT_REASONING_EFFORTS;
}

function inferGeminiSupportedEfforts(model: GeminiModel): readonly Effort[] {
	if (!semverGte(model.version, "3.0")) {
		return DEFAULT_REASONING_EFFORTS;
	}
	return model.kind === "pro" ? GEMINI_3_PRO_EFFORTS : GEMINI_3_FLASH_EFFORTS;
}

function inferAnthropicSupportedEfforts<TApi extends Api>(
	parsedModel: AnthropicModel,
	model: ApiModel<TApi>,
): readonly ReasoningEffort[] {
	if (
		(model.api === "anthropic-messages" || model.api === "bedrock-converse-stream") &&
		semverGte(parsedModel.version, "4.6")
	) {
		if (semverEqual(parsedModel.version, "5.5")) {
			return (model.compat as import("./types").AnthropicCompat | undefined)?.requiresThinkingEnabled === false
				? [ReasoningEffort.None, ...ANTHROPIC_OPUS_55_EFFORTS]
				: ANTHROPIC_OPUS_55_EFFORTS;
		}
		// Only 5.x accepts the extended range. Probed against the live gateway on
		// 2026-07-30 with a bogus control value (rejected everywhere, so the accepts
		// mean something) — #2630:
		//
		//   model              low med high xhigh max   fallbacks
		//   claude-opus-5       Y   Y    Y     Y    Y   (none)
		//   claude-sonnet-5     Y   Y    Y     Y    Y   (none)
		//   claude-opus-4-8     Y   Y    Y     Y    Y   opus-4-6, opus-4-5
		//   claude-opus-4-6     Y   Y    Y     .    Y   opus-4-5, sonnet-4-6
		//   claude-sonnet-4-6   Y   Y    Y     .    Y   (none)
		//   claude-opus-4-5     Y   Y    Y     .    .   (none)
		//
		// The ceiling is what a model group AND its fallbacks accept, because the
		// gateway re-sends an identical body on fallback instead of re-mapping per
		// target — in #2630 both fallbacks 400'd on the same `xhigh`.
		// `claude-opus-4-5` accepts neither `xhigh` nor `max` and sits in both 4.x
		// chains, so 4.6 and 4.8 cap at `high` even though 4.8 accepts `xhigh`
		// alone. 5.x has no fallback chain, so it keeps its full range.
		//
		// #2346 keyed this on `kind === "opus" || version >= 5.0` after probing only
		// opus-5 and sonnet-5, which handed `xhigh` to every opus >= 4.6 and made
		// resumed sessions pinned to opus-4-6 fail with a 400.
		const extended = parsedModel.kind === "opus" || semverGte(parsedModel.version, "5.0");
		if (!extended) return DEFAULT_REASONING_EFFORTS;
		// Bedrock was NOT probed, so it keeps its pre-existing `xhigh` ceiling.
		// Narrowing it here would repeat #2346's mistake in the opposite direction —
		// changing a whole family's capability without measuring it.
		if (model.api === "bedrock-converse-stream") return DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
		// Messages API: opt in per MEASURED version, never by an open-ended
		// comparison. `semverGte(version, "5.0")` would hand the extended enum to
		// every future Claude the moment it lands in the catalog — the same
		// open-ended grant that caused this bug. Unprobed versions fail closed to
		// the conservative range; add one here only with a probe to back it.
		return ANTHROPIC_EXTENDED_EFFORT_MODELS.has(
			`${parsedModel.kind}-${parsedModel.version.major}.${parsedModel.version.minor}`,
		)
			? ANTHROPIC_ADAPTIVE_EFFORTS
			: DEFAULT_REASONING_EFFORTS;
	}
	return inferFallbackEfforts(model);
}

function inferFallbackEfforts<TApi extends Api>(model: ApiModel<TApi>): readonly Effort[] {
	if (model.api === "anthropic-messages") {
		return DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
	}
	if (model.api === "bedrock-converse-stream") {
		return DEFAULT_REASONING_EFFORTS;
	}
	if (model.api === "openai-completions") {
		const compat = resolveOpenAICompat(model as ApiModel<"openai-completions">);
		if (compat.thinkingFormat === "openai" && compat.supportsReasoningEffort) {
			return DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
		}
		return DEFAULT_REASONING_EFFORTS;
	}
	// OpenAI Responses APIs encode discrete effort levels, including xhigh.
	if (model.api === "openai-responses" || model.api === "openai-codex-responses") {
		return DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
	}
	return DEFAULT_REASONING_EFFORTS;
}

function inferThinkingControlMode<TApi extends Api>(
	model: ApiModel<TApi>,
	parsedModel: ParsedModel,
): ThinkingConfig["mode"] {
	switch (model.api) {
		case "google-generative-ai":
		case "google-gemini-cli":
		case "google-vertex":
			return parsedModel.family === "gemini" &&
				semverGte(parsedModel.version, "3.0") &&
				parsedModel.version.major === 3
				? "google-level"
				: "budget";

		case "anthropic-messages":
			if (parsedModel.family === "anthropic") {
				if (semverGte(parsedModel.version, "4.6")) {
					return "anthropic-adaptive";
				}
				if (semverGte(parsedModel.version, "4.5")) {
					return "anthropic-budget-effort";
				}
			}
			return "budget";

		case "bedrock-converse-stream":
			if (parsedModel.family === "anthropic") {
				if (semverGte(parsedModel.version, "4.6") && parsedModel.kind === "opus") {
					return "anthropic-adaptive";
				}
				if (semverGte(parsedModel.version, "4.5")) {
					return "anthropic-budget-effort";
				}
			}
			return "budget";

		default:
			return "effort";
	}
}

function parseKnownModel(modelId: string): ParsedModel {
	const canonicalId = getCanonicalModelId(modelId);
	return (
		parseGeminiModel(canonicalId) ??
		parseAnthropicModel(canonicalId) ??
		parseOpenAIModel(canonicalId) ?? { family: "unknown", id: canonicalId }
	);
}

const GEMINI_SUFFIX = "-preview";
function parseGeminiModel(modelId: string): GeminiModel | null {
	if (modelId.endsWith(GEMINI_SUFFIX)) {
		modelId = modelId.slice(0, -GEMINI_SUFFIX.length);
	}
	const match = /gemini-(\d+(?:\.\d+){0,2})-(pro|flash)\b/.exec(modelId);
	if (!match) {
		return null;
	}
	const version = parseSemVer(match[1]);
	if (!version) {
		return null;
	}
	return { family: "gemini", kind: match[2] as GeminiKind, version };
}

function parseAnthropicModel(modelId: string): AnthropicModel | null {
	const match = /claude-(fable|opus|sonnet|haiku)-(\d{1,2}(?:[.-]\d{1,2}){0,2})\b/.exec(modelId);
	if (!match) {
		return null;
	}
	const version = parseSemVer(match[2]);
	if (!version) {
		return null;
	}
	return { family: "anthropic", kind: match[1] as AnthropicKind, version };
}

/** Whether the model requires adaptive thinking on every request. */
export function isAnthropicAlwaysThinkingModel<TApi extends Api>(model: ApiModel<TApi>): boolean {
	const parsed = parseKnownModel(model.id);
	const required = (model.compat as import("./types").AnthropicCompat | undefined)?.requiresThinkingEnabled;
	if (model.api === "anthropic-messages" && required !== undefined) return required;
	return (
		model.api === "anthropic-messages" &&
		parsed.family === "anthropic" &&
		(parsed.kind === "fable" || (parsed.kind === "opus" && semverEqual(parsed.version, "5.5")))
	);
}

function parseOpenAIModel(modelId: string): OpenAIModel | null {
	const match = /gpt-(\d+(?:\.\d+){0,2})(?:-(codex-spark|codex-mini|codex-max|codex|mini|max|nano))?\b/.exec(modelId);
	if (!match) {
		return null;
	}
	const version = parseSemVer(match[1]);
	if (!version) {
		return null;
	}
	return { family: "openai", variant: (match[2] as OpenAIVariant | undefined) ?? "base", version };
}

function createSemVer(major: number, minor: number, patch = 0): SemVer {
	return { major, minor, patch };
}

// extend this table if we need anything more than 9.10
const precomputeTable: Record<string, SemVer> = {};
for (let major = 0; major <= 9; major++) {
	for (let minor = 0; minor <= 10; minor++) {
		const version = createSemVer(major, minor, 0);
		precomputeTable[`${major}.${minor}`] = version;
		precomputeTable[`${major}-${minor}`] = version;
	}
	precomputeTable[`${major}`] = createSemVer(major, 0, 0);
}

function parseSemVer(version: string): SemVer | null {
	return precomputeTable[version] ?? null;
}

function semverGte(left: SemVer | string, right: SemVer | string): boolean {
	return compareSemVer(left, right) >= 0;
}

function semverEqual(left: SemVer | string, right: SemVer | string): boolean {
	return compareSemVer(left, right) === 0;
}

function compareSemVer(left: SemVer | string | null, right: SemVer | string | null): number {
	left = typeof left === "string" ? parseSemVer(left) : left;
	right = typeof right === "string" ? parseSemVer(right) : right;
	if (!left || !right) return (left ? 1 : 0) - (right ? 1 : 0);

	if (left.major !== right.major) {
		return left.major - right.major;
	}
	if (left.minor !== right.minor) {
		return left.minor - right.minor;
	}
	return left.patch - right.patch;
}

function getCanonicalModelId(modelId: string): string {
	const p = modelId.lastIndexOf("/");
	return p !== -1 ? modelId.slice(p + 1) : modelId;
}
