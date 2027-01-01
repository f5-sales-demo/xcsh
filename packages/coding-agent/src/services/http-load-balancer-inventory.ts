import {
	HTTP_LOAD_BALANCER_LIST_PATH,
	httpLoadBalancerFields,
	inventoryFieldValue,
	inventoryRecord,
	OPTIONAL_LIST_METADATA_COLUMNS,
} from "./http-load-balancer-fields";
import {
	inventoryConfigurationRequested,
	inventoryConfigurationSchema,
	projectInventoryConfiguration,
} from "./inventory-configuration";
import type { InventoryNamespaceScope } from "./inventory-namespace-intent";
import type { OriginPoolRelationship } from "./origin-pool-inventory";
import { isNamespaceName } from "./xcsh-namespace";

export const INVENTORY_TRANSCRIPT = "xcsh-inventory";
export interface InventoryQuery {
	namespace: string;
	namespaceScope?: InventoryNamespaceScope;
	routeId?: string;
	columns: string[];
	/** Explicit column selections bypass the default table presentation rules. */
	customColumns?: boolean;
	filters: {
		discovery?: boolean;
		dns?: string;
		name?: string;
		exactName?: string;
		port?: number;
		tls?: boolean;
		enabled?: boolean;
	};
	originPoolRelationship?: OriginPoolRelationship;
	healthCheckSite?: string;
}

export interface InventoryReceipt {
	kind: "inventory" | "analysis";
	method: "GET";
	path: string;
	requestId: string;
	status?: number;
}

export interface InventoryResults {
	rows: (string | null)[][];
	/** Namespace of each aggregate row, aligned with rows even when Namespace is not selected. */
	rowNamespaces?: string[];
	/** Verified row names, including when the name column is hidden. */
	rowNames?: (string | null)[];
	/** Exact composite keys for rows whose display names can collide. */
	rowKeys?: (string | null)[];
	/** Sanitized configuration aligned with the projected rows. */
	rowConfigurations?: (Record<string, unknown> | null)[];
	matched: number;
	examined: number;
	unclassified: number;
	incomplete: boolean;
	namespaceFailures?: number;
	/** HTTP outcome of an exact named Origin Pool read. */
	originPoolReadStatus?: 401 | 403 | 404;
}

export interface InventoryCard extends InventoryResults {
	version: 1;
	id: string;
	scope: string;
	query: InventoryQuery;
	title: string;
	breadcrumbs: string[];
	tenant: string;
	link?: string;
	schemaVersion?: string;
	state?: "coverage" | "missing-scope" | "denied" | "failed";
	note?: string;
	view?: "details";
}

export interface InventoryReadOptions {
	name?: string;
	spec?: boolean;
	status?: boolean;
	systemMetadata?: boolean;
}

export interface InventoryTransport {
	readHttpLoadBalancerInventory(
		namespace: string,
		options: InventoryReadOptions,
		requestId: string,
		signal?: AbortSignal,
	): Promise<{ status: number; body: unknown; invalidBody?: boolean }>;
}

export const isInventoryObjectName = (name: unknown): name is string =>
	typeof name === "string" && /^[a-z][a-z0-9-]{0,62}$/.test(name) && !name.endsWith("-");

export function inventoryReadPath(namespace: string, options: InventoryReadOptions) {
	if (!isNamespaceName(namespace) || (options.name !== undefined && !isInventoryObjectName(options.name))) {
		throw new Error("An exact HTTP load balancer namespace and name are required.");
	}
	const base = HTTP_LOAD_BALANCER_LIST_PATH.replace("{namespace}", namespace);
	if (options.name) return `${base}/${options.name}`;
	const params = new URLSearchParams();
	if (options.spec) params.append("report_fields", "get_spec");
	if (options.systemMetadata) params.append("report_fields", "system_metadata");
	if (options.status) params.append("report_status_fields", "virtual_host_status");
	return params.size ? `${base}?${params}` : base;
}

const normalizeDns = (name: string) => name.toLowerCase().replace(/\.$/, "");

export function isInventoryDns(value: string): boolean {
	const normalized = normalizeDns(value).replace(/^\*\./, "");
	return (
		normalized.length <= 253 &&
		normalized.includes(".") &&
		normalized.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
	);
}

function matches(spec: Record<string, unknown> | undefined, filters: InventoryQuery["filters"]): boolean | undefined {
	if (
		filters.dns !== undefined &&
		Array.isArray(spec?.domains) &&
		spec.domains.every(domain => typeof domain === "string")
	) {
		if (!spec.domains.some(domain => normalizeDns(domain) === normalizeDns(filters.dns!))) return false;
	}
	if (filters.discovery !== undefined) {
		const enabled = !!inventoryRecord(spec?.enable_api_discovery);
		const disabled = !!inventoryRecord(spec?.disable_api_discovery);
		if (enabled === disabled) return undefined;
		if (enabled !== filters.discovery) return false;
	}
	if (
		filters.dns !== undefined &&
		!(Array.isArray(spec?.domains) && spec.domains.every(domain => typeof domain === "string"))
	)
		return undefined;
	return true;
}

const DETAIL_LIMIT = 100;
const DETAIL_CONCURRENCY = 5;

export class InventoryReadError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
	}
}

export async function readHttpLoadBalancerInventory(
	client: InventoryTransport,
	query: InventoryQuery,
	checkCurrent: () => void,
	signal: AbortSignal,
	record: (receipt: InventoryReceipt) => void,
	options: {
		kind?: InventoryReceipt["kind"];
		name?: string;
		tenant?: string;
		tenantId?: string;
		secrets?: readonly string[];
	} = {},
): Promise<InventoryResults> {
	const { namespace, columns, filters } = query;
	const kind = options.kind ?? "inventory";
	const schema =
		kind === "inventory" && inventoryConfigurationRequested(columns)
			? inventoryConfigurationSchema(HTTP_LOAD_BALANCER_LIST_PATH)
			: undefined;
	const configuration = (object: Record<string, unknown>) =>
		schema ? projectInventoryConfiguration(schema, object.spec, object.metadata, options.secrets ?? []) : undefined;
	const allowedTenants = [options.tenant, options.tenantId].filter(Boolean);
	const scopeMatches = (tenant: unknown) =>
		!tenant || !allowedTenants.length || allowedTenants.includes(tenant as string);
	const read = async (request: InventoryReadOptions) => {
		checkCurrent();
		signal.throwIfAborted();
		const path = inventoryReadPath(namespace, request);
		const requestId = crypto.randomUUID();
		let status: number | undefined;
		try {
			const response = await client.readHttpLoadBalancerInventory(namespace, request, requestId, signal);
			status = response.status;
			checkCurrent();
			signal.throwIfAborted();
			if (status === 200 && !response.invalidBody) {
				const body = inventoryRecord(response.body);
				if (body) return body;
			}
			throw new InventoryReadError(
				status === 403 || status === 401
					? "HTTP load balancer access was denied."
					: status === 404
						? "XC could not find the requested HTTP load balancer or namespace."
						: `XC returned an unavailable HTTP load balancer response (HTTP ${status}).`,
				status,
			);
		} catch (error) {
			checkCurrent();
			signal.throwIfAborted();
			if (error instanceof InventoryReadError) throw error;
			throw new InventoryReadError("The HTTP load balancer read did not complete.");
		} finally {
			record({ kind, method: "GET", path, requestId, status });
		}
	};
	const identity = (body: Record<string, unknown>, name: string) => {
		const metadata = inventoryRecord(body.metadata);
		return (
			metadata?.name === name &&
			metadata.namespace === namespace &&
			scopeMatches(inventoryRecord(body.system_metadata)?.tenant)
		);
	};
	if (options.name) {
		const body = await read({ name: options.name });
		if (!identity(body, options.name)) throw new InventoryReadError("XC returned a different HTTP load balancer.");
		const projected = configuration(body);
		return {
			rows: [columns.map(id => inventoryFieldValue(body, id))],
			...(projected && { rowConfigurations: [projected] }),
			matched: 1,
			examined: 1,
			unclassified: 0,
			incomplete: false,
		};
	}

	const needsSpec =
		columns.some(id => id.startsWith("spec.")) || filters.dns !== undefined || filters.discovery !== undefined;
	const status = columns.some(id => id.startsWith("status[]"));
	const systemMetadata = columns.some(id => id.startsWith("system_metadata."));
	const body = await read({ spec: needsSpec || !!schema, status, systemMetadata }).catch(error => {
		if (!schema || needsSpec || !(error instanceof InventoryReadError)) throw error;
		return read({ status, systemMetadata });
	});
	// Both null and [] are documented wire representations of empty repeated fields.
	if (!Object.hasOwn(body, "items") || (body.items !== null && !Array.isArray(body.items)))
		throw new InventoryReadError("XC returned an invalid HTTP load balancer collection.");
	const items = Array.isArray(body.items) ? body.items : [];
	let incomplete =
		(body.errors != null && (!Array.isArray(body.errors) || body.errors.length > 0)) ||
		Boolean(body.next_page_token || body.continue || body.has_more);
	let unclassified = 0;
	let remaining = DETAIL_LIMIT;
	const resources = new Map<string, Record<string, unknown>>();
	for (const value of items) {
		const item = inventoryRecord(value);
		const name = item?.name;
		if (
			!item ||
			!isInventoryObjectName(name) ||
			item.namespace !== namespace ||
			!scopeMatches(item.tenant) ||
			!scopeMatches(inventoryRecord(item.system_metadata)?.tenant) ||
			(item.metadata != null && !identity(item, name))
		) {
			incomplete = true;
			continue;
		}
		if (resources.has(name)) {
			incomplete = true;
			continue;
		}
		const metadata = inventoryRecord(item.metadata);
		resources.set(name, {
			metadata: {
				name,
				namespace,
				description: item.description,
				...metadata,
				disable: metadata?.disable ?? item.disabled ?? false,
			},
			spec: item.get_spec,
			status: item.status_set,
			system_metadata: item.system_metadata,
		});
	}
	const candidates = [...resources.keys()]
		.sort()
		.filter(
			name =>
				(!filters.name || name.includes(filters.name.toLowerCase())) &&
				(!filters.exactName || name === filters.exactName.toLowerCase()),
		);
	const resolved = new Set<string>();
	async function fill(names: string[]) {
		const limited = names.slice(0, remaining);
		if (limited.length < names.length) incomplete = true;
		remaining -= limited.length;
		for (let start = 0; start < limited.length; start += DETAIL_CONCURRENCY) {
			await Promise.all(
				limited.slice(start, start + DETAIL_CONCURRENCY).map(async name => {
					resolved.add(name);
					try {
						const detail = await read({ name });
						if (!identity(detail, name)) {
							incomplete = true;
							return;
						}
						const current = resources.get(name)!;
						resources.set(name, {
							...current,
							...detail,
							metadata: { ...inventoryRecord(current.metadata), ...inventoryRecord(detail.metadata) },
							spec: { ...inventoryRecord(current.spec), ...inventoryRecord(detail.spec) },
							status: detail.status ?? current.status,
							system_metadata: {
								...inventoryRecord(current.system_metadata),
								...inventoryRecord(detail.system_metadata),
							},
						});
					} catch (error) {
						if (!(error instanceof InventoryReadError)) throw error;
						incomplete = true;
					}
				}),
			);
		}
	}
	await fill(candidates.filter(name => matches(inventoryRecord(resources.get(name)?.spec), filters) === undefined));
	const matched = candidates.filter(name => {
		const match = matches(inventoryRecord(resources.get(name)?.spec), filters);
		if (match === undefined) unclassified++;
		return match === true;
	});
	const fields = httpLoadBalancerFields();
	const detailColumns = columns.filter(id => fields.has(id) && !OPTIONAL_LIST_METADATA_COLUMNS.includes(id));
	await fill(
		matched.filter(
			name => !resolved.has(name) && detailColumns.some(id => inventoryFieldValue(resources.get(name), id) === null),
		),
	);
	checkCurrent();
	signal.throwIfAborted();
	const rowConfigurations = schema ? matched.map(name => configuration(resources.get(name)!) ?? null) : undefined;
	return {
		rows: matched.map(name => columns.map(id => inventoryFieldValue(resources.get(name), id))),
		...(rowConfigurations?.some(Boolean) && { rowConfigurations }),
		matched: matched.length,
		examined: resources.size,
		unclassified,
		incomplete: incomplete || unclassified > 0,
	};
}
