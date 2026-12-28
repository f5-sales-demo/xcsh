import { createHash } from "node:crypto";
import { buildXcshAuthHeaders, validateXcshApiCredentials } from "@f5-sales-demo/pi-utils/xcsh-auth";

export interface DelegatedTenant {
	readonly routeName: string;
	readonly tenantId: string;
}

export const MANAGED_TENANTS_PATH = "/api/web/namespaces/system/managed_tenants_by_user";
export const DELEGATED_ACCESS_STANDARD_PATH =
	"/api/web/namespaces/system/addon_services/f5xc-delegated-access-standard/activation-status";
export const TENANT_SELECTION_DEADLINE_MS = 15_000;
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

type DiscoveryError = { kind: "error"; message: string };

export type ManagedTenantPage =
	| { kind: "available"; tenants: DelegatedTenant[]; next?: string }
	| { kind: "unavailable" }
	| DiscoveryError;

function requestFailure(operation: string, status: number): DiscoveryError {
	switch (status) {
		case 401:
			return {
				kind: "error",
				message: `${operation} rejected the saved API token (HTTP 401). Check the profile credentials.`,
			};
		case 403:
			return { kind: "error", message: `${operation} was denied (HTTP 403). Check the API token permissions.` };
		case 404:
		case 501:
			return { kind: "error", message: `${operation} is unavailable on this endpoint (HTTP ${status}).` };
		default:
			return { kind: "error", message: `${operation} failed (HTTP ${status}). Retry the request.` };
	}
}

async function readOperatingJson(
	url: URL,
	apiToken: string,
	operation: string,
	cancellation: AbortSignal,
): Promise<{ kind: "ok"; data: unknown } | DiscoveryError> {
	const signal = AbortSignal.any([cancellation, AbortSignal.timeout(5000)]);
	try {
		signal.throwIfAborted();
		const response = await fetch(url.href, {
			headers: buildXcshAuthHeaders(apiToken),
			redirect: "error",
			signal,
		});
		signal.throwIfAborted();
		if (!response.ok) return requestFailure(operation, response.status);
		const data: unknown = await response.json().catch(() => undefined);
		signal.throwIfAborted();
		return { kind: "ok", data };
	} catch {
		const reason = signal.reason;
		const detail =
			reason?.name === "TimeoutError"
				? "timed out. Retry the request."
				: signal.aborted
					? "was canceled."
					: "could not reach the operating endpoint. Retry the request.";
		return { kind: "error", message: `${operation} ${detail}` };
	}
}

export async function discoverManagedTenants(
	apiUrl: string,
	apiToken: string,
	search: string,
	cursor: string | undefined,
	signal: AbortSignal,
): Promise<ManagedTenantPage> {
	let url: URL;
	try {
		url = new URL(MANAGED_TENANTS_PATH, operatingOrigin(apiUrl));
	} catch {
		return { kind: "error", message: "Delegated Access requires an HTTPS operating tenant origin." };
	}
	url.searchParams.set("page_limit", "50");
	if (search) url.searchParams.set("search_keyword", search);
	if (cursor) url.searchParams.set("page_start", cursor);
	const response = await readOperatingJson(url, apiToken, "Managed tenant discovery", signal);
	if (response.kind === "error") return response;
	const data = response.data as {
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
		// The console short name is the route, and its full name is the immutable tenant ID.
		const tenant = { routeName: item?.link?.name, tenantId: item?.name };
		if (!isDelegatedTenant(tenant))
			return { kind: "error", message: "Managed tenant discovery returned an invalid tenant." };
		tenants.push(tenant);
	}
	if (data.next_page && data.next_page === cursor)
		return { kind: "error", message: "Managed tenant discovery repeated a page cursor." };
	return { kind: "available", tenants, next: data.next_page || undefined };
}

export type DelegatedAccessAvailability =
	| { kind: "available"; page: Extract<ManagedTenantPage, { kind: "available" }> }
	| { kind: "inactive" | "empty"; message: string }
	| DiscoveryError;

function selectionDeadline(cancellation?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(TENANT_SELECTION_DEADLINE_MS);
	return cancellation ? AbortSignal.any([cancellation, timeout]) : timeout;
}

export async function checkDelegatedAccess(
	apiUrl: string,
	apiToken: string,
	cancellation?: AbortSignal,
): Promise<DelegatedAccessAvailability> {
	const signal = selectionDeadline(cancellation);
	let url: URL;
	try {
		url = new URL(DELEGATED_ACCESS_STANDARD_PATH, operatingOrigin(apiUrl));
	} catch {
		return { kind: "error", message: "Delegated Access requires an HTTPS operating tenant origin." };
	}
	const operation = "Delegated Access Standard activation check";
	const status = await readOperatingJson(url, apiToken, operation, signal);
	if (status.kind === "error") return status;
	const state = (status.data as { state?: unknown } | null)?.state;
	if (state === "AS_NONE")
		return { kind: "inactive", message: "Delegated Access Standard is inactive for this profile." };
	if (state === "AS_PENDING")
		return { kind: "error", message: "Delegated Access Standard activation is pending. Retry the check later." };
	if (state === "AS_ERROR")
		return { kind: "error", message: "Delegated Access Standard activation failed. Check its Console status." };
	if (state !== "AS_SUBSCRIBED")
		return { kind: "error", message: `${operation} returned an invalid or unrecognized state.` };

	const page = await scanManagedTenants(apiUrl, apiToken, "", signal, result => result.tenants.length > 0);
	if (page.kind === "error") return page;
	if (!page.tenants.length)
		return { kind: "empty", message: "No managed tenants are visible to this profile's API token." };
	return { kind: "available", page };
}

export async function hasDiscoverableManagedTenants(
	apiUrl: string,
	apiToken: string,
	signal?: AbortSignal,
): Promise<true | undefined> {
	const result = await checkDelegatedAccess(apiUrl, apiToken, signal);
	return result.kind === "available" ? true : undefined;
}

type AvailablePage = Extract<ManagedTenantPage, { kind: "available" }>;

async function scanManagedTenants(
	apiUrl: string,
	apiToken: string,
	search: string,
	signal: AbortSignal,
	found: (page: AvailablePage) => boolean,
): Promise<AvailablePage | DiscoveryError> {
	const seen = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await discoverManagedTenants(apiUrl, apiToken, search, cursor, signal);
		if (page.kind === "error") return page;
		if (page.kind === "unavailable") return { kind: "error", message: "Managed tenant discovery is unavailable." };
		if (page.next && seen.has(page.next))
			return { kind: "error", message: "Managed tenant discovery repeated a page cursor." };
		if (found(page) || !page.next) return page;
		seen.add(page.next);
		cursor = page.next;
	} while (!signal.aborted);
	return { kind: "error", message: "Managed tenant discovery timed out or was canceled. Retry the request." };
}

/** Revalidate eligibility and the saved immutable identity before using its route. */
export async function verifyManagedTenantRoute(
	apiUrl: string,
	apiToken: string,
	tenantId: string,
	expectedRoute?: string,
	cancellation?: AbortSignal,
): Promise<DelegatedTenant> {
	const signal = selectionDeadline(cancellation);
	const availability = await checkDelegatedAccess(apiUrl, apiToken, signal);
	if (availability.kind !== "available") throw new Error(availability.message);
	const matches = (page: AvailablePage) => page.tenants.filter(tenant => tenant.tenantId === tenantId);
	const page = await scanManagedTenants(apiUrl, apiToken, tenantId, signal, result => matches(result).length > 0);
	if (page.kind === "error") throw new Error(page.message);
	const [tenant, ...others] = matches(page);
	if (
		!tenant ||
		(expectedRoute && tenant.routeName !== expectedRoute) ||
		others.some(row => row.routeName !== tenant.routeName)
	)
		throw new Error("The managed tenant route changed or is unavailable. Select the tenant again.");
	return tenant;
}

/** Refresh a remembered route by its exact immutable ID. */
export async function findManagedTenantById(
	apiUrl: string,
	apiToken: string,
	tenantId: string,
	cancellation?: AbortSignal,
): Promise<DelegatedTenant | undefined> {
	try {
		return await verifyManagedTenantRoute(apiUrl, apiToken, tenantId, undefined, cancellation);
	} catch {
		return undefined;
	}
}
