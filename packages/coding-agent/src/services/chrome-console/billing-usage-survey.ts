export const BILLING_USAGE_DETAILS = "/web/workspaces/billing/usage/usage_details";
export const BILLING_USAGE_DETAIL = BILLING_USAGE_DETAILS + "/{name}/details";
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
	const suffix = "/details";
	if (!path.startsWith(prefix) || !path.endsWith(suffix)) return undefined;
	const segment = path.slice(prefix.length, -suffix.length);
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

export function validDailyBillingSummary(body: Record<string, unknown>): boolean {
	const { start_time: start, end_time: end } = body;
	return (
		Object.keys(body).length === 2 &&
		typeof start === "string" &&
		typeof end === "string" &&
		timestamp.test(start) &&
		timestamp.test(end) &&
		Date.parse(end) - Date.parse(start) === 86_400_000 &&
		Date.parse(end) <= Date.now() + 120_000
	);
}

export function billingSummaryFeature(body: unknown): string | undefined {
	if (
		!body ||
		typeof body !== "object" ||
		!("usage_summary_items" in body) ||
		!Array.isArray(body.usage_summary_items)
	)
		return;
	return body.usage_summary_items.find(item => item && typeof item === "object" && validBillingFeatureName(item.name))
		?.name;
}
