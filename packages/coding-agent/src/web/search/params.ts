export type WebSearchRecency = "day" | "week" | "month" | "year";
export type AnthropicToolVersion = "20250305" | "20260209" | "20260318";
export type AnthropicResponseInclusion = "full" | "excluded";
export type OpenAISearchContentType = "text" | "image";

export interface WebSearchUserLocation {
	type: "approximate";
	city?: string;
	region?: string;
	country?: string;
	timezone?: string;
}

/** Null is an omission sentinel at the tool/programmatic input boundary. */
export interface WebSearchUserLocationInput {
	type: "approximate";
	city?: string | null;
	region?: string | null;
	country?: string | null;
	timezone?: string | null;
}

export interface WebSearchParams {
	query: string;
	recency?: WebSearchRecency;
	limit?: number;
	max_tokens?: number;
	temperature?: number;
	num_search_results?: number;
	max_uses?: number;
	allowed_domains?: string[];
	blocked_domains?: string[];
	user_location?: WebSearchUserLocation;
	search_context_size?: "low" | "medium" | "high";
	return_token_budget?: "default" | "unlimited";
	search_content_types?: OpenAISearchContentType[];
	image_settings?: { max_results?: number; caption?: boolean };
	no_location_default?: boolean;
	anthropic_tool_version?: AnthropicToolVersion;
	anthropic_dynamic_filtering?: boolean;
	anthropic_response_inclusion?: AnthropicResponseInclusion;
}

export type WebSearchInputParams = Omit<WebSearchParams, "user_location"> & {
	user_location?: WebSearchUserLocationInput | null;
};

export type ValidationResult = { valid: true } | { valid: false; error: string };

const RECENCY_VALUES: readonly WebSearchRecency[] = ["day", "week", "month", "year"] as const;
const ISO_ALPHA2 = /^[A-Za-z]{2}$/;

function fail(error: string): ValidationResult {
	return { valid: false, error };
}

function isPositiveInteger(value: number): boolean {
	return Number.isSafeInteger(value) && value > 0;
}

function validatePositiveInteger(name: string, value: number | undefined): ValidationResult | null {
	if (value === undefined) return null;
	if (!isPositiveInteger(value)) {
		return fail(`${name} must be a positive integer (received ${value})`);
	}
	return null;
}

function validateDomainList(name: string, list: string[] | undefined): ValidationResult | null {
	if (list === undefined) return null;
	if (!Array.isArray(list)) return fail(`${name} must be a list of domains`);
	for (const entry of list) {
		if (typeof entry !== "string" || entry.trim().length === 0) {
			return fail(`${name} must not contain empty or whitespace-only entries`);
		}
	}
	return null;
}

function validateUserLocation(loc: WebSearchUserLocationInput | null | undefined): ValidationResult | null {
	if (loc === undefined) return null;
	if (loc === null || typeof loc !== "object" || Array.isArray(loc)) {
		return fail("user_location must be an approximate location object");
	}
	if (loc.type !== "approximate") {
		return fail(`user_location.type must be "approximate" (received "${String(loc.type)}")`);
	}
	if (loc.country !== undefined) {
		if (typeof loc.country !== "string" || !ISO_ALPHA2.test(loc.country)) {
			return fail(
				`user_location.country must be an ISO 3166-1 alpha-2 code (e.g. "US", "JP", "GB") (received "${String(loc.country)}")`,
			);
		}
	}
	if (loc.city !== undefined && (typeof loc.city !== "string" || loc.city.trim().length === 0)) {
		return fail(`user_location.city must be a non-empty string`);
	}
	if (loc.region !== undefined && (typeof loc.region !== "string" || loc.region.trim().length === 0)) {
		return fail(`user_location.region must be a non-empty string`);
	}
	if (loc.timezone !== undefined && (typeof loc.timezone !== "string" || loc.timezone.trim().length === 0)) {
		return fail(`user_location.timezone must be a non-empty string`);
	}
	return null;
}

export function validateWebSearchParams(params: WebSearchInputParams): ValidationResult {
	if (typeof params.query !== "string" || params.query.trim().length === 0) {
		return fail("query must be a non-empty string");
	}

	if (params.recency !== undefined && !RECENCY_VALUES.includes(params.recency)) {
		return fail(
			`recency must be one of ${RECENCY_VALUES.map(v => `"${v}"`).join(", ")} (received "${String(params.recency)}")`,
		);
	}

	const positiveIntegerFields: [string, number | undefined][] = [
		["num_search_results", params.num_search_results],
		["limit", params.limit],
		["max_tokens", params.max_tokens],
		["max_uses", params.max_uses],
		["image_settings.max_results", params.image_settings?.max_results],
	];
	for (const [name, value] of positiveIntegerFields) {
		const result = validatePositiveInteger(name, value);
		if (result) return result;
	}

	if (params.temperature !== undefined) {
		if (
			typeof params.temperature !== "number" ||
			!Number.isFinite(params.temperature) ||
			params.temperature < 0 ||
			params.temperature > 2
		) {
			return fail(`temperature must be a number between 0 and 2 (received ${params.temperature})`);
		}
	}

	for (const [name, list] of [
		["allowed_domains", params.allowed_domains],
		["blocked_domains", params.blocked_domains],
	] as const) {
		const result = validateDomainList(name, list);
		if (result) return result;
	}
	if (params.search_context_size !== undefined && !["low", "medium", "high"].includes(params.search_context_size))
		return fail("search_context_size must be low, medium, or high");
	if (params.return_token_budget !== undefined && !["default", "unlimited"].includes(params.return_token_budget))
		return fail("return_token_budget must be default or unlimited");
	if (params.search_content_types !== undefined) {
		const types = params.search_content_types;
		if (!Array.isArray(types) || types.length === 0 || types.some(type => !["text", "image"].includes(type)))
			return fail("search_content_types must contain text or image");
		if (new Set(types).size !== types.length) return fail("search_content_types must not contain duplicates");
	}
	if (params.image_settings !== undefined) {
		if (!params.image_settings || typeof params.image_settings !== "object" || Array.isArray(params.image_settings))
			return fail("image_settings must be an object");
		if (!params.search_content_types?.includes("image"))
			return fail("image_settings requires image in search_content_types");
		if (params.image_settings.caption !== undefined && typeof params.image_settings.caption !== "boolean")
			return fail("image_settings.caption must be boolean");
	}
	if (params.no_location_default !== undefined && typeof params.no_location_default !== "boolean")
		return fail("no_location_default must be boolean");
	if (
		params.anthropic_tool_version !== undefined &&
		!["20250305", "20260209", "20260318"].includes(params.anthropic_tool_version)
	)
		return fail("anthropic_tool_version must be 20250305, 20260209, or 20260318");
	if (params.anthropic_dynamic_filtering !== undefined && typeof params.anthropic_dynamic_filtering !== "boolean")
		return fail("anthropic_dynamic_filtering must be boolean");
	if (
		params.anthropic_response_inclusion !== undefined &&
		!["full", "excluded"].includes(params.anthropic_response_inclusion)
	)
		return fail("anthropic_response_inclusion must be full or excluded");

	const locResult = validateUserLocation(params.user_location);
	if (locResult) return locResult;

	return { valid: true };
}

/** Normalize optional fields while preserving malformed values for validation. */
export function normalizeUserLocation(
	loc: WebSearchUserLocationInput | null | undefined,
): WebSearchUserLocationInput | undefined {
	if (loc === undefined || loc === null) return undefined;
	if (typeof loc !== "object" || Array.isArray(loc)) return loc;
	const next: WebSearchUserLocationInput = { type: loc.type };
	for (const field of ["city", "region", "country", "timezone"] as const) {
		const value = loc[field];
		if (value === undefined || value === null) continue;
		if (typeof value === "string") {
			const trimmed = value.trim();
			if (trimmed.length === 0) continue;
			next[field] = field === "country" ? trimmed.toUpperCase() : trimmed;
		} else {
			next[field] = value;
		}
	}
	// Invalid or missing types must still reach validation, even with no details.
	return next.type === "approximate" && Object.keys(next).length === 1 ? undefined : next;
}
