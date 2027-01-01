import coverage from "../internal-urls/console-inventory.generated.json";
import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import { type ConsoleAccess, normalizeConsoleTerm } from "../internal-urls/console-link-types";
import { type ConsoleContext, consoleNamedInventoryPath, lookupConsole } from "../internal-urls/console-links";
import { apiFields, hasContinuation, safeApiText } from "../tools/xcsh-api-presentation";
import { documentedInventoryReportContract } from "./documented-inventory-contract";
import {
	HEALTH_CHECK_COLLECTION_PATH,
	healthCheckColumns,
	healthCheckInventoryFields,
	healthCheckMetadataColumns,
	healthCheckOptionalColumns,
} from "./health-check-inventory";
import { httpLoadBalancerFields, type InventoryField, inventoryFieldLabel } from "./http-load-balancer-fields";
import { newInventoryQuery } from "./http-load-balancer-intent";
import {
	type InventoryCard,
	type InventoryQuery,
	InventoryReadError,
	type InventoryResults,
	isInventoryObjectName,
} from "./http-load-balancer-inventory";
import {
	inventoryConfigurationRequested,
	inventoryConfigurationSchema,
	projectInventoryConfiguration,
} from "./inventory-configuration";
import {
	ORIGIN_POOL_COLLECTION_PATH,
	originPoolColumns,
	originPoolConfiguration,
	originPoolOverrideFields,
	originPoolOverrideValue,
	originPoolRelationshipColumns,
	originPoolSettings,
	TCP_LOAD_BALANCER_COLLECTION_PATH,
} from "./origin-pool-inventory";
import {
	projectSharedInventorySpec,
	SHARED_CONFIGURATION,
	sharedInventoryColumns,
	sharedInventoryFields,
	sharedInventorySpecRequested,
} from "./shared-configuration-inventory";
import { APP_FIREWALL_PATH, OPENAPI_FILES_PATH, waapInventoryColumns } from "./waap-inventory-fields";
import { isNamespaceName } from "./xcsh-namespace";

export const INVENTORY_CREDENTIALS_PATH = "/api/web/namespaces/{namespace}/api_credentials";

export function isInventoryCollectionReport(route: ConsoleInventoryRoute | undefined): boolean {
	const reader = route?.reader;
	switch (reader?.kind) {
		case "iam":
		case "namespaces":
		case "quotas":
		case "support":
		case "reports-history":
			return true;
		case "collection":
			return !!reader.arrayField || reader.path === INVENTORY_CREDENTIALS_PATH;
		default:
			return false;
	}
}

const byId = new Map((coverage as ConsoleInventoryRoute[]).map(route => [route.id, route]));
const routes = [...byId.values()].sort(
	(a, b) => a.breadcrumbs.join(" ").localeCompare(b.breadcrumbs.join(" ")) || a.id.localeCompare(b.id),
);

export const consoleInventoryRoutes = (): readonly ConsoleInventoryRoute[] => routes;
export const consoleInventoryRoute = (id: string): ConsoleInventoryRoute | undefined => byId.get(id);
const routesByDrawer = new Map(
	routes.flatMap(route => (route.detailRoute ? [[route.detailRoute, route] as const] : [])),
);
export const consoleInventoryDrawer = (id: string): ConsoleInventoryRoute | undefined => routesByDrawer.get(id);
export const isSharedInventory = (route: ConsoleInventoryRoute | undefined) =>
	route?.workspace === SHARED_CONFIGURATION;

export const supportsInventoryNameFilter = (route: ConsoleInventoryRoute | undefined) =>
	isOriginPoolRoute(route) || isHealthCheckRoute(route) || (isSharedInventory(route) && !!route?.reader);
export const isOriginPoolRoute = (route: ConsoleInventoryRoute | undefined): boolean =>
	route?.reader?.kind === "collection" && route.reader.path === ORIGIN_POOL_COLLECTION_PATH;
export const isHealthCheckRoute = (route: ConsoleInventoryRoute | undefined): boolean =>
	route?.reader?.kind === "collection" && route.reader.path === HEALTH_CHECK_COLLECTION_PATH;

export function inventoryResourceRouteId(route: ConsoleInventoryRoute | undefined): string | undefined {
	if (!route) return;
	const fixedSharedFirewall =
		route.reader?.kind === "collection" &&
		route.reader.path === APP_FIREWALL_PATH &&
		route.scope.kind === "fixed" &&
		route.scope.namespace === "shared";
	if (
		isInventoryCollectionReport(route) ||
		documentedInventoryReportContract(route) ||
		isHealthCheckRoute(route) ||
		route.reader?.kind === "openapi-files" ||
		fixedSharedFirewall
	)
		return route.id;
}

export function inventoryResourceMatchesRoute(
	route: ConsoleInventoryRoute | undefined,
	targetRoute: string | undefined,
): boolean {
	if (targetRoute !== undefined) return inventoryResourceRouteId(route) === targetRoute;
	// Older targets for specialized readers predate route-bound tabs.
	return !isInventoryCollectionReport(route) && !documentedInventoryReportContract(route);
}

export function inventoryResourceType(route: ConsoleInventoryRoute | undefined): string | undefined {
	const reader = route?.reader;
	if (reader?.kind === "collection") return reader.path;
	if (reader?.kind === "openapi-files") return OPENAPI_FILES_PATH;
	if (reader?.kind === "iam") return `iam:${reader.collection}`;
	return reader?.kind;
}

export const requiresCompleteDescription = (route: ConsoleInventoryRoute | undefined) =>
	isOriginPoolRoute(route) || isHealthCheckRoute(route);

export function inventoryCardRowName(card: InventoryCard, row: number) {
	const column = card.query.columns.findIndex(id => id === "name" || id === "metadata.name");
	return card.rowNames ? (card.rowNames[row] ?? undefined) : card.rows[row]?.[column]?.trim();
}

export function inventoryCardRowNamespace(card: InventoryCard, row: number, route?: ConsoleInventoryRoute) {
	if (route?.scope.kind === "tenant") return null;
	const column = card.query.columns.findIndex(id => id === "namespace" || id === "metadata.namespace");
	return (
		card.rowNamespaces?.[row] ||
		card.rows[row]?.[column] ||
		card.query.namespace ||
		(route?.scope.kind === "fixed" ? route.scope.namespace : undefined)
	);
}

export function inventoryFileCollectionNamespace(card: InventoryCard, route: ConsoleInventoryRoute | undefined) {
	const { namespace, namespaceScope } = card.query;
	if (
		route?.reader?.kind === "openapi-files" &&
		route.scope.kind === "namespace" &&
		namespaceScope !== "all" &&
		namespace &&
		namespace !== "shared" &&
		isNamespaceName(namespace)
	)
		return namespace;
}

export const originPoolRoutes = routes.filter(isOriginPoolRoute);
export const tcpInventoryRoute = routes.find(
	route => route.reader?.kind === "collection" && route.reader.path === TCP_LOAD_BALANCER_COLLECTION_PATH,
)!;

export function searchInventoryRoutes(search: string): ConsoleInventoryRoute[] {
	const exact = byId.get(search.trim());
	if (exact) return [exact];
	const terms = normalizeConsoleTerm(search).split(" ").filter(Boolean);
	return routes.filter(route => {
		const text = normalizeConsoleTerm(
			[
				...route.breadcrumbs,
				...route.aliases,
				route.id,
				route.scope.kind === "fixed" ? route.scope.namespace : "",
			].join(" "),
		);
		return terms.every(term => text.includes(term));
	});
}

export function parseInventoryRouteSelection(args: string) {
	const match = /^--route\s+(route-[0-9a-f]{20})(?:\s+(.*))?$/.exec(args);
	const drawer = match?.[1] ? consoleInventoryDrawer(match[1]) : undefined;
	const route = match?.[1] ? (byId.get(match[1]) ?? drawer) : undefined;
	if (!route) return;
	const options = parseInventoryOptions(route, match?.[2] ?? "");
	if (
		options &&
		(!drawer || (options.filters?.exactName && route.reader?.kind === "collection" && route.reader.detail))
	)
		return { route, ...options };
}

export function inventoryPort(value: string): number | undefined {
	const port = Number(value);
	return /^\d{1,5}$/.test(value) && port >= 1 && port <= 65535 ? port : undefined;
}

export function inventoryEnabled(value: string): boolean | undefined {
	if (/^(?:true|enabled|on)$/i.test(value)) return true;
	if (/^(?:false|disabled|off)$/i.test(value)) return false;
}

type InventoryOptions = {
	namespace?: string;
	allNamespaces?: boolean;
	filters?: InventoryQuery["filters"];
	originPoolRelationship?: InventoryQuery["originPoolRelationship"];
};

export function parseInventoryOptions(
	route: ConsoleInventoryRoute | undefined,
	input: string,
): InventoryOptions | undefined {
	const options: InventoryOptions = {};
	const tokens = input.match(/(?:[^\s"'\x60]+|"[^"]*"|'[^']*'|`[^`]*`)+/g) ?? [];
	if (tokens.join(" ").replace(/\s+/g, " ") !== input.trim().replace(/\s+/g, " ")) return;
	if (tokens.length && route?.scope.kind !== "namespace" && !supportsInventoryNameFilter(route)) return;
	const isOrigin = isOriginPoolRoute(route);
	const allowsName = supportsInventoryNameFilter(route) || !!waapInventoryColumns(route);
	for (let index = 0; index < tokens.length; index++) {
		const flag = tokens[index];
		if (
			flag === "--all-namespaces" &&
			(route?.scope.kind === "namespace" || (isSharedInventory(route) && route?.scope.kind === "fixed")) &&
			!options.namespace &&
			!options.allNamespaces
		) {
			options.allNamespaces = true;
			continue;
		}
		const value = tokens[++index]?.replace(/(["'`])([^"'\x60]*)\1/g, "$2");
		if (!value || value.startsWith("--")) return;
		if (
			flag === "--namespace" &&
			(route?.scope.kind === "namespace" || (isSharedInventory(route) && route?.scope.kind === "fixed")) &&
			!options.namespace &&
			!options.allNamespaces &&
			isNamespaceName(value)
		) {
			options.namespace = value;
			continue;
		}
		if (!allowsName) return;
		options.filters ??= {};
		const filters = options.filters;
		if (flag === "--name" && !filters.exactName && isInventoryObjectName(value)) {
			filters.exactName = value;
		} else if (flag === "--filter") {
			const match = /^(name|port|tls|enabled)=(.+)$/i.exec(value);
			if (!match) return;
			const field = match[1]!.toLowerCase();
			const term = match[2]!;
			if (field === "name" && filters.name === undefined && /^[\w.@ -]{1,253}$/.test(term) && term.trim()) {
				filters.name = term;
			} else if (isOrigin && field === "port" && filters.port === undefined && inventoryPort(term) !== undefined) {
				filters.port = inventoryPort(term);
			} else if (
				isOrigin &&
				(field === "tls" || field === "enabled") &&
				filters[field] === undefined &&
				inventoryEnabled(term) !== undefined
			) {
				filters[field] = inventoryEnabled(term);
			} else {
				return;
			}
		} else if (isOrigin && flag === "--for-load-balancer" && !options.originPoolRelationship) {
			const [loadBalancer, name, extra] = value.split(":");
			if ((loadBalancer !== "http" && loadBalancer !== "tcp") || !isInventoryObjectName(name) || extra !== undefined)
				return;
			options.originPoolRelationship = { kind: "forward", loadBalancer, name };
		} else if (isOrigin && flag === "--show-load-balancers" && !options.originPoolRelationship) {
			if (value !== "http" && value !== "tcp" && value !== "all") return;
			options.originPoolRelationship = { kind: "reverse", loadBalancer: value };
		} else {
			return;
		}
	}
	if (options.originPoolRelationship?.kind === "reverse" && !options.filters?.exactName) return;
	return options;
}

export function inventoryQueryForOptions(route: ConsoleInventoryRoute, options: InventoryOptions): InventoryQuery {
	const query = newConsoleInventoryQuery(route, options.namespace);
	const relationship = options.originPoolRelationship;
	if (relationship?.kind === "reverse") {
		const kinds = relationship.loadBalancer === "all" ? (["http", "tcp"] as const) : [relationship.loadBalancer];
		query.columns.splice(originPoolColumns.length, 0, ...kinds.map(kind => originPoolRelationshipColumns[kind].id));
	}
	return {
		...query,
		namespaceScope: options.allNamespaces ? "all" : options.namespace ? "explicit" : "selected",
		filters: options.filters ?? {},
		...(relationship && { originPoolRelationship: relationship }),
	};
}

export function inventoryRouteLabel(route: ConsoleInventoryRoute): string {
	const fixed = route.scope.kind === "fixed" ? ` · Namespace ${route.scope.namespace}` : "";
	return `${route.breadcrumbs.join(" › ")}${fixed} · ${route.id}`;
}

export function resolveInventoryScope(route: ConsoleInventoryRoute, requested?: string, active?: string) {
	const scope = route.scope;
	if (scope.kind === "fixed" && requested && requested !== scope.namespace)
		return { error: `This Console destination uses namespace ${scope.namespace}.` };
	if (scope.kind === "tenant" && requested) return { error: "This Console destination reads tenant-wide data." };
	const namespace = scope.kind === "namespace" ? requested || active : scope.kind === "fixed" ? scope.namespace : "";
	if (scope.kind !== "tenant" && (!namespace || !isNamespaceName(namespace)))
		return { error: "Select an XC namespace or specify one for this destination." };
	return { namespace: namespace ?? "" };
}

export function inventoryBreadcrumbs(breadcrumbs: string[], namespace: string): string[] {
	if (!namespace || breadcrumbs.length === 0) return breadcrumbs;
	if (breadcrumbs.some(label => label.includes("{namespace}")))
		return breadcrumbs.map(label => label.replace("{namespace}", namespace));
	return [breadcrumbs[0]!, namespace, ...breadcrumbs.slice(1)];
}

export function inventoryTitle({ breadcrumbs, title }: Pick<InventoryCard, "breadcrumbs" | "title">): string {
	return breadcrumbs.join(" › ") || title;
}

export function consoleInventoryLink(
	context: ConsoleContext | undefined,
	route: ConsoleInventoryRoute,
	namespace?: string,
) {
	if (!context || (!route.consoleLinks[context.mode] && route.id !== "route-3b09f8d046cd73aafcda")) return undefined;
	const binding = resolveInventoryScope(route, undefined, namespace);
	if (binding.error) return undefined;
	const target = route.consoleListRoute ?? route.id;
	const link = lookupConsole(context, { action: "link", query: target, namespace: binding.namespace || undefined })
		.links[0];
	if (
		route.consoleListRoute &&
		(link?.routeId !== target || link.type !== "list" || link.evidence !== route.consoleLinks[context.mode])
	)
		return undefined;
	return link;
}

const namespaceConsoleList =
	/^(https:\/\/[a-z0-9-]+\.console\.ves\.volterra\.io(?:\/managed_tenant\/[a-z0-9-]+)?\/web\/workspaces\/[a-z0-9_-]+\/namespaces\/)[a-z0-9-]+(\/[a-zA-Z0-9_/-]+)$/;

export function consoleInventoryNamespaceLink(link: string | undefined, namespace: string): string | undefined {
	if (!link || !isNamespaceName(namespace)) return undefined;
	const page = namespaceConsoleList.exec(link);
	return page ? `${page[1]}${namespace}${page[2]}` : undefined;
}

export interface InventoryCollectionOptions {
	systemMetadata?: boolean;
	spec?: boolean;
	publicIpSpec?: boolean;
}

export function inventoryCollectionPath(
	id: string,
	namespace: string,
	mode: ConsoleAccess,
	options: InventoryCollectionOptions = {},
): string {
	const route = byId.get(id);
	const reader = route?.reader;
	if (!route || reader?.kind !== "collection" || !reader.modes.includes(mode))
		throw new InventoryReadError("The active access mode has no verified collection reader for this destination.");
	const scope = resolveInventoryScope(route, namespace);
	if ("error" in scope) throw new InventoryReadError(scope.error!);
	const path = reader.path.replace("{namespace}", scope.namespace);
	const params = new URLSearchParams();
	if (options.systemMetadata && reader.reportsSystemMetadata) params.append("report_fields", "system_metadata");
	if (
		(options.spec && (inventoryConfigurationSchema(reader.path, reader.operation) || reader.reportsSystemMetadata)) ||
		(options.publicIpSpec && reader.path === "/api/config/namespaces/{namespace}/public_ips")
	)
		params.append("report_fields", "get_spec");
	return params.size ? `${path}?${params}` : path;
}

export function isInventoryNameForRoute(route: ConsoleInventoryRoute | undefined, name: unknown): name is string {
	if (!documentedInventoryReportContract(route)) return isInventoryObjectName(name);
	return (
		typeof name === "string" &&
		name.length <= 253 &&
		name.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
	);
}

export function inventoryObjectPath(id: string, namespace: string, mode: ConsoleAccess, name: string) {
	const route = byId.get(id);
	if (
		route?.reader?.kind !== "collection" ||
		!route.reader.modes.includes(mode) ||
		!isInventoryNameForRoute(route, name)
	)
		return;
	const collection = inventoryCollectionPath(id, namespace, mode);
	return (route.reader.detail && route.scope.kind === "fixed") || documentedInventoryReportContract(route)
		? `${collection}/${name}`
		: consoleNamedInventoryPath(id, collection, name);
}

const labels: Record<string, string> = {
	...sharedInventoryFields,
	...Object.fromEntries(
		[...healthCheckColumns, ...healthCheckOptionalColumns, ...healthCheckMetadataColumns].map(field => [
			field.id,
			field.label,
		]),
	),
	name: "Name",
	namespace: "Namespace",
	ipv4: "IPv4 address",
	ipv6: "IPv6 address",
	virtualSite: "Virtual site",
	description: "Description",
	disabled: "Disabled",
	creatorId: "Creator ID",
	category: "Category",
	usage: "Usage",
	maximum: "Maximum",
	rate: "Rate",
	burst: "Burst",
	unit: "Unit",
	status: "Status",
	elements: "Elements",
	caseId: "Case ID",
	subject: "Subject",
	priority: "Priority",
	type: "Type",
	userEmail: "Created by",
	expiryAt: "Expiry date",
	active: "Active",
	author: "Author",
	topic: "Topic",
	workspace: "Workspace",
	createdAt: "Created",
	modifiedAt: "Modification Timestamp",
	updatedAt: "Updated",
	enforcementMode: "Enforcement Mode",
	serverMatch: "Server Match",
	ruleCount: "Rules",
	versionCount: "Versions",
	lastUpdated: "Last Updated",
};
const fields = (keys: string[]) => keys.map(id => ({ id, label: labels[id]! })) satisfies InventoryField[];
const originFields = new Map(
	[...originPoolColumns, ...Object.values(originPoolRelationshipColumns), ...originPoolOverrideFields.values()].map(
		field => [field.id, field],
	),
);

export function consoleInventoryColumns(
	route: ConsoleInventoryRoute,
	relationship?: InventoryQuery["originPoolRelationship"],
): InventoryField[] {
	const waap = waapInventoryColumns(route);
	if (waap) return fields(waap);
	switch (route.reader?.kind) {
		case "http-load-balancers":
			return [...httpLoadBalancerFields().values()];
		case "reports-history":
			return [...fields(["name"]), ...sharedInventoryColumns(route)];
		case "collection": {
			if (route.reader.arrayField) return [...sharedInventoryColumns(route), ...fields(["description"])];
			if (route.reader.path === INVENTORY_CREDENTIALS_PATH)
				return fields(["name", "namespace", "type", "userEmail", "createdAt", "expiryAt", "active"]);
			const columns = fields([
				"name",
				"namespace",
				"description",
				"creatorId",
				"createdAt",
				"modifiedAt",
				"disabled",
			]);
			if (isHealthCheckRoute(route))
				return [...columns, ...healthCheckColumns, ...healthCheckOptionalColumns, ...healthCheckMetadataColumns];
			return isOriginPoolRoute(route)
				? [
						...columns,
						...originPoolColumns.filter(field => field.id !== "name" && field.id !== "description"),
						...originPoolOverrideFields.values(),
						...(relationship?.kind === "reverse"
							? relationship.loadBalancer === "all"
								? Object.values(originPoolRelationshipColumns)
								: [originPoolRelationshipColumns[relationship.loadBalancer]]
							: []),
					]
				: [...columns, ...sharedInventoryColumns(route)];
		}
		case "namespaces":
			return fields(["name"]);
		case "iam":
			return fields(route.reader.collection === "apiGroups" ? ["name", "elements", "status"] : ["name", "status"]);
		case "quotas":
			return fields(["name", "category", "usage", "maximum", "rate", "burst", "unit"]);
		case "support":
			return fields([
				"name",
				"caseId",
				"subject",
				"status",
				"priority",
				"type",
				"workspace",
				"namespace",
				"createdAt",
				"updatedAt",
				"author",
				"topic",
			]);
		default:
			return [];
	}
}

export function newConsoleInventoryQuery(route: ConsoleInventoryRoute, namespace = ""): InventoryQuery {
	const base = newInventoryQuery(namespace);
	const columns = consoleInventoryColumns(route).map(field => field.id);
	return {
		...base,
		routeId: route.id,
		columns: isOriginPoolRoute(route)
			? [...originPoolColumns.map(field => field.id), ...originPoolOverrideFields.keys()]
			: isHealthCheckRoute(route)
				? ["name", ...healthCheckColumns.map(field => field.id), "description"]
				: route.reader?.kind === "http-load-balancers"
					? base.columns
					: route.reader?.kind === "collection"
						? isSharedInventory(route) && !route.reader.arrayField && !waapInventoryColumns(route)
							? [
									...new Set([
										"name",
										...sharedInventoryColumns(route).map(field => field.id),
										"description",
										"disabled",
									]),
								]
							: columns
						: columns.slice(0, 5),
	};
}

export function namedInventoryQuery(
	kind: string,
	namespace: string,
	name: string,
	mode: ConsoleAccess,
): InventoryQuery | undefined {
	if (!isNamespaceName(namespace) || !isInventoryObjectName(name)) return;
	const path = `/api/config/namespaces/{namespace}/${kind}s`;
	const matching = routes.filter(candidate => {
		const { reader } = candidate;
		if (!reader?.modes.includes(mode) || !resolveInventoryScope(candidate, namespace).namespace) return false;
		if (kind === "http_loadbalancer") return reader.kind === "http-load-balancers";
		return (
			reader.kind === "collection" &&
			(reader.path === path || reader.detail?.objectKind === kind) &&
			!!inventoryObjectPath(candidate.id, namespace, mode, name)
		);
	});
	const route =
		matching.find(
			candidate =>
				candidate.scope.kind === "fixed" && candidate.scope.namespace === namespace && isSharedInventory(candidate),
		) ?? matching[0];
	if (route) return { ...newConsoleInventoryQuery(route, namespace), namespaceScope: "explicit" };
}

export function cardColumnLabel(card: InventoryCard, id: string): string {
	const route = card.query.routeId && byId.get(card.query.routeId);
	return route && route.reader?.kind !== "http-load-balancers"
		? (labels[id] ?? (isOriginPoolRoute(route) ? originFields.get(id)?.label : undefined) ?? id)
		: inventoryFieldLabel(id);
}

export interface InventorySubject {
	tenant?: string;
	tenantId?: string;
	namespace?: string;
	secrets?: readonly string[];
	contextUsername?: string;
}

export interface InventoryResponse {
	status: number;
	body: unknown;
	invalidBody?: boolean;
}

export class ConsoleInventoryError extends InventoryReadError {
	constructor(
		readonly state: "denied" | "failed",
		message: string,
		/** The exact named Origin Pool lookup supplied this status. */
		readonly originPoolReadStatus?: 401 | 403 | 404,
	) {
		super(message, originPoolReadStatus);
	}
}

export function checkInventoryResponse(status?: number): void {
	if (status === 401 || status === 403)
		throw new ConsoleInventoryError("denied", "Access to this inventory was denied.");
	if (status !== 200)
		throw new ConsoleInventoryError(
			"failed",
			status ? `XC could not read this collection (HTTP ${status}).` : "The XC inventory read did not complete.",
		);
}

const configuration = Symbol("inventory configuration");
export const inventoryRowKey = Symbol("inventory row key");
export type ConsoleRow = Record<string, unknown> & {
	[configuration]?: Record<string, unknown>;
	[inventoryRowKey]?: string;
};

export function projectConsoleRows(
	input: readonly ConsoleRow[],
	query: InventoryQuery,
	incomplete: boolean,
	secrets: readonly string[] = [],
	contextUsername?: string,
	withNamespaces = false,
): InventoryResults {
	const clean = (value: unknown, id: string) => {
		if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return String(value);
		if (typeof value !== "string") return null;
		let text = value;
		for (const secret of secrets) {
			// Creator IDs contain account names, including the context username.
			if (secret && !(id === "creatorId" && secret === contextUsername))
				text = text.replaceAll(secret, "[Redacted]");
		}
		return safeApiText(text).slice(0, 4000);
	};
	const name = query.filters.name?.toLowerCase();
	const exact = query.filters.exactName?.toLowerCase();
	let unclassified = 0;
	const matches = input
		.filter(row => {
			const key = String(row.name).toLowerCase();
			if ((name && !key.includes(name)) || (exact && key !== exact)) return false;
			const tests = [
				[row.port, query.filters.port],
				[row.tls, query.filters.tls],
				[typeof row.disabled === "boolean" ? !row.disabled : undefined, query.filters.enabled],
			].filter(([, expected]) => expected !== undefined);
			if (tests.some(([actual, expected]) => actual !== undefined && actual !== expected)) return false;
			if (tests.some(([actual]) => actual === undefined)) {
				unclassified++;
				return false;
			}
			return true;
		})
		.sort((a, b) => String(a.name).localeCompare(String(b.name), "en"));
	const route = query.routeId ? byId.get(query.routeId) : undefined;
	const safeName = (row: ConsoleRow): string | null =>
		typeof row.name === "string" && row.name.trim() && clean(row.name, "name") === row.name ? row.name : null;
	return {
		rows: matches.map(row =>
			query.columns.map(id =>
				clean(id === "tls" && typeof row.tls === "boolean" ? (row.tls ? "Enabled" : "Disabled") : row[id], id),
			),
		),
		...(withNamespaces && { rowNamespaces: matches.map(row => clean(row.namespace, "namespace") ?? "") }),
		...(isInventoryCollectionReport(route) && { rowNames: matches.map(safeName) }),
		...(matches.some(row => row[inventoryRowKey]) && {
			rowKeys: matches.map(row => (safeName(row) ? (row[inventoryRowKey] ?? null) : null)),
		}),
		...(!isInventoryCollectionReport(route) &&
			route?.reader?.kind === "collection" &&
			route.workspace === SHARED_CONFIGURATION &&
			matches.every(row => isInventoryNameForRoute(route, row.name) && clean(row.name, "name") === row.name) && {
				rowNames: matches.map(row => String(row.name)),
			}),
		...(matches.some(row => row[configuration]) && {
			rowConfigurations: matches.map(row => row[configuration] ?? null),
		}),
		matched: matches.length,
		examined: input.length,
		unclassified,
		incomplete: incomplete || unclassified > 0,
	};
}

export const inventoryTenantMatches = (scope: InventorySubject, ...ids: unknown[]): boolean =>
	ids.every(id => id == null || id === scope.tenant || id === scope.tenantId);

export function scopedInventoryItem(value: unknown, scope: InventorySubject) {
	const item = apiFields(value);
	const metadata = apiFields(item?.metadata);
	const systemMetadata = apiFields(item?.system_metadata);
	const name = item?.name ?? metadata?.name;
	const namespace = item?.namespace ?? metadata?.namespace;
	if (
		!item ||
		typeof name !== "string" ||
		!name.trim() ||
		name.length > 253 ||
		(metadata?.name != null && metadata.name !== name) ||
		(metadata?.namespace != null && metadata.namespace !== namespace) ||
		(namespace != null && (typeof namespace !== "string" || (scope.namespace && namespace !== scope.namespace))) ||
		!inventoryTenantMatches(scope, item.tenant, metadata?.tenant, systemMetadata?.tenant)
	)
		return;
	return { item, metadata, systemMetadata, name, namespace: namespace ?? scope.namespace };
}

export function namedInventoryItem(response: InventoryResponse, scope: InventorySubject, name: string) {
	if (response.status === 404) return;
	checkInventoryResponse(response.status);
	const object = scopedInventoryItem(response.body, scope);
	const spec = apiFields(object?.item.spec);
	if (response.invalidBody || object?.name !== name || object.metadata?.namespace !== scope.namespace || !spec)
		throw new ConsoleInventoryError("failed", "XC returned an invalid or mismatched named inventory object.");
	return { ...object, spec };
}

export function scopedInventoryCollection(
	response: InventoryResponse,
	scope: InventorySubject,
	signal: AbortSignal,
	include?: (value: unknown) => boolean,
) {
	signal.throwIfAborted();
	checkInventoryResponse(response.status);
	const body = apiFields(response.body);
	if (
		response.invalidBody ||
		!body ||
		!Object.hasOwn(body, "items") ||
		(body.items !== null && !Array.isArray(body.items))
	)
		throw new ConsoleInventoryError("failed", "XC returned an invalid collection response.");
	if (!inventoryTenantMatches(scope, body.tenant))
		throw new ConsoleInventoryError("failed", "XC returned a different tenant.");
	const items = body.items ?? [];
	const verified: NonNullable<ReturnType<typeof scopedInventoryItem>>[] = [];
	const seen = new Set<string>();
	let examined = 0;
	for (const value of items) {
		if (include && !include(value)) continue;
		examined++;
		const row = scopedInventoryItem(value, scope);
		if (!row) continue;
		const key = JSON.stringify([row.namespace, row.name]);
		if (!seen.has(key)) {
			seen.add(key);
			verified.push(row);
		}
	}
	const incomplete =
		verified.length !== examined ||
		hasContinuation(body) ||
		body.has_more === true ||
		body.partial === true ||
		(typeof body.total_count === "number" && body.total_count !== items.length) ||
		(body.errors != null && (!Array.isArray(body.errors) || body.errors.length > 0));
	return { verified, incomplete };
}

export const originPoolSpecRequired = (query: InventoryQuery) =>
	query.filters.port !== undefined ||
	query.filters.tls !== undefined ||
	query.columns.some(
		id =>
			id === "name" || id === "originServers" || id === "port" || id === "tls" || originPoolOverrideFields.has(id),
	);

export function inventoryCollectionRows(
	items: ReturnType<typeof scopedInventoryCollection>["verified"],
	query: InventoryQuery,
	scope: InventorySubject,
	named = false,
) {
	const route = query.routeId ? byId.get(query.routeId) : undefined;
	const originPool = isOriginPoolRoute(route);
	const healthCheck = isHealthCheckRoute(route) && healthCheckSpecRequired(query);
	const includeSpec = originPool && originPoolSpecRequired(query);
	const disclose = !isSharedInventory(route) && inventoryConfigurationRequested(query.columns);
	const reader = route?.reader;
	const schema =
		disclose && !originPool && reader?.kind === "collection"
			? inventoryConfigurationSchema(reader.path, reader.operation)
			: undefined;
	let incomplete = false;
	const rows = items.map(({ item, metadata, systemMetadata, name, namespace }) => {
		const row: ConsoleRow = {
			name,
			namespace,
			description: metadata?.description ?? item?.description,
			disabled: metadata?.disable ?? item.disabled ?? false,
			creatorId: systemMetadata?.creator_id,
			createdAt: systemMetadata?.creation_timestamp,
			modifiedAt: systemMetadata?.modification_timestamp,
		};
		if (isHealthCheckRoute(route)) {
			row.creatorClass = systemMetadata?.creator_class;
			row.objectIndex = systemMetadata?.object_index;
			row.uid = systemMetadata?.uid ?? item.uid;
		}
		const sharedSpec = sharedInventorySpecRequested(route, query.columns);
		const spec =
			healthCheck || includeSpec || schema || sharedSpec ? apiFields(named ? item.spec : item.get_spec) : undefined;
		if (sharedSpec) {
			if (spec) Object.assign(row, projectSharedInventorySpec(route, spec));
			else incomplete = true;
		}
		if (healthCheck) {
			if (spec) {
				const settings = healthCheckInventoryFields(spec);
				Object.assign(row, settings);
				incomplete ||= healthCheckColumns.some(
					({ id }) => id !== "probeJitter" && query.columns.includes(id) && settings[id] === undefined,
				);
			} else incomplete = true;
		}
		if (includeSpec) {
			if (spec) {
				const settings = originPoolSettings(spec);
				Object.assign(row, settings);
				incomplete ||= Object.entries(settings).some(
					([id, value]) => query.columns.includes(id) && value === undefined,
				);
				for (const id of query.columns)
					if (originPoolOverrideFields.has(id)) row[id] = originPoolOverrideValue(spec, id);
			} else {
				incomplete = true;
			}
		}
		if (spec && disclose) {
			const configuredMetadata = {
				description: row.description,
				disable: row.disabled,
				labels: metadata?.labels ?? item.labels,
				annotations: metadata?.annotations ?? item.annotations,
			};
			if (originPool) row[configuration] = originPoolConfiguration(spec, configuredMetadata, scope.secrets ?? []);
			else if (schema)
				row[configuration] = projectInventoryConfiguration(schema, spec, configuredMetadata, scope.secrets ?? []);
		}
		return row;
	});
	return { rows, incomplete };
}

export const healthCheckSpecRequired = (query: InventoryQuery) =>
	[...healthCheckColumns, ...healthCheckOptionalColumns].some(field => query.columns.includes(field.id));

export function readConsoleCollection(
	response: InventoryResponse,
	query: InventoryQuery,
	scope: InventorySubject,
	signal: AbortSignal,
) {
	const collection = scopedInventoryCollection(response, scope, signal);
	const { rows, incomplete } = inventoryCollectionRows(collection.verified, query, scope);
	return projectConsoleRows(rows, query, incomplete || collection.incomplete, scope.secrets, scope.contextUsername);
}
