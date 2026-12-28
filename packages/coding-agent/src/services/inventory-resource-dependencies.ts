import { apiFields } from "../tools/xcsh-api-presentation";
import {
	consoleInventoryRoutes,
	type InventorySubject,
	inventoryTenantMatches,
	namedInventoryItem,
	scopedInventoryCollection,
	tcpInventoryRoute,
} from "./console-inventory";
import { objectList } from "./health-check-site-reports";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import {
	type InventoryDependencyPolicy,
	type InventoryDependencySubset,
	inventoryDependencyOwner,
	type InventoryDependencyResource as Resource,
} from "./inventory-dependency-presentation";
import { loadBalancerPoolWeights } from "./origin-pool-inventory-read";
import type { XCSHApiClient } from "./xcsh-api-client";
import { isNamespaceName } from "./xcsh-namespace";

type Client = Pick<
	XCSHApiClient,
	| "readActiveInventoryServicePolicies"
	| "readConsoleInventory"
	| "readHttpLoadBalancerInventory"
	| "readInventoryServicePolicy"
	| "readNamespaceInventory"
	| "readOriginPoolInventoryObject"
>;
type Fields = Record<string, unknown>;
type Scope = InventorySubject & { namespace: string };
type ConfiguredResource = Resource & { spec: Fields };
type CollectionRow = Resource & { spec: Fields | undefined };
const upstreamCollections = ["http_loadbalancers", "tcp_loadbalancers", "routes"] as const;
type Collection = (typeof upstreamCollections)[number] | "virtual_hosts";

const routeFor = (collection: "routes" | "virtual_hosts") =>
	consoleInventoryRoutes().find(
		route =>
			route.scope.kind === "namespace" &&
			route.reader?.kind === "collection" &&
			route.reader.path === "/api/config/namespaces/{namespace}/" + collection,
	)!;
const inventoryRoutes = {
	routes: routeFor("routes"),
	virtual_hosts: routeFor("virtual_hosts"),
	tcp_loadbalancers: tcpInventoryRoute,
};
const concurrency = 4;
const namedReadLimit = 64;
const key = ({ namespace, name }: Pick<Resource, "namespace" | "name">) => namespace + "/" + name;
const index = (resources: readonly Resource[]) => new Map(resources.map(resource => [key(resource), resource]));

export function referenceLocation(
	ref: Fields | undefined,
	localNamespace: string,
	kind: string,
	scope: InventorySubject,
) {
	const namespace = ref?.namespace === "" ? localNamespace : (ref?.namespace ?? localNamespace);
	if (
		!ref ||
		(ref.kind != null && ref.kind !== "" && ref.kind !== kind) ||
		typeof ref.name !== "string" ||
		typeof namespace !== "string" ||
		!isNamespaceName(namespace) ||
		!inventoryTenantMatches(scope, ref.tenant === "" ? undefined : ref.tenant)
	)
		return;
	return { namespace, name: ref.name };
}

export function uidMatches(ref: Fields, item: Fields): boolean {
	const uid = apiFields(item.system_metadata)?.uid ?? item.uid;
	return ref.uid == null || ref.uid === "" || ref.uid === uid;
}

function referencedResource(
	targets: ReadonlyMap<string, Resource>,
	value: unknown,
	namespace: string,
	kind: string,
	scope: InventorySubject,
) {
	const ref = apiFields(value);
	const location = referenceLocation(ref, namespace, kind, scope);
	const target = location && targets.get(key(location));
	return ref && target && uidMatches(ref, target.item) ? target : undefined;
}

function referencedOwner(
	targets: ReadonlyMap<string, Resource>,
	child: Resource,
	kind: string,
	scope: InventorySubject,
) {
	const owner = apiFields(inventoryDependencyOwner(child.item));
	if (owner?.kind !== kind || !owner.uid) return;
	return referencedResource(targets, owner, child.namespace, kind, scope);
}

export async function readInventoryDependencyNamespaces(
	client: Pick<Client, "readNamespaceInventory">,
	scope: Scope,
	fallback: () => readonly string[],
	checkCurrent: () => void,
	signal: AbortSignal,
	deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]),
) {
	checkCurrent();
	signal.throwIfAborted();
	const inventory = await client.readNamespaceInventory(deadline).catch(() => undefined);
	checkCurrent();
	signal.throwIfAborted();
	const verified = inventory && inventoryTenantMatches(scope, inventory.tenantId);
	const names = new Set([scope.namespace, ...(verified ? inventory.names : fallback())]);
	const limit = 64;
	return { namespaces: [...names].slice(0, limit), incomplete: !verified || names.size > limit };
}

/** Resolve configuration references from origin pools and their deployed clusters. */
export async function readInventoryDependencyChain(
	client: Omit<Client, "readNamespaceInventory">,
	scope: Scope,
	roots: { origin_pools: readonly Resource[]; clusters: readonly Resource[] },
	namespaces: readonly string[],
	checkCurrent: () => void,
	signal: AbortSignal,
) {
	const resources: Record<Collection | "service_policys", Resource[]> = {
		http_loadbalancers: [],
		tcp_loadbalancers: [],
		routes: [],
		virtual_hosts: [],
		service_policys: [],
	};
	const subsets: InventoryDependencySubset[] = [];
	const policyAttachments: InventoryDependencyPolicy[] = [];
	if (!roots.origin_pools.length && !roots.clusters.length)
		return { resources, subsets, policyAttachments, incomplete: false };

	const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
	let incomplete = false;
	const available = () => {
		checkCurrent();
		signal.throwIfAborted();
	};
	const collect = async <T, R>(jobs: readonly T[], read: (job: T) => Promise<R>): Promise<R[]> => {
		const values: R[] = [];
		let offset = 0;
		for (; offset < jobs.length && !deadline.aborted; offset += concurrency) {
			available();
			const results = await Promise.allSettled(jobs.slice(offset, offset + concurrency).map(read));
			available();
			for (const result of results) {
				if (result.status === "fulfilled") values.push(result.value);
				else incomplete = true;
			}
		}
		incomplete ||= offset < jobs.length;
		return values;
	};

	const pools = index(roots.origin_pools);
	const clusters = index(roots.clusters);
	const namespaceOrder = new Set([
		scope.namespace,
		...roots.origin_pools.map(pool => pool.namespace),
		...roots.clusters.map(cluster => cluster.namespace),
		...namespaces.slice().sort(),
	]);
	const options = { spec: true, systemMetadata: true };
	const readCollection = async ({ namespace, kind }: { namespace: string; kind: Collection }) => {
		const local = { ...scope, namespace };
		const response = await (kind === "http_loadbalancers"
			? client.readHttpLoadBalancerInventory(namespace, options, crypto.randomUUID(), deadline)
			: client.readConsoleInventory(inventoryRoutes[kind].id, namespace, deadline, options));
		const { verified, incomplete: partial } = scopedInventoryCollection(response, local, deadline, value => {
			const item = apiFields(value);
			const reported = item?.namespace ?? apiFields(item?.metadata)?.namespace;
			return reported == null || reported === namespace;
		});
		incomplete ||= partial;
		const records: CollectionRow[] = [];
		for (const { item, name, metadata } of verified) {
			if ((item.namespace ?? metadata?.namespace) === namespace)
				records.push({ namespace, name, item, spec: apiFields(item.get_spec) });
			else incomplete = true;
		}
		return records;
	};

	const upstream = [...namespaceOrder].flatMap(namespace => upstreamCollections.map(kind => ({ namespace, kind })));
	const configs: Record<(typeof upstreamCollections)[number], CollectionRow[]> = {
		http_loadbalancers: [],
		tcp_loadbalancers: [],
		routes: [],
	};
	for (const { kind, records } of await collect(upstream, async job => ({
		kind: job.kind,
		records: await readCollection(job),
	}))) {
		for (const record of records) configs[kind].push(record);
	}

	const namedReads = [];
	for (const [collection, kind] of [
		["http_loadbalancers", "http"],
		["tcp_loadbalancers", "tcp"],
	] as const) {
		for (const row of configs[collection]) {
			if (row.spec && !loadBalancerPoolWeights(kind, row.spec).incomplete) continue;
			if (isInventoryObjectName(row.name)) namedReads.push({ kind, row });
		}
	}
	incomplete ||= namedReads.length > namedReadLimit;
	await collect(namedReads.slice(0, namedReadLimit), async ({ kind, row }) => {
		const { namespace, name, item } = row;
		const detail = await (kind === "http"
			? client.readHttpLoadBalancerInventory(namespace, { name }, crypto.randomUUID(), deadline)
			: client.readOriginPoolInventoryObject("tcp", namespace, name, deadline));
		const named = namedInventoryItem(detail, { ...scope, namespace }, name);
		const listUid = apiFields(item.system_metadata)?.uid ?? item.uid;
		if (named && uidMatches({ uid: listUid }, named.item)) {
			row.item = named.item;
			row.spec = named.spec;
		} else incomplete = true;
	});

	// Deployed route destinations refer to clusters. Virtual hosts refer to those
	// routes. Route owner metadata can also connect a route to its load balancer.
	const linkedRoutes = configs.routes.filter(({ namespace, spec }) =>
		objectList(spec?.routes).some(route =>
			objectList(apiFields(route.route_destination)?.destinations).some(destination =>
				objectList(destination.cluster).some(ref => referencedResource(clusters, ref, namespace, "cluster", scope)),
			),
		),
	);
	resources.routes = linkedRoutes;
	incomplete ||= configs.routes.some(({ spec }) => !spec || (spec.routes != null && !Array.isArray(spec.routes)));
	const routeIndex = index(linkedRoutes);
	const availableRoutes = index(configs.routes.filter(route => route.spec));
	const hostCollections = routeIndex.size
		? await collect(
				[...namespaceOrder].map(namespace => ({ namespace, kind: "virtual_hosts" as const })),
				readCollection,
			)
		: [];
	for (const records of hostCollections) {
		for (const host of records) {
			const routes = host.spec?.routes;
			incomplete ||= !host.spec || (routes != null && !Array.isArray(routes));
			if (objectList(routes).some(ref => referencedResource(routeIndex, ref, host.namespace, "route", scope)))
				resources.virtual_hosts.push(host);
		}
	}

	type PolicyCandidate = { kind: InventoryDependencyPolicy["kind"]; loadBalancer: ConfiguredResource };
	const policyCandidates: PolicyCandidate[] = [];
	for (const [collection, kind] of [
		["http_loadbalancers", "http"],
		["tcp_loadbalancers", "tcp"],
	] as const) {
		const owned = new Set<string>();
		const loadBalancers = index(configs[collection]);
		const ownerKind = kind + "_loadbalancer";
		for (const child of [...linkedRoutes, ...resources.virtual_hosts]) {
			const owner = referencedOwner(loadBalancers, child, ownerKind, scope);
			if (owner) owned.add(key(owner));
		}
		const matches = configs[collection].filter((resource): resource is ConfiguredResource => {
			const { namespace, spec, name } = resource;
			if (!spec) {
				incomplete = true;
				return false;
			}
			const { weights, routeRefs, incomplete: partial } = loadBalancerPoolWeights(kind, spec);
			incomplete ||=
				partial || routeRefs.some(ref => !referencedResource(availableRoutes, ref, namespace, "route", scope));
			let linkedBackend = false;
			for (const weight of objectList(weights)) {
				const cluster = referencedResource(clusters, weight.cluster, namespace, "cluster", scope);
				const pool =
					referencedResource(pools, weight.pool, namespace, "origin_pool", scope) ??
					(cluster && referencedOwner(pools, cluster, "origin_pool", scope));
				linkedBackend ||= Boolean(pool || cluster);
				if (!pool) continue;
				const selectors = Object.entries(apiFields(weight.endpoint_subsets) ?? {}).sort(([left], [right]) =>
					left.localeCompare(right, "en"),
				);
				if (
					selectors.length &&
					selectors.every(
						(pair): pair is [string, string] => pair[0] !== "" && typeof pair[1] === "string" && pair[1] !== "",
					)
				)
					subsets.push({ kind: collection, loadBalancer: resource, pool, selectors });
			}
			return (
				linkedBackend ||
				owned.has(key({ namespace, name })) ||
				routeRefs.some(ref => referencedResource(routeIndex, ref, namespace, "route", scope))
			);
		});
		resources[collection] = matches;
		for (const loadBalancer of matches) policyCandidates.push({ kind: collection, loadBalancer });
	}

	// Resolve only explicitly selected or inherited policies of the verified load balancers.
	type PolicyReference = PolicyCandidate & Pick<InventoryDependencyPolicy, "attachment"> & { ref: Fields };
	const policyTargets = new Map<string, { namespace: string; name: string; refs: PolicyReference[] }>();
	const addPolicy = (candidate: PolicyCandidate, ref: Fields, attachment: PolicyReference["attachment"]) => {
		const location = referenceLocation(ref, candidate.loadBalancer.namespace, "service_policy", scope);
		if (!location || !isInventoryObjectName(location.name)) {
			incomplete = true;
			return;
		}
		const id = key(location);
		const pending = { ...candidate, attachment, ref };
		const entry = policyTargets.get(id);
		if (entry) entry.refs.push(pending);
		else if (policyTargets.size < namedReadLimit) policyTargets.set(id, { ...location, refs: [pending] });
		else incomplete = true;
	};
	const inherited = new Map<string, PolicyCandidate[]>();
	for (const candidate of policyCandidates) {
		const { namespace, spec } = candidate.loadBalancer;
		const selected = apiFields(spec.active_service_policies);
		if (selected) {
			for (const ref of objectList(selected.policies)) addPolicy(candidate, ref, "selected");
		} else if (apiFields(spec.service_policies_from_namespace)) {
			const local = inherited.get(namespace) ?? [];
			local.push(candidate);
			inherited.set(namespace, local);
		}
	}
	const inheritedResults = await collect([...inherited.keys()], async namespace => {
		const response = await client.readActiveInventoryServicePolicies(namespace, deadline);
		const body = apiFields(response.body);
		if (
			response.status !== 200 ||
			response.invalidBody ||
			!body ||
			!Object.hasOwn(body, "service_policies") ||
			(body.service_policies != null && !Array.isArray(body.service_policies))
		) {
			incomplete = true;
			return;
		}
		return { namespace, refs: objectList(body.service_policies) };
	});
	for (const result of inheritedResults) {
		if (!result) continue;
		for (const candidate of inherited.get(result.namespace) ?? []) {
			for (const ref of result.refs) addPolicy(candidate, ref, "inherited");
		}
	}
	const policies = await collect([...policyTargets.values()], async ({ namespace, name, refs }) => {
		const response = await client.readInventoryServicePolicy(namespace, name, deadline);
		const policy = namedInventoryItem(response, { ...scope, namespace }, name);
		const verified = policy ? refs.filter(({ ref }) => uidMatches(ref, policy.item)) : [];
		incomplete ||= verified.length !== refs.length;
		if (!policy || !verified.length) return;
		const resource = { namespace, name, item: policy.item };
		return {
			resource,
			attachments: verified.map(({ kind, loadBalancer, attachment }) => ({
				kind,
				loadBalancer,
				attachment,
				policy: resource,
			})),
		};
	});
	for (const policy of policies) {
		if (!policy) continue;
		resources.service_policys.push(policy.resource);
		policyAttachments.push(...policy.attachments);
	}
	available();
	return { resources, subsets, policyAttachments, incomplete };
}
