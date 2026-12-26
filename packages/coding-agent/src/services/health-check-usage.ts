import { apiFields } from "../tools/xcsh-api-presentation";
import {
	type InventorySubject,
	inventoryTenantMatches,
	type namedInventoryItem,
	originPoolRoutes,
	scopedInventoryCollection,
} from "./console-inventory";
import { healthCheckReference, objectList } from "./health-check-site-reports";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import { dependencyLabels, type readInventoryDependencyChain } from "./inventory-resource-dependencies";
import {
	inventoryDocumentTable,
	type inventoryResourceDocument,
	joinInventorySections,
} from "./inventory-resource-document";
import type { XCSHApiClient } from "./xcsh-api-client";
import { isNamespaceName } from "./xcsh-namespace";

type Client = Pick<XCSHApiClient, "readOriginPoolChildCollection" | "readConsoleInventory" | "readNamespaceInventory">;
type Check = NonNullable<ReturnType<typeof namedInventoryItem>>;
type Scope = InventorySubject & { namespace: string };
type ResourceKind = "origin_pools" | "clusters";
type UsedBy = {
	namespace: string;
	name: string;
	item: Record<string, unknown>;
	spec: Record<string, unknown>;
	owner?: Record<string, unknown>;
};

const sources = [
	{ kind: "origin_pools", field: "healthcheck", label: "Origin Pools" },
	{ kind: "clusters", field: "health_checks", label: "Clusters" },
] as const;
const originPoolRoute = originPoolRoutes.find(route => route.scope.kind === "namespace")!;
const namespaceLimit = 64;
const concurrency = 4;

export function referencesHealthCheck(
	ref: Record<string, unknown>,
	check: Check,
	scope: Scope,
	sourceNamespace: string,
) {
	return (
		(ref.kind == null || ref.kind === "healthcheck") &&
		healthCheckReference(ref, { ...scope, namespace: sourceNamespace }) ===
			(sourceNamespace === scope.namespace ? check.name : scope.namespace + "/" + check.name) &&
		(!ref.uid || ref.uid === check.systemMetadata?.uid)
	);
}

export async function readHealthCheckUsage(
	client: Client,
	check: Check,
	scope: Scope,
	checkCurrent: () => void,
	signal: AbortSignal,
) {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
	const available = () => {
		checkCurrent();
		signal.throwIfAborted();
	};
	available();
	const namespaces = new Set([scope.namespace]);
	const inventory = await client.readNamespaceInventory(deadline).catch(() => undefined);
	available();
	const verifiedInventory = inventory && inventoryTenantMatches(scope, inventory.tenantId);
	if (verifiedInventory) {
		for (const namespace of inventory.names) namespaces.add(namespace);
	} else {
		// If namespace discovery is restricted, the exact check can still supply scoped hints.
		for (const ref of objectList(check.item.referring_objects)) {
			if (
				(ref.kind === "cluster" || ref.kind === "origin_pool") &&
				typeof ref.namespace === "string" &&
				isNamespaceName(ref.namespace) &&
				inventoryTenantMatches(scope, ref.tenant)
			)
				namespaces.add(ref.namespace);
		}
	}
	const scannedNamespaces = [...namespaces].slice(0, namespaceLimit);
	const jobs = scannedNamespaces.flatMap(namespace => sources.map(source => ({ namespace, ...source })));
	const resources: Record<ResourceKind, UsedBy[]> = { origin_pools: [], clusters: [] };
	const unverifiedScope = !verifiedInventory || namespaces.size > namespaceLimit;
	const incomplete: Record<ResourceKind, boolean> = { origin_pools: unverifiedScope, clusters: unverifiedScope };
	let offset = 0;
	for (; offset < jobs.length && !deadline.aborted; offset += concurrency) {
		available();
		const batch = jobs.slice(offset, offset + concurrency);
		const outcomes = await Promise.allSettled(
			batch.map(async ({ namespace, kind, field }) => {
				const response = await (kind === "origin_pools"
					? client.readConsoleInventory(originPoolRoute.id, namespace, deadline, { spec: true })
					: client.readOriginPoolChildCollection("clusters", namespace, undefined, deadline, { spec: true }));
				const result = scopedInventoryCollection(response, { ...scope, namespace }, deadline, value => {
					const item = apiFields(value);
					const reported = item?.namespace ?? apiFields(item?.metadata)?.namespace;
					// The list can contain shared objects outside the requested namespace.
					return reported == null || reported === namespace;
				});
				let partial = result.incomplete;
				const matches = result.verified.flatMap(({ item, name, metadata, systemMetadata }) => {
					const spec = apiFields(item.get_spec);
					if (!spec) {
						partial = true;
						return [];
					}
					const refs = spec[field];
					if (refs != null && !Array.isArray(refs)) partial = true;
					if (!objectList(refs).some(ref => referencesHealthCheck(ref, check, scope, namespace))) return [];
					if (!isInventoryObjectName(name) || (item.namespace ?? metadata?.namespace) !== namespace) {
						partial = true;
						return [];
					}
					return [
						{ namespace, name, item, spec, owner: apiFields(item.owner_view ?? systemMetadata?.owner_view) },
					];
				});
				return { matches, partial };
			}),
		);
		available();
		for (const [index, outcome] of outcomes.entries()) {
			const { kind } = batch[index]!;
			if (outcome.status === "rejected") incomplete[kind] = true;
			else {
				incomplete[kind] ||= outcome.value.partial;
				resources[kind].push(...outcome.value.matches);
			}
		}
	}
	for (const { kind } of jobs.slice(offset)) incomplete[kind] = true;
	return { resources, incomplete, namespaces: scannedNamespaces };
}

export type HealthCheckUsage = Awaited<ReturnType<typeof readHealthCheckUsage>>;

export function renderHealthCheckUsage(
	usage: HealthCheckUsage,
	namespace: string,
	link: ReturnType<typeof inventoryResourceDocument>["link"],
	dependencies?: Awaited<ReturnType<typeof readInventoryDependencyChain>>,
) {
	const row = (kind: string, label: string, resources: readonly Pick<UsedBy, "name" | "namespace" | "item">[]) => {
		if (!resources.length) return [];
		const names = resources
			.slice()
			.sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name))
			.map(({ namespace: resourceNamespace, name, item }) =>
				link(
					resourceNamespace === namespace ? name : resourceNamespace + "/" + name,
					"/api/config/namespaces/" + resourceNamespace + "/" + kind + "/" + name,
					item,
				),
			);
		return [[label, names.join(", ")]];
	};
	const rows = sources.flatMap(({ kind, label }) => row(kind, label, usage.resources[kind]));
	if (dependencies) {
		for (const kind of Object.keys(dependencyLabels) as (keyof typeof dependencyLabels)[])
			rows.push(...row(kind, dependencyLabels[kind], dependencies.resources[kind]));
	}
	const partial = Object.values(usage.incomplete).some(Boolean) || dependencies?.incomplete;

	return rows.length || partial
		? joinInventorySections([
				"### Used by",
				rows.length ? inventoryDocumentTable(undefined, rows) : "",
				partial ? "Partial resource coverage. Some references could not be verified." : "",
			])
		: "";
}
