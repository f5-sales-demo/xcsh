import coverage from "../internal-urls/console-inventory.generated.json";
import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import { type ConsoleAccess, normalizeConsoleTerm } from "../internal-urls/console-link-types";
import { type ConsoleContext, consoleNamedInventoryPath, lookupConsole } from "../internal-urls/console-links";
import { apiFields, hasContinuation, safeApiText } from "../tools/xcsh-api-presentation";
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
	ORIGIN_POOL_COLLECTION_PATH,
	originPoolConfiguration,
	originPoolOverrideFields,
	originPoolOverrideValue,
} from "./origin-pool-inventory";
import { isNamespaceName } from "./xcsh-namespace";

const byId = new Map((coverage as ConsoleInventoryRoute[]).map(route => [route.id, route]));
const routes = [...byId.values()].sort(
	(a, b) => a.breadcrumbs.join(" ").localeCompare(b.breadcrumbs.join(" ")) || a.id.localeCompare(b.id),
);

export const consoleInventoryRoutes = (): readonly ConsoleInventoryRoute[] => routes;
export const consoleInventoryRoute = (id: string): ConsoleInventoryRoute | undefined => byId.get(id);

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
	const match = /^--route\s+(route-[0-9a-f]{20})(?:\s+--namespace\s+([a-z][a-z0-9-]*))?$/.exec(args);
	const route = match?.[1] ? byId.get(match[1]) : undefined;
	if (!route || (match?.[2] && !isNamespaceName(match[2]))) return undefined;
	return { route, namespace: match?.[2] };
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

export function consoleInventoryLink(
	context: ConsoleContext | undefined,
	route: ConsoleInventoryRoute,
	namespace?: string,
) {
	if (!context || !route.consoleLinks[context.mode]) return undefined;
	const binding = resolveInventoryScope(route, undefined, namespace);
	if (binding.error) return undefined;
	return lookupConsole(context, { action: "link", query: route.id, namespace: binding.namespace || undefined })
		.links[0];
}

// An aggregate inventory breadcrumb uses the default namespace on its bound Console list page.
const aggregateConsoleList =
	/^(https:\/\/[a-z0-9-]+\.console\.ves\.volterra\.io(?:\/managed_tenant\/[a-z0-9-]+)?\/web\/workspaces\/[a-z0-9_-]+\/namespaces\/)default(\/[a-zA-Z0-9_/-]+)$/;

export function consoleInventoryNamespaceLink(link: string | undefined, namespace: string): string | undefined {
	if (!link || !isNamespaceName(namespace)) return undefined;
	const page = aggregateConsoleList.exec(link);
	return page ? `${page[1]}${namespace}${page[2]}` : undefined;
}

export interface InventoryCollectionOptions {
	systemMetadata?: boolean;
	originPoolSpec?: boolean;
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
		(options.originPoolSpec && reader.path === ORIGIN_POOL_COLLECTION_PATH) ||
		(options.publicIpSpec && reader.path === "/api/config/namespaces/{namespace}/public_ips")
	)
		params.append("report_fields", "get_spec");
	return params.size ? `${path}?${params}` : path;
}

export function inventoryObjectPath(id: string, namespace: string, mode: ConsoleAccess, name: string) {
	const route = byId.get(id);
	if (
		route?.reader?.kind !== "collection" ||
		!route.reader.modes.includes(mode) ||
		!/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(name)
	)
		return;
	const collection = inventoryCollectionPath(id, namespace, mode);
	return consoleNamedInventoryPath(id, collection, name);
}

const labels: Record<string, string> = {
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
	caseId: "Case ID",
	subject: "Subject",
	priority: "Priority",
	type: "Type",
	workspace: "Workspace",
	createdAt: "Created",
	modifiedAt: "Modification Timestamp",
	updatedAt: "Updated",
};
const fields = (keys: string[]) => keys.map(id => ({ id, label: labels[id]! })) satisfies InventoryField[];

export function consoleInventoryColumns(route: ConsoleInventoryRoute): InventoryField[] {
	switch (route.reader?.kind) {
		case "http-load-balancers":
			return [...httpLoadBalancerFields().values()];
		case "collection": {
			const columns = fields([
				"name",
				"namespace",
				"description",
				"creatorId",
				"createdAt",
				"modifiedAt",
				"disabled",
			]);
			return route.reader.path === ORIGIN_POOL_COLLECTION_PATH
				? [...columns, ...originPoolOverrideFields.values()]
				: columns;
		}
		case "namespaces":
			return fields(["name"]);
		case "iam":
			return fields(["name", "status"]);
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
		columns:
			route.reader?.kind === "http-load-balancers"
				? base.columns
				: route.reader?.kind === "collection"
					? columns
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
	const path = "/api/config/namespaces/{namespace}/" + kind + "s";
	const route = routes.find(candidate => {
		const { reader } = candidate;
		if (!reader?.modes.includes(mode) || !resolveInventoryScope(candidate, namespace).namespace) return false;
		if (kind === "http_loadbalancer") return reader.kind === "http-load-balancers";
		return (
			reader.kind === "collection" &&
			reader.path === path &&
			!!inventoryObjectPath(candidate.id, namespace, mode, name)
		);
	});
	if (route) return { ...newConsoleInventoryQuery(route, namespace), namespaceScope: "explicit" };
}

export function cardColumnLabel(card: InventoryCard, id: string): string {
	const route = card.query.routeId && byId.get(card.query.routeId);
	return route && route.reader?.kind !== "http-load-balancers"
		? (labels[id] ?? originPoolOverrideFields.get(id)?.label ?? id)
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
	) {
		super(message);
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
type Row = Record<string, unknown> & { [configuration]?: Record<string, unknown> };

export function projectConsoleRows(
	input: readonly Row[],
	query: InventoryQuery,
	incomplete: boolean,
	secrets: readonly string[] = [],
	contextUsername?: string,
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
	const matches = input
		.filter(row => {
			const key = String(row.name).toLowerCase();
			return (!name || key.includes(name)) && (!exact || key === exact);
		})
		.sort((a, b) => String(a.name).localeCompare(String(b.name), "en"));
	return {
		rows: matches.map(row => query.columns.map(id => clean(row[id], id))),
		...(matches.some(row => row[configuration]) && {
			rowConfigurations: matches.map(row => row[configuration] ?? null),
		}),
		matched: matches.length,
		examined: input.length,
		unclassified: 0,
		incomplete,
	};
}

export function readConsoleCollection(
	response: InventoryResponse,
	query: InventoryQuery,
	scope: InventorySubject,
	signal: AbortSignal,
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
	const tenants = [scope.tenant, scope.tenantId].filter(Boolean);
	const matchesTenant = (...ids: unknown[]) =>
		ids.every(id => id == null || (typeof id === "string" && tenants.includes(id)));
	if (!matchesTenant(body.tenant)) throw new ConsoleInventoryError("failed", "XC returned a different tenant.");
	const items = body.items ?? [];
	const route = query.routeId ? byId.get(query.routeId) : undefined;
	const originPool = route?.reader?.kind === "collection" && route.reader.path === ORIGIN_POOL_COLLECTION_PATH;
	const originPoolColumns = originPool ? query.columns.filter(id => originPoolOverrideFields.has(id)) : [];
	const includeConfiguration = originPool && query.columns.includes("name");
	let specMissing = false;
	const rows: Row[] = [];
	const seen = new Set<string>();
	for (const value of items) {
		const item = apiFields(value);
		const metadata = apiFields(item?.metadata);
		const systemMetadata = apiFields(item?.system_metadata);
		const name = item?.name ?? metadata?.name;
		const namespace = item?.namespace ?? metadata?.namespace;
		if (
			typeof name !== "string" ||
			!name.trim() ||
			name.length > 253 ||
			(metadata?.name != null && metadata.name !== name) ||
			(metadata?.namespace != null && metadata.namespace !== namespace) ||
			(namespace != null && (typeof namespace !== "string" || (scope.namespace && namespace !== scope.namespace))) ||
			!matchesTenant(item?.tenant, metadata?.tenant, systemMetadata?.tenant)
		)
			continue;
		const key = JSON.stringify([namespace, name]);
		if (seen.has(key)) continue;
		seen.add(key);
		const row: Row = {
			name,
			namespace: namespace ?? scope.namespace,
			description: metadata?.description ?? item?.description,
			disabled: metadata?.disable ?? item?.disabled ?? false,
			creatorId: systemMetadata?.creator_id,
			createdAt: systemMetadata?.creation_timestamp,
			modifiedAt: systemMetadata?.modification_timestamp,
		};
		if (originPoolColumns.length || includeConfiguration) {
			const spec = apiFields(item?.get_spec);
			if (spec) {
				for (const column of originPoolColumns) row[column] = originPoolOverrideValue(spec, column);
				if (includeConfiguration) {
					row[configuration] = originPoolConfiguration(
						spec,
						{
							description: row.description,
							disable: row.disabled,
							labels: metadata?.labels ?? item?.labels,
							annotations: metadata?.annotations ?? item?.annotations,
						},
						scope.secrets ?? [],
					);
				}
			} else {
				specMissing = true;
			}
		}
		rows.push(row);
	}
	const incomplete =
		specMissing ||
		rows.length !== items.length ||
		hasContinuation(body) ||
		body.has_more === true ||
		body.partial === true ||
		(typeof body.total_count === "number" && body.total_count !== rows.length) ||
		(body.errors != null && (!Array.isArray(body.errors) || body.errors.length > 0));
	return projectConsoleRows(rows, query, incomplete, scope.secrets, scope.contextUsername);
}
