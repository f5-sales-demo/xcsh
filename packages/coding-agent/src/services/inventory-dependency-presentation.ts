import { apiFields } from "../tools/xcsh-api-presentation";
import {
	inventoryDocumentTable,
	type inventoryResourceDocument,
	joinInventorySections,
} from "./inventory-resource-document";

const kinds = {
	origin_pools: { label: "Origin Pools" },
	http_loadbalancers: { label: "HTTP Load Balancers" },
	tcp_loadbalancers: { label: "TCP Load Balancers" },
	service_policys: { label: "Service Policies" },
	routes: { label: "Routes", requireOwnershipMetadata: true },
	virtual_hosts: { label: "Virtual Hosts", requireOwnershipMetadata: true },
	clusters: { label: "Clusters", requireOwnershipMetadata: true },
} as const satisfies Record<string, { label: string; requireOwnershipMetadata?: true }>;

export type InventoryDependencyKind = keyof typeof kinds;
export type InventoryDependencyResource = { namespace: string; name: string; item: Record<string, unknown> };
export type InventoryDependencySubset = {
	kind: "http_loadbalancers" | "tcp_loadbalancers";
	loadBalancer: InventoryDependencyResource;
	pool: InventoryDependencyResource;
	selectors: [key: string, value: string][];
};

type ResourceDocument = Pick<ReturnType<typeof inventoryResourceDocument>, "link" | "text">;

/** XC includes owner_view on generated objects even when the Console catalogs list their resource type. */
export function inventoryDependencyOwner(item: InventoryDependencyResource["item"]) {
	return item.owner_view ?? apiFields(item.system_metadata)?.owner_view ?? null;
}

function showResource(kind: InventoryDependencyKind, { item }: InventoryDependencyResource) {
	if (inventoryDependencyOwner(item) !== null) return false;
	if (!("requireOwnershipMetadata" in kinds[kind])) return true;
	return item.owner_view === null || apiFields(item.system_metadata)?.owner_view === null;
}

export function renderInventoryDependencies(
	namespace: string,
	resources: Partial<Record<InventoryDependencyKind, readonly InventoryDependencyResource[]>>,
	subsets: readonly InventoryDependencySubset[],
	incomplete: boolean,
	{ link, text }: ResourceDocument,
) {
	const resourceName = (resource: InventoryDependencyResource) =>
		resource.namespace === namespace ? resource.name : resource.namespace + "/" + resource.name;
	const resourceLink = (kind: InventoryDependencyKind, resource: InventoryDependencyResource) =>
		link(
			resourceName(resource),
			"/api/config/namespaces/" + resource.namespace + "/" + kind + "/" + resource.name,
			resource.item,
		);

	const rows: string[][] = [];
	for (const kind of Object.keys(kinds) as InventoryDependencyKind[]) {
		const visible = resources[kind]?.filter(resource => showResource(kind, resource));
		if (!visible?.length) continue;
		const names = visible
			.sort((a, b) => a.namespace.localeCompare(b.namespace, "en") || a.name.localeCompare(b.name, "en"))
			.map(resource => resourceLink(kind, resource));
		rows.push([kinds[kind].label, names.join(", ")]);
	}
	const selections = new Map<string, InventoryDependencySubset>();
	for (const selection of subsets) {
		const { kind, loadBalancer, pool, selectors } = selection;
		if (!showResource(kind, loadBalancer) || !showResource("origin_pools", pool)) continue;
		const id = JSON.stringify([
			kind,
			loadBalancer.namespace,
			loadBalancer.name,
			pool.namespace,
			pool.name,
			selectors,
		]);
		selections.set(id, selection);
	}
	const configuredSubsets = [...selections.keys()].sort().map(id => {
		const { kind, loadBalancer, pool, selectors } = selections.get(id)!;
		const labels = selectors.map(([key, value]) => text(key + "=" + value)).filter(Boolean);
		return resourceLink(kind, loadBalancer) + " → " + resourceLink("origin_pools", pool) + " · " + labels.join(", ");
	});
	if (configuredSubsets.length) rows.push(["Origin Server Subsets", configuredSubsets.join(" / ")]);
	return rows.length || incomplete
		? joinInventorySections([
				"### Used by",
				rows.length ? inventoryDocumentTable(undefined, rows) : "",
				incomplete ? "Partial resource coverage. Some references could not be verified." : "",
			])
		: "";
}
