import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { canonicalizeOAuthProviderId, type Model, ReasoningEffort } from "@f5-sales-demo/pi-ai";
import { findAutomaticModel } from "../../config/model-catalog";
import { DEFAULT_MODEL_ROLES, type Settings } from "../../config/settings";
import type { VllmDiscoveredModel } from "../../config/vllm-config";
import { applySubscriptionProfileRoles, type SubscriptionProfileId } from "../../routing/subscription-profiles";
import { VERTEX_LOGIN_MODEL } from "./vertex-login-flow";

export interface LoginModelChoice {
	label: string;
	description: string;
	provider: string;
	modelId: string;
	thinkingLevel?: ThinkingLevel;
}

export interface LiteLLMLoginModelChoice extends LoginModelChoice {
	provider: "anthropic" | "litellm";
}

export const LITELLM_LOGIN_MODEL_CHOICES: readonly LiteLLMLoginModelChoice[] = [
	{
		label: "GPT-6.1 Sol",
		description: "OpenAI Responses model with medium reasoning",
		provider: "litellm",
		modelId: "gpt-6.1-sol",
		thinkingLevel: ThinkingLevel.Medium,
	},
	{
		label: "Claude Opus 5.5",
		description: "Anthropic Messages model with high reasoning",
		provider: "anthropic",
		modelId: "claude-opus-5-5",
		thinkingLevel: ThinkingLevel.High,
	},
];

export const GOOGLE_ANTIGRAVITY_LOGIN_MODEL_CHOICE: LoginModelChoice = {
	label: "Gemini 3.6 Flash High",
	description: "Google Antigravity model with high reasoning",
	provider: "google-antigravity",
	modelId: "gemini-3.6-flash-high",
	thinkingLevel: ThinkingLevel.High,
};

export const GOOGLE_VERTEX_LOGIN_MODEL_CHOICE: LoginModelChoice = {
	label: "Gemini 4 Argon",
	description: "Corporate Vertex AI model with medium reasoning",
	provider: "google-vertex",
	modelId: VERTEX_LOGIN_MODEL,
	thinkingLevel: ThinkingLevel.Medium,
};

export const OPENAI_CODEX_LOGIN_MODEL_CHOICE: LoginModelChoice = {
	label: "GPT-6.1 Sol",
	description: "OpenAI Codex subscription model with medium reasoning",
	provider: "openai-codex",
	modelId: "gpt-6.1-sol",
	thinkingLevel: ThinkingLevel.Medium,
};

export const ANTHROPIC_LOGIN_MODEL_CHOICE: LoginModelChoice = {
	label: "Claude Sonnet 5.5",
	description: "Anthropic API model with medium thinking",
	provider: "anthropic",
	modelId: "claude-sonnet-5-5",
	thinkingLevel: ThinkingLevel.Medium,
};

export function getAvailableLiteLLMLoginModelChoices(availableModelIds: readonly string[]): LiteLLMLoginModelChoice[] {
	return LITELLM_LOGIN_MODEL_CHOICES.flatMap(choice => {
		const family = choice.provider === "anthropic" ? "opus" : "sol";
		const id = findAutomaticModel(`${choice.provider}/latest-${family}`, availableModelIds, id => ({
			provider: choice.provider,
			id,
		}));
		if (!id) return [];
		const version = family === "sol" ? id.split("-")[1] : id.split("-").slice(2, 4).join(".");
		return [{ ...choice, modelId: id, label: family === "sol" ? `GPT-${version} Sol` : `Claude Opus ${version}` }];
	});
}

/**
 * Build the curated role defaults for a model family selected through LiteLLM.
 *
 * LiteLLM has its own model catalog, so this deliberately does not run OAuth
 * entitlement checks. It shares only the reviewed OAuth role policy and maps
 * that policy onto the provider namespace used by the LiteLLM configuration.
 */
export function getLiteLLMLoginModelRoles(choice: LiteLLMLoginModelChoice): Record<string, string> {
	if (choice.provider === "anthropic") {
		return {
			smol: `${choice.provider}/latest-haiku:low`,
			default: `${choice.provider}/latest-sonnet:medium`,
			slow: `${choice.provider}/latest-opus:high`,
			plan: `${choice.provider}/latest-opus:high`,
		};
	}
	return { ...DEFAULT_MODEL_ROLES };
}

export function getVllmLoginModelChoices(models: readonly VllmDiscoveredModel[]): LoginModelChoice[] {
	return models.map(model => ({
		label: model.id,
		description:
			model.contextWindow === undefined
				? "Context limit not advertised; using compatibility defaults"
				: `${model.contextWindow.toLocaleString("en-US")} token context`,
		provider: "vllm",
		modelId: model.id,
	}));
}

function resolveLoginThinkingLevel(choice: LoginModelChoice, model: Model): ThinkingLevel {
	if (choice.thinkingLevel !== undefined) return choice.thinkingLevel;
	return model.thinking?.supportedLevels.some(level => level.effort === ReasoningEffort.None)
		? ThinkingLevel.Off
		: ThinkingLevel.Inherit;
}

export function formatLoginThinkingState(level: ThinkingLevel | undefined): string {
	if (level === undefined || level === ThinkingLevel.Inherit) return "provider default thinking";
	if (level === ThinkingLevel.Off) return "thinking off";
	return `thinking ${level}`;
}

/**
 * Minimal session surface needed to apply a model after a successful login.
 * Kept structural so the login flow can call it without pulling in the full
 * AgentSession type, and so it stays trivially unit-testable.
 */
interface BaseModelApplicableSession {
	modelRegistry: { getAll(): Model[] };
	setModel(model: Model, role: "default", options: { selector: string; thinkingLevel: ThinkingLevel }): Promise<void>;
}

interface ModelApplicableSession extends BaseModelApplicableSession {
	model?: Model;
	thinkingLevel?: ThinkingLevel;
	modelRegistry: {
		getAll(): Model[];
		getProviderDiscoveryState?(provider: string): { status: string; stale: boolean; models: string[] } | undefined;
	};
	settings?: Pick<Settings, "getModelRoles" | "get" | "set">;
	setModelTemporary?(model: Model, thinkingLevel?: ThinkingLevel): Promise<void>;
	setThinkingLevel(level: ThinkingLevel): void;
}

/**
 * After a successful `/login`, apply the model the user explicitly selected as
 * the active and persisted default model, including its thinking level.
 *
 * Returns true when the exact provider/model pair resolves after registry refresh.
 */
export async function applyModelAfterLogin(
	session: BaseModelApplicableSession,
	choice: LoginModelChoice,
): Promise<boolean> {
	const resolved = session.modelRegistry
		.getAll()
		.find(model => model.provider === choice.provider && model.id === choice.modelId);
	if (!resolved) return false;
	const selector = `${choice.provider}/${choice.modelId}`;
	await session.setModel(resolved, "default", {
		selector,
		thinkingLevel: resolveLoginThinkingLevel(choice, resolved),
	});
	return true;
}

/**
 * Apply a provider's curated model after OAuth login.
 *
 * Providers without a curated choice, or registries that do not advertise the
 * exact preferred model, leave the active and persisted model unchanged.
 */
export async function applyOAuthLoginModel(
	session: ModelApplicableSession,
	providerId: string,
): Promise<LoginModelChoice | undefined> {
	const canonicalProvider = canonicalizeOAuthProviderId(providerId);
	const template =
		canonicalProvider === ANTHROPIC_LOGIN_MODEL_CHOICE.provider
			? ANTHROPIC_LOGIN_MODEL_CHOICE
			: canonicalProvider === GOOGLE_ANTIGRAVITY_LOGIN_MODEL_CHOICE.provider
				? GOOGLE_ANTIGRAVITY_LOGIN_MODEL_CHOICE
				: canonicalProvider === OPENAI_CODEX_LOGIN_MODEL_CHOICE.provider
					? OPENAI_CODEX_LOGIN_MODEL_CHOICE
					: undefined;
	if (!template) return undefined;
	const discovery = session.modelRegistry.getProviderDiscoveryState?.(canonicalProvider);
	if (session.modelRegistry.getProviderDiscoveryState && (discovery?.status !== "ok" || discovery.stale)) {
		return undefined;
	}

	const choice = resolveAvailableLoginChoice(template, session.modelRegistry.getAll(), discovery?.models);
	if (!choice) return undefined;

	const settings = session.settings;
	const storedProfile = settings?.get("routing.profile");
	const previousProfile: "none" | SubscriptionProfileId =
		storedProfile === "anthropic" || storedProfile === "google-antigravity" || storedProfile === "openai-codex"
			? storedProfile
			: "none";
	const storedRoutingMode = settings?.get("routing.mode");
	const previousRoutingMode =
		storedRoutingMode === "shadow" || storedRoutingMode === "auto" ? storedRoutingMode : "off";
	const previousRoles = settings
		? Object.fromEntries(
				Object.entries(settings.getModelRoles()).filter(
					(entry): entry is [string, string] => entry[1] !== undefined,
				),
			)
		: {};
	const previousModel = session.model;
	const previousThinkingLevel = session.thinkingLevel;
	let nextRoles: Record<string, string> | undefined;
	if (settings) {
		const available = discovery
			? discovery.models.map(modelId => `${canonicalProvider}/${modelId}`)
			: session.modelRegistry.getAll().map(model => `${model.provider}/${model.id}`);
		const profile = applySubscriptionProfileRoles(
			canonicalProvider as SubscriptionProfileId,
			previousRoles,
			available,
		);
		if (!profile.applied) return undefined;
		nextRoles = profile.roles;
	}

	try {
		if (settings && nextRoles) {
			settings.set("routing.mode", "off");
			settings.set("routing.profile", canonicalProvider as SubscriptionProfileId);
		}
		const applied = await applyModelAfterLogin(session, choice);
		if (applied && settings && nextRoles) settings.set("modelRoles", nextRoles);
		if (!applied && settings) {
			settings.set("modelRoles", previousRoles);
			settings.set("routing.mode", previousRoutingMode);
			settings.set("routing.profile", previousProfile);
		}
		return applied ? choice : undefined;
	} catch (error) {
		const rollbackErrors: unknown[] = [];
		if (settings) {
			try {
				settings.set("modelRoles", previousRoles);
				settings.set("routing.mode", previousRoutingMode);
				settings.set("routing.profile", previousProfile);
			} catch (rollbackError) {
				rollbackErrors.push(rollbackError);
			}
		}
		try {
			if (previousModel && session.setModelTemporary) {
				await session.setModelTemporary(previousModel, previousThinkingLevel);
			} else if (previousThinkingLevel !== undefined) {
				session.setThinkingLevel(previousThinkingLevel);
			}
		} catch (rollbackError) {
			rollbackErrors.push(rollbackError);
		}
		if (rollbackErrors.length > 0) {
			throw new AggregateError([error, ...rollbackErrors], "OAuth login model rollback was incomplete");
		}
		throw error;
	}
}

function resolveAvailableLoginChoice(
	choice: LoginModelChoice,
	models: readonly Model[],
	advertised?: readonly string[],
): LoginModelChoice | undefined {
	const available = models.filter(
		model => model.provider === choice.provider && (!advertised || advertised.includes(model.id)),
	);
	const family =
		choice.provider === "anthropic"
			? choice.modelId.startsWith("claude-sonnet-")
				? "sonnet"
				: "opus"
			: ["litellm", "openai-codex"].includes(choice.provider)
				? "sol"
				: undefined;
	const selected = family
		? findAutomaticModel(`${choice.provider}/latest-${family}`, available, model => model)
		: available.find(model => model.id === choice.modelId);
	if (!selected) return undefined;
	return selected.id === choice.modelId ? choice : { ...choice, modelId: selected.id, label: selected.name };
}

/** Read-only recommendation. Cached inventory never authorizes a recommendation. */
export function getLoginRecommendation(
	registry: {
		getAll(): Model[];
		getProviderDiscoveryState?(provider: string): { status: string; stale: boolean; models: string[] } | undefined;
	},
	providerId: string,
): LoginModelChoice | undefined {
	const provider = canonicalizeOAuthProviderId(providerId);
	const discovery = registry.getProviderDiscoveryState?.(provider);
	if (discovery?.status !== "ok" || discovery.stale) return undefined;
	if (provider === "kiro" || provider === "abliteration") {
		const models = registry
			.getAll()
			.filter(model => model.provider === provider && discovery.models.includes(model.id));
		const model =
			models.find(model => model.providerDefault) ??
			(provider === "abliteration" ? models.sort((a, b) => a.id.localeCompare(b.id))[0] : undefined);
		return model
			? {
					provider,
					modelId: model.id,
					label: model.name,
					description:
						provider === "kiro"
							? "Kiro service default"
							: model.providerDefault
								? "Abliteration project default"
								: "Available Abliteration model",
				}
			: undefined;
	}
	const choices = [
		ANTHROPIC_LOGIN_MODEL_CHOICE,
		OPENAI_CODEX_LOGIN_MODEL_CHOICE,
		GOOGLE_ANTIGRAVITY_LOGIN_MODEL_CHOICE,
		GOOGLE_VERTEX_LOGIN_MODEL_CHOICE,
		...LITELLM_LOGIN_MODEL_CHOICES,
	];
	for (const choice of choices) {
		if (choice.provider !== provider) continue;
		const resolved = resolveAvailableLoginChoice(choice, registry.getAll(), discovery.models);
		if (resolved) return resolved;
	}
	return undefined;
}

export interface ProviderConnectedResult {
	provider: string;
	recommendation?: LoginModelChoice;
	discoveryError?: string;
}
