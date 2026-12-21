import { createHash } from "node:crypto";
import { buildXcshAuthHeaders, validateXcshApiCredentials } from "@f5-sales-demo/pi-utils/xcsh-auth";

export interface DelegatedTenant {
	readonly routeName: string;
	readonly tenantId: string;
}

export const MANAGED_TENANTS_PATH = "/api/web/namespaces/system/managed_tenants_by_user";
const NAMESPACES_PATH = "/api/web/namespaces";
const ROUTE_NAME = /^[a-z0-9](?:[-a-z0-9]{0,254}[a-z0-9])?$/;
const TENANT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/;

export function isManagedTenantId(tenantId: unknown): tenantId is string {
	return typeof tenantId === "string" && TENANT_ID.test(tenantId);
}

export function isDelegatedTenant(value: unknown): value is DelegatedTenant {
	if (!value || typeof value !== "object") return false;
	const { routeName, tenantId } = value as Partial<DelegatedTenant>;
	return typeof routeName === "string" && ROUTE_NAME.test(routeName) && isManagedTenantId(tenantId);
}

function operatingOrigin(apiUrl: string): string {
	const url = new URL(apiUrl);
	if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
		throw new Error("Delegated Access requires an HTTPS operating tenant origin.");
	return url.origin;
}

export function delegatedApiBase(apiUrl: string, tenant?: DelegatedTenant): string {
	if (!tenant) return apiUrl;
	if (!isDelegatedTenant(tenant)) throw new Error("Invalid managed tenant binding.");
	return `${operatingOrigin(apiUrl)}/managed_tenant/${tenant.routeName}`;
}

/** Restore identity includes the route and tenant ID, independent of credentials. */
export function delegatedRestoreIdentity(apiUrl: string, tenant: DelegatedTenant): string {
	const id = createHash("sha256").update(tenant.tenantId).digest("hex");
	return `${delegatedApiBase(apiUrl, tenant)}#${id}`;
}

/** Validate the final URL after path substitutions and before attaching credentials. */
export function assertDelegatedRequest(apiBase: string, requestUrl: string): void {
	const base = new URL(apiBase);
	const target = new URL(requestUrl);
	const routeName = base.pathname.slice("/managed_tenant/".length);
	const prefix = `${base.pathname}/api/`;
	const rawPath = requestUrl.split(/[?#]/, 1)[0];
	const relativePath = decodeURIComponent(target.pathname.slice(prefix.length - 1));
	if (
		base.protocol !== "https:" ||
		!ROUTE_NAME.test(routeName) ||
		apiBase !== `${base.origin}/managed_tenant/${routeName}` ||
		target.origin !== base.origin ||
		target.username ||
		target.password ||
		target.hash ||
		!target.pathname.startsWith(prefix) ||
		!rawPath.startsWith(`${apiBase}/api/`) ||
		/[\\\s\p{Cc}]|%(?:25|2e|2f|5c|00)|\/\.{1,2}(?:\/|$)|\/\//iu.test(rawPath.slice(apiBase.length)) ||
		/[\s\p{Cc}?#]/u.test(relativePath) ||
		/^\/(?:scim|managed_tenant)(?:\/|$)/i.test(relativePath) ||
		`/api${relativePath}`.replace(/\/+$/, "") === MANAGED_TENANTS_PATH
	)
		throw new Error("Request path is outside the supported managed tenant API scope.");
}

/** Runtime clients call this after constructing the request, including on retries. */
export async function delegatedFetch(apiBase: string, input: string, init: RequestInit): Promise<Response> {
	assertDelegatedRequest(apiBase, input);
	const redirect = init.redirect === "manual" ? "manual" : "error";
	const response = await fetch(input, { ...init, redirect });
	if (redirect !== "manual" && response.status >= 300 && response.status < 400)
		throw new Error("Managed tenant API redirects are unsupported.");
	return response;
}

export function validateDelegatedNamespaces(
	apiUrl: string,
	apiToken: string,
	tenant: DelegatedTenant,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
) {
	const apiBase = delegatedApiBase(apiUrl, tenant);
	return validateXcshApiCredentials({
		apiUrl,
		apiToken,
		namespaceEndpoint: new URL(`${apiBase}${NAMESPACES_PATH}`),
		expectedTenantId: tenant.tenantId,
		timeoutMs: options.timeoutMs,
		signal: options.signal,
	});
}

export type ManagedTenantPage =
	| { kind: "available"; tenants: DelegatedTenant[]; next?: string }
	| { kind: "unavailable" }
	| { kind: "error"; message: string };

export async function discoverManagedTenants(
	apiUrl: string,
	apiToken: string,
	search: string,
	cursor: string | undefined,
	signal: AbortSignal,
): Promise<ManagedTenantPage> {
	try {
		const url = new URL(MANAGED_TENANTS_PATH, operatingOrigin(apiUrl));
		url.searchParams.set("page_limit", "50");
		if (search) url.searchParams.set("search_keyword", search);
		if (cursor) url.searchParams.set("page_start", cursor);
		const response = await fetch(url.href, {
			headers: buildXcshAuthHeaders(apiToken),
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
		});
		if (response.status === 403 || response.status === 404) return { kind: "unavailable" };
		if (!response.ok) return { kind: "error", message: `Managed tenant discovery failed (HTTP ${response.status}).` };
		const data = (await response.json()) as {
			access_config?: { name?: unknown; link?: { name?: unknown } }[] | null;
			next_page?: string | null;
			total_count?: number;
			total_filtered_count?: number;
		};
		if (
			!data ||
			typeof data !== "object" ||
			Array.isArray(data) ||
			(data.access_config != null && !Array.isArray(data.access_config)) ||
			(data.next_page != null && typeof data.next_page !== "string") ||
			(!Array.isArray(data.access_config) && (search ? data.total_filtered_count : data.total_count) !== 0)
		)
			return { kind: "error", message: "Managed tenant discovery returned an invalid response." };
		const tenants: DelegatedTenant[] = [];
		for (const item of data.access_config ?? []) {
			// The console short name is the route, and its full name is the verified tenant ID.
			const tenant = { routeName: item?.link?.name, tenantId: item?.name };
			if (!isDelegatedTenant(tenant))
				return { kind: "error", message: "Managed tenant discovery returned an invalid tenant." };
			tenants.push(tenant);
		}
		if (data.next_page && data.next_page === cursor)
			return { kind: "error", message: "Managed tenant discovery repeated a page cursor." };
		return { kind: "available", tenants, next: data.next_page || undefined };
	} catch {
		return { kind: "error", message: "Unable to load managed tenants. Retry the request." };
	}
}

export async function hasDiscoverableManagedTenants(
	apiUrl: string,
	apiToken: string,
	signal: AbortSignal = AbortSignal.timeout(5000),
): Promise<true | undefined> {
	const page = await discoverManagedTenants(apiUrl, apiToken, "", undefined, signal);
	if (page.kind === "error") throw new Error(page.message);
	return page.kind === "available" && (page.tenants.length > 0 || page.next !== undefined) ? true : undefined;
}

/** Refresh a remembered route by its exact immutable ID. */
export async function findManagedTenantById(
	apiUrl: string,
	apiToken: string,
	tenantId: string,
	cancellation?: AbortSignal,
): Promise<DelegatedTenant | undefined> {
	const timeout = AbortSignal.timeout(15000);
	const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout;
	const seen = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await discoverManagedTenants(apiUrl, apiToken, tenantId, cursor, signal);
		if (page.kind !== "available") return undefined;
		const tenant = page.tenants.find(item => item.tenantId === tenantId);
		if (tenant) return tenant;
		cursor = page.next;
		if (!cursor || seen.has(cursor)) return undefined;
		seen.add(cursor);
	} while (!signal.aborted);
	return undefined;
}
