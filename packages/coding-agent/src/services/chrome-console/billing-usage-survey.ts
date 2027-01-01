export const BILLING_USAGE_OVERVIEW = "/web/workspaces/billing/usage/usage_overview";
const BILLING_USAGE_WEEK = BILLING_USAGE_OVERVIEW + ";dateTime=604800";
export const BILLING_USAGE_DETAILS = "/web/workspaces/billing/usage/usage_details";
export const BILLING_USAGE_DETAIL = BILLING_USAGE_DETAILS + "/{name}/details";
export const BILLING_USAGE_DETAILS_READ = "/api/data/namespaces/system/billing/usage_details";
export const BILLING_USAGE_SUMMARY_READ = "/api/data/namespaces/system/billing/usage_summary";
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function validBillingFeatureName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value === value.trim() &&
		/^[\p{L}\p{N}][\p{L}\p{N}\p{M} _.,–—-]{0,127}$/u.test(value)
	);
}

export function billingUsageFeature(path: string): string | undefined {
	const prefix = BILLING_USAGE_DETAILS + "/";
	const suffix = /\/details(?:;dateTime=(?:86400|604800))?$/.exec(path);
	if (!path.startsWith(prefix) || !suffix) return undefined;
	const segment = path.slice(prefix.length, suffix.index);
	try {
		const value = decodeURIComponent(segment);
		if (validBillingFeatureName(value) && encodeURIComponent(value) === segment) return value;
	} catch {
		return undefined;
	}
}

export function billingUsageRoute(path: string): boolean {
	return path === BILLING_USAGE_DETAILS || billingUsageFeature(path) !== undefined;
}

export function billingSummaryDuration(path: string): number | undefined {
	if (path === BILLING_USAGE_WEEK) return 604_800;
	if (path === BILLING_USAGE_OVERVIEW || path === BILLING_USAGE_DETAILS) return 86_400;
	if (billingUsageFeature(path) !== undefined) return path.endsWith(";dateTime=604800") ? 604_800 : 86_400;
}

function validBillingWindow(body: Record<string, unknown>, seconds: number): boolean {
	const { start_time: start, end_time: end } = body;
	return (
		typeof start === "string" &&
		typeof end === "string" &&
		timestamp.test(start) &&
		timestamp.test(end) &&
		Date.parse(end) - Date.parse(start) === seconds * 1000 &&
		Date.parse(end) <= Date.now() + 120_000
	);
}

export function validBillingSummaryRead(body: Record<string, unknown>, seconds: number): boolean {
	return Object.keys(body).length === 2 && validBillingWindow(body, seconds);
}

export function validBillingDetailsRead(body: Record<string, unknown>, usageType: string, seconds: number): boolean {
	if (
		Object.keys(body).length !== 3 ||
		!validBillingWindow(body, seconds) ||
		!Array.isArray(body.filters) ||
		body.filters.length !== 1
	)
		return false;
	const filter: unknown = body.filters[0];
	return Boolean(
		filter &&
			typeof filter === "object" &&
			Object.keys(filter).length === 1 &&
			"usage_type" in filter &&
			filter.usage_type === usageType,
	);
}

export function billingSummaryTypes(body: unknown): Map<string, string> {
	const types = new Map<string, string>();
	if (
		!body ||
		typeof body !== "object" ||
		!("usage_summary_items" in body) ||
		!Array.isArray(body.usage_summary_items)
	)
		return types;
	const ambiguous = new Set<string>();
	for (const item of body.usage_summary_items) {
		if (
			!item ||
			typeof item !== "object" ||
			!validBillingFeatureName(item.name) ||
			typeof item.usage_type !== "string" ||
			!/^[A-Z0-9][A-Z0-9_]{0,127}$/.test(item.usage_type) ||
			ambiguous.has(item.name)
		)
			continue;
		const previous = types.get(item.name);
		if (previous && previous !== item.usage_type) {
			types.delete(item.name);
			ambiguous.add(item.name);
		} else types.set(item.name, item.usage_type);
	}
	return types;
}
