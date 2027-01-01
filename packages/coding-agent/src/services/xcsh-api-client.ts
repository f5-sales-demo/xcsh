import { logger } from "@f5-sales-demo/pi-utils";
import { namespaceItemsMatchTenant } from "@f5-sales-demo/pi-utils/xcsh-auth";
import { CreateQuotaPreflight } from "@f5-sales-demo/xcsh-f5-core";
import { BILLING_USAGE_SUMMARY_READ } from "./chrome-console/billing-usage-survey";
import { regionalEdgesPath } from "./cloudstatus/regional-edge-path";
import {
	consoleInventoryRoute,
	type InventoryCollectionOptions,
	inventoryCollectionPath,
	inventoryObjectPath,
} from "./console-inventory";
import { assertCurrentConversationContext } from "./context-execution";
import { type InventoryReadOptions, inventoryReadPath, isInventoryObjectName } from "./http-load-balancer-inventory";
import { ORIGIN_POOL_COLLECTION_PATH, TCP_LOAD_BALANCER_COLLECTION_PATH } from "./origin-pool-inventory";
import {
	ADMIN_PUBLIC_IP_ROUTE,
	TENANT_FLOW_PATH,
	TENANT_IDM_PATH,
	TENANT_LOGO_PATH,
	TENANT_SETTINGS_PATH,
	TENANT_SUPPORT_ACCESS_PATH,
	VIRTUAL_SITE_REFERENCES_FORMAT,
} from "./tenant-overview-paths";
import { OPENAPI_FILES_PATH } from "./waap-inventory-fields";
import { WHOAMI_PATH } from "./xcsh-api-paths";
import { assertDelegatedRequest, type DelegatedTenant, isManagedTenantId } from "./xcsh-delegated-access";
import { isIamReadPath } from "./xcsh-iam-paths";

import {
	isNamespaceName,
	NAMESPACE_PATH,
	type NamespaceWrite,
	namespaceRecord,
	parseNamespaceInventory,
	parseNamespaceObject,
} from "./xcsh-namespace";

export type ApiErrorKind = "auth" | "network" | "server";

export class XCSHApiError extends Error {
	constructor(
		message: string,
		readonly kind: ApiErrorKind,
		readonly status?: number,
	) {
		super(message);
		this.name = "XCSHApiError";
	}
}

/** The fetch call signature the client depends on (a structural subset of `typeof fetch`). */
export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface XCSHNamespace {
	name: string;
}

export interface XCSHNamespaceStatus {
	name: string;
	phase: string;
}

export interface XCSHObject {
	name: string;
	namespace: string;
	kind: string;
}

export interface XCSHApiClientOptions {
	apiUrl: string;
	apiToken: string;
	delegatedTenant?: DelegatedTenant;
	timeoutMs?: number;
	maxRetries?: number;
	baseDelayMs?: number;
	maxDelayMs?: number;
	/**
	 * Optional fetch implementation. When provided, the client uses exactly this
	 * function and never reads `globalThis.fetch` — which keeps tests hermetic:
	 * another concurrently-running test file (`bun test --max-concurrency`) can
	 * reassign `globalThis.fetch` mid-request without corrupting this client.
	 * When omitted, the client defers to `globalThis.fetch` dynamically at call
	 * time (preserving the default production/integration behavior).
	 */
	fetch?: FetchFn;
}

export class XCSHApiClient {
	#apiUrl: string;
	#apiToken: string;
	#timeoutMs: number;
	#maxRetries: number;
	#baseDelayMs: number;
	#maxDelayMs: number;
	#fetch: FetchFn;
	#delegatedTenant?: DelegatedTenant;

	constructor(opts: XCSHApiClientOptions) {
		this.#apiUrl = opts.apiUrl.replace(/\/+$/, "");
		this.#apiToken = opts.apiToken;
		this.#delegatedTenant = opts.delegatedTenant;
		this.#timeoutMs = opts.timeoutMs ?? 10_000;
		this.#maxRetries = opts.maxRetries ?? 3;
		this.#baseDelayMs = opts.baseDelayMs ?? 500;
		this.#maxDelayMs = opts.maxDelayMs ?? 10_000;
		this.#fetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
	}

	/** AI Assistant queries are POSTs with unknown replay safety. Send exactly once. */
	async postJsonOnce(
		path: string,
		body: unknown,
		signal?: AbortSignal,
	): Promise<{ status: number; body: unknown; invalidBody?: boolean }> {
		if (!path.startsWith("/api/gen-ai/namespaces/") || !path.endsWith("/query")) {
			throw new Error("Unsupported AI Assistant query path");
		}
		return this.#jsonOnce(path, "POST", body, signal, 256 * 1024, Math.max(this.#timeoutMs, 30_000));
	}

	/** The operational Assistant uses these scoped read endpoints, including the event query POST. */
	readAssistantData(
		path: string,
		body: unknown,
		signal?: AbortSignal,
	): Promise<{ status: number; body: unknown; invalidBody?: boolean }> {
		const namespacePattern = "[a-z][a-z0-9-]*";
		const collection = "(?:http_loadbalancers|app_firewalls|sites)";
		const config = new RegExp(
			`^/api/config/namespaces/${namespacePattern}/${collection}(?:/[a-z0-9][a-z0-9_.-]{0,62})?$`,
		);
		const events = new RegExp(`^/api/data/namespaces/${namespacePattern}/app_security/events$`);
		if (body === undefined && config.test(path))
			return this.#jsonOnce(path, "GET", undefined, signal, 4 * 1024 * 1024, this.#timeoutMs);
		if (body !== undefined && events.test(path))
			return this.#jsonOnce(path, "POST", body, signal, 12 * 1024 * 1024, this.#timeoutMs);
		throw new Error("Unsupported XC Assistant read path.");
	}

	/** The Chrome workspace reads only the CSD collections for its admitted namespace. */
	readClientSideDefense(
		namespace: string,
		section:
			| "status"
			| "js_configuration"
			| "protected_domains"
			| "detected_domains"
			| "mitigated_domains"
			| "scripts"
			| "alert_policies",
		signal: AbortSignal,
		window?: { startTime: string; endTime: string },
	) {
		if (!isNamespaceName(namespace)) throw new Error("Choose a valid active XC namespace.");
		const path =
			section === "alert_policies"
				? `/api/config/namespaces/${namespace}/alert_policys`
				: `/api/shape/csd/namespaces/${namespace}/${section}`;
		let query = "";
		if (section === "scripts") {
			if (
				!window ||
				!/^\d{9,11}$/.test(window.startTime) ||
				!/^\d{9,11}$/.test(window.endTime) ||
				Number(window.endTime) <= Number(window.startTime)
			)
				throw new Error("CSD script inventory requires a valid observation window.");
			query = `?${new URLSearchParams({ startTime: window.startTime, endTime: window.endTime })}`;
		}
		return this.#jsonOnce(path + query, "GET", undefined, signal, 4 * 1024 * 1024, Math.min(this.#timeoutMs, 6000));
	}

	/** Read one exact configuration object for administrative guidance. */
	readGuidanceObject(path: string, signal?: AbortSignal, inventory = false) {
		const collection = inventory ? "$" : "/[a-z0-9.-]+$";
		const supported = new RegExp(
			"^/api/config/(?:namespaces/[a-z0-9.-]+/(?:http_loadbalancers|origin_pools|healthchecks|app_firewalls)|dns/namespaces/[a-z0-9.-]+/dns_load_balancers)" +
				collection,
		);
		if (!supported.test(path) || path.includes(".."))
			throw new Error("Configuration guidance requires a supported configuration read.");
		const requestId = crypto.randomUUID();
		return this.#jsonOnce(path, "GET", undefined, signal, 4 * 1024 * 1024, this.#timeoutMs, requestId).then(
			response => ({ ...response, requestId }),
		);
	}

	/** The existing DNS health collection is scoped to one verified namespace. */
	readDnsLoadBalancerHealth(namespace: string, signal: AbortSignal) {
		if (!isNamespaceName(namespace)) throw new Error("Choose an exact DNS Load Balancer namespace.");
		const path = "/api/data/namespaces/" + namespace + "/dns_load_balancers/health_status";
		const requestId = crypto.randomUUID();
		return this.#jsonOnce(path, "GET", undefined, signal, 4 * 1024 * 1024, this.#timeoutMs, requestId).then(
			response => ({ ...response, requestId, path }),
		);
	}

	/** The inventory transport admits only the HTTP load balancer collection or an exact named GET. */
	readHttpLoadBalancerInventory(
		namespace: string,
		options: InventoryReadOptions,
		requestId: string,
		signal?: AbortSignal,
	) {
		return this.#jsonOnce(
			inventoryReadPath(namespace, options),
			"GET",
			undefined,
			signal,
			8 * 1024 * 1024,
			this.#timeoutMs,
			requestId,
		);
	}

	/** Read the documented CDN distribution collection or one exact object. */
	readCdnDistributionInventory(namespace: string, signal: AbortSignal, name?: string) {
		if (!isNamespaceName(namespace) || (name !== undefined && !isInventoryObjectName(name)))
			throw new Error("An exact CDN distribution namespace and name are required.");
		const collection = `/api/config/namespaces/${namespace}/cdn_loadbalancers`;
		const path = name === undefined ? collection : `${collection}/${name}`;
		return this.#jsonOnce(path, "GET", undefined, signal, 8 * 1024 * 1024, this.#timeoutMs, crypto.randomUUID());
	}

	/** Read the latest daily summary to qualify a feature on the Billing Usage page. */
	readDailyBillingUsageSummary(signal: AbortSignal) {
		const end = Date.now();
		const window = { start_time: new Date(end - 86_400_000).toISOString(), end_time: new Date(end).toISOString() };
		return this.#jsonOnce(BILLING_USAGE_SUMMARY_READ, "POST", window, signal, 4 * 1024 * 1024, this.#timeoutMs);
	}

	/** Read the fixed Regional Edge projection in the active tenant. */
	readRegionalEdgeInventory(signal?: AbortSignal) {
		return this.#jsonOnce(regionalEdgesPath, "GET", undefined, signal, 4 * 1024 * 1024, this.#timeoutMs);
	}

	/** Read a documented inventory collection bound to this client's access mode. */
	readConsoleInventory(
		routeId: string,
		namespace: string,
		signal?: AbortSignal,
		options?: InventoryCollectionOptions,
	) {
		const path = inventoryCollectionPath(
			routeId,
			namespace,
			this.#delegatedTenant ? "managed_support" : "direct",
			options,
		);
		return this.#jsonOnce(path, "GET", undefined, signal, 8 * 1024 * 1024, this.#timeoutMs, crypto.randomUUID());
	}

	/** Execute only the documented history query for the fixed Shared Configuration route. */
	readConsoleReportsHistory(routeId: string, namespace: string, signal: AbortSignal) {
		const route = consoleInventoryRoute(routeId);
		const reader = route?.reader;
		const mode = this.#delegatedTenant ? "managed_support" : "direct";
		if (
			!route ||
			reader?.kind !== "reports-history" ||
			!reader.modes.includes(mode) ||
			route.scope.kind !== "fixed" ||
			route.scope.namespace !== namespace
		)
			throw new Error("This Console destination has no verified Reports History query in the requested scope.");
		return this.#jsonOnce(
			reader.path.replace("{namespace}", namespace),
			"POST",
			{ namespace, include_all: true },
			signal,
			8 * 1024 * 1024,
			this.#timeoutMs,
			crypto.randomUUID(),
		);
	}

	/** List Swagger metadata or query one qualified name without downloading the file. */
	async readOpenApiFiles(namespace: string, signal: AbortSignal, exact?: { namespace: string; name: string }) {
		if (
			!isNamespaceName(namespace) ||
			(exact &&
				((exact.namespace !== namespace && exact.namespace !== "shared") || !isInventoryObjectName(exact.name)))
		)
			throw new Error("OpenAPI inventory requires a valid namespace and an exact file name.");
		const collection = OPENAPI_FILES_PATH.replace("{namespace}", namespace);
		const query = exact
			? "?" + new URLSearchParams({ name: exact.namespace + "/" + exact.name, query_type: "EXACT_MATCH" })
			: "";
		const response = await this.#jsonOnce(
			collection + query,
			"GET",
			undefined,
			signal,
			8 * 1024 * 1024,
			this.#timeoutMs,
			crypto.randomUUID(),
		);
		const tenant = this.#delegatedTenant?.routeName;
		const origin = tenant ? `https://${tenant}.console.ves.volterra.io` : new URL(this.#apiUrl).origin;
		return { ...response, origin };
	}

	/** Read one documented Tenant Overview section on the bound route. */
	readTenantOverview(
		section: "settings" | "idm" | "support" | "flow" | "logo" | "publicIps" | "summary",
		signal: AbortSignal,
		tenantId?: string,
	) {
		if (section === "publicIps") {
			return this.readConsoleInventory(ADMIN_PUBLIC_IP_ROUTE, "system", signal, { publicIpSpec: true });
		}
		const paths = {
			settings: TENANT_SETTINGS_PATH,
			idm: TENANT_IDM_PATH,
			support: TENANT_SUPPORT_ACCESS_PATH,
			flow: TENANT_FLOW_PATH,
			logo: TENANT_LOGO_PATH,
		};
		if (
			section === "summary" &&
			(!isManagedTenantId(tenantId) || (this.#delegatedTenant && tenantId !== this.#delegatedTenant.tenantId))
		)
			throw new Error("Tenant summary requires the bound tenant ID.");
		const path = section === "summary" ? `/api/config/tenants/${tenantId}/summary` : paths[section];
		return this.#jsonOnce(
			path,
			"GET",
			undefined,
			signal,
			1024 * 1024,
			this.#timeoutMs,
			crypto.randomUUID(),
			section === "logo",
		);
	}

	readTenantVirtualSite(namespace: string, name: string, signal: AbortSignal, format?: "references") {
		if (!isNamespaceName(namespace) || !isInventoryObjectName(name))
			throw new Error("An exact virtual site namespace and name are required.");
		const path = `/api/config/namespaces/${namespace}/virtual_sites/${name}`;
		const query = format ? "?response_format=" + VIRTUAL_SITE_REFERENCES_FORMAT : "";
		return this.#jsonOnce(path + query, "GET", undefined, signal, 1024 * 1024, this.#timeoutMs, crypto.randomUUID());
	}

	/** Read the crosswalk-attested named object for this collection and access mode. */
	async readConsoleInventoryObject(routeId: string, namespace: string, name: string, signal: AbortSignal) {
		const path = inventoryObjectPath(routeId, namespace, this.#delegatedTenant ? "managed_support" : "direct", name);
		if (!path) throw new Error("This Console destination has no verified named reader.");
		const response = await this.#jsonOnce(
			path,
			"GET",
			undefined,
			signal,
			8 * 1024 * 1024,
			this.#timeoutMs,
			crypto.randomUUID(),
		);
		return { ...response, path };
	}

	readOriginPoolInventoryObject(kind: "pool" | "tcp", namespace: string, name: string, signal: AbortSignal) {
		if (!isNamespaceName(namespace) || !isInventoryObjectName(name))
			throw new Error("An exact inventory namespace and name are required.");
		const collection = kind === "pool" ? ORIGIN_POOL_COLLECTION_PATH : TCP_LOAD_BALANCER_COLLECTION_PATH;
		const path = `${collection.replace("{namespace}", namespace)}/${name}`;
		return this.#jsonOnce(path, "GET", undefined, signal, 8 * 1024 * 1024, this.#timeoutMs, crypto.randomUUID());
	}

	readOriginPoolChildCollection(
		kind: "endpoints" | "clusters",
		namespace: string,
		name: string | undefined,
		signal: AbortSignal,
		options?: Pick<InventoryCollectionOptions, "spec">,
	) {
		if (
			(kind !== "endpoints" && kind !== "clusters") ||
			!isNamespaceName(namespace) ||
			(name !== undefined && !isInventoryObjectName(name))
		)
			throw new Error("An exact child object namespace and name are required.");
		const path = `/api/config/namespaces/${namespace}/${kind}${name === undefined ? "" : `/${name}`}`;
		const query = name === undefined && options?.spec ? "?report_fields=get_spec" : "";
		return this.#jsonOnce(
			path + query,
			"GET",
			undefined,
			signal,
			8 * 1024 * 1024,
			this.#timeoutMs,
			crypto.randomUUID(),
		);
	}

	readActiveInventoryServicePolicies(namespace: string, signal: AbortSignal) {
		if (!isNamespaceName(namespace)) throw new Error("An exact policy namespace is required.");
		return this.#jsonOnce(
			`/api/config/namespaces/${namespace}/active_service_policies`,
			"GET",
			undefined,
			signal,
			2 * 1024 * 1024,
			this.#timeoutMs,
			crypto.randomUUID(),
		);
	}

	readInventoryServicePolicy(namespace: string, name: string, signal: AbortSignal) {
		if (!isNamespaceName(namespace) || !isInventoryObjectName(name))
			throw new Error("An exact policy namespace and name are required.");
		return this.#jsonOnce(
			`/api/config/namespaces/${namespace}/service_policys/${name}`,
			"GET",
			undefined,
			signal,
			4 * 1024 * 1024,
			this.#timeoutMs,
			crypto.randomUUID(),
		);
	}

	/** Read only the fields needed to select a site for Local Status. */
	readLocalStatusSites(signal: AbortSignal) {
		return this.#jsonOnce(
			"/api/config/namespaces/system/sites?report_fields=get_spec.site_type",
			"GET",
			undefined,
			signal,
			2 * 1024 * 1024,
			this.#timeoutMs,
			crypto.randomUUID(),
		);
	}

	readHealthCheckStatusAtSite(
		namespace: string,
		name: string,
		site: string,
		siteType: "REGIONAL_EDGE" | "CUSTOMER_EDGE",
		signal: AbortSignal,
	) {
		if (
			!isNamespaceName(namespace) ||
			!isInventoryObjectName(name) ||
			!isInventoryObjectName(site) ||
			(siteType !== "REGIONAL_EDGE" && siteType !== "CUSTOMER_EDGE")
		)
			throw new Error("An exact Health Check and site are required for Local Status.");
		const params = new URLSearchParams({ site, site_type: siteType });
		return this.#jsonOnce(
			`/api/data/namespaces/${namespace}/healthcheck/${name}/status_at_site?${params}`,
			"GET",
			undefined,
			signal,
			2 * 1024 * 1024,
			this.#timeoutMs,
			crypto.randomUUID(),
		);
	}

	/** WhoAmI identifies the authenticated principal on the bound API origin. */
	readConnectedAccount(signal?: AbortSignal) {
		return this.#jsonOnce(WHOAMI_PATH, "GET", undefined, signal, 64 * 1024, Math.min(5000, this.#timeoutMs));
	}

	/** Internal IAM inventory reads use exact Console API projections. */
	readIam(path: string, requestId: string, signal?: AbortSignal) {
		if (!isIamReadPath(path)) throw new Error("Unsupported IAM read path.");
		return this.#jsonOnce(path, "GET", undefined, signal, 8 * 1024 * 1024, this.#timeoutMs, requestId);
	}

	/** Audit POSTs are queries and scrolls on the verified namespace. */
	readAudit(namespace: string, path: string, body: unknown, signal: AbortSignal) {
		const root = `/api/data/namespaces/${namespace}/audit_logs`;
		if (!isNamespaceName(namespace) || (path !== root && path !== `${root}/scroll`))
			throw new Error("Unsupported audit read.");
		const requestId = crypto.randomUUID();
		return this.#jsonOnce(path, "POST", body, signal, 12 * 1024 * 1024, this.#timeoutMs, requestId).then(
			response => ({ ...response, requestId }),
		);
	}

	/** Certificate workflow transport. Every request is exact, bounded, and sent once. */
	async certificateRequest(path: string, signal: AbortSignal, payload?: unknown, method?: "PUT" | "POST" | "DELETE") {
		const loadBalancer = /^\/api\/config\/namespaces\/[a-z0-9_.-]+\/http_loadbalancers\/[a-z0-9_.-]+$/;
		const zone = "/api/config/dns/namespaces/system/dns_zones/";
		const group = `${zone}[a-z0-9.-]+/rrsets/[a-z0-9_-]+`;
		const zoneRead = new RegExp(`^${zone}[a-z0-9.-]+$`);
		const rrsetRead = new RegExp(`^${group}/[a-z0-9_.-]+/(?:CNAME|TXT)$`);
		const collection = /^\/api\/config\/namespaces\/[a-z0-9_.-]+\/http_loadbalancers$/;
		const permitted =
			method === "PUT"
				? loadBalancer.test(path) && !!payload
				: method === "POST"
					? collection.test(path) && !!payload
					: method === "DELETE"
						? loadBalancer.test(path) && payload === undefined
						: payload === undefined
							? loadBalancer.test(path.replace(/\/get-dns-info$/, "")) ||
								zoneRead.test(path) ||
								rrsetRead.test(path)
							: new RegExp(`^${group}$`).test(path);
		if (!permitted || path.split("/").some(segment => segment === "." || segment === "..")) {
			throw new Error("Unsupported certificate workflow endpoint.");
		}
		const requestId = crypto.randomUUID();
		const response = await this.#jsonOnce(
			path,
			method ?? (payload === undefined ? "GET" : "POST"),
			payload,
			signal,
			4 * 1024 * 1024,
			this.#timeoutMs,
			requestId,
		);
		return { ...response, requestId };
	}

	/** Customer support inventory, detail and comment reads. */
	readSupport(path: string, signal?: AbortSignal) {
		const standard =
			/^\/api\/web\/namespaces\/system\/(?:(?:admin\/)?customer_supports\?report_fields=spec|customer_supports\/[\w.-]+|customer_support\/[\w.-]+\/comments\?created_until_timestamp=[^&]+)$/.test(
				path,
			);
		const managed =
			this.#delegatedTenant &&
			/^\/api\/web\/namespaces\/system\/managed_client\/customer_supports(?:\?report_fields=spec|\/[\w.-]+)$/.test(
				path,
			);
		if ((!standard && !managed) || path.split(/[/?]/).some(segment => segment === "." || segment === ".."))
			throw new Error("Unsupported Customer Support read endpoint.");
		return this.#jsonOnce(path, "GET", undefined, signal, 4 * 1024 * 1024, this.#timeoutMs);
	}

	/** Read a configuration endpoint selected from the pinned backup registry. */
	readBackupConfiguration(path: string, signal: AbortSignal) {
		if (!/^\/api\/(?:config|web|report)\//.test(path)) throw new Error("Unsupported backup read path.");
		return this.#jsonOnce(path, "GET", undefined, signal, 16 * 1024 * 1024, this.#timeoutMs);
	}

	async #jsonOnce(
		path: string,
		method: "GET" | "POST" | "PUT" | "DELETE",
		body: unknown,
		signal: AbortSignal | undefined,
		limit: number,
		timeoutMs: number,
		requestId?: string,
		acceptImage = false,
	): Promise<{ status: number; body: unknown; invalidBody?: boolean; retryAfter?: string }> {
		const requestSignal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
		const url = `${this.#apiUrl}${path}`;
		if (this.#delegatedTenant) assertDelegatedRequest(this.#apiUrl, url);
		assertCurrentConversationContext();
		requestSignal.throwIfAborted();
		const response = await this.#fetch(url, {
			redirect: "error",
			method,
			headers: {
				Authorization: `APIToken ${this.#apiToken}`,
				Accept: "application/json",
				...(requestId && { "X-Request-ID": requestId, "Cache-Control": "no-cache" }),
				...(body !== undefined ? { "Content-Type": "application/json" } : {}),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: requestSignal,
		});
		if (
			!response.ok &&
			!(method === "POST" && path === NAMESPACE_PATH && response.status !== 401 && response.status !== 403)
		) {
			await response.body?.cancel().catch(() => {});
			return { status: response.status, body: null, retryAfter: response.headers.get("retry-after") ?? undefined };
		}
		const reader = response.body?.getReader();
		if (!reader) return { status: response.status, body: null, invalidBody: true };
		const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim();
		const image = acceptImage && contentType?.startsWith("image/") ? ([] as Uint8Array[]) : undefined;
		const decoder = new TextDecoder();
		let bytes = 0;
		let text = "";
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				bytes += value.byteLength;
				if (bytes > limit) {
					await reader.cancel().catch(() => {});
					return { status: response.status, body: null, invalidBody: true };
				}
				if (image) image.push(value);
				else text += decoder.decode(value, { stream: true });
			}
		} finally {
			reader.releaseLock();
		}
		try {
			return {
				status: response.status,
				body: image
					? { content_type: contentType, data: Buffer.concat(image, bytes).toString("base64") }
					: JSON.parse(text + decoder.decode()),
			};
		} catch {
			return { status: response.status, body: null, invalidBody: true };
		}
	}

	#isRetryable(status: number): boolean {
		return status >= 500 || status === 429 || status === 408;
	}

	async #fetchWithRetry(path: string): Promise<Response> {
		const url = `${this.#apiUrl}${path}`;
		if (this.#delegatedTenant) assertDelegatedRequest(this.#apiUrl, url);
		const headers = {
			Authorization: `APIToken ${this.#apiToken}`,
			Accept: "application/json",
		};
		const maxAttempts = this.#maxRetries + 1;
		let lastStatus: number | undefined;

		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			assertCurrentConversationContext();
			let response: Response;
			try {
				const start = performance.now();
				response = await this.#fetch(url, {
					method: "GET",
					...(this.#delegatedTenant ? { redirect: "error" as const } : {}),
					headers,
					signal: AbortSignal.timeout(this.#timeoutMs),
				});
				const latencyMs = Math.round(performance.now() - start);
				logger.debug("xcsh API response", { path, status: response.status, latencyMs });
			} catch (err) {
				if (attempt < this.#maxRetries) {
					const delayMs = this.#backoffDelay(attempt);
					logger.debug("xcsh API retry (network)", {
						path,
						attempt: attempt + 1,
						maxRetries: this.#maxRetries,
						delayMs,
					});
					await this.#sleep(delayMs);
					continue;
				}
				throw new XCSHApiError(
					`Network error requesting ${path}: ${err instanceof Error ? err.message : String(err)}`,
					"network",
				);
			}

			if (response.status === 401 || response.status === 403) {
				throw new XCSHApiError(
					`Authentication failed for ${path} (HTTP ${response.status})`,
					"auth",
					response.status,
				);
			}

			if (response.ok) {
				return response;
			}

			lastStatus = response.status;

			if (this.#isRetryable(response.status)) {
				if (attempt < this.#maxRetries) {
					let delayMs: number;
					if (response.status === 429) {
						const retryAfter = response.headers.get("Retry-After");
						const retrySeconds = retryAfter ? Number(retryAfter) : NaN;
						delayMs = Number.isFinite(retrySeconds)
							? Math.min(retrySeconds * 1000, this.#maxDelayMs)
							: this.#backoffDelay(attempt);
					} else {
						delayMs = this.#backoffDelay(attempt);
					}
					logger.debug("xcsh API retry", {
						path,
						attempt: attempt + 1,
						maxRetries: this.#maxRetries,
						status: response.status,
						delayMs,
					});
					await this.#sleep(delayMs);
					continue;
				}
			}

			throw new XCSHApiError(`Request failed for ${path} (HTTP ${response.status})`, "server", response.status);
		}

		throw new XCSHApiError(
			`Request failed for ${path} after ${maxAttempts} attempts (HTTP ${lastStatus})`,
			"server",
			lastStatus,
		);
	}

	#backoffDelay(attempt: number): number {
		const base = this.#baseDelayMs * 2 ** attempt;
		const capped = Math.min(base, this.#maxDelayMs);
		const jitter = capped * Math.random() * 0.25;
		return Math.round(Math.min(capped + jitter, this.#maxDelayMs));
	}

	#sleep(ms: number): Promise<void> {
		return Bun.sleep(ms);
	}

	#parseItems<T>(body: unknown, extract: (item: unknown) => T | null): T[] {
		if (typeof body !== "object" || body === null) return [];
		const envelope = body as Record<string, unknown>;
		const items = envelope.items;
		if (!Array.isArray(items)) return [];
		const results: T[] = [];
		for (const item of items) {
			const extracted = extract(item);
			if (extracted !== null) results.push(extracted);
		}
		return results;
	}

	async readNamespaceInventory(signal?: AbortSignal) {
		const response = await this.#jsonOnce(NAMESPACE_PATH, "GET", undefined, signal, 4 * 1024 * 1024, this.#timeoutMs);
		if (response.status !== 200)
			throw new XCSHApiError(
				`Namespace inventory is unavailable (HTTP ${response.status}).`,
				response.status === 401 || response.status === 403 ? "auth" : "server",
				response.status,
			);
		const inventory = parseNamespaceInventory(response.body, this.#delegatedTenant?.tenantId);
		if (!inventory) throw new Error("Namespace inventory is incomplete or invalid.");
		return inventory;
	}

	async readNamespace(name: string, signal?: AbortSignal, tenantId = this.#delegatedTenant?.tenantId) {
		if (!isNamespaceName(name)) throw new Error("Invalid namespace name.");
		const response = await this.#jsonOnce(
			`${NAMESPACE_PATH}/${name}`,
			"GET",
			undefined,
			signal,
			4 * 1024 * 1024,
			this.#timeoutMs,
		);
		if (response.status === 404) return undefined;
		if (response.status !== 200)
			throw new XCSHApiError(
				`Unable to read the namespace (HTTP ${response.status}).`,
				response.status === 401 || response.status === 403 ? "auth" : "server",
				response.status,
			);
		const namespace = parseNamespaceObject(response.body, name, tenantId);
		if (!namespace) throw new Error("The API returned an invalid namespace or a different target.");
		const object = namespaceRecord(response.body);
		const id = namespaceRecord(object?.system_metadata)?.tenant ?? object?.tenant;
		return { ...namespace, ...(typeof id === "string" && id ? { tenantId: id } : {}) };
	}

	createQuota(signal: AbortSignal) {
		return new CreateQuotaPreflight(
			this.#apiUrl,
			{
				request: async request => {
					const result = await this.#jsonOnce(
						new URL(request.url).pathname,
						"GET",
						undefined,
						request.signal,
						4 * 1024 * 1024,
						3_000,
					);
					return { httpStatus: result.status, body: result.body as Record<string, unknown> | undefined };
				},
			},
			signal,
		);
	}

	async writeNamespace(write: NamespaceWrite, body: unknown, signal?: AbortSignal) {
		return (await this.writeNamespaceResponse(write, body, signal)).httpStatus;
	}

	async writeNamespaceResponse(write: NamespaceWrite, body: unknown, signal?: AbortSignal) {
		if (!isNamespaceName(write.name)) throw new Error("Invalid namespace name.");
		const path = `${NAMESPACE_PATH}/${write.name}`;
		const result = await this.#jsonOnce(
			write.verb === "create" ? NAMESPACE_PATH : write.verb === "delete" ? `${path}/cascade_delete` : path,
			write.verb === "update" ? "PUT" : "POST",
			body,
			signal,
			4 * 1024 * 1024,
			this.#timeoutMs,
		);
		return { httpStatus: result.status, body: result.body as Record<string, unknown> | undefined };
	}

	async listNamespaces(): Promise<XCSHNamespace[]> {
		const response = await this.#fetchWithRetry("/api/web/namespaces");
		const body: unknown = await response.json();
		if (this.#delegatedTenant && !namespaceItemsMatchTenant(body, this.#delegatedTenant.tenantId))
			throw new XCSHApiError("Managed tenant identity could not be verified.", "auth");
		return this.#parseItems(body, (item): XCSHNamespace | null => {
			if (typeof item !== "object" || item === null) return null;
			const record = item as Record<string, unknown>;
			if (typeof record.name !== "string") return null;
			return { name: record.name };
		});
	}

	async getNamespaceStatus(ns: string): Promise<XCSHNamespaceStatus> {
		const response = await this.#fetchWithRetry(`/api/web/namespaces/${encodeURIComponent(ns)}/status`);
		const body: unknown = await response.json();
		if (typeof body !== "object" || body === null) {
			throw new XCSHApiError("Invalid response for namespace status: expected object", "server");
		}
		const record = body as Record<string, unknown>;
		if (typeof record.name !== "string" || typeof record.phase !== "string") {
			throw new XCSHApiError(
				"Invalid response for namespace status: missing required fields (name, phase)",
				"server",
			);
		}
		return { name: record.name, phase: record.phase };
	}

	async listObjects(ns: string, kind: string): Promise<XCSHObject[]> {
		const response = await this.#fetchWithRetry(
			`/api/web/namespaces/${encodeURIComponent(ns)}/${encodeURIComponent(kind)}`,
		);
		const body: unknown = await response.json();
		return this.#parseItems(body, (item): XCSHObject | null => {
			if (typeof item !== "object" || item === null) return null;
			const record = item as Record<string, unknown>;
			if (
				typeof record.name !== "string" ||
				typeof record.namespace !== "string" ||
				typeof record.kind !== "string"
			) {
				return null;
			}
			return { name: record.name, namespace: record.namespace, kind: record.kind };
		});
	}
}
