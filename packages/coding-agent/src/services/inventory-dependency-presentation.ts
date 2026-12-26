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

export type InventoryDependencyPolicy = {
	kind: InventoryDependencySubset["kind"];
	loadBalancer: InventoryDependencyResource;
	policy: InventoryDependencyResource;
	attachment: "selected" | "inherited";
};

export interface InventoryDependencyEvidence {
	partial: boolean;
	resourceCounts: Record<string, number>;
	singleOriginPool?: string;
	resourceNames?: Record<string, string[]>;
	policyAttachments: { loadBalancer: string; policy: string; attachment: InventoryDependencyPolicy["attachment"] }[];
	subsetSelections: { loadBalancer: string; pool: string; labels: string[] }[];
}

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
	policies: readonly InventoryDependencyPolicy[],
	includeNames = false,
) {
	const resourceName = (resource: InventoryDependencyResource) =>
		resource.namespace === namespace ? resource.name : resource.namespace + "/" + resource.name;
	const resourceLink = (kind: InventoryDependencyKind, resource: InventoryDependencyResource) =>
		link(
			resourceName(resource),
			"/api/config/namespaces/" + resource.namespace + "/" + kind + "/" + resource.name,
			resource.item,
			undefined,
			kind === "tcp_loadbalancers" || kind === "service_policys",
		);

	const rows: string[][] = [];
	const evidence: InventoryDependencyEvidence = {
		partial: incomplete,
		resourceCounts: {},
		...(includeNames && { resourceNames: {} }),
		policyAttachments: [],
		subsetSelections: [],
	};
	for (const kind of Object.keys(kinds) as InventoryDependencyKind[]) {
		const visible = [
			...new Map(
				resources[kind]
					?.filter(resource => showResource(kind, resource))
					.map(resource => [JSON.stringify([resource.namespace, resource.name]), resource]),
			).values(),
		];
		if (!visible?.length) continue;
		evidence.resourceCounts[kinds[kind].label] = visible.length;
		if (kind === "origin_pools" && visible.length === 1) evidence.singleOriginPool = text(resourceName(visible[0]!));
		visible.sort((a, b) => a.namespace.localeCompare(b.namespace, "en") || a.name.localeCompare(b.name, "en"));
		if (evidence.resourceNames)
			evidence.resourceNames[kinds[kind].label] = visible.flatMap(resource => text(resourceName(resource)) ?? []);
		const names = visible.map(resource => resourceLink(kind, resource));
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
		const labels = selectors.map(([key, value]) => text(key + "=" + value)).filter(label => label !== undefined);
		const displayLoadBalancer = text(resourceName(loadBalancer));
		const displayPool = text(resourceName(pool));
		if (displayLoadBalancer && displayPool)
			evidence.subsetSelections.push({ loadBalancer: displayLoadBalancer, pool: displayPool, labels });
		return resourceLink(kind, loadBalancer) + " → " + resourceLink("origin_pools", pool) + " · " + labels.join(", ");
	});
	if (configuredSubsets.length) rows.push(["Origin Server Subsets", configuredSubsets.join(" / ")]);
	const attachments = new Map<string, InventoryDependencyEvidence["policyAttachments"][number]>();
	for (const { kind, loadBalancer, policy, attachment } of policies) {
		if (!showResource(kind, loadBalancer) || !showResource("service_policys", policy)) continue;
		const displayLoadBalancer = text(resourceName(loadBalancer));
		const displayPolicy = text(resourceName(policy));
		if (displayLoadBalancer && displayPolicy) {
			attachments.set(JSON.stringify([kind, displayLoadBalancer, displayPolicy, attachment]), {
				loadBalancer: displayLoadBalancer,
				policy: displayPolicy,
				attachment,
			});
		}
	}
	evidence.policyAttachments = [...attachments.keys()].sort().map(id => attachments.get(id)!);
	if (!rows.length && !incomplete) return { markdown: "" };
	return {
		markdown: joinInventorySections([
			"### Used by",
			rows.length ? inventoryDocumentTable(undefined, rows) : "",
			incomplete ? "Partial resource coverage. Some references could not be verified." : "",
		]),
		evidence,
	};
}
