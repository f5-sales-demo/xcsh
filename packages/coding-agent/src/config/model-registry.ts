import * as path from "node:path";
import {
	ABLITERATION_ROUTE_IDS,
	ABLITERATION_ROUTES,
	type AnyModel,
	type Api,
	type AssistantMessageEventStream,
	abliterationModelManagerOptions,
	applyCodexInteractionMetadata,
	applyGeneratedModelPolicies,
	assertAbliterationModel,
	type ClassifierModel,
	type CodexContextTier,
	type Context,
	createModelManager,
	createOperationCatalog,
	createThinkingConfig,
	DEFAULT_LOCAL_TOKEN,
	Effort,
	enrichModelThinking,
	getBundledModels,
	getBundledProviders,
	googleAntigravityModelManagerOptions,
	googleGeminiCliModelManagerOptions,
	googleVertexModelManagerOptions,
	type ImageModel,
	isAbliterationRoute,
	isRetiredAbliterationModel,
	kiroModelManagerOptions,
	type Model,
	type ModelManagerOptions,
	type ModelRefreshStrategy,
	NO_AUTH_API_KEY,
	type OAuthCredentials,
	type OAuthLoginCallbacks,
	openaiCodexModelManagerOptions,
	PROVIDER_DESCRIPTORS,
	readModelCache,
	registerCustomApi,
	registerOAuthProvider,
	resolveCodexContextBudget,
	type SimpleStreamOptions,
	type ThinkingConfig,
	unregisterCustomApis,
	unregisterOAuthProviders,
	writeModelCache,
} from "@f5-sales-demo/pi-ai";
import { $env, $envExact, getModelDbPath, isRecord, logger } from "@f5-sales-demo/pi-utils";
import { type Static, Type } from "@sinclair/typebox";
import { type ConfigError, ConfigFile } from "../config";
import {
	hasLiteLLMEnv,
	isLiteLLMMessagesConfig,
	probeAndUpgradeLiteLLMConfig,
	startupHealthCheck,
} from "../config/auto-config";
import { isGatewayChatModel } from "../config/model-catalog";
import { parseModelString, resolveProviderModelReference } from "../config/model-resolver";
import { parseVllmModelsPayload } from "../config/vllm-config";
import { isValidThemeColor, type ThemeColor } from "../modes/theme/theme";
import { isVertexFamilyModel, VERTEX_FAMILY_PROVIDER, VertexFamilyAccess } from "../routing/vertex-family-access";
import type { AuthStorage, OAuthCredential } from "../session/auth-storage";
import {
	auditLiteLLM,
	fetchLiteLLMCatalog,
	liteLLMAuditRequired,
	liteLLMGateway,
	loadQualifiedLiteLLMModels,
	matchesLiteLLMAuditCredential,
} from "./litellm-audit";
import {
	type CanonicalModelIndex,
	type CanonicalModelRecord,
	type CanonicalModelVariant,
	createCanonicalModelIndexBuilder,
	formatCanonicalVariantSelector,
	type ModelEquivalenceConfig,
} from "./model-equivalence";
import { type Settings, settings } from "./settings";
import { SETTINGS_SCHEMA } from "./settings-schema";

export type { CanonicalModelIndex, CanonicalModelRecord, CanonicalModelVariant, ModelEquivalenceConfig };

export const kNoAuth = NO_AUTH_API_KEY;

export function isAuthenticated(apiKey: string | undefined | null): apiKey is string {
	return Boolean(apiKey) && apiKey !== kNoAuth;
}

function positiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

export type ModelRole = "default" | "smol" | "slow" | "vision" | "plan" | "designer" | "commit" | "task";

export interface ModelRoleInfo {
	tag?: string;
	name: string;
	color?: ThemeColor;
}

export const MODEL_ROLES: Record<ModelRole, ModelRoleInfo> = {
	default: { tag: "DEFAULT", name: "Default", color: "success" },
	smol: { tag: "SMOL", name: "Fast", color: "warning" },
	slow: { tag: "SLOW", name: "Thinking", color: "accent" },
	vision: { tag: "VISION", name: "Vision", color: "error" },
	plan: { tag: "PLAN", name: "Architect", color: "muted" },
	designer: { tag: "DESIGNER", name: "Designer", color: "muted" },
	commit: { tag: "COMMIT", name: "Commit", color: "dim" },
	task: { tag: "TASK", name: "Subtask", color: "muted" },
};

export const MODEL_ROLE_IDS: ModelRole[] = ["default", "smol", "slow", "vision", "plan", "designer", "commit", "task"];

/** Alias for ModelRoleInfo - used for both built-in and custom roles */
export type RoleInfo = ModelRoleInfo;

/**
 * Return the canonical set of known roles for selector/carousel UI.
 *
 * Built-ins always come first. Configured cycle order, model assignments, and
 * tag metadata can introduce additional custom roles without requiring duplicate
 * entries across settings.
 */
export function getKnownRoleIds(settings: Settings): string[] {
	const roles = [...MODEL_ROLE_IDS] as string[];
	const seen = new Set<string>(roles);
	const addRole = (role: string) => {
		if (seen.has(role)) return;
		seen.add(role);
		roles.push(role);
	};

	for (const role of settings.get("cycleOrder")) addRole(role);
	for (const role of Object.keys(settings.getModelRoles())) addRole(role);
	for (const role of Object.keys(settings.get("modelTags"))) addRole(role);

	return roles;
}

/**
 * Get role info for a role name (built-in or custom).
 * Configured metadata overrides built-in defaults when present.
 */
export function getRoleInfo(role: string, settings: Settings): RoleInfo {
	const builtIn = role in MODEL_ROLES ? MODEL_ROLES[role as ModelRole] : undefined;
	const configured = settings.get("modelTags")[role];

	if (configured) {
		return {
			tag: builtIn?.tag,
			name: configured.name || builtIn?.name || role,
			color: configured.color && isValidThemeColor(configured.color) ? configured.color : builtIn?.color,
		};
	}

	if (builtIn) return builtIn;

	return { name: role, color: "muted" };
}

const OpenRouterRoutingSchema = Type.Object({
	only: Type.Optional(Type.Array(Type.String())),
	order: Type.Optional(Type.Array(Type.String())),
});

// Schema for Vercel AI Gateway routing preferences
const VercelGatewayRoutingSchema = Type.Object({
	only: Type.Optional(Type.Array(Type.String())),
	order: Type.Optional(Type.Array(Type.String())),
});

// Schema for OpenAI compatibility settings
const ReasoningEffortMapSchema = Type.Object({
	minimal: Type.Optional(Type.String()),
	low: Type.Optional(Type.String()),
	medium: Type.Optional(Type.String()),
	high: Type.Optional(Type.String()),
	xhigh: Type.Optional(Type.String()),
	max: Type.Optional(Type.String()),
	ultra: Type.Optional(Type.String()),
});

const OpenAICompatSchema = Type.Object({
	supportsStore: Type.Optional(Type.Boolean()),
	supportsTemperature: Type.Optional(Type.Boolean()),
	supportsDeveloperRole: Type.Optional(Type.Boolean()),
	supportsReasoningEffort: Type.Optional(Type.Boolean()),
	reasoningEffortMap: Type.Optional(ReasoningEffortMapSchema),
	maxTokensField: Type.Optional(Type.Union([Type.Literal("max_completion_tokens"), Type.Literal("max_tokens")])),
	supportsUsageInStreaming: Type.Optional(Type.Boolean()),
	supportsFinishReason: Type.Optional(Type.Boolean()),
	requiresToolResultName: Type.Optional(Type.Boolean()),
	requiresAssistantAfterToolResult: Type.Optional(Type.Boolean()),
	requiresThinkingAsText: Type.Optional(Type.Boolean()),
	thinkingFormat: Type.Optional(
		Type.Union([
			Type.Literal("openai"),
			Type.Literal("openrouter"),
			Type.Literal("zai"),
			Type.Literal("qwen"),
			Type.Literal("qwen-chat-template"),
			Type.Literal("ant-ling"),
			Type.Literal("baseten"),
			Type.Literal("deepseek"),
			Type.Literal("together"),
			Type.Literal("chat-template"),
			Type.Literal("string-thinking"),
		]),
	),
	openRouterRouting: Type.Optional(OpenRouterRoutingSchema),
	chatTemplateKwargs: Type.Optional(
		Type.Record(
			Type.String(),
			Type.Union([
				Type.String(),
				Type.Number(),
				Type.Boolean(),
				Type.Null(),
				Type.Object({
					$var: Type.Union([
						Type.Literal("thinking.enabled"),
						Type.Literal("thinking.effort"),
						Type.Literal("thinking.budget"),
					]),
					omitWhenOff: Type.Optional(Type.Boolean()),
				}),
			]),
		),
	),
	chatTemplateArgs: Type.Optional(
		Type.Record(
			Type.String(),
			Type.Union([
				Type.String(),
				Type.Number(),
				Type.Boolean(),
				Type.Null(),
				Type.Object({
					$var: Type.Union([
						Type.Literal("thinking.enabled"),
						Type.Literal("thinking.effort"),
						Type.Literal("thinking.budget"),
					]),
					omitWhenOff: Type.Optional(Type.Boolean()),
				}),
			]),
		),
	),
	thinkingTokenBudgetField: Type.Optional(
		Type.Union([
			Type.Literal("thinking_token_budget"),
			Type.Literal("thinking_budget"),
			Type.Literal("thinking_budget_tokens"),
		]),
	),
	supportsThinkingTokenBudget: Type.Optional(Type.Boolean()),
	sendSessionAffinityHeaders: Type.Optional(Type.Boolean()),
	allowEmptySignature: Type.Optional(Type.Boolean()),
	supportsCacheControlOnTools: Type.Optional(Type.Boolean()),
	forceAdaptiveThinking: Type.Optional(Type.Boolean()),
	vercelGatewayRouting: Type.Optional(VercelGatewayRoutingSchema),
	extraBody: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	supportsStrictMode: Type.Optional(Type.Boolean()),
	supportsMidConvoSystemMessages: Type.Optional(Type.Boolean()),
	supportsMidConvoToolChanges: Type.Optional(Type.Boolean()),
	supportsMidConvoEffort: Type.Optional(Type.Boolean()),
	supportsForcedToolChoice: Type.Optional(Type.Boolean()),
	supportsThinkingBindingControls: Type.Optional(Type.Boolean()),
	requiresThinkingEnabled: Type.Optional(Type.Boolean()),
	supportsStrictTools: Type.Optional(Type.Boolean()),
	supportsServerCompaction: Type.Optional(Type.Boolean()),
	supportsContextManagement: Type.Optional(Type.Boolean()),
	supportsMessageThreads: Type.Optional(Type.Boolean()),
	supportsEagerToolInputStreaming: Type.Optional(Type.Boolean()),
	supportsFastMode: Type.Optional(Type.Boolean()),
	supportsOpenAIGrammarTools: Type.Optional(Type.Boolean()),
	supportsAdditionalTools: Type.Optional(Type.Boolean()),
	supportsToolSearch: Type.Optional(Type.Boolean()),
	supportsExplicitPromptCacheMode: Type.Optional(Type.Boolean()),
	supportsCachedReasoningUpdates: Type.Optional(Type.Boolean()),
	supportsWebSocketSteering: Type.Optional(Type.Boolean()),
	supportsMaxOutputTokens: Type.Optional(Type.Boolean()),
	toolStrictMode: Type.Optional(Type.Union([Type.Literal("all_strict"), Type.Literal("none")])),
});

const EffortSchema = Type.Union([
	Type.Literal("none"),
	Type.Literal("minimal"),
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("xhigh"),
	Type.Literal("max"),
	Type.Literal("ultra"),
]);

const ThinkingControlModeSchema = Type.Union([
	Type.Literal("effort"),
	Type.Literal("budget"),
	Type.Literal("google-level"),
	Type.Literal("anthropic-adaptive"),
	Type.Literal("anthropic-budget-effort"),
]);

const ModelThinkingSchema = Type.Object({
	supportedLevels: Type.Array(
		Type.Object({
			effort: EffortSchema,
			description: Type.String({ minLength: 1 }),
		}),
		{ minItems: 1 },
	),
	defaultLevel: EffortSchema,
	mode: ThinkingControlModeSchema,
});

// Schema for custom model definition
// Most fields are optional with sensible defaults for local models (Ollama, LM Studio, etc.)
const ModelDefinitionSchema = Type.Object({
	id: Type.String({ minLength: 1 }),
	name: Type.Optional(Type.String({ minLength: 1 })),
	api: Type.Optional(
		Type.Union([
			Type.Literal("pi-messages"),
			Type.Literal("mistral-conversations"),
			Type.Literal("openai-completions"),
			Type.Literal("openai-responses"),
			Type.Literal("openai-codex-responses"),
			Type.Literal("azure-openai-responses"),
			Type.Literal("anthropic-messages"),
			Type.Literal("google-generative-ai"),
			Type.Literal("google-vertex"),
		]),
	),
	baseUrl: Type.Optional(Type.String({ minLength: 1 })),
	reasoning: Type.Optional(Type.Boolean()),
	thinking: Type.Optional(ModelThinkingSchema),
	input: Type.Optional(Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")]))),
	cost: Type.Optional(
		Type.Object({
			input: Type.Number(),
			output: Type.Number(),
			cacheRead: Type.Number(),
			cacheWrite: Type.Number(),
			tiers: Type.Optional(
				Type.Array(
					Type.Object({
						inputTokensAbove: Type.Number(),
						input: Type.Number(),
						output: Type.Number(),
						cacheRead: Type.Number(),
						cacheWrite: Type.Number(),
					}),
				),
			),
		}),
	),
	premiumMultiplier: Type.Optional(Type.Number()),
	contextWindow: Type.Optional(Type.Number()),
	maxInputTokens: Type.Optional(Type.Number()),
	maxTokens: Type.Optional(Type.Number()),
	headers: Type.Optional(Type.Record(Type.String(), Type.String())),
	compat: Type.Optional(OpenAICompatSchema),
	contextPromotionTarget: Type.Optional(Type.String({ minLength: 1 })),
});

// Schema for per-model overrides (all fields optional, merged with built-in model)
const ModelOverrideSchema = Type.Object({
	name: Type.Optional(Type.String({ minLength: 1 })),
	reasoning: Type.Optional(Type.Boolean()),
	thinking: Type.Optional(ModelThinkingSchema),
	input: Type.Optional(Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")]))),
	cost: Type.Optional(
		Type.Object({
			input: Type.Optional(Type.Number()),
			output: Type.Optional(Type.Number()),
			cacheRead: Type.Optional(Type.Number()),
			cacheWrite: Type.Optional(Type.Number()),
			tiers: Type.Optional(
				Type.Array(
					Type.Object({
						inputTokensAbove: Type.Number(),
						input: Type.Number(),
						output: Type.Number(),
						cacheRead: Type.Number(),
						cacheWrite: Type.Number(),
					}),
				),
			),
		}),
	),
	premiumMultiplier: Type.Optional(Type.Number()),
	contextWindow: Type.Optional(Type.Number()),
	maxInputTokens: Type.Optional(Type.Number()),
	maxTokens: Type.Optional(Type.Number()),
	headers: Type.Optional(Type.Record(Type.String(), Type.String())),
	compat: Type.Optional(OpenAICompatSchema),
	contextPromotionTarget: Type.Optional(Type.String({ minLength: 1 })),
});

type ModelOverride = Static<typeof ModelOverrideSchema>;

const ProviderDiscoverySchema = Type.Object({
	/** Discovery may use a separately qualified route from inference. */
	baseUrl: Type.Optional(Type.String()),
	fallbackBaseUrl: Type.Optional(Type.String()),
	modelFamily: Type.Optional(Type.Union([Type.Literal("gpt"), Type.Literal("claude")])),
	type: Type.Union([
		Type.Literal("ollama"),
		Type.Literal("llama.cpp"),
		Type.Literal("lm-studio"),
		Type.Literal("openai-compat"),
	]),
});

const ProviderAuthSchema = Type.Union([Type.Literal("apiKey"), Type.Literal("none")]);

const ProviderPickerSchema = Type.Object({
	groupId: Type.Optional(Type.String({ minLength: 1 })),
	groupLabel: Type.Optional(Type.String({ minLength: 1 })),
	sectionLabel: Type.Optional(Type.String({ minLength: 1 })),
});

const ProviderConfigSchema = Type.Object({
	baseUrl: Type.Optional(Type.String({ minLength: 1 })),
	apiKey: Type.Optional(Type.String({ minLength: 1 })),
	api: Type.Optional(
		Type.Union([
			Type.Literal("openai-completions"),
			Type.Literal("openai-responses"),
			Type.Literal("openai-codex-responses"),
			Type.Literal("azure-openai-responses"),
			Type.Literal("anthropic-messages"),
			Type.Literal("google-generative-ai"),
			Type.Literal("google-vertex"),
		]),
	),
	headers: Type.Optional(Type.Record(Type.String(), Type.String())),
	compat: Type.Optional(OpenAICompatSchema),
	authHeader: Type.Optional(Type.Boolean()),
	auth: Type.Optional(ProviderAuthSchema),
	discovery: Type.Optional(ProviderDiscoverySchema),
	modelAllowlist: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	picker: Type.Optional(ProviderPickerSchema),
	models: Type.Optional(Type.Array(ModelDefinitionSchema)),
	modelOverrides: Type.Optional(Type.Record(Type.String(), ModelOverrideSchema)),
});

const EquivalenceConfigSchema = Type.Object({
	overrides: Type.Optional(Type.Record(Type.String(), Type.String({ minLength: 1 }))),
	exclude: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
});

const ModelsConfigSchema = Type.Object({
	providers: Type.Optional(Type.Record(Type.String(), ProviderConfigSchema)),
	equivalence: Type.Optional(EquivalenceConfigSchema),
});

type ModelsConfig = Static<typeof ModelsConfigSchema>;

type ProviderAuthMode = Static<typeof ProviderAuthSchema>;
type ProviderDiscovery = Static<typeof ProviderDiscoverySchema>;

type ProviderValidationMode = "models-config" | "runtime-register";

interface ProviderValidationModel {
	id: string;
	api?: Api;
	contextWindow?: number;
	maxInputTokens?: number;
	maxTokens?: number;
}

interface ProviderValidationConfig {
	baseUrl?: string;
	apiKey?: string;
	api?: Api;
	auth?: ProviderAuthMode;
	oauthConfigured?: boolean;
	discovery?: ProviderDiscovery;
	compat?: Model<Api>["compat"];
	modelOverrides?: Record<string, unknown>;
	models: ProviderValidationModel[];
}

function validateProviderConfiguration(
	providerName: string,
	config: ProviderValidationConfig,
	mode: ProviderValidationMode,
): void {
	const hasProviderApi = !!config.api;
	const models = config.models;

	if (models.length === 0) {
		if (mode === "models-config") {
			const hasModelOverrides = config.modelOverrides && Object.keys(config.modelOverrides).length > 0;
			if (!config.baseUrl && !config.compat && !hasModelOverrides && !config.discovery) {
				throw new Error(
					`Provider ${providerName}: must specify "baseUrl", "compat", "modelOverrides", "discovery", or "models"`,
				);
			}
		}
	} else {
		if (!config.baseUrl) {
			throw new Error(`Provider ${providerName}: "baseUrl" is required when defining custom models.`);
		}
		const requiresAuth =
			mode === "runtime-register"
				? !config.apiKey && !config.oauthConfigured
				: !config.apiKey && (config.auth ?? "apiKey") !== "none";
		if (requiresAuth) {
			throw new Error(
				mode === "runtime-register"
					? `Provider ${providerName}: "apiKey" or "oauth" is required when defining models.`
					: `Provider ${providerName}: "apiKey" is required when defining custom models unless auth is "none".`,
			);
		}
	}

	if (mode === "models-config" && config.discovery && !config.api) {
		throw new Error(`Provider ${providerName}: "api" is required when discovery is enabled at provider level.`);
	}

	for (const modelDef of models) {
		if (!hasProviderApi && !modelDef.api) {
			throw new Error(
				mode === "runtime-register"
					? `Provider ${providerName}, model ${modelDef.id}: no "api" specified.`
					: `Provider ${providerName}, model ${modelDef.id}: no "api" specified. Set at provider or model level.`,
			);
		}
		if (!modelDef.id) {
			throw new Error(`Provider ${providerName}: model missing "id"`);
		}
		if (mode === "models-config") {
			if (modelDef.contextWindow !== undefined && modelDef.contextWindow <= 0) {
				throw new Error(`Provider ${providerName}, model ${modelDef.id}: invalid contextWindow`);
			}
			if (modelDef.maxTokens !== undefined && modelDef.maxTokens <= 0) {
				throw new Error(`Provider ${providerName}, model ${modelDef.id}: invalid maxTokens`);
			}
		}
	}
}

export const ModelsConfigFile = new ConfigFile<ModelsConfig>("models", ModelsConfigSchema).withValidation(
	"models",
	config => {
		for (const [providerName, providerConfig] of Object.entries(config.providers ?? {})) {
			validateProviderConfiguration(
				providerName,
				{
					baseUrl: providerConfig.baseUrl,
					apiKey: providerConfig.apiKey,
					api: providerConfig.api as Api | undefined,
					auth: (providerConfig.auth ?? "apiKey") as ProviderAuthMode,
					discovery: providerConfig.discovery as ProviderDiscovery | undefined,
					compat: providerConfig.compat,
					modelOverrides: providerConfig.modelOverrides,
					models: (providerConfig.models ?? []) as ProviderValidationModel[],
				},
				"models-config",
			);
		}
	},
);

/** Provider override config (baseUrl, headers, apiKey, compat) without custom models */
interface ProviderOverride {
	baseUrl?: string;
	headers?: Record<string, string>;
	apiKey?: string;
	compat?: Model<Api>["compat"];
}

interface DiscoveryProviderConfig {
	provider: string;
	api: Api;
	baseUrl?: string;
	headers?: Record<string, string>;
	compat?: Model<Api>["compat"];
	discovery: ProviderDiscovery;
	optional?: boolean;
}

export type ProviderDiscoveryStatus = "idle" | "checking" | "ok" | "cached" | "unavailable" | "unauthenticated";

export interface ProviderDiscoveryState {
	provider: string;
	status: ProviderDiscoveryStatus;
	optional: boolean;
	stale: boolean;
	fetchedAt?: number;
	checkedAt?: number;
	models: string[];
	error?: string;
}

export type ProviderCredentialSource =
	| "stored-oauth"
	| "stored-api-key"
	| "environment"
	| "runtime"
	| "configuration"
	| "keyless";
export type ProviderAccessStatus =
	| "unconfigured"
	| "checking"
	| "configured-unverified"
	| "connected"
	| "reauth-required"
	| "unreachable";

export interface ProviderAccessState {
	provider: string;
	configured: boolean;
	credentialSource?: ProviderCredentialSource;
	status: ProviderAccessStatus;
	catalogFreshness: "none" | "fresh" | "stale";
	failureReason?: string;
	lastCheckedAt?: number;
	selectable: boolean;
}

export interface ProviderPickerMetadata {
	groupId?: string;
	groupLabel?: string;
	sectionLabel?: string;
}

export function sanitizeProviderFailure(reason: string | undefined): string | undefined {
	if (!reason) return undefined;
	return reason
		.replace(/([?&](?:key|token|api[_-]?key|access[_-]?token)=)[^&\s]+/gi, "$1[redacted]")
		.replace(/\b(?:Bearer|Basic)\s+[^\s]+/gi, match => `${match.split(/\s/, 1)[0]} [redacted]`)
		.replace(/\b(?:sk|xox|gh[opusr])[-_][A-Za-z0-9._-]{8,}\b/g, "[redacted]")
		.slice(0, 240);
}

function isProviderAuthenticationFailure(reason: string | undefined): boolean {
	return (
		!!reason &&
		/(?:\b401\b|\b403\b|unauthori[sz]ed|forbidden|invalid[_ -]grant|invalid[_ -]token|reauth)/i.test(reason)
	);
}

/** Locally detectable credential failures that do not make a network-connectivity claim. */
export function getProviderLocalCredentialFailure(
	provider: string,
	environment: Record<string, string | undefined> = $env,
	now: () => number = Date.now,
): string | undefined {
	if (provider !== "amazon-bedrock") return undefined;
	const rawExpiration = environment.AWS_CREDENTIAL_EXPIRATION ?? environment.AWS_SESSION_EXPIRATION;
	if (!rawExpiration) return undefined;
	const expiration = Date.parse(rawExpiration);
	if (!Number.isFinite(expiration) || expiration > now()) return undefined;
	return `AWS credentials expired at ${new Date(expiration).toISOString()}`;
}

export interface CanonicalModelQueryOptions {
	availableOnly?: boolean;
	candidates?: readonly Model<Api>[];
}

/** Result of loading custom models from models.json */
interface CustomModelsResult {
	models?: CustomModelOverlay[];
	overrides?: Map<string, ProviderOverride>;
	modelOverrides?: Map<string, Map<string, ModelOverride>>;
	modelAllowlists?: Map<string, Set<string>>;
	pickerMetadata?: Map<string, ProviderPickerMetadata>;
	keylessProviders?: Set<string>;
	discoverableProviders?: DiscoveryProviderConfig[];
	configuredProviders?: Set<string>;
	equivalence?: ModelEquivalenceConfig;
	error?: ConfigError;
	found: boolean;
}

type OllamaDiscoveredModelMetadata = {
	reasoning: boolean;
	input: ("text" | "image")[];
	contextWindow?: number;
	maxInputTokens?: number;
};

type LlamaCppDiscoveredServerMetadata = {
	contextWindow?: number;
	maxInputTokens?: number;
	input?: ("text" | "image")[];
};

/**
 * Resolve an API key config value to an actual key.
 * Checks environment variable first, then treats as literal.
 */
export function resolveApiKeyConfig(keyConfig: string): string | undefined {
	const envValue = $envExact(keyConfig);
	if (envValue) return envValue;
	return keyConfig;
}

const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z][A-Z0-9]*)+$/;

/**
 * Resolve an API key that came from YAML config (models.yml).
 * Unlike resolveApiKeyConfig, this returns undefined for unresolved env var
 * names to prevent sending literal names like "LITELLM_API_KEY" as Bearer tokens.
 */
export function resolveYamlApiKeyConfig(keyConfig: string): string | undefined {
	const envValue = $envExact(keyConfig);
	if (envValue) return envValue;
	if (ENV_VAR_NAME_RE.test(keyConfig)) return undefined;
	return keyConfig;
}

function toPositiveNumberOrUndefined(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value;
	}
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed) && parsed > 0) {
			return parsed;
		}
	}
	return undefined;
}

function extractOllamaContextWindow(payload: Record<string, unknown>): number | undefined {
	const modelInfo = payload.model_info;
	if (isRecord(modelInfo)) {
		for (const [key, value] of Object.entries(modelInfo)) {
			if (key === "context_length" || key.endsWith(".context_length")) {
				const contextWindow = toPositiveNumberOrUndefined(value);
				if (contextWindow !== undefined) {
					return contextWindow;
				}
			}
		}
	}

	const parameters = payload.parameters;
	if (typeof parameters !== "string") {
		return undefined;
	}
	const match = parameters.match(/(?:^|\n)\s*num_ctx\s+(\d+)\s*(?:$|\n)/m);
	return match ? toPositiveNumberOrUndefined(match[1]) : undefined;
}

function extractLlamaCppContextWindow(payload: Record<string, unknown>): number | undefined {
	const generationSettings = payload.default_generation_settings;
	if (isRecord(generationSettings)) {
		const contextWindow = toPositiveNumberOrUndefined(generationSettings.n_ctx);
		if (contextWindow !== undefined) {
			return contextWindow;
		}
	}
	return toPositiveNumberOrUndefined(payload.n_ctx);
}

function extractLlamaCppInputCapabilities(payload: Record<string, unknown>): ("text" | "image")[] | undefined {
	const modalities = payload.modalities;
	if (!isRecord(modalities)) {
		return undefined;
	}
	return modalities.vision === true ? ["text", "image"] : ["text"];
}

function extractGoogleOAuthToken(value: string | undefined): string | undefined {
	if (!isAuthenticated(value)) return undefined;
	try {
		const parsed = JSON.parse(value) as { token?: unknown };
		if (Object.hasOwn(parsed, "token")) {
			if (typeof parsed.token !== "string") {
				return undefined;
			}
			const token = parsed.token.trim();
			return token.length > 0 ? token : undefined;
		}
	} catch {
		// OAuth values for Google providers are expected to be JSON, but custom setups may already provide raw token.
	}
	return value;
}

function getOAuthCredentialsForProvider(authStorage: AuthStorage, provider: string): OAuthCredential[] {
	const providerEntry = authStorage.getAll()[provider];
	if (!providerEntry) {
		return [];
	}
	const entries = Array.isArray(providerEntry) ? providerEntry : [providerEntry];
	return entries.filter((entry): entry is OAuthCredential => entry.type === "oauth");
}

function resolveOAuthAccountIdForAccessToken(
	authStorage: AuthStorage,
	provider: string,
	accessToken: string,
): string | undefined {
	const oauthCredentials = getOAuthCredentialsForProvider(authStorage, provider);
	const matchingCredential = oauthCredentials.find(credential => credential.access === accessToken);
	if (matchingCredential) {
		return matchingCredential.accountId;
	}
	if (oauthCredentials.length === 1) {
		return oauthCredentials[0].accountId;
	}
	return undefined;
}

function mergeCompat(
	baseCompat: Model<Api>["compat"],
	overrideCompat: ModelOverride["compat"],
): Model<Api>["compat"] | undefined {
	if (!overrideCompat) return baseCompat;
	const base = baseCompat ?? {};
	const override = overrideCompat;
	const merged: NonNullable<Model<Api>["compat"]> = { ...base, ...override };
	if (baseCompat?.reasoningEffortMap || overrideCompat.reasoningEffortMap) {
		merged.reasoningEffortMap = { ...baseCompat?.reasoningEffortMap, ...overrideCompat.reasoningEffortMap };
	}
	if (baseCompat?.openRouterRouting || overrideCompat.openRouterRouting) {
		merged.openRouterRouting = { ...baseCompat?.openRouterRouting, ...overrideCompat.openRouterRouting };
	}
	if (baseCompat?.vercelGatewayRouting || overrideCompat.vercelGatewayRouting) {
		merged.vercelGatewayRouting = { ...baseCompat?.vercelGatewayRouting, ...overrideCompat.vercelGatewayRouting };
	}
	if (baseCompat?.extraBody || overrideCompat.extraBody) {
		merged.extraBody = { ...baseCompat?.extraBody, ...overrideCompat.extraBody };
	}
	return merged;
}

function applyModelOverride(model: Model<Api>, override: ModelOverride): Model<Api> {
	const result = { ...model };
	if (override.name !== undefined) result.name = override.name;
	if (override.reasoning !== undefined) result.reasoning = override.reasoning;
	if (override.thinking !== undefined) result.thinking = override.thinking as ThinkingConfig;
	if (override.input !== undefined) result.input = override.input as ("text" | "image")[];
	if (override.contextWindow !== undefined) result.contextWindow = override.contextWindow;
	if (override.maxInputTokens !== undefined) result.maxInputTokens = override.maxInputTokens;
	if (override.maxTokens !== undefined) result.maxTokens = override.maxTokens;
	if (override.contextPromotionTarget !== undefined) result.contextPromotionTarget = override.contextPromotionTarget;
	if (override.premiumMultiplier !== undefined) result.premiumMultiplier = override.premiumMultiplier;
	if (override.cost) {
		result.cost = {
			input: override.cost.input ?? model.cost.input,
			output: override.cost.output ?? model.cost.output,
			cacheRead: override.cost.cacheRead ?? model.cost.cacheRead,
			cacheWrite: override.cost.cacheWrite ?? model.cost.cacheWrite,
			tiers: override.cost.tiers ?? model.cost.tiers,
		};
	}
	if (override.headers) {
		result.headers = { ...model.headers, ...override.headers };
	}
	result.compat = mergeCompat(model.compat, override.compat);
	return enrichModelThinking(result);
}

interface CustomModelDefinitionLike {
	id: string;
	name?: string;
	api?: Api;
	baseUrl?: string;
	reasoning?: boolean;
	thinking?: ThinkingConfig;
	input?: ("text" | "image")[];
	cost?: import("@f5-sales-demo/pi-ai").ModelCost;
	contextWindow?: number;
	maxInputTokens?: number;
	maxTokens?: number;
	headers?: Record<string, string>;
	compat?: Model<Api>["compat"];
	contextPromotionTarget?: string;
	premiumMultiplier?: number;
}

interface CustomModelBuildOptions {
	useDefaults: boolean;
}

type CustomModelOverlay = {
	id: string;
	provider: string;
	api: Api;
	baseUrl: string;
	name?: string;
	reasoning?: boolean;
	thinking?: ThinkingConfig;
	input?: ("text" | "image")[];
	cost?: import("@f5-sales-demo/pi-ai").ModelCost;
	contextWindow?: number;
	maxInputTokens?: number;
	maxTokens?: number;
	headers?: Record<string, string>;
	compat?: Model<Api>["compat"];
	contextPromotionTarget?: string;
	premiumMultiplier?: number;
};

function mergeCustomModelHeaders(
	providerHeaders: Record<string, string> | undefined,
	modelHeaders: Record<string, string> | undefined,
	authHeader: boolean | undefined,
	apiKeyConfig: string | undefined,
): Record<string, string> | undefined {
	let headers = providerHeaders || modelHeaders ? { ...providerHeaders, ...modelHeaders } : undefined;
	if (authHeader && apiKeyConfig) {
		const resolvedKey = resolveApiKeyConfig(apiKeyConfig);
		if (resolvedKey) {
			headers = { ...headers, Authorization: `Bearer ${resolvedKey}` };
		}
	}
	return headers;
}

function buildCustomModelOverlay(
	providerName: string,
	providerBaseUrl: string,
	providerApi: Api | undefined,
	providerHeaders: Record<string, string> | undefined,
	providerApiKey: string | undefined,
	authHeader: boolean | undefined,
	providerCompat: Model<Api>["compat"] | undefined,
	modelDef: CustomModelDefinitionLike,
): CustomModelOverlay | undefined {
	const api = modelDef.api ?? providerApi;
	if (!api) return undefined;
	return {
		id: modelDef.id,
		provider: providerName,
		api,
		baseUrl: modelDef.baseUrl ?? providerBaseUrl,
		name: modelDef.name,
		reasoning: modelDef.reasoning,
		thinking: modelDef.thinking as ThinkingConfig | undefined,
		input: modelDef.input as ("text" | "image")[] | undefined,
		cost: modelDef.cost,
		contextWindow: modelDef.contextWindow,
		maxInputTokens: modelDef.maxInputTokens,
		maxTokens: modelDef.maxTokens,
		headers: mergeCustomModelHeaders(providerHeaders, modelDef.headers, authHeader, providerApiKey),
		compat: mergeCompat(providerCompat, modelDef.compat),
		contextPromotionTarget: modelDef.contextPromotionTarget,
		premiumMultiplier: modelDef.premiumMultiplier,
	};
}

function applyStandaloneCustomModelPolicies(model: CustomModelOverlay): CustomModelOverlay {
	if (model.id !== "gpt-5.4" || model.provider === "github-copilot" || model.contextWindow !== undefined) {
		return model;
	}
	return { ...model, contextWindow: 1_000_000 };
}

function finalizeCustomModel(model: CustomModelOverlay, options: CustomModelBuildOptions): Model<Api> {
	const resolvedModel = options.useDefaults ? applyStandaloneCustomModelPolicies(model) : model;
	const cost =
		resolvedModel.cost ?? (options.useDefaults ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : undefined);
	const input = resolvedModel.input ?? (options.useDefaults ? ["text"] : undefined);
	return enrichModelThinking({
		id: resolvedModel.id,
		name: resolvedModel.name ?? (options.useDefaults ? resolvedModel.id : undefined),
		api: resolvedModel.api,
		provider: resolvedModel.provider,
		baseUrl: resolvedModel.baseUrl,
		reasoning: resolvedModel.reasoning ?? (options.useDefaults ? false : undefined),
		thinking: resolvedModel.thinking,
		input: input as ("text" | "image")[],
		cost,
		maxInputTokens: resolvedModel.maxInputTokens,
		contextWindow: resolvedModel.contextWindow ?? (options.useDefaults ? 128000 : undefined),
		maxTokens: resolvedModel.maxTokens ?? (options.useDefaults ? 16384 : undefined),
		headers: resolvedModel.headers,
		compat: resolvedModel.compat,
		contextPromotionTarget: resolvedModel.contextPromotionTarget,
		premiumMultiplier: resolvedModel.premiumMultiplier,
	} as Model<Api>);
}

function normalizeSuppressedSelector(selector: string): string {
	const trimmed = selector.trim();
	if (!trimmed) return trimmed;
	const parsed = parseModelString(trimmed);
	if (!parsed) return trimmed;
	return `${parsed.provider}/${parsed.id}`;
}

function getDisabledProviderIdsFromSettings(): Set<string> {
	try {
		return new Set(settings.get("disabledProviders"));
	} catch {
		return new Set();
	}
}

/**
 * Model registry - loads and manages models, resolves API keys via AuthStorage.
 */
export class ModelRegistry {
	#operationCatalog: ReturnType<typeof createOperationCatalog>;
	#models: Model<Api>[] = [];
	readonly #buildCanonicalIndex = createCanonicalModelIndexBuilder();
	#canonicalIndex: CanonicalModelIndex = { records: [], byId: new Map(), bySelector: new Map() };
	#customProviderApiKeys: Map<string, string> = new Map();
	#keylessProviders: Set<string> = new Set();
	#discoverableProviders: DiscoveryProviderConfig[] = [];
	/** Provider ids explicitly configured in models.yml (empty until a config is loaded). */
	#configuredProviderIds: Set<string> = new Set();
	#customModelOverlays: CustomModelOverlay[] = [];
	#providerOverrides: Map<string, ProviderOverride> = new Map();
	#modelOverrides: Map<string, Map<string, ModelOverride>> = new Map();
	#modelAllowlists: Map<string, Set<string>> = new Map();
	#pickerMetadata: Map<string, ProviderPickerMetadata> = new Map();
	#equivalenceConfig: ModelEquivalenceConfig | undefined;
	#configError: ConfigError | undefined = undefined;
	#modelsConfigFile: ConfigFile<ModelsConfig>;
	#registeredProviderSources: Set<string> = new Set();
	#providerDiscoveryStates: Map<string, ProviderDiscoveryState> = new Map();
	#lastCredentialSources: Map<string, ProviderCredentialSource> = new Map();
	#abliterationRejectedCatalogs = new Map<string, string>();
	#abliterationCatalogBindings = new WeakMap<ProviderDiscoveryState, string>();
	#cacheDbPath?: string;
	#suppressedSelectors: Map<string, number> = new Map();
	#backgroundRefresh?: Promise<void>;
	#lastDiscoveryWarnings: Map<string, string> = new Map();
	#hasProbed = false;
	#fullRefresh: Promise<void> = Promise.resolve();
	#providerRefreshes = new Map<string, Promise<void>>();
	#automaticCatalogRefreshes = new Map<string, Promise<void>>();
	#openAIContextTier: CodexContextTier = "standard";
	#litellmContextTier: CodexContextTier = SETTINGS_SCHEMA["providers.litellmContextTier"].default;
	#liteLLMCatalogCount = 0;

	/** Catalog candidates are visible to setup before qualification makes them selectable. */
	getLiteLLMCatalogCount(): number {
		return this.#providerDiscoveryStates.get("litellm")?.status === "ok" ? this.#liteLLMCatalogCount : 0;
	}

	#enqueueRefresh(operation: () => Promise<void>, providers?: readonly string[]): Promise<void> {
		const prior = providers
			? providers.map(provider => this.#providerRefreshes.get(provider))
			: this.#providerRefreshes.values();
		const pending = Promise.all([this.#fullRefresh, ...prior]).then(operation);
		const finished = pending.catch(() => {});
		if (providers) {
			for (const provider of providers) this.#providerRefreshes.set(provider, finished);
			void finished.then(() => {
				for (const provider of providers) {
					if (this.#providerRefreshes.get(provider) === finished) this.#providerRefreshes.delete(provider);
				}
			});
		} else {
			this.#fullRefresh = finished;
		}
		return pending;
	}
	// Runtime extension model overlays — persist across refresh() cycles so that
	// models registered by extensions survive the model selector's offline reload.
	#runtimeModelOverlays: CustomModelOverlay[] = [];
	#runtimeProviderApiKeys: Map<string, string> = new Map();
	#runtimeProvidersBySource: Map<string, Set<string>> = new Map();
	#runtimeProviderSourceByName: Map<string, string> = new Map();

	/**
	 * @param authStorage - Auth storage for API key resolution
	 */
	readonly vertexFamilyAccess: VertexFamilyAccess;

	constructor(
		readonly authStorage: AuthStorage,
		modelsPath?: string,
		private readonly options: {
			getProviderOrder?: () => readonly string[];
			supportedModelsOnly?: boolean;
			getVertexProject?: () => string | undefined;
			getOpenAIContextTier?: () => CodexContextTier;
			getLiteLLMContextTier?: () => CodexContextTier;
		} = {},
	) {
		this.vertexFamilyAccess = new VertexFamilyAccess({
			getProject: () => options.getVertexProject?.(),
			getSelection: sessionId => authStorage.getVertexOAuthSelection(sessionId),
			getToken: (id, signal) => authStorage.getVertexOAuthToken(id, signal),
		});
		this.#modelsConfigFile = ModelsConfigFile.relocate(modelsPath);
		this.#cacheDbPath = modelsPath ? path.join(path.dirname(modelsPath), "models.db") : undefined;
		this.#operationCatalog = createOperationCatalog({
			cacheDbPath: this.#cacheDbPath ?? getModelDbPath(),
		});
		// Set up fallback resolver for custom provider API keys
		this.authStorage.setFallbackResolver(provider => {
			const keyConfig = this.#customProviderApiKeys.get(provider);
			if (keyConfig) {
				return resolveApiKeyConfig(keyConfig);
			}
			return undefined;
		});
		// Load models synchronously in constructor
		this.#loadModels();
	}

	#permitsProvider(provider: string): boolean {
		return (
			!this.options.supportedModelsOnly ||
			isAbliterationRoute(provider) ||
			provider === "openai-codex" ||
			provider === VERTEX_FAMILY_PROVIDER ||
			provider === "litellm" ||
			this.#isLegacyLiteLLMProvider(provider)
		);
	}

	#permitsModel(model: Model): boolean {
		if (!this.options.supportedModelsOnly) return true;
		if (isAbliterationRoute(model.provider)) return model.api === ABLITERATION_ROUTES[model.provider].api;
		if (model.provider === "openai-codex") return model.api === "openai-codex-responses";
		if (model.provider === VERTEX_FAMILY_PROVIDER) return isVertexFamilyModel(model);
		return (
			this.#requiresLiteLLMAudit(model.provider) &&
			(model.api === "openai-responses" || model.api === "anthropic-messages")
		);
	}

	/**
	 * Reload models from disk (built-in + custom from models.json).
	 */
	refresh(strategy: ModelRefreshStrategy = "online-if-uncached"): Promise<void> {
		return this.#enqueueRefresh(() => this.#refreshAll(strategy));
	}

	async #refreshAll(strategy: ModelRefreshStrategy): Promise<void> {
		// On first refresh, probe LiteLLM proxy and upgrade config with discovery if available
		if (strategy !== "offline" && !this.#hasProbed && hasLiteLLMEnv()) {
			this.#hasProbed = true;
			const upgraded = await probeAndUpgradeLiteLLMConfig(this.#modelsConfigFile.path());
			if (upgraded) {
				this.#modelsConfigFile.invalidate();
			}
		}
		this.#reloadStaticModels();
		this.#suppressedSelectors.clear();
		await this.#refreshRuntimeDiscoveries(strategy);
	}

	refreshInBackground(strategy: ModelRefreshStrategy = "online-if-uncached"): void {
		if (this.#backgroundRefresh) {
			return;
		}
		const refreshPromise = this.refresh(strategy)
			.catch(error => {
				logger.warn("background model refresh failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				if (this.#backgroundRefresh === refreshPromise) {
					this.#backgroundRefresh = undefined;
				}
			});
		this.#backgroundRefresh = refreshPromise;
	}

	get backgroundRefreshPending(): boolean {
		return this.#backgroundRefresh !== undefined;
	}

	/**
	 * Await the in-flight background refresh if one is running.
	 * Returns immediately if no background refresh is in progress.
	 */
	async awaitBackgroundRefresh(): Promise<void> {
		if (this.#backgroundRefresh) {
			await this.#backgroundRefresh;
		}
	}

	/**
	 * Check if any non-optional discoverable provider has no cached models yet.
	 * Returns true on first run when the model cache is empty.
	 */
	hasUncachedDiscoverableProviders(): boolean {
		for (const [, state] of this.#providerDiscoveryStates) {
			if (state.status === "idle" && !state.optional) {
				return true;
			}
		}
		return false;
	}

	/** Codex can attach account-discovered tool and prompt metadata to a bundled model. */
	getCachedCodexModel(id: string): Model | undefined {
		return readModelCache<Api>("openai-codex", 24 * 60 * 60 * 1000, Date.now, this.#cacheDbPath)?.models.find(
			model => model.id === id,
		);
	}

	/** Bound how long startup waits for the selected provider, including queued work. */
	refreshAutomaticModelCatalog(provider: string): Promise<void> {
		const previous = this.#automaticCatalogRefreshes.get(provider);
		if (previous) return previous;
		if (!this.#keylessProviders.has(provider) && !this.authStorage.hasAuth(provider)) return Promise.resolve();
		const waiting = new Promise<void>(resolve => {
			const timer = setTimeout(resolve, 3500);
			void this.refreshProvider(provider)
				.catch(error => {
					logger.warn("Automatic model catalog refresh failed", { provider, error: String(error) });
				})
				.finally(() => {
					clearTimeout(timer);
					resolve();
				});
		});
		this.#automaticCatalogRefreshes.set(provider, waiting);
		return waiting;
	}

	refreshProvider(providerId: string, strategy: ModelRefreshStrategy = "online"): Promise<void> {
		return this.refreshProviders(isAbliterationRoute(providerId) ? ABLITERATION_ROUTE_IDS : [providerId], strategy);
	}

	refreshProviders(providerIds: readonly string[], strategy: ModelRefreshStrategy = "online"): Promise<void> {
		return this.#enqueueRefresh(async () => {
			const disabled = getDisabledProviderIdsFromSettings();
			const providers = [...new Set(providerIds)].filter(
				provider => this.#permitsProvider(provider) && !disabled.has(provider),
			);
			const previousStates = new Map<string, ProviderDiscoveryState | undefined>();
			for (const providerId of providers) {
				const credentialSource = this.#keylessProviders.has(providerId)
					? "keyless"
					: this.authStorage.getCredentialSource(providerId);
				if (credentialSource) this.#lastCredentialSources.set(providerId, credentialSource);
				const previous = this.#providerDiscoveryStates.get(providerId);
				previousStates.set(providerId, previous);
				this.#providerDiscoveryStates.set(providerId, {
					provider: providerId,
					status: "checking",
					optional: previous?.optional ?? false,
					stale: previous?.stale ?? true,
					fetchedAt: previous?.fetchedAt,
					checkedAt: previous?.checkedAt,
					models: previous?.models ?? [],
				});
				for (const selector of this.#suppressedSelectors.keys()) {
					if (selector.startsWith(`${providerId}/`)) this.#suppressedSelectors.delete(selector);
				}
			}

			try {
				for (let index = 0; index < providers.length; index += 4) {
					await this.#refreshRuntimeDiscoveries(strategy, new Set(providers.slice(index, index + 4)));
				}
			} finally {
				for (const providerId of providers) {
					if (this.#providerDiscoveryStates.get(providerId)?.status !== "checking") continue;
					const previous = previousStates.get(providerId);
					if (previous) this.#providerDiscoveryStates.set(providerId, previous);
					else this.#providerDiscoveryStates.delete(providerId);
				}
			}
		}, providerIds);
	}

	#reloadStaticModels(): void {
		this.#modelsConfigFile.invalidate();
		this.#customProviderApiKeys.clear();
		this.#keylessProviders.clear();
		this.#discoverableProviders = [];
		// Restore runtime API keys before #loadModels — survives because
		// #loadModels only calls .set() on #customProviderApiKeys, never reassigns it.
		for (const [k, v] of this.#runtimeProviderApiKeys) {
			this.#customProviderApiKeys.set(k, v);
		}
		this.#providerOverrides.clear();
		this.#modelOverrides.clear();
		this.#modelAllowlists.clear();
		this.#pickerMetadata.clear();
		this.#lastCredentialSources.clear();
		this.#equivalenceConfig = undefined;
		this.#configError = undefined;
		this.#providerDiscoveryStates.clear();
		this.#loadModels();
	}

	/**
	 * Get any error from loading models.json (undefined if no error).
	 */
	getError(): ConfigError | undefined {
		return this.#configError;
	}

	#loadModels() {
		this.#openAIContextTier = this.options.getOpenAIContextTier?.() ?? this.#openAIContextTier;
		this.#litellmContextTier = this.options.getLiteLLMContextTier?.() ?? this.#litellmContextTier;
		// Load custom models from models.json first (to know which providers to override)
		const {
			models: customModels = [],
			overrides = new Map(),
			modelOverrides = new Map(),
			modelAllowlists = new Map(),
			pickerMetadata = new Map(),
			keylessProviders = new Set(),
			discoverableProviders = [],
			configuredProviders = new Set(),
			equivalence,
			error: configError,
		} = this.#loadCustomModels();
		this.#configError = configError;
		this.#keylessProviders = keylessProviders;
		this.#discoverableProviders = discoverableProviders;
		this.#configuredProviderIds = configuredProviders;
		this.#customModelOverlays = customModels;
		this.#providerOverrides = overrides;
		this.#modelOverrides = modelOverrides;
		this.#modelAllowlists = modelAllowlists;
		this.#pickerMetadata = pickerMetadata;
		this.#equivalenceConfig = equivalence;

		if (!this.options.supportedModelsOnly) this.#addImplicitDiscoverableProviders(configuredProviders);
		const builtInModels = this.#applyHardcodedModelPolicies(this.#loadBuiltInModels(overrides));
		const cachedDiscoveries = this.#applyHardcodedModelPolicies(this.#loadCachedDiscoverableModels(), true);
		const resolvedDefaults = this.#mergeResolvedModels(builtInModels, cachedDiscoveries);
		const withConfigModels = this.#mergeCustomModels(resolvedDefaults, this.#customModelOverlays);
		// Merge runtime extension models so they survive refresh() cycles
		const combined = this.#mergeCustomModels(withConfigModels, this.#runtimeModelOverlays);

		this.#models = this.#applyProviderModelAllowlists(this.#applyModelOverrides(combined, this.#modelOverrides));
		this.#applyOpenAIContextTier();
		this.#applyLiteLLMContextTier();
		this.#rebuildCanonicalIndex();
	}

	#applyContextTier(provider: "openai-codex" | "litellm", tier: CodexContextTier): void {
		for (const model of this.#models) {
			if (model.provider !== provider) continue;
			Object.assign(model, applyCodexInteractionMetadata(model));
			const budget = resolveCodexContextBudget(model.id, tier, model.providerContextWindow);
			if (budget) Object.assign(model, budget);
		}
	}

	#applyOpenAIContextTier(): void {
		this.#applyContextTier("openai-codex", this.#openAIContextTier);
	}

	/** Update subscription context limits without rebuilding the registry. */
	setOpenAIContextTier(tier: CodexContextTier): void {
		this.#openAIContextTier = tier;
		this.#applyOpenAIContextTier();
		this.#rebuildCanonicalIndex();
	}

	#applyLiteLLMContextTier(): void {
		this.#applyContextTier("litellm", this.#litellmContextTier);
	}

	/** Update current internal OpenAI context limits without changing subscription models. */
	setLiteLLMContextTier(tier: CodexContextTier): void {
		this.#litellmContextTier = tier;
		this.#applyLiteLLMContextTier();
		this.#rebuildCanonicalIndex();
	}

	/** Load built-in models, applying provider-level overrides only.
	 *  Per-model overrides are applied later by #applyModelOverrides. */
	#loadBuiltInModels(overrides: Map<string, ProviderOverride>): Model<Api>[] {
		return getBundledProviders().flatMap(provider => {
			if (!this.#permitsProvider(provider)) return [];
			// Gateway catalogs are account-scoped. Bundled records only supply metadata.
			if (this.#discoverableProviders.some(config => config.provider === provider && config.discovery.modelFamily)) {
				return [];
			}
			const models = getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as Model<Api>[];
			const providerOverride = overrides.get(provider);

			return models.map(m => {
				if (!providerOverride) return m;
				return {
					...m,
					baseUrl: providerOverride.baseUrl ?? m.baseUrl,
					headers: providerOverride.headers ? { ...m.headers, ...providerOverride.headers } : m.headers,
					compat: mergeCompat(m.compat, providerOverride.compat),
				};
			});
		});
	}

	#mergeResolvedModels(baseModels: Model<Api>[], replacementModels: Model<Api>[]): Model<Api>[] {
		const merged = [...baseModels];
		for (const replacementModel of replacementModels) {
			const existingIndex = merged.findIndex(
				m => m.provider === replacementModel.provider && m.id === replacementModel.id,
			);
			if (existingIndex >= 0) {
				merged[existingIndex] = replacementModel;
			} else {
				merged.push(replacementModel);
			}
		}
		return merged;
	}

	/** Merge custom models with built-in, replacing by provider+id match */
	#mergeCustomModels(builtInModels: Model<Api>[], customModels: CustomModelOverlay[]): Model<Api>[] {
		const merged = [...builtInModels];
		for (const customModel of customModels) {
			const existingIndex = merged.findIndex(m => m.provider === customModel.provider && m.id === customModel.id);
			if (existingIndex >= 0) {
				const existingModel = merged[existingIndex];
				// A qualification applies to the discovered route, even when an older
				// configuration retains an inline definition for the same model ID.
				if (existingModel.litellmAudit) continue;
				merged[existingIndex] = enrichModelThinking({
					...existingModel,
					id: customModel.id,
					provider: customModel.provider,
					api: customModel.api,
					baseUrl: customModel.baseUrl,
					name: customModel.name ?? existingModel.name,
					reasoning: customModel.reasoning ?? existingModel.reasoning,
					thinking: customModel.thinking ?? existingModel.thinking,
					input: customModel.input ?? existingModel.input,
					cost: customModel.cost ?? existingModel.cost,
					contextWindow: customModel.contextWindow ?? existingModel.contextWindow,
					maxTokens: customModel.maxTokens ?? existingModel.maxTokens,
					// Same-id custom definitions replace bundled transport behavior. Provider-level
					// headers/compat were already folded into customModel during parsing; do not
					// re-merge bundled transport metadata here.
					headers: customModel.headers,
					compat: customModel.compat,
					contextPromotionTarget: customModel.contextPromotionTarget ?? existingModel.contextPromotionTarget,
					premiumMultiplier: customModel.premiumMultiplier ?? existingModel.premiumMultiplier,
				} as Model<Api>);
			} else {
				merged.push(finalizeCustomModel(customModel, { useDefaults: true }));
			}
		}
		return merged;
	}

	#filterOverlaysBySuccessfulDiscovery(models: CustomModelOverlay[]): CustomModelOverlay[] {
		return models.filter(model => {
			const discovery = this.#providerDiscoveryStates.get(model.provider);
			if (
				discovery?.status === "unauthenticated" &&
				this.#discoverableProviders.some(
					config => config.provider === model.provider && config.discovery.modelFamily,
				)
			)
				return false;
			return discovery?.status !== "ok" || discovery.models.includes(model.id);
		});
	}

	#applyProviderModelAllowlists(models: Model<Api>[]): Model<Api>[] {
		return models.filter(model => {
			const allowlist = this.#modelAllowlists.get(model.provider);
			return (
				this.#permitsModel(model) && !isRetiredAbliterationModel(model) && (!allowlist || allowlist.has(model.id))
			);
		});
	}

	#loadCachedDiscoverableModels(): Model<Api>[] {
		const cachedModels: Model<Api>[] = [];
		for (const providerConfig of this.#discoverableProviders) {
			const cache = readModelCache<Api>(providerConfig.provider, 24 * 60 * 60 * 1000, Date.now, this.#cacheDbPath);
			if (!cache) {
				this.#providerDiscoveryStates.set(providerConfig.provider, {
					provider: providerConfig.provider,
					status: "idle",
					optional: providerConfig.optional ?? false,
					stale: false,
					models: [],
				});
				continue;
			}
			const models = this.#applyProviderModelOverrides(
				providerConfig.provider,
				this.#normalizeDiscoverableModels(
					providerConfig,
					this.#applyProviderCompat(providerConfig.compat, cache.models),
				),
			);
			cachedModels.push(...models);
			this.#providerDiscoveryStates.set(providerConfig.provider, {
				provider: providerConfig.provider,
				status: "cached",
				optional: providerConfig.optional ?? false,
				stale: !cache.fresh || !cache.authoritative,
				fetchedAt: cache.updatedAt,
				models: models.map(model => model.id),
			});
		}
		return cachedModels;
	}

	#applyProviderCompat(compat: Model<Api>["compat"] | undefined, models: Model<Api>[]): Model<Api>[] {
		if (!compat) return models;
		return models.map(model => ({ ...model, compat: mergeCompat(model.compat, compat) }));
	}

	#normalizeDiscoverableModels(providerConfig: DiscoveryProviderConfig, models: Model<Api>[]): Model<Api>[] {
		const { modelFamily, baseUrl: catalogBase } = providerConfig.discovery;
		if (providerConfig.provider === "litellm" || this.#isLegacyLiteLLMProvider(providerConfig.provider))
			return models.filter(model => model.litellmAudit);
		if (modelFamily) {
			const allowlist = this.#modelAllowlists.get(providerConfig.provider);
			return models.flatMap(model => {
				if (!(allowlist?.has(model.id) ?? isGatewayChatModel(model.id, modelFamily))) return [];
				// v13 cached the listing credential and applied the Responses route through
				// separate overlays. Reconstruct it only for a cache from this gateway.
				const primary = providerConfig.baseUrl?.replace(/\/+$/, "");
				const split = catalogBase?.replace(/\/+$/, "");
				const fromThisGateway = model.baseUrl === primary || model.baseUrl === split;
				if (!fromThisGateway) return [];
				const legacyGpt =
					modelFamily === "gpt" &&
					split &&
					model.baseUrl === primary &&
					new Headers(model.headers).has("Authorization");
				return [
					{
						...model,
						...(legacyGpt
							? {
									api: "openai-responses" as const,
									baseUrl: split,
									input: ["text", "image"] as const,
								}
							: {}),
						headers: providerConfig.headers,
					} as Model<Api>,
				];
			});
		}
		if (providerConfig.provider !== "ollama" || providerConfig.api !== "openai-responses") {
			return models;
		}

		return models.map(model => (model.api === "openai-completions" ? { ...model, api: "openai-responses" } : model));
	}

	#addImplicitDiscoverableProviders(configuredProviders: Set<string>): void {
		const liteLLMBase = this.#providerOverrides.get("litellm")?.baseUrl ?? $env.LITELLM_BASE_URL;
		if (liteLLMBase && !this.#discoverableProviders.some(config => config.provider === "litellm")) {
			this.#discoverableProviders.push({
				provider: "litellm",
				api: "openai-completions",
				baseUrl: this.#providerOverrides.get("litellm")?.baseUrl ?? `${liteLLMBase.replace(/\/+$/, "")}/v1`,
				discovery: { type: "openai-compat", modelFamily: "gpt" },
			});
		}

		if (!configuredProviders.has("ollama")) {
			this.#discoverableProviders.push({
				provider: "ollama",
				api: "openai-responses",
				baseUrl: Bun.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434",
				discovery: { type: "ollama" },
				optional: !Bun.env.OLLAMA_BASE_URL,
			});
			this.#keylessProviders.add("ollama");
		}
		if (!configuredProviders.has("llama.cpp")) {
			this.#discoverableProviders.push({
				provider: "llama.cpp",
				api: "openai-responses",
				baseUrl: Bun.env.LLAMA_CPP_BASE_URL || "http://127.0.0.1:8080",
				discovery: { type: "llama.cpp" },
				optional: !Bun.env.LLAMA_CPP_BASE_URL,
			});
			// Only mark as keyless if no API key is configured
			if (!this.authStorage.hasAuth("llama.cpp")) {
				this.#keylessProviders.add("llama.cpp");
			}
		}
		if (!configuredProviders.has("lm-studio")) {
			this.#discoverableProviders.push({
				provider: "lm-studio",
				api: "openai-completions",
				baseUrl: Bun.env.LM_STUDIO_BASE_URL || "http://127.0.0.1:1234/v1",
				discovery: { type: "lm-studio" },
				optional: !Bun.env.LM_STUDIO_BASE_URL,
			});
			this.#keylessProviders.add("lm-studio");
		}
	}

	#loadCustomModels(): CustomModelsResult {
		let result = this.#modelsConfigFile.tryLoad();

		// Self-healing: detect missing, corrupt, or drifted config and auto-repair from env vars
		if (result.status !== "ok" || result.value) {
			const repaired = startupHealthCheck(
				result.status,
				this.#modelsConfigFile.path(),
				result.status === "ok" && result.value ? result.value.providers : undefined,
			);
			if (repaired) {
				this.#modelsConfigFile.invalidate();
				result = this.#modelsConfigFile.tryLoad();
			}
		}

		const { value, error, status } = result;

		if (status === "error") {
			return {
				models: [],
				overrides: new Map(),
				modelOverrides: new Map(),
				keylessProviders: new Set(),
				discoverableProviders: [],
				configuredProviders: new Set(),
				error,
				found: true,
			};
		} else if (status === "not-found") {
			return {
				models: [],
				overrides: new Map(),
				modelOverrides: new Map(),
				keylessProviders: new Set(),
				discoverableProviders: [],
				configuredProviders: new Set(),
				found: false,
			};
		}

		const overrides = new Map<string, ProviderOverride>();
		const allModelOverrides = new Map<string, Map<string, ModelOverride>>();
		const modelAllowlists = new Map<string, Set<string>>();
		const pickerMetadata = new Map<string, ProviderPickerMetadata>();
		const keylessProviders = new Set<string>();
		const discoverableProviders: DiscoveryProviderConfig[] = [];
		const providerEntries = Object.entries(value.providers ?? {}).filter(([name, config]) => {
			if (!this.options.supportedModelsOnly) return true;
			if (name === "litellm") return !config.discovery || config.discovery.type === "openai-compat";
			return name === "anthropic" && isLiteLLMMessagesConfig(value.providers?.litellm, config);
		});
		const configuredProviders = new Set(providerEntries.map(([name]) => name));

		for (const [providerName, providerConfig] of providerEntries) {
			if (providerConfig.modelAllowlist) {
				modelAllowlists.set(providerName, new Set(providerConfig.modelAllowlist));
			}
			if (providerConfig.picker) pickerMetadata.set(providerName, providerConfig.picker);
			// Built-in Abliteration routes only use the authenticated vendor catalog.
			if (isAbliterationRoute(providerName)) continue;
			// Always set overrides when baseUrl/headers/apiKey/compat are present
			if (providerConfig.baseUrl || providerConfig.headers || providerConfig.apiKey || providerConfig.compat) {
				overrides.set(providerName, {
					baseUrl: providerConfig.baseUrl,
					headers: providerConfig.headers,
					apiKey: providerConfig.apiKey,
					compat: providerConfig.compat,
				});
			}

			const authMode = (providerConfig.auth ?? "apiKey") as ProviderAuthMode;
			if (authMode === "none") {
				keylessProviders.add(providerName);
			}

			if (providerConfig.discovery && providerConfig.api) {
				discoverableProviders.push({
					provider: providerName,
					api: providerConfig.api as Api,
					baseUrl: providerConfig.baseUrl,
					headers: providerConfig.headers,
					compat: providerConfig.compat,
					discovery: providerConfig.discovery,
					optional: false,
				});
			}

			// Always store API key for fallback resolver
			if (providerConfig.apiKey) {
				this.#customProviderApiKeys.set(providerName, providerConfig.apiKey);
			}

			// Parse per-model overrides
			if (providerConfig.modelOverrides) {
				const perModel = new Map<string, ModelOverride>();
				for (const [modelId, override] of Object.entries(providerConfig.modelOverrides)) {
					perModel.set(modelId, override);
				}
				allModelOverrides.set(providerName, perModel);
			}
		}

		return {
			models: this.options.supportedModelsOnly
				? []
				: this.#parseModels(value).filter(model => !isAbliterationRoute(model.provider)),
			overrides,
			modelOverrides: allModelOverrides,
			modelAllowlists,
			pickerMetadata,
			keylessProviders,
			discoverableProviders,
			configuredProviders,
			equivalence: value.equivalence,
			found: true,
		};
	}

	async #refreshRuntimeDiscoveries(
		strategy: ModelRefreshStrategy,
		providerFilter?: ReadonlySet<string>,
	): Promise<void> {
		const selectedDiscoverableProviders = (
			providerFilter
				? this.#discoverableProviders.filter(provider => providerFilter.has(provider.provider))
				: this.#discoverableProviders
		).filter(provider => !getDisabledProviderIdsFromSettings().has(provider.provider));
		const configuredDiscoveriesPromise =
			selectedDiscoverableProviders.length === 0
				? Promise.resolve<Model<Api>[]>([])
				: Promise.all(
						selectedDiscoverableProviders.map(provider => this.#discoverProviderModels(provider, strategy)),
					).then(results => results.flat());
		const [configuredDiscovered, builtInDiscovered] = await Promise.all([
			configuredDiscoveriesPromise,
			this.#discoverBuiltInProviderModels(strategy, providerFilter),
		]);
		const discovered = [...configuredDiscovered, ...builtInDiscovered];
		// Replace only catalogs which completed successfully, including an empty response.
		const successfulDiscoveryProviders = providerFilter
			? [...providerFilter].filter(provider => this.#providerDiscoveryStates.get(provider)?.status === "ok")
			: [...this.#providerDiscoveryStates.values()]
					.filter(state => state.status === "ok")
					.map(state => state.provider);
		const refreshed = new Set([
			...selectedDiscoverableProviders.map(provider => provider.provider),
			...discovered.map(model => model.provider),
			...successfulDiscoveryProviders,
			...ABLITERATION_ROUTE_IDS.filter(provider => !providerFilter || providerFilter.has(provider)),
		]);
		const discoveredModels = this.#applyHardcodedModelPolicies(
			discovered.map(model => {
				// The discovery route is authoritative for these generated providers.
				if (
					this.#discoverableProviders.some(
						config => config.provider === model.provider && config.discovery.modelFamily,
					) ||
					this.#requiresLiteLLMAudit(model.provider)
				) {
					return model;
				}
				if (isAbliterationRoute(model.provider)) return model;
				const existing = this.find(model.provider, model.id);
				if (existing) {
					return {
						...model,
						baseUrl: existing.baseUrl,
						input: existing.input.includes("image") ? ["text", "image"] : model.input,
						headers: existing.headers ? { ...existing.headers, ...model.headers } : model.headers,
					};
				}
				const providerOverride = this.#providerOverrides.get(model.provider);
				return providerOverride
					? {
							...model,
							baseUrl: providerOverride.baseUrl ?? model.baseUrl,
							headers: providerOverride.headers
								? { ...model.headers, ...providerOverride.headers }
								: model.headers,
						}
					: model;
			}),
			true,
		);
		this.#models = this.#models.filter(model => {
			if (!refreshed.has(model.provider)) return true;
			if (isAbliterationRoute(model.provider)) return false;
			const status = this.#providerDiscoveryStates.get(model.provider)?.status;
			if (this.#requiresLiteLLMAudit(model.provider)) return false;
			return (
				status !== "ok" &&
				!(
					status === "unauthenticated" &&
					selectedDiscoverableProviders.some(
						config => config.provider === model.provider && config.discovery.modelFamily,
					)
				)
			);
		});
		const resolved = this.#mergeResolvedModels(this.#models, discoveredModels);
		const withConfigModels = this.#mergeCustomModels(
			resolved,
			this.#filterOverlaysBySuccessfulDiscovery(this.#customModelOverlays),
		);
		// Merge runtime extension models so they survive online discovery completion
		const combined = this.#mergeCustomModels(
			withConfigModels,
			this.#filterOverlaysBySuccessfulDiscovery(this.#runtimeModelOverlays),
		);
		this.#models = this.#applyProviderModelAllowlists(this.#applyModelOverrides(combined, this.#modelOverrides));
		this.#applyOpenAIContextTier();
		this.#applyLiteLLMContextTier();
		this.#rebuildCanonicalIndex();
	}

	async #discoverProviderModels(
		providerConfig: DiscoveryProviderConfig,
		strategy: ModelRefreshStrategy,
	): Promise<Model<Api>[]> {
		const previous = this.#providerDiscoveryStates.get(providerConfig.provider);
		const cached = readModelCache<Api>(providerConfig.provider, 24 * 60 * 60 * 1000, Date.now, this.#cacheDbPath);
		const requiresAuth = !this.#keylessProviders.has(providerConfig.provider);
		if (requiresAuth) {
			const apiKey = await this.#peekApiKeyForProvider(providerConfig.provider);
			if (!isAuthenticated(apiKey)) {
				this.#providerDiscoveryStates.set(providerConfig.provider, {
					provider: providerConfig.provider,
					status: "unauthenticated",
					optional: providerConfig.optional ?? false,
					stale: cached !== null,
					fetchedAt: cached?.updatedAt,
					checkedAt: Date.now(),
					models: cached?.models.map(model => model.id) ?? [],
				});
				this.#lastDiscoveryWarnings.delete(providerConfig.provider);
				return providerConfig.discovery.modelFamily ? [] : (cached?.models ?? []);
			}
		}

		const providerId = providerConfig.provider;
		let discoveryError: string | undefined;
		const fetchDynamicModels = async (): Promise<readonly Model<Api>[] | null> => {
			try {
				const models = await this.#discoverModelsByProviderType(providerConfig);
				this.#lastDiscoveryWarnings.delete(providerId);
				return models;
			} catch (error) {
				discoveryError = error instanceof Error ? error.message : String(error);
				return null;
			}
		};

		const manager = createModelManager<Api>({
			providerId,
			staticModels: [],
			cacheDbPath: this.#cacheDbPath,
			cacheTtlMs: 24 * 60 * 60 * 1000,
			fetchDynamicModels,
		});
		const gateway = providerConfig.discovery.modelFamily !== undefined || this.#requiresLiteLLMAudit(providerId);
		// Refresh generated catalogs even with a warm v13 cache.
		const result = await manager.refresh(gateway && strategy === "online-if-uncached" ? "online" : strategy);
		const status = discoveryError
			? isProviderAuthenticationFailure(discoveryError)
				? "unauthenticated"
				: result.models.length > 0
					? "cached"
					: "unavailable"
			: !result.stale && strategy !== "offline"
				? "ok"
				: cached
					? "cached"
					: "idle";
		this.#providerDiscoveryStates.set(providerId, {
			provider: providerId,
			status,
			optional: providerConfig.optional ?? false,
			stale: result.stale || status === "cached",
			fetchedAt: discoveryError || strategy === "offline" ? cached?.updatedAt : Date.now(),
			checkedAt: strategy === "offline" ? previous?.checkedAt : Date.now(),
			models: result.models.map(model => model.id),
			error: discoveryError,
		});
		if (discoveryError) {
			this.#warnProviderDiscoveryFailure(providerConfig, discoveryError);
		}
		if (gateway && status === "unauthenticated") {
			writeModelCache(providerId, Date.now(), [], false, this.#cacheDbPath);
			return [];
		}
		return this.#applyProviderModelOverrides(
			providerId,
			this.#normalizeDiscoverableModels(
				providerConfig,
				this.#applyProviderCompat(providerConfig.compat, result.models),
			),
		);
	}

	#discoverModelsByProviderType(providerConfig: DiscoveryProviderConfig): Promise<Model<Api>[]> {
		switch (providerConfig.discovery.type) {
			case "ollama":
				return this.#discoverOllamaModels(providerConfig);
			case "llama.cpp":
				return this.#discoverLlamaCppModels(providerConfig);
			case "lm-studio":
				return this.#discoverLmStudioModels(providerConfig);
			case "openai-compat":
				return this.#discoverOpenAICompatModels(providerConfig);
		}
	}

	#warnProviderDiscoveryFailure(providerConfig: DiscoveryProviderConfig, error: string): void {
		const previous = this.#lastDiscoveryWarnings.get(providerConfig.provider);
		if (previous === error) {
			return;
		}
		this.#lastDiscoveryWarnings.set(providerConfig.provider, error);
		logger.warn("model discovery failed for provider", {
			provider: providerConfig.provider,
			url: providerConfig.baseUrl,
			error,
		});
	}

	async #discoverBuiltInProviderModels(
		strategy: ModelRefreshStrategy,
		providerFilter?: ReadonlySet<string>,
	): Promise<Model<Api>[]> {
		// Skip providers already handled by configured discovery (e.g. user-configured ollama with discovery.type)
		const configuredDiscoveryProviders = new Set(this.#discoverableProviders.map(p => p.provider));

		// When a LiteLLM proxy is configured, providers whose baseUrl points to the
		// LiteLLM proxy are proxied through it. Their built-in discovery would query
		// the proxy's model listing endpoint, which may return model IDs the proxy
		// can't serve for chat. Skip them — the litellm discovery provider handles
		// model listing instead. Providers with other custom baseUrls (not LiteLLM)
		// still need built-in discovery to discover new models at their endpoint.
		const liteLLMBaseUrl = hasLiteLLMEnv() ? $env.LITELLM_BASE_URL?.trim().replace(/\/+$/, "") : undefined;
		const proxiedProviders = liteLLMBaseUrl
			? new Set(
					[...this.#providerOverrides.keys()].filter(id => {
						const override = this.#providerOverrides.get(id);
						return override?.baseUrl?.startsWith(liteLLMBaseUrl);
					}),
				)
			: new Set<string>();

		const managerOptions = (await this.#collectBuiltInModelManagerOptions(providerFilter)).filter(opts => {
			if (!this.#permitsProvider(opts.providerId) || getDisabledProviderIdsFromSettings().has(opts.providerId))
				return false;
			if (configuredDiscoveryProviders.has(opts.providerId)) {
				return false;
			}
			if (proxiedProviders.has(opts.providerId)) {
				return false;
			}
			return providerFilter ? providerFilter.has(opts.providerId) : true;
		});
		if (managerOptions.length === 0) {
			return [];
		}
		const discoveries = await Promise.all(
			managerOptions.map(options => this.#discoverWithModelManager(options, strategy)),
		);
		return discoveries.flat();
	}

	async #collectBuiltInModelManagerOptions(providerFilter?: ReadonlySet<string>): Promise<ModelManagerOptions<Api>[]> {
		const specialProviderDescriptors: Array<{
			providerId: string;
			resolveKey: (value: string | undefined) => string | undefined;
			createOptions: (key: string) => ModelManagerOptions<Api>;
		}> = [
			{
				providerId: "kiro",
				resolveKey: value => value,
				createOptions: apiKey => kiroModelManagerOptions({ apiKey }),
			},
			{
				providerId: "google-vertex",
				resolveKey: value => value,
				createOptions: apiKey => googleVertexModelManagerOptions({ apiKey }),
			},
			{
				providerId: "google-antigravity",
				resolveKey: extractGoogleOAuthToken,
				createOptions: oauthToken =>
					googleAntigravityModelManagerOptions({
						oauthToken,
						endpoint: this.getProviderBaseUrl("google-antigravity"),
					}),
			},
			{
				providerId: "google-gemini-cli",
				resolveKey: extractGoogleOAuthToken,
				createOptions: oauthToken =>
					googleGeminiCliModelManagerOptions({
						oauthToken,
						endpoint: this.getProviderBaseUrl("google-gemini-cli"),
					}),
			},
			{
				providerId: "openai-codex",
				resolveKey: value => value,
				createOptions: accessToken => {
					const accountId = resolveOAuthAccountIdForAccessToken(this.authStorage, "openai-codex", accessToken);
					return openaiCodexModelManagerOptions({
						accessToken,
						accountId,
					});
				},
			},
		];
		const selected = (provider: string) =>
			this.#permitsProvider(provider) &&
			(!providerFilter || providerFilter.has(provider)) &&
			!getDisabledProviderIdsFromSettings().has(provider);
		const peekKey = (descriptor: { providerId: string }) =>
			!(this.options.supportedModelsOnly && descriptor.providerId === VERTEX_FAMILY_PROVIDER) &&
			selected(descriptor.providerId)
				? this.#peekApiKeyForProvider(descriptor.providerId)
				: undefined;
		// Special providers discover entitlement-scoped models through OAuth. Refresh their
		// credentials before discovery: an expired access token otherwise removes newly
		// entitled models from explicit CLI resolution before a request can refresh it.
		const resolveSpecialKey = (descriptor: { providerId: string }) =>
			selected(descriptor.providerId) ? this.getApiKeyForProvider(descriptor.providerId) : undefined;
		const [standardProviderKeys, specialKeys] = await Promise.all([
			Promise.all(PROVIDER_DESCRIPTORS.map(peekKey)),
			Promise.all(
				specialProviderDescriptors.map(async descriptor => {
					try {
						return await resolveSpecialKey(descriptor);
					} catch (error) {
						if (selected(descriptor.providerId)) {
							const previous = this.#providerDiscoveryStates.get(descriptor.providerId);
							this.#providerDiscoveryStates.set(descriptor.providerId, {
								provider: descriptor.providerId,
								status: isProviderAuthenticationFailure(error instanceof Error ? error.message : String(error))
									? "unauthenticated"
									: "unavailable",
								optional: false,
								stale: true,
								fetchedAt: previous?.fetchedAt,
								checkedAt: Date.now(),
								models: previous?.models ?? [],
								error: error instanceof Error ? error.message : String(error),
							});
						}
						return undefined;
					}
				}),
			),
		]);
		const options: ModelManagerOptions<Api>[] = [];
		for (let i = 0; i < PROVIDER_DESCRIPTORS.length; i++) {
			const descriptor = PROVIDER_DESCRIPTORS[i];
			const apiKey = standardProviderKeys[i];
			if (selected(descriptor.providerId) && (isAuthenticated(apiKey) || descriptor.allowUnauthenticated)) {
				options.push(
					descriptor.createModelManagerOptions({
						apiKey: isAuthenticated(apiKey) ? apiKey : undefined,
						baseUrl: this.getProviderBaseUrl(descriptor.providerId),
					}),
				);
			} else if (selected(descriptor.providerId) && this.authStorage.getCredentialSource(descriptor.providerId)) {
				const previous = this.#providerDiscoveryStates.get(descriptor.providerId);
				this.#providerDiscoveryStates.set(descriptor.providerId, {
					provider: descriptor.providerId,
					status: "unauthenticated",
					optional: false,
					stale: true,
					fetchedAt: previous?.fetchedAt,
					checkedAt: Date.now(),
					models: previous?.models ?? [],
				});
			}
		}

		for (let i = 0; i < specialProviderDescriptors.length; i++) {
			const descriptor = specialProviderDescriptors[i];
			const key = descriptor.resolveKey(specialKeys[i]);
			if (!isAuthenticated(key)) {
				if (selected(descriptor.providerId)) {
					const previous = this.#providerDiscoveryStates.get(descriptor.providerId);
					this.#providerDiscoveryStates.set(descriptor.providerId, {
						provider: descriptor.providerId,
						status: "unauthenticated",
						optional: false,
						stale: true,
						fetchedAt: previous?.fetchedAt,
						checkedAt: Date.now(),
						models: previous?.models ?? [],
					});
				}
				continue;
			}
			options.push(descriptor.createOptions(key));
		}
		return options;
	}

	async #discoverWithModelManager(
		options: ModelManagerOptions<Api>,
		strategy: ModelRefreshStrategy,
	): Promise<Model<Api>[]> {
		const previous = this.#providerDiscoveryStates.get(options.providerId);
		try {
			let discoveryError: string | undefined;
			const fetchDynamicModels = options.fetchDynamicModels;
			const manager = createModelManager({
				...options,
				cacheDbPath: this.#cacheDbPath,
				...(fetchDynamicModels
					? {
							fetchDynamicModels: async () => {
								try {
									const models = await fetchDynamicModels();
									if (models === null) discoveryError = "Live model discovery unavailable";
									return models;
								} catch (error) {
									discoveryError = error instanceof Error ? error.message : String(error);
									return null;
								}
							},
						}
					: {}),
			});
			const result = await manager.refresh(strategy);
			const namespace = options.cacheNamespace ?? options.providerId;
			if (isAbliterationRoute(options.providerId)) {
				if (isProviderAuthenticationFailure(discoveryError)) {
					this.#abliterationRejectedCatalogs.set(options.providerId, namespace);
					writeModelCache(namespace, 0, [], false, this.#cacheDbPath);
				} else if (this.#abliterationRejectedCatalogs.get(options.providerId) === namespace && result.stale) {
					discoveryError = "Abliteration requires reauthentication. Reconnect Abliteration in /model.";
				} else {
					this.#abliterationRejectedCatalogs.delete(options.providerId);
				}
			}
			const rejected = isAbliterationRoute(options.providerId) && isProviderAuthenticationFailure(discoveryError);
			const models = rejected
				? []
				: result.models.map(model =>
						model.provider === options.providerId ? model : { ...model, provider: options.providerId },
					);
			const status: ProviderDiscoveryStatus = discoveryError
				? isProviderAuthenticationFailure(discoveryError)
					? "unauthenticated"
					: "cached"
				: result.stale
					? "cached"
					: "ok";
			const state: ProviderDiscoveryState = {
				provider: options.providerId,
				status,
				optional: false,
				stale: result.stale || status !== "ok",
				fetchedAt: discoveryError || result.stale ? previous?.fetchedAt : Date.now(),
				checkedAt: strategy === "offline" ? previous?.checkedAt : Date.now(),
				error: discoveryError,
				models: models.map(model => model.id),
			};
			this.#providerDiscoveryStates.set(options.providerId, state);
			if (isAbliterationRoute(options.providerId) && strategy === "online" && !state.stale)
				this.#abliterationCatalogBindings.set(state, namespace);
			return models;
		} catch (error) {
			const retained =
				previous && (previous.status === "ok" || previous.status === "cached") && previous.models.length > 0
					? previous
					: undefined;
			const failureReason = error instanceof Error ? error.message : String(error);
			this.#providerDiscoveryStates.set(options.providerId, {
				provider: options.providerId,
				status: isProviderAuthenticationFailure(failureReason)
					? "unauthenticated"
					: retained
						? "cached"
						: "unavailable",
				optional: false,
				stale: true,
				fetchedAt: retained?.fetchedAt,
				checkedAt: Date.now(),
				models: retained?.models ?? [],
				error: failureReason,
			});
			logger.warn("model discovery failed for provider", {
				provider: options.providerId,
				error: error instanceof Error ? error.message : String(error),
			});
			return [];
		}
	}

	async #discoverOllamaModelMetadata(
		endpoint: string,
		modelId: string,
		headers: Record<string, string> | undefined,
	): Promise<OllamaDiscoveredModelMetadata | null> {
		const showUrl = `${endpoint}/api/show`;
		try {
			const response = await fetch(showUrl, {
				method: "POST",
				headers: { ...(headers ?? {}), "Content-Type": "application/json" },
				body: JSON.stringify({ model: modelId }),
				signal: AbortSignal.timeout(150),
			});
			if (!response.ok) {
				return null;
			}
			const payload = (await response.json()) as unknown;
			if (!isRecord(payload)) {
				return null;
			}
			const contextWindow = extractOllamaContextWindow(payload);
			const capabilities = payload.capabilities;
			if (Array.isArray(capabilities)) {
				const normalized = new Set(
					capabilities.flatMap(capability => (typeof capability === "string" ? [capability.toLowerCase()] : [])),
				);
				const supportsVision = normalized.has("vision") || normalized.has("image");
				return {
					reasoning: normalized.has("thinking"),
					input: supportsVision ? ["text", "image"] : ["text"],
					contextWindow,
				};
			}
			if (!isRecord(capabilities)) {
				return {
					reasoning: false,
					input: ["text"],
					contextWindow,
				};
			}
			const supportsVision = capabilities.vision === true || capabilities.image === true;
			return {
				reasoning: capabilities.thinking === true,
				input: supportsVision ? ["text", "image"] : ["text"],
				contextWindow,
			};
		} catch {
			return null;
		}
	}

	async #discoverOllamaModels(providerConfig: DiscoveryProviderConfig): Promise<Model<Api>[]> {
		const endpoint = this.#normalizeOllamaBaseUrl(providerConfig.baseUrl);
		const tagsUrl = `${endpoint}/api/tags`;
		const headers = { ...(providerConfig.headers ?? {}) };
		const response = await fetch(tagsUrl, {
			headers,
			signal: AbortSignal.timeout(250),
		});
		if (!response.ok) {
			throw new Error(`HTTP ${response.status} from ${tagsUrl}`);
		}
		const payload = (await response.json()) as { models?: Array<{ name?: string; model?: string }> };
		const entries = (payload.models ?? []).flatMap(item => {
			const id = item.model || item.name;
			return id ? [{ id, name: item.name || id }] : [];
		});
		const metadataById = new Map(
			await Promise.all(
				entries.map(
					async entry => [entry.id, await this.#discoverOllamaModelMetadata(endpoint, entry.id, headers)] as const,
				),
			),
		);
		const discovered = entries.map(entry => {
			const metadata = metadataById.get(entry.id);
			return enrichModelThinking({
				id: entry.id,
				name: entry.name,
				api: providerConfig.api,
				provider: providerConfig.provider,
				baseUrl: `${endpoint}/v1`,
				reasoning: metadata?.reasoning ?? false,
				input: metadata?.input ?? ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: metadata?.contextWindow ?? 128000,
				maxTokens: Math.min(metadata?.contextWindow ?? Number.POSITIVE_INFINITY, 8192),
				headers: providerConfig.headers,
			});
		});
		return this.#applyProviderModelOverrides(providerConfig.provider, discovered);
	}

	async #discoverLlamaCppServerMetadata(
		baseUrl: string,
		headers: Record<string, string> | undefined,
	): Promise<LlamaCppDiscoveredServerMetadata | null> {
		const propsUrl = `${this.#toLlamaCppNativeBaseUrl(baseUrl)}/props`;
		try {
			const response = await fetch(propsUrl, {
				headers,
				signal: AbortSignal.timeout(150),
			});
			if (!response.ok) {
				return null;
			}
			const payload = (await response.json()) as unknown;
			if (!isRecord(payload)) {
				return null;
			}
			return {
				contextWindow: extractLlamaCppContextWindow(payload),
				input: extractLlamaCppInputCapabilities(payload),
			};
		} catch {
			return null;
		}
	}

	async #discoverLlamaCppModels(providerConfig: DiscoveryProviderConfig): Promise<Model<Api>[]> {
		const baseUrl = this.#normalizeLlamaCppBaseUrl(providerConfig.baseUrl);
		const modelsUrl = `${baseUrl}/models`;

		const headers: Record<string, string> = { ...(providerConfig.headers ?? {}) };
		const apiKey = await this.authStorage.getApiKey(providerConfig.provider);
		if (apiKey && apiKey !== DEFAULT_LOCAL_TOKEN && apiKey !== kNoAuth) {
			headers.Authorization = `Bearer ${apiKey}`;
		}

		const [response, serverMetadata] = await Promise.all([
			fetch(modelsUrl, {
				headers,
				signal: AbortSignal.timeout(250),
			}),
			this.#discoverLlamaCppServerMetadata(baseUrl, headers),
		]);
		if (!response.ok) {
			throw new Error(`HTTP ${response.status} from ${modelsUrl}`);
		}
		const payload = (await response.json()) as { data?: Array<{ id: string }> };
		const models = payload.data ?? [];
		const discovered: Model<Api>[] = [];
		for (const item of models) {
			const id = item.id;
			if (!id) continue;
			discovered.push(
				enrichModelThinking({
					id,
					name: id,
					api: providerConfig.api,
					provider: providerConfig.provider,
					baseUrl,
					reasoning: false,
					input: serverMetadata?.input ?? ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: serverMetadata?.contextWindow ?? 128000,
					maxTokens: Math.min(serverMetadata?.contextWindow ?? Number.POSITIVE_INFINITY, 8192),
					headers,
					compat: {
						supportsStore: false,
						supportsDeveloperRole: false,
						supportsReasoningEffort: false,
					},
				}),
			);
		}
		return this.#applyProviderModelOverrides(providerConfig.provider, discovered);
	}

	async #discoverLmStudioModels(providerConfig: DiscoveryProviderConfig): Promise<Model<Api>[]> {
		const baseUrl = this.#normalizeLmStudioBaseUrl(providerConfig.baseUrl);
		const modelsUrl = `${baseUrl}/models`;

		const headers: Record<string, string> = { ...(providerConfig.headers ?? {}) };
		const apiKey = await this.authStorage.getApiKey(providerConfig.provider);
		if (apiKey && apiKey !== DEFAULT_LOCAL_TOKEN && apiKey !== kNoAuth) {
			headers.Authorization = `Bearer ${apiKey}`;
		}

		const response = await fetch(modelsUrl, {
			headers,
			signal: AbortSignal.timeout(250),
		});
		if (!response.ok) {
			throw new Error(`HTTP ${response.status} from ${modelsUrl}`);
		}
		const payload = (await response.json()) as { data?: Array<{ id: string }> };
		const models = payload.data ?? [];
		const discovered: Model<Api>[] = [];
		for (const item of models) {
			const id = item.id;
			if (!id) continue;
			discovered.push(
				enrichModelThinking({
					id,
					name: id,
					api: providerConfig.api,
					provider: providerConfig.provider,
					baseUrl,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
					headers,
					compat: {
						supportsStore: false,
						supportsDeveloperRole: false,
						supportsReasoningEffort: false,
					},
				}),
			);
		}
		return this.#applyProviderModelOverrides(providerConfig.provider, discovered);
	}

	#isLegacyLiteLLMProvider(provider: string): boolean {
		return (
			provider === "anthropic" &&
			this.#discoverableProviders.some(
				config => config.provider === provider && config.discovery.modelFamily === "claude",
			)
		);
	}

	#requiresLiteLLMAudit(provider: string): boolean {
		return provider === "litellm" || this.#isLegacyLiteLLMProvider(provider);
	}

	/** The same Messages endpoint and provider used by audited LiteLLM discovery. */
	getLiteLLMAnthropicMessagesRoute(): { provider: "anthropic" | "litellm"; baseUrl: string } | undefined {
		const primary = this.#discoverableProviders.find(config => config.provider === "litellm");
		const baseUrl = primary?.baseUrl ?? this.#providerOverrides.get("litellm")?.baseUrl;
		if (!baseUrl) return undefined;
		const legacy = this.#discoverableProviders.find(config => this.#isLegacyLiteLLMProvider(config.provider));
		return {
			provider: legacy ? "anthropic" : "litellm",
			baseUrl: liteLLMGateway(baseUrl, "", { messages: legacy?.baseUrl }).messages,
		};
	}

	async #resolveLiteLLMGateway(provider = "litellm") {
		const primary = this.#discoverableProviders.find(config => config.provider === "litellm");
		const legacy = this.#discoverableProviders.find(config => this.#isLegacyLiteLLMProvider(config.provider));
		const baseUrl = primary?.baseUrl ?? this.#providerOverrides.get("litellm")?.baseUrl;
		const apiKey = await this.#peekApiKeyForProvider(provider);
		if (!baseUrl || !isAuthenticated(apiKey)) throw new Error("Configure the LiteLLM gateway with /model first");
		return liteLLMGateway(baseUrl, apiKey, {
			catalog: primary?.discovery.baseUrl ?? (primary?.discovery.modelFamily ? undefined : baseUrl),
			messages: legacy?.baseUrl,
		});
	}

	async auditLiteLLM(options: Parameters<typeof auditLiteLLM>[2]) {
		return auditLiteLLM(path.dirname(this.#modelsConfigFile.path()), await this.#resolveLiteLLMGateway(), options);
	}

	async #discoverOpenAICompatModels(providerConfig: DiscoveryProviderConfig): Promise<Model<Api>[]> {
		if (providerConfig.provider === "litellm" || this.#isLegacyLiteLLMProvider(providerConfig.provider)) {
			const gateway = await this.#resolveLiteLLMGateway(providerConfig.provider);
			const catalog = await fetchLiteLLMCatalog(gateway);
			if (providerConfig.provider === "litellm")
				this.#liteLLMCatalogCount = [...catalog.entries.values()].filter(
					row => row.mode === "chat" || row.mode === "responses" || row.mode === undefined,
				).length;
			const models = await loadQualifiedLiteLLMModels(path.dirname(this.#modelsConfigFile.path()), gateway, catalog);
			return this.#isLegacyLiteLLMProvider(providerConfig.provider)
				? models
						.filter(model => model.api === "anthropic-messages")
						.map(model => ({ ...model, provider: "anthropic" }))
				: models;
		}

		const baseUrl = (providerConfig.baseUrl ?? "").replace(/\/+$/, "");
		if (!baseUrl) {
			throw new Error("openai-compat discovery requires a baseUrl");
		}

		const headers: Record<string, string> = { ...(providerConfig.headers ?? {}) };
		const configuredApiKey = this.#customProviderApiKeys.get(providerConfig.provider);
		const apiKey = configuredApiKey
			? resolveApiKeyConfig(configuredApiKey)
			: await this.#peekApiKeyForProvider(providerConfig.provider);
		if (apiKey && apiKey !== DEFAULT_LOCAL_TOKEN && apiKey !== kNoAuth) {
			headers.Authorization = `Bearer ${apiKey}`;
		}

		const { modelFamily, fallbackBaseUrl } = providerConfig.discovery;
		let discoveryBase = (providerConfig.discovery.baseUrl ?? baseUrl).replace(/\/+$/, "");
		const signal = AbortSignal.timeout(3000);
		const fetchCatalog = (url: string) =>
			fetch(`${url}/models`, { headers: { Accept: "application/json", ...headers }, signal });
		let response = await fetchCatalog(discoveryBase);
		const fallback = (fallbackBaseUrl ?? (modelFamily === "gpt" ? baseUrl : undefined))?.replace(/\/+$/, "");
		if ((response.status === 404 || response.status === 405) && fallback && fallback !== discoveryBase) {
			await response.body?.cancel();
			discoveryBase = fallback;
			response = await fetchCatalog(discoveryBase);
		}
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`HTTP ${response.status} from ${discoveryBase}/models`);
		}
		const payload = await response.json();
		const data = isRecord(payload) ? payload.data : undefined;
		if (modelFamily && !Array.isArray(data)) throw new Error("Invalid LiteLLM model catalog");
		const items: Array<{
			id: string;
			mode?: string;
			contextWindow?: number;
			context_window?: unknown;
			max_input_tokens?: unknown;
			max_output_tokens?: unknown;
		}> = providerConfig.provider === "vllm" ? parseVllmModelsPayload(payload) : Array.isArray(data) ? data : [];
		const splitOpenAI = modelFamily === "gpt" && discoveryBase !== baseUrl;
		const allowlist = this.#modelAllowlists.get(providerConfig.provider);
		const discovered: Model<Api>[] = [];
		for (const item of items) {
			const id = item?.id;
			if (typeof id !== "string" || !id) continue;
			if (modelFamily) {
				if (!(allowlist?.has(id) ?? isGatewayChatModel(id, modelFamily))) continue;
				if (item.mode && item.mode !== "chat" && !(modelFamily === "gpt" && item.mode === "responses")) continue;
			}
			const reference =
				providerConfig.api === "anthropic-messages"
					? getBundledModels("anthropic").find(model => model.id === id)
					: undefined;
			const advertisedContextWindow =
				positiveInteger(item.context_window) ??
				positiveInteger(item.max_input_tokens) ??
				positiveInteger(item.contextWindow);
			const gatewayReasoning = splitOpenAI && isGatewayChatModel(id, "gpt");
			const advertisedOutputLimit = positiveInteger(item.max_output_tokens);
			const contextWindow = advertisedContextWindow ?? reference?.contextWindow ?? 128000;
			discovered.push(
				enrichModelThinking({
					id,
					name: reference?.name ?? id,
					api: splitOpenAI ? "openai-responses" : providerConfig.api,
					provider: providerConfig.provider,
					baseUrl: splitOpenAI ? discoveryBase : baseUrl,
					reasoning: reference?.reasoning ?? gatewayReasoning,
					input: reference?.input ?? (gatewayReasoning ? ["text", "image"] : ["text"]),
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow,
					maxTokens:
						advertisedOutputLimit ??
						reference?.maxTokens ??
						(advertisedContextWindow === undefined
							? 8192
							: Math.max(1, Math.min(8192, Math.floor(advertisedContextWindow / 4)))),
					thinking:
						reference?.thinking ??
						(gatewayReasoning
							? createThinkingConfig(
									[Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
									"effort",
									Effort.Medium,
								)
							: undefined),
					compat: reference?.compat ?? (gatewayReasoning ? { supportsTemperature: false } : undefined),
					providerContextWindow: advertisedContextWindow,
					maxInputTokens: modelFamily ? positiveInteger(item.max_input_tokens) : undefined,
					headers: modelFamily ? undefined : headers,
				}),
			);
		}
		return this.#applyProviderModelOverrides(providerConfig.provider, discovered);
	}

	#normalizeLlamaCppBaseUrl(baseUrl?: string): string {
		const defaultBaseUrl = "http://127.0.0.1:8080";
		const raw = baseUrl || defaultBaseUrl;
		try {
			const parsed = new URL(raw);
			const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
			return `${parsed.protocol}//${parsed.host}${trimmedPath}`;
		} catch {
			return raw;
		}
	}

	#toLlamaCppNativeBaseUrl(baseUrl: string): string {
		try {
			const parsed = new URL(baseUrl);
			const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
			parsed.pathname = trimmedPath.endsWith("/v1") ? trimmedPath.slice(0, -3) || "/" : trimmedPath || "/";
			const normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
			return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
		} catch {
			return baseUrl.endsWith("/v1") ? baseUrl.slice(0, -3) : baseUrl;
		}
	}

	#normalizeLmStudioBaseUrl(baseUrl?: string): string {
		const defaultBaseUrl = "http://127.0.0.1:1234/v1";
		const raw = baseUrl || defaultBaseUrl;
		try {
			const parsed = new URL(raw);
			const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
			parsed.pathname = trimmedPath.endsWith("/v1") ? trimmedPath || "/v1" : `${trimmedPath}/v1`;
			return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
		} catch {
			return raw;
		}
	}
	#normalizeOllamaBaseUrl(baseUrl?: string): string {
		const raw = baseUrl || "http://127.0.0.1:11434";
		try {
			const parsed = new URL(raw);
			return `${parsed.protocol}//${parsed.host}`;
		} catch {
			return "http://127.0.0.1:11434";
		}
	}

	#applyProviderModelOverrides(provider: string, models: Model<Api>[]): Model<Api>[] {
		const allowlist = this.#modelAllowlists.get(provider);
		const allowedModels = allowlist ? models.filter(model => allowlist.has(model.id)) : models;
		const overrides = this.#modelOverrides.get(provider);
		if (!overrides || overrides.size === 0) return allowedModels;
		return allowedModels.map(model => {
			const override = overrides.get(model.id);
			if (!override) return model;
			return applyModelOverride(model, override);
		});
	}

	#applyModelOverrides(models: Model<Api>[], overrides: Map<string, Map<string, ModelOverride>>): Model<Api>[] {
		if (overrides.size === 0) return models;
		return models.map(model => {
			const providerOverrides = overrides.get(model.provider);
			if (!providerOverrides) return model;
			const override = providerOverrides.get(model.id);
			if (!override) return model;
			return applyModelOverride(model, override);
		});
	}
	#applyHardcodedModelPolicies(models: Model<Api>[], preserveDiscoveredThinking = false): Model<Api>[] {
		// Discovery caches contain provider-advertised metadata, which can lag the
		// bundled corrections. Reapply generated-model policy before a cached entry
		// replaces its bundled peer; explicit user overrides still run afterward.
		applyGeneratedModelPolicies(models, { preserveDiscoveredThinking });
		return models.map(rawModel => {
			const model =
				rawModel.provider === "litellm" && rawModel.api !== "openai-responses"
					? rawModel
					: applyCodexInteractionMetadata(rawModel);
			const gatewayClaude = this.#discoverableProviders.some(
				config => config.provider === model.provider && config.discovery.modelFamily === "claude",
			);
			if (gatewayClaude) {
				return {
					...model,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					compat: { ...model.compat, requiresThinkingEnabled: false, supportsMessageThreads: false },
				};
			}
			if (model.id !== "gpt-5.4" || model.provider === "github-copilot") {
				return model;
			}
			const overrides = this.#modelOverrides.get(model.provider)?.get(model.id);
			if (!overrides) {
				return applyModelOverride(model, { contextWindow: 1_000_000 });
			}
			return applyModelOverride(model, {
				contextWindow: overrides.contextWindow ?? 1_000_000,
				...overrides,
			});
		});
	}

	#rebuildCanonicalIndex(): void {
		this.#canonicalIndex = this.#buildCanonicalIndex(this.#models, this.#equivalenceConfig);
	}

	#parseModels(config: ModelsConfig): CustomModelOverlay[] {
		const models: CustomModelOverlay[] = [];

		for (const [providerName, providerConfig] of Object.entries(config.providers ?? {})) {
			const modelDefs = providerConfig.models ?? [];
			if (modelDefs.length === 0) continue; // Override-only, no custom models
			if (providerConfig.apiKey) {
				this.#customProviderApiKeys.set(providerName, providerConfig.apiKey);
			}
			for (const modelDef of modelDefs) {
				const model = buildCustomModelOverlay(
					providerName,
					providerConfig.baseUrl!,
					providerConfig.api as Api | undefined,
					providerConfig.headers,
					providerConfig.apiKey,
					providerConfig.authHeader,
					providerConfig.compat,
					modelDef as CustomModelDefinitionLike,
				);
				if (!model) continue;
				models.push(model);
			}
		}
		return models;
	}

	/**
	 * Get all models (built-in + custom).
	 * If models.json had errors, returns only built-in models.
	 */
	getAll(): Model<Api>[] {
		return this.#models.filter(model => this.#isQualifiedLiteLLMRoute(model));
	}

	#isQualifiedLiteLLMRoute(model: Model<Api>): boolean {
		return (
			!this.#requiresLiteLLMAudit(model.provider) ||
			(!!model.litellmAudit &&
				model.litellmAudit.expiresAt > Date.now() &&
				this.#providerDiscoveryStates.get(model.provider)?.status === "ok")
		);
	}

	getImageModels(provider: string): ImageModel[] {
		return this.#operationCatalog
			.getImageModels(provider)
			.map(model => ({ ...model, baseUrl: this.#providerOverrides.get(provider)?.baseUrl ?? model.baseUrl }));
	}

	getClassifierModels(provider: string): ClassifierModel[] {
		return this.#operationCatalog
			.getClassifierModels(provider)
			.map(model => ({ ...model, baseUrl: this.#providerOverrides.get(provider)?.baseUrl ?? model.baseUrl }));
	}

	getAnyModels(provider: string): AnyModel[] {
		return [
			...this.#models.filter(model => model.provider === provider),
			...this.getImageModels(provider),
			...this.getClassifierModels(provider),
		];
	}

	async refreshOperationModels(provider: string, signal?: AbortSignal): Promise<void> {
		const apiKey = await this.getApiKeyForProvider(provider);
		await this.#operationCatalog.refresh(provider, {
			apiKey,
			signal,
			baseUrl: this.getProviderBaseUrl(provider),
			...(provider === "llama.cpp"
				? {
						modelIds: this.getAll()
							.filter(model => model.provider === provider)
							.map(model => model.id),
					}
				: {}),
		});
	}

	isModelAvailable(model: Model<Api>): boolean {
		const disabledProviders = getDisabledProviderIdsFromSettings();
		return (
			this.#permitsModel(model) &&
			!disabledProviders.has(model.provider) &&
			this.#isQualifiedLiteLLMRoute(model) &&
			(!isAbliterationRoute(model.provider) ||
				this.#providerDiscoveryStates.get(model.provider)?.status !== "unauthenticated") &&
			(this.#keylessProviders.has(model.provider) || this.authStorage.hasAuth(model.provider))
		);
	}

	#filterCanonicalVariants(
		record: CanonicalModelRecord,
		options: CanonicalModelQueryOptions | undefined,
	): CanonicalModelVariant[] {
		const candidateKeys = options?.candidates
			? new Set(options.candidates.map(candidate => formatCanonicalVariantSelector(candidate)))
			: undefined;
		return record.variants.filter(variant => {
			if (candidateKeys && !candidateKeys.has(variant.selector)) {
				return false;
			}
			if (options?.availableOnly && !this.isModelAvailable(variant.model)) {
				return false;
			}
			return true;
		});
	}

	#providerRank(models: readonly Model<Api>[]): Map<string, number> {
		const configuredProviders = this.options.getProviderOrder?.() ?? [];
		const result = new Map<string, number>();
		let nextRank = 0;
		for (const provider of configuredProviders) {
			const normalized = provider.trim().toLowerCase();
			if (!normalized || result.has(normalized)) {
				continue;
			}
			result.set(normalized, nextRank);
			nextRank += 1;
		}
		for (const model of models) {
			const normalized = model.provider.toLowerCase();
			if (result.has(normalized)) {
				continue;
			}
			result.set(normalized, nextRank);
			nextRank += 1;
		}
		return result;
	}

	#resolveCanonicalVariant(
		variants: readonly CanonicalModelVariant[],
		allCandidates: readonly Model<Api>[],
	): CanonicalModelVariant | undefined {
		if (variants.length === 0) {
			return undefined;
		}
		const providerRank = this.#providerRank(allCandidates);
		const modelOrder = new Map<string, number>();
		for (let index = 0; index < allCandidates.length; index += 1) {
			modelOrder.set(formatCanonicalVariantSelector(allCandidates[index]!), index);
		}
		const sourceRank: Record<CanonicalModelVariant["source"], number> = {
			override: 1,
			bundled: 1,
			heuristic: 2,
			fallback: 3,
		};
		return [...variants].sort((left, right) => {
			const leftProviderRank = providerRank.get(left.model.provider.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
			const rightProviderRank = providerRank.get(right.model.provider.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
			if (leftProviderRank !== rightProviderRank) {
				return leftProviderRank - rightProviderRank;
			}
			const leftExact = left.model.id === left.canonicalId ? 0 : 1;
			const rightExact = right.model.id === right.canonicalId ? 0 : 1;
			if (leftExact !== rightExact) {
				return leftExact - rightExact;
			}
			if (sourceRank[left.source] !== sourceRank[right.source]) {
				return sourceRank[left.source] - sourceRank[right.source];
			}
			if (left.model.id.length !== right.model.id.length) {
				return left.model.id.length - right.model.id.length;
			}
			const leftOrder = modelOrder.get(left.selector) ?? Number.MAX_SAFE_INTEGER;
			const rightOrder = modelOrder.get(right.selector) ?? Number.MAX_SAFE_INTEGER;
			return leftOrder - rightOrder;
		})[0];
	}

	getCanonicalModels(options?: CanonicalModelQueryOptions): CanonicalModelRecord[] {
		const records: CanonicalModelRecord[] = [];
		for (const record of this.#canonicalIndex.records) {
			const variants = this.#filterCanonicalVariants(record, options);
			if (variants.length === 0) {
				continue;
			}
			records.push({
				id: record.id,
				name: record.name,
				variants,
			});
		}
		return records;
	}

	getCanonicalVariants(canonicalId: string, options?: CanonicalModelQueryOptions): CanonicalModelVariant[] {
		const record = this.#canonicalIndex.byId.get(canonicalId.trim().toLowerCase());
		if (!record) {
			return [];
		}
		return this.#filterCanonicalVariants(record, options);
	}

	resolveCanonicalModel(canonicalId: string, options?: CanonicalModelQueryOptions): Model<Api> | undefined {
		const variants = this.getCanonicalVariants(canonicalId, options);
		if (variants.length === 0) {
			return undefined;
		}
		const candidates = options?.candidates ?? (options?.availableOnly ? this.getAvailable() : this.getAll());
		return this.#resolveCanonicalVariant(variants, candidates)?.model;
	}

	getCanonicalId(model: Model<Api>): string | undefined {
		return this.#canonicalIndex.bySelector.get(formatCanonicalVariantSelector(model).toLowerCase());
	}

	/**
	 * Get only models that have auth configured.
	 * This is a fast check that doesn't refresh OAuth tokens.
	 */
	getAvailable(): Model<Api>[] {
		return this.#models.filter(model => this.isModelAvailable(model));
	}

	/**
	 * Provider ids explicitly configured in models.yml.
	 * Empty when no config has been loaded (e.g. a fresh install before `/model`).
	 * Used to keep automatic model selection scoped to providers the user has
	 * actually set up, rather than probing the entire bundled catalog.
	 */
	getConfiguredProviderIds(): Set<string> {
		return new Set(this.#configuredProviderIds);
	}

	/** Whether this provider is explicitly or implicitly configured to run without credentials. */
	isProviderKeyless(provider: string): boolean {
		return this.#keylessProviders.has(provider);
	}

	getDiscoverableProviders(): string[] {
		const disabledProviders = getDisabledProviderIdsFromSettings();
		return [
			...new Set([
				...this.#discoverableProviders.map(provider => provider.provider),
				...ABLITERATION_ROUTE_IDS.filter(provider => this.authStorage.hasAuth(provider)),
			]),
		].filter(provider => !disabledProviders.has(provider));
	}

	/** Configured and authenticated providers remain browsable even with an empty catalog. */
	getProviderInventory(): string[] {
		const disabled = getDisabledProviderIdsFromSettings();
		return [
			...new Set([
				...this.#configuredProviderIds,
				...ABLITERATION_ROUTE_IDS.filter(provider => this.authStorage.hasAuth(provider)),
				...this.#discoverableProviders
					.filter(
						provider =>
							!provider.optional || this.#providerDiscoveryStates.get(provider.provider)?.status === "ok",
					)
					.map(provider => provider.provider),
				...this.#models.filter(model => this.authStorage.hasAuth(model.provider)).map(model => model.provider),
			]),
		].filter(provider => !disabled.has(provider));
	}

	getProviderDiscoveryState(provider: string): ProviderDiscoveryState | undefined {
		return this.#providerDiscoveryStates.get(provider);
	}

	/** Automatic selections for hosted gateways are restricted to live, eligible routes. */
	getAutomaticModelCandidates(provider: string, models: Model<Api>[]): Model<Api>[] {
		const subscription = provider === "openai-codex";
		if (!subscription && !this.#requiresLiteLLMAudit(provider)) return models;
		const discovery = this.getProviderDiscoveryState(provider);
		if (discovery?.status !== "ok" || discovery.stale) return [];
		if (subscription && this.getProviderAccessState(provider).credentialSource !== "stored-oauth") return [];
		const advertised = new Set(discovery.models);
		return models.filter(
			model =>
				model.provider === provider &&
				model.visibility !== "hide" &&
				advertised.has(model.id) &&
				(subscription
					? model.api === "openai-codex-responses"
					: model.litellmAudit?.capability === "agent" && model.litellmAudit.expiresAt > Date.now()),
		);
	}

	/** Match a session's credential with the one that fetched its live Abliteration catalog. */
	async getAbliterationCatalogBinding(model: Model<Api>, sessionId: string): Promise<string | undefined> {
		if (!isAbliterationRoute(model.provider)) return undefined;
		const state = this.#providerDiscoveryStates.get(model.provider);
		if (!state?.models.includes(model.id)) return undefined;
		const binding = this.#abliterationCatalogBindings.get(state);
		if (!binding) return undefined;
		const key = await this.getApiKey(model, sessionId);
		if (!isAuthenticated(key) || state !== this.#providerDiscoveryStates.get(model.provider)) return undefined;
		if (binding === abliterationModelManagerOptions(model.provider, key).cacheNamespace) return binding;
	}

	getProviderPickerMetadata(provider: string): ProviderPickerMetadata | undefined {
		return (
			this.#pickerMetadata.get(provider) ??
			(isAbliterationRoute(provider)
				? { groupId: "abliteration", groupLabel: "Abliteration", sectionLabel: ABLITERATION_ROUTES[provider].label }
				: undefined)
		);
	}

	getProviderAccessState(provider: string): ProviderAccessState {
		if (!this.#permitsProvider(provider)) {
			return { provider, configured: false, status: "unconfigured", catalogFreshness: "none", selectable: false };
		}
		if (this.options.supportedModelsOnly && provider === VERTEX_FAMILY_PROVIDER) {
			const configured = this.authStorage.getCredentialSource(provider) === "stored-oauth";
			return {
				provider,
				configured,
				credentialSource: configured ? "stored-oauth" : undefined,
				status: configured ? "configured-unverified" : "unconfigured",
				catalogFreshness: "none",
				selectable: configured,
			};
		}
		const groupId = this.getProviderPickerMetadata(provider)?.groupId;
		const discovery =
			this.#providerDiscoveryStates.get(provider) ??
			(groupId
				? [...this.#pickerMetadata.entries()]
						.filter(([, metadata]) => metadata.groupId === groupId)
						.map(([groupProvider]) => this.#providerDiscoveryStates.get(groupProvider))
						.find(Boolean)
				: undefined);
		const explicitConfiguration = this.#configuredProviderIds.has(provider);
		const detected = discovery?.status === "ok";
		const observedCredentialSource =
			this.authStorage.getCredentialSource(provider) ?? this.#lastCredentialSources.get(provider);
		const configured =
			explicitConfiguration || (observedCredentialSource !== undefined && observedCredentialSource !== "keyless");
		const optionalImplicitProvider = discovery?.optional === true && !explicitConfiguration;
		const credentialSource: ProviderCredentialSource | undefined =
			this.#keylessProviders.has(provider) && (explicitConfiguration || detected)
				? "keyless"
				: observedCredentialSource === "keyless"
					? undefined
					: observedCredentialSource;
		const catalogFreshness = discovery?.stale ? "stale" : discovery?.status === "ok" ? "fresh" : "none";
		const localCredentialFailure = getProviderLocalCredentialFailure(provider);
		let status: ProviderAccessStatus;
		if (localCredentialFailure) status = "reauth-required";
		else if (optionalImplicitProvider && !configured && !detected) status = "unconfigured";
		else if (!credentialSource && !detected) status = "unconfigured";
		else if (discovery?.status === "checking") status = "checking";
		else if (discovery?.status === "unauthenticated") status = "reauth-required";
		else if (discovery?.status === "unavailable" || (discovery?.status === "cached" && discovery.error))
			status = "unreachable";
		else if (discovery?.status === "ok") status = "connected";
		else status = "configured-unverified";
		return {
			provider,
			configured,
			credentialSource,
			status,
			catalogFreshness,
			failureReason: localCredentialFailure ?? sanitizeProviderFailure(discovery?.error),
			lastCheckedAt: localCredentialFailure ? Date.now() : discovery?.checkedAt,
			selectable: (status === "connected" || status === "configured-unverified") && !discovery?.stale,
		};
	}

	/**
	 * Find a model by provider and ID.
	 */
	find(provider: string, modelId: string): Model<Api> | undefined {
		return resolveProviderModelReference(provider, modelId, this.getAll());
	}

	/**
	 * Get the base URL associated with a provider, if any model defines one.
	 */
	getProviderBaseUrl(provider: string): string | undefined {
		return this.#models.find(m => m.provider === provider && m.baseUrl)?.baseUrl;
	}

	/**
	 * Get API key for a model.
	 */
	async getApiKey(model: Model<Api>, sessionId?: string): Promise<string | undefined> {
		if (!this.#permitsModel(model) || (this.options.supportedModelsOnly && model.provider === VERTEX_FAMILY_PROVIDER))
			return undefined;
		if (isAbliterationRoute(model.provider)) assertAbliterationModel(model);
		if (this.#keylessProviders.has(model.provider)) {
			return kNoAuth;
		}
		const key = await this.authStorage.getApiKey(model.provider, sessionId, {
			baseUrl: model.baseUrl,
			modelId: model.id,
			kiroConnection: model.kiroConnection,
		});
		if (this.#requiresLiteLLMAudit(model.provider)) {
			const current = this.find(model.provider, model.id);
			if (
				!current ||
				current.baseUrl !== model.baseUrl ||
				current.api !== model.api ||
				current.litellmAudit?.capability !== model.litellmAudit?.capability ||
				!matchesLiteLLMAuditCredential(current, key)
			)
				throw new Error(liteLLMAuditRequired(model.id));
		}
		return key;
	}

	/**
	 * Get API key for a provider (e.g., "openai").
	 */
	async getApiKeyForProvider(provider: string, sessionId?: string, baseUrl?: string): Promise<string | undefined> {
		if (isAbliterationRoute(provider) && baseUrl)
			assertAbliterationModel({ provider, api: ABLITERATION_ROUTES[provider].api, baseUrl });
		if (this.#keylessProviders.has(provider)) {
			return kNoAuth;
		}
		return this.authStorage.getApiKey(provider, sessionId, { baseUrl });
	}

	async #peekApiKeyForProvider(provider: string): Promise<string | undefined> {
		if (this.#keylessProviders.has(provider)) {
			return kNoAuth;
		}
		return this.authStorage.peekApiKey(provider);
	}

	/**
	 * Check if a model is using OAuth credentials (subscription).
	 */
	isUsingOAuth(model: Model<Api>): boolean {
		return this.authStorage.hasOAuth(model.provider);
	}

	/**
	 * Remove custom API/OAuth registrations for a specific extension source.
	 */
	clearSourceRegistrations(sourceId: string): void {
		unregisterCustomApis(sourceId);
		unregisterOAuthProviders(sourceId);
		const sourceProviders = this.#runtimeProvidersBySource.get(sourceId);
		if (!sourceProviders || sourceProviders.size === 0) {
			return;
		}
		this.#runtimeProvidersBySource.delete(sourceId);
		for (const providerName of sourceProviders) {
			if (this.#runtimeProviderSourceByName.get(providerName) !== sourceId) {
				continue;
			}
			this.#runtimeProviderSourceByName.delete(providerName);
			this.#runtimeProviderApiKeys.delete(providerName);
			this.#runtimeModelOverlays = this.#runtimeModelOverlays.filter(overlay => overlay.provider !== providerName);
		}
		this.#reloadStaticModels();
		this.#rebuildCanonicalIndex();
	}

	/**
	 * Remove registrations for extension sources that are no longer active.
	 */
	syncExtensionSources(activeSourceIds: string[]): void {
		const activeSources = new Set(activeSourceIds);
		for (const sourceId of this.#registeredProviderSources) {
			if (activeSources.has(sourceId)) {
				continue;
			}
			this.clearSourceRegistrations(sourceId);
			this.#registeredProviderSources.delete(sourceId);
		}
	}

	/**
	 * Register a provider dynamically (from extensions).
	 *
	 * If provider has models: replaces all existing models for this provider.
	 * If provider has only baseUrl/headers: overrides existing models' URLs.
	 * If provider has streamSimple: registers a custom API streaming function.
	 * If provider has oauth: registers OAuth provider for provider sign-in.
	 */
	registerProvider(providerName: string, config: ProviderConfigInput, sourceId?: string): void {
		if (this.options.supportedModelsOnly) {
			throw new Error(
				`Model provider ${providerName} cannot be registered by an extension. Connect a supported provider with /model.`,
			);
		}
		if (isAbliterationRoute(providerName))
			throw new Error(`Provider ${providerName} is a built-in Abliteration route.`);
		if (config.streamSimple && !config.api) {
			throw new Error(`Provider ${providerName}: "api" is required when registering streamSimple.`);
		}

		validateProviderConfiguration(
			providerName,
			{
				baseUrl: config.baseUrl,
				apiKey: config.apiKey,
				api: config.api,
				oauthConfigured: Boolean(config.oauth),
				models: (config.models ?? []) as ProviderValidationModel[],
			},
			"runtime-register",
		);

		if (config.streamSimple && config.api) {
			const streamSimple = config.streamSimple;
			registerCustomApi(config.api, streamSimple, sourceId, (model, context, options) =>
				streamSimple(model, context, options as SimpleStreamOptions),
			);
		}

		if (config.oauth) {
			registerOAuthProvider({
				...config.oauth,
				id: providerName,
				sourceId,
			});
		}

		if (sourceId) {
			this.#registeredProviderSources.add(sourceId);
			const previousSourceId = this.#runtimeProviderSourceByName.get(providerName);
			if (previousSourceId && previousSourceId !== sourceId) {
				const previousProviders = this.#runtimeProvidersBySource.get(previousSourceId);
				previousProviders?.delete(providerName);
				if (previousProviders && previousProviders.size === 0) {
					this.#runtimeProvidersBySource.delete(previousSourceId);
				}
			}
			const sourceProviders = this.#runtimeProvidersBySource.get(sourceId) ?? new Set<string>();
			sourceProviders.add(providerName);
			this.#runtimeProvidersBySource.set(sourceId, sourceProviders);
			this.#runtimeProviderSourceByName.set(providerName, sourceId);
		}
		if (config.apiKey) {
			this.#customProviderApiKeys.set(providerName, config.apiKey);
			// Persist runtime API keys so they survive #reloadStaticModels() cycles
			this.#runtimeProviderApiKeys.set(providerName, config.apiKey);
		}

		if (config.models && config.models.length > 0) {
			// Build model overlays that persist across refresh() cycles
			const newOverlays: CustomModelOverlay[] = [];
			for (const modelDef of config.models) {
				const overlay = buildCustomModelOverlay(
					providerName,
					config.baseUrl!,
					config.api,
					config.headers,
					config.apiKey,
					config.authHeader,
					config.compat,
					modelDef as CustomModelDefinitionLike,
				);
				if (!overlay) {
					throw new Error(`Provider ${providerName}, model ${modelDef.id}: no "api" specified.`);
				}
				newOverlays.push(overlay);
			}
			// Store as runtime overlays so they survive #reloadStaticModels()
			this.#runtimeModelOverlays = this.#runtimeModelOverlays.filter(m => m.provider !== providerName);
			this.#runtimeModelOverlays.push(...newOverlays);

			// Also update #models immediately for the current cycle
			const nextModels = this.#models.filter(m => m.provider !== providerName);
			for (const overlay of newOverlays) {
				nextModels.push(finalizeCustomModel(overlay, { useDefaults: true }));
			}

			if (config.oauth?.modifyModels) {
				const credential = this.authStorage.getOAuthCredential(providerName);
				if (credential) {
					this.#models = config.oauth.modifyModels(nextModels, credential);
					this.#rebuildCanonicalIndex();
					return;
				}
			}

			this.#models = nextModels;
			this.#rebuildCanonicalIndex();
			return;
		}

		if (config.baseUrl) {
			this.#models = this.#models.map(m => {
				if (m.provider !== providerName) return m;
				return {
					...m,
					baseUrl: config.baseUrl ?? m.baseUrl,
					headers: config.headers ? { ...m.headers, ...config.headers } : m.headers,
				};
			});
			this.#rebuildCanonicalIndex();
		}
	}

	/**
	 * Suppress a specific model selector (e.g., "provider/id") until a specific timestamp.
	 */
	suppressSelector(selector: string, untilMs: number): void {
		this.#suppressedSelectors.set(normalizeSuppressedSelector(selector), untilMs);
	}

	/**
	 * Check if a model selector is currently suppressed due to rate limits.
	 */
	isSelectorSuppressed(selector: string): boolean {
		const normalizedSelector = normalizeSuppressedSelector(selector);
		const suppressedUntil = this.#suppressedSelectors.get(normalizedSelector);
		if (!suppressedUntil) return false;
		if (suppressedUntil <= Date.now()) {
			this.#suppressedSelectors.delete(normalizedSelector);
			return false;
		}
		return true;
	}
}

/**
 * Input type for registerProvider API (from extensions).
 */
export interface ProviderConfigInput {
	baseUrl?: string;
	apiKey?: string;
	api?: Api;
	streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	headers?: Record<string, string>;
	compat?: Model<Api>["compat"];
	authHeader?: boolean;
	oauth?: {
		name: string;
		login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials | string>;
		refreshToken?(credentials: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials>;
		getApiKey?(credentials: OAuthCredentials): string;
		modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
	};
	models?: Array<{
		id: string;
		name: string;
		api?: Api;
		baseUrl?: string;
		reasoning: boolean;
		thinking?: ThinkingConfig;
		input: ("text" | "image")[];
		cost: import("@f5-sales-demo/pi-ai").ModelCost;
		contextWindow: number;
		maxTokens: number;
		headers?: Record<string, string>;
		compat?: Model<Api>["compat"];
		contextPromotionTarget?: string;
		premiumMultiplier?: number;
	}>;
}
