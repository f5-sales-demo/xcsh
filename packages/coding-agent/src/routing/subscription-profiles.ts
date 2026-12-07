import { findAutomaticModel, parseAutomaticModelSelector } from "../config/model-catalog";
import type { RoutingPoolConfig } from "./types";

export type SubscriptionProfileId = "anthropic" | "google-antigravity" | "openai-codex";

export interface SubscriptionRoutingProfile {
	id: SubscriptionProfileId;
	provider: string;
	roles: Readonly<Record<"smol" | "default" | "slow" | "plan", string>>;
	pool?: RoutingPoolConfig;
}

const OPENAI_CODEX_POOL: RoutingPoolConfig = {
	id: "openai-codex/gpt-6",
	provider: "openai-codex",
	tiers: {
		utility: "gpt-6-luna",
		balanced: "gpt-5.6-terra",
		frontier: "gpt-6-sol",
	},
	effortPolicy: {
		byTier: { utility: "low", balanced: "medium", frontier: "high" },
		frontierEscalation: { effort: "xhigh", minimumComplexityScore: 90 },
	},
};

const ANTHROPIC_POOL: RoutingPoolConfig = {
	id: "anthropic/claude",
	provider: "anthropic",
	tiers: {
		utility: "claude-haiku-5-5",
		balanced: "claude-sonnet-5-5",
		frontier: "claude-opus-5-5",
	},
	effortPolicy: {
		byTier: { utility: "low", balanced: "medium", frontier: "high" },
		frontierEscalation: { effort: "xhigh", minimumComplexityScore: 90 },
	},
};

export const SUBSCRIPTION_ROUTING_PROFILES: Readonly<Record<SubscriptionProfileId, SubscriptionRoutingProfile>> = {
	anthropic: {
		id: "anthropic",
		provider: "anthropic",
		roles: {
			smol: "anthropic/latest-haiku:low",
			default: "anthropic/latest-sonnet:medium",
			slow: "anthropic/latest-opus:high",
			plan: "anthropic/latest-opus:high",
		},
		pool: ANTHROPIC_POOL,
	},
	"google-antigravity": {
		id: "google-antigravity",
		provider: "google-antigravity",
		roles: {
			smol: "google-antigravity/gemini-3.6-flash-high:high",
			default: "google-antigravity/gemini-3.6-flash-high:high",
			slow: "google-antigravity/gemini-3.1-pro-high-vertex:high",
			plan: "google-antigravity/gemini-3.1-pro-high-vertex:high",
		},
	},
	"openai-codex": {
		id: "openai-codex",
		provider: "openai-codex",
		roles: {
			smol: "openai-codex/gpt-6-luna:low",
			default: "openai-codex/latest-sol:medium",
			slow: "openai-codex/latest-sol:high",
			plan: "openai-codex/latest-sol:high",
		},
		pool: OPENAI_CODEX_POOL,
	},
};

function modelSelector(roleSelector: string): string {
	const colon = roleSelector.lastIndexOf(":");
	return colon > roleSelector.indexOf("/") ? roleSelector.slice(0, colon) : roleSelector;
}

export interface ApplySubscriptionProfileResult {
	applied: boolean;
	roles: Record<string, string>;
	resolvedRoles: Record<string, string>;
	missingModels: string[];
}

/** Resolve a complete profile before mutating settings so partial entitlement can never partially apply. */
export function applySubscriptionProfileRoles(
	profileId: SubscriptionProfileId,
	currentRoles: Readonly<Record<string, string>>,
	availableModels: readonly string[],
): ApplySubscriptionProfileResult {
	const profile = SUBSCRIPTION_ROUTING_PROFILES[profileId];
	const available = new Set(availableModels);
	const roles = profile.roles;
	const describe = (selector: string) => {
		const slash = selector.indexOf("/");
		return { provider: selector.slice(0, slash), id: selector.slice(slash + 1) };
	};
	const resolvedRoles: Record<string, string> = {};
	const missing = new Set<string>();
	for (const [role, value] of Object.entries(roles)) {
		const selector = modelSelector(value);
		const matched = parseAutomaticModelSelector(selector)
			? findAutomaticModel(selector, availableModels, describe)
			: available.has(selector)
				? selector
				: undefined;
		if (matched) resolvedRoles[role] = matched + value.slice(selector.length);
		else missing.add(selector);
	}
	const missingModels = [...missing];
	if (missingModels.length > 0) {
		return { applied: false, roles: { ...currentRoles }, resolvedRoles, missingModels };
	}
	return { applied: true, roles: { ...currentRoles, ...roles }, resolvedRoles, missingModels };
}

export const OPENAI_CODEX_ROUTING_POOL = OPENAI_CODEX_POOL;
export const ANTHROPIC_ROUTING_POOL = ANTHROPIC_POOL;
