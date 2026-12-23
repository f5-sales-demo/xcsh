import { isAbliterationRoute, type Model } from "@f5-sales-demo/pi-ai";
import type { Reasoning, ReasoningEffort } from "openai/resources/shared";
import type { ModelRegistry } from "../../config/model-registry";
import { parseModelString } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import type { SearchMode, SearchProviderId } from "./types";
import { isSearchProviderPreference, SearchProviderError } from "./types";

/** Live accessors are evaluated once for each invocation, never cached across sessions. */
export interface SearchSessionContext {
	getModel?: () => Model | undefined;
	authorizeModel?: (model: Model) => Promise<{ model: Model; apiKey: string }>;
	getThinkingLevel?: () => string | undefined;
	getSessionId?: () => string | null;
	modelRegistry?: ModelRegistry;
	settings?: Settings;
}
export interface HostedSearchContext {
	model: Model;
	apiKey: string;
	sessionId?: string;
	authMode: "oauth" | "api-key";
	accountId?: string;
	reasoning?: Reasoning;
	thinkingBudgetTokens?: number;
}
export interface SearchExecution {
	provider: SearchProviderId;
	mode: Exclude<SearchMode, "disabled">;
	hosted?: HostedSearchContext;
}
export interface SearchSelection {
	provider: SearchProviderId;
	mode: SearchExecution["mode"];
	model?: Model;
	thinking?: string;
}
export function searchAdapterForModel(model: Model): SearchProviderId {
	if (isAbliterationRoute(model.provider)) return "abliteration";
	if (model.api === "openai-codex-responses") return "codex";
	if (model.api === "anthropic-messages") return "anthropic";
	if (model.api === "openai-responses") return "openai";
	if (
		model.api === "openai-completions" &&
		(model.provider === "openai" || model.provider === "litellm") &&
		/^(gpt-|o[1-9])/.test(model.id)
	)
		return "openai";
	throw new Error(
		`web_search has no hosted adapter for the active model ${model.provider}/${model.id} (${model.api}). Configure providers.webSearch and a compatible web_search.model or an explicit third-party adapter.`,
	);
}
export function getSearchSelection(
	session: SearchSessionContext | undefined,
	providerOverride?: SearchProviderId | "auto",
	searchModelOverride?: string,
	modeOverride?: SearchMode,
): SearchSelection {
	const settings = session?.settings;
	const configuredMode = settings?.get("web_search.mode") ?? "live";
	if (settings?.get("web_search.enabled") === false || configuredMode === "disabled" || modeOverride === "disabled")
		throw new Error(
			"Built-in web_search is disabled. Enable web_search.enabled and choose a supported web_search.mode.",
		);
	const mode = modeOverride ?? configuredMode;
	if (!["cached", "indexed", "live"].includes(mode)) throw new Error(`Invalid web_search.mode: ${mode}`);
	const preference = providerOverride ?? settings?.get("providers.webSearch") ?? "auto";
	if (!isSearchProviderPreference(preference)) throw new Error(`Unknown web search provider: ${preference}`);
	if (searchModelOverride !== undefined && !searchModelOverride.trim())
		throw new Error("web_search.model must be a qualified registered provider/model reference.");
	if (session?.authorizeModel && searchModelOverride !== undefined)
		throw new Error("Hosted web search uses the active model family.");
	const reference = session?.authorizeModel ? undefined : (searchModelOverride ?? settings?.get("web_search.model"));
	let model = session?.getModel?.();
	let thinking = session?.getThinkingLevel?.();
	if (reference) {
		const parsed = parseModelString(reference);
		if (!parsed?.id) throw new Error("web_search.model must be a qualified registered provider/model reference.");
		model = session?.modelRegistry?.find(parsed.provider, parsed.id);
		if (!model)
			throw new Error(`web_search.model "${reference}" is not a registered model. Check the model registry.`);
		thinking = parsed.thinkingLevel ?? thinking;
	}
	const hostedPreference = ["openai", "codex", "anthropic", "abliteration"].includes(preference);
	if (preference !== "auto" && !hostedPreference) {
		if (reference) throw new Error("web_search.model applies only to hosted search adapters.");
		if (mode !== "live") throw new SearchProviderError(preference, `${preference} does not support ${mode} search.`);
		return { provider: preference, mode };
	}
	if (!model) throw new Error("web_search auto requires an active model and its session model registry.");
	const adapter = searchAdapterForModel(model);
	if (preference !== "auto" && preference !== adapter)
		throw new Error(
			`providers.webSearch=${preference} is incompatible with the active model. Configure a compatible registered web_search.model.`,
		);
	if (
		(adapter === "openai" && mode === "indexed") ||
		((adapter === "anthropic" || adapter === "abliteration") && mode !== "live")
	)
		throw new SearchProviderError(adapter, `${adapter} does not support web_search.mode=${mode}.`);
	return { provider: adapter, mode: mode as SearchExecution["mode"], model, thinking };
}

export async function resolveSearchExecution(
	session: SearchSessionContext | undefined,
	providerOverride?: SearchProviderId | "auto",
	searchModelOverride?: string,
	modeOverride?: SearchMode,
): Promise<SearchExecution> {
	return authenticateSearchSelection(
		session,
		getSearchSelection(session, providerOverride, searchModelOverride, modeOverride),
	);
}

export async function authenticateSearchSelection(
	session: SearchSessionContext | undefined,
	selection: SearchSelection,
): Promise<SearchExecution> {
	const { provider: adapter, mode, model: selectedModel, thinking } = selection;
	if (!selectedModel) return { provider: adapter, mode };
	const registry = session?.modelRegistry;
	if (!registry)
		throw new Error(
			"Hosted web_search requires the session model registry for endpoint and authentication resolution.",
		);
	const snapshot = { ...selectedModel, headers: selectedModel.headers ? { ...selectedModel.headers } : undefined };
	const authorized = await session?.authorizeModel?.(snapshot);
	const model = authorized?.model ?? snapshot;
	const budgetSnapshot = session?.settings?.getGroup?.("thinkingBudgets");
	const sessionId = session?.getSessionId?.() ?? undefined;
	const apiKey = authorized?.apiKey ?? (await registry.getApiKey(model, sessionId));
	if (!apiKey)
		throw new SearchProviderError(
			adapter,
			`No credentials for selected model ${model.provider}/${model.id}. Configure that provider in the model registry.`,
		);
	const credential = registry.authStorage
		?.listStoredCredentials(model.provider)
		.find(row => row.credential.type === "oauth" && row.credential.access === apiKey)?.credential;
	const oauth = credential?.type === "oauth";
	if (adapter === "openai" && oauth)
		throw new SearchProviderError(
			adapter,
			"OpenAI Responses search requires API-key authentication. Select a registered Codex OAuth model for subscription search.",
		);
	const authMode =
		oauth || (adapter === "codex" && new URL(model.baseUrl).hostname === "chatgpt.com") ? "oauth" : "api-key";
	const hosted: HostedSearchContext = {
		model: { ...model, headers: model.headers ? { ...model.headers } : undefined },
		apiKey,
		sessionId,
		authMode,
		accountId: credential?.type === "oauth" ? credential.accountId : undefined,
	};
	if (model.reasoning && thinking && thinking !== "inherit") {
		const effort = thinking === "off" ? "none" : thinking;
		// The SDK owns the accepted wire effort union. Do not change an explicit effort to fit another model.
		const budgets = budgetSnapshot;
		const defaults: Record<string, number> = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 32768 };
		hosted.thinkingBudgetTokens = budgets?.[effort as keyof typeof budgets] ?? defaults[effort];
		hosted.reasoning = {
			effort: effort as ReasoningEffort,
			summary: model.defaultReasoningSummary === "none" ? undefined : model.defaultReasoningSummary,
		};
	}
	return { provider: adapter, mode, hosted };
}
