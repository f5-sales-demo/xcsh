/**
 * Anthropic Authentication
 *
 * Auth resolution order:
 *   1. ANTHROPIC_SEARCH_API_KEY / ANTHROPIC_SEARCH_BASE_URL env vars
 *   2. ANTHROPIC_FOUNDRY_API_KEY override when Foundry mode is enabled
 *   3. API key credentials in ~/.xcsh/agent/agent.db
 *   4. Generic Anthropic fallback (ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL)
 *   5. Anthropic provider credentials from models.yml
 *   6. LiteLLM passthrough (LITELLM_BASE_URL / LITELLM_API_KEY)
 */
import { $env, getAgentDbPath, readProviderFromModelsYml } from "@f5-sales-demo/pi-utils";
import { AuthCredentialStore } from "../auth-storage";

export { ANTHROPIC_SUBSCRIPTION_RETIRED } from "../utils";

import {
	buildAnthropicHeaders as buildProviderAnthropicHeaders,
	normalizeAnthropicBaseUrl,
} from "../providers/anthropic";

/** Auth configuration for Anthropic */
export interface AnthropicAuthConfig {
	apiKey: string;
	baseUrl: string;
}

export type AnthropicAuthEnvironment = Readonly<Record<string, string | undefined>>;

export interface FindAnthropicAuthOptions {
	store?: AuthCredentialStore;
	environment?: AnthropicAuthEnvironment;
	modelsYmlPath?: string;
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";

function isFoundryEnabled(environment: AnthropicAuthEnvironment): boolean {
	const value = environment.CLAUDE_CODE_USE_FOUNDRY;
	if (!value) return false;
	const normalized = value.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function normalizeBaseUrl(baseUrl: string | undefined): string | undefined {
	const trimmed = baseUrl?.trim();
	return trimmed ? trimmed.replace(/\/+$/, "") : undefined;
}
function resolveAnthropicBaseUrlFromEnv(environment: AnthropicAuthEnvironment): string | undefined {
	if (isFoundryEnabled(environment)) {
		const foundryBaseUrl = normalizeBaseUrl(environment.FOUNDRY_BASE_URL);
		if (foundryBaseUrl) return foundryBaseUrl;
	}
	const anthropicBaseUrl = normalizeBaseUrl(environment.ANTHROPIC_BASE_URL);
	return anthropicBaseUrl || undefined;
}

function resolveGenericAnthropicApiKey(environment: AnthropicAuthEnvironment): string | undefined {
	if (isFoundryEnabled(environment)) {
		return environment.ANTHROPIC_FOUNDRY_API_KEY ?? environment.ANTHROPIC_API_KEY;
	}
	return environment.ANTHROPIC_API_KEY;
}

/**
 * Resolves Anthropic provider credentials from models.yml (written by LiteLLM auto-config).
 * Skips shell-backed secrets, which this tier cannot resolve.
 * @returns AnthropicAuthConfig or null if unavailable
 */
function readAnthropicAuthFromModelsYml(
	environment: AnthropicAuthEnvironment,
	modelsYmlPath?: string,
): AnthropicAuthConfig | null {
	const block = readProviderFromModelsYml("anthropic", modelsYmlPath);
	if (!block?.baseUrl || !block.apiKey) return null;

	let apiKey: string | undefined;
	switch (block.apiKey.kind) {
		case "envVar":
			apiKey = environment[block.apiKey.name];
			break;
		case "literal":
			apiKey = block.apiKey.value;
			break;
		case "shellSecret":
			return null;
	}

	if (!apiKey) return null;
	return { apiKey, baseUrl: block.baseUrl };
}

/**
 * Strips known suffixes (`/` repeats, `/anthropic`, `/api/v1`, `/v1`) from a
 * LiteLLM base URL until no further suffix matches. Handles inputs like
 * `https://proxy/api/v1/anthropic` in any order.
 *
 * Exported for contract testing — see packages/ai/test/litellm-url-normalization.test.ts.
 */
export function normalizeLitellmBase(url: string): string {
	const suffixes = [/\/+$/, /\/anthropic$/, /\/api\/v\d+$/, /\/v\d+$/];
	let prev: string;
	let current = url;
	do {
		prev = current;
		for (const re of suffixes) current = current.replace(re, "");
	} while (current !== prev);
	return current;
}

/**
 * Finds Anthropic auth config using priority:
 *   1. ANTHROPIC_SEARCH_API_KEY / ANTHROPIC_SEARCH_BASE_URL
 *   2. ANTHROPIC_FOUNDRY_API_KEY override when Foundry mode is enabled
 *   3. API key in agent.db
 *   4. ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL fallback
 *   5. Anthropic provider credentials from models.yml
 *   6. LiteLLM passthrough (LITELLM_BASE_URL / LITELLM_API_KEY)
 * @param options - Injectable auth inputs. Production callers normally omit this;
 * tests and embedded callers can provide an isolated environment, models path,
 * and credential store without mutating process-global state.
 * @returns The first valid auth configuration found, or null if none available
 */
export async function findAnthropicAuth(options: FindAnthropicAuthOptions = {}): Promise<AnthropicAuthConfig | null> {
	const environment = options.environment ?? $env;
	// 1. Explicit search-specific env vars
	const searchApiKey = environment.ANTHROPIC_SEARCH_API_KEY;
	const searchBaseUrl = environment.ANTHROPIC_SEARCH_BASE_URL;
	if (searchApiKey) {
		return {
			apiKey: searchApiKey,
			baseUrl: searchBaseUrl ?? DEFAULT_BASE_URL,
		};
	}

	// 2. Foundry explicit env override
	const foundryApiKey = isFoundryEnabled(environment) ? environment.ANTHROPIC_FOUNDRY_API_KEY?.trim() : undefined;
	if (foundryApiKey) {
		return {
			apiKey: foundryApiKey,
			baseUrl: resolveAnthropicBaseUrlFromEnv(environment) ?? DEFAULT_BASE_URL,
		};
	}

	// The stored-key tier uses the credential store; wrapped in try/catch so DB
	// failures (missing file, corruption, locking) never prevent the
	// env-var fallback tiers from running.
	let storeError: unknown;
	try {
		const ownsStore = !options.store;
		const effectiveStore = options.store ?? (await AuthCredentialStore.open(getAgentDbPath()));
		try {
			// 3. API key credentials in agent.db
			const storedApiKey = effectiveStore.getApiKey("anthropic");
			if (storedApiKey) {
				return {
					apiKey: storedApiKey,
					baseUrl: resolveAnthropicBaseUrlFromEnv(environment) ?? DEFAULT_BASE_URL,
				};
			}
		} finally {
			if (ownsStore) {
				effectiveStore.close();
			}
		}
	} catch (err) {
		// DB unavailable — fall through to env-var tiers, but preserve the
		// error so it can be surfaced if no later tier succeeds.
		storeError = err;
	}

	// 4. Generic ANTHROPIC_API_KEY fallback
	const apiKey = resolveGenericAnthropicApiKey(environment);
	const baseUrl = resolveAnthropicBaseUrlFromEnv(environment);
	if (apiKey) {
		return {
			apiKey,
			baseUrl: baseUrl ?? DEFAULT_BASE_URL,
		};
	}

	// 5. Anthropic provider credentials from models.yml
	try {
		const modelsYmlAuth = readAnthropicAuthFromModelsYml(environment, options.modelsYmlPath);
		if (modelsYmlAuth) return modelsYmlAuth;
	} catch {
		/* Best-effort — don't block env-var fallback */
	}

	// 6. Derive from litellm passthrough credentials
	const litellmBaseUrl = environment.LITELLM_BASE_URL;
	const litellmApiKey = environment.LITELLM_API_KEY;
	if (litellmBaseUrl && litellmApiKey) {
		return {
			apiKey: litellmApiKey,
			baseUrl: `${normalizeLitellmBase(litellmBaseUrl)}/anthropic`,
		};
	}

	// No auth tier succeeded. If the credential store threw, surface
	// that error so a broken DB isn't silently hidden as "unconfigured".
	if (storeError) {
		throw storeError;
	}

	return null;
}

/**
 * Builds HTTP headers for Anthropic API requests (search variant).
 * @param auth - The authentication configuration
 * @returns Headers object ready for use in fetch requests
 */
export function buildAnthropicSearchHeaders(auth: AnthropicAuthConfig): Record<string, string> {
	return buildProviderAnthropicHeaders({
		apiKey: auth.apiKey,
		baseUrl: auth.baseUrl,

		extraBetas: ["web-search-2025-03-05"],
		stream: false,
	});
}

/**
 * Builds the full API URL for Anthropic messages endpoint.
 * @param auth - The authentication configuration
 * @returns The complete API URL with beta query parameter
 */
export function buildAnthropicUrl(auth: AnthropicAuthConfig): string {
	const normalizedBaseUrl = normalizeAnthropicBaseUrl(auth.baseUrl);
	const base = `${normalizedBaseUrl}/v1/messages`;
	return `${base}?beta=true`;
}
