import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import { apiFields } from "../tools/xcsh-api-presentation";
import {
	ConsoleInventoryError,
	type ConsoleRow,
	type InventorySubject,
	inventoryCollectionRows,
	inventoryTenantMatches,
	originPoolSpecRequired,
	projectConsoleRows,
	readConsoleCollection,
	namedInventoryItem as readNamed,
	scopedInventoryCollection,
	tcpInventoryRoute,
} from "./console-inventory";
import { type InventoryQuery, isInventoryObjectName } from "./http-load-balancer-inventory";
import { type LoadBalancerKind, originPoolRelationshipColumns } from "./origin-pool-inventory";
import type { XCSHApiClient } from "./xcsh-api-client";
import { isNamespaceName } from "./xcsh-namespace";

type Client = Pick<
	XCSHApiClient,
	| "readConsoleInventory"
	| "readOriginPoolInventoryObject"
	| "readHttpLoadBalancerInventory"
	| "readNamespaceInventory"
	| "readNamespace"
>;
type Reference = { namespace: string; name: string };
const referenceKey = (ref: Reference) => JSON.stringify([ref.namespace, ref.name]);
const loadBalancerKinds: readonly LoadBalancerKind[] = ["http", "tcp"];

async function readNamedPool(
	client: Client,
	query: InventoryQuery,
	scope: InventorySubject,
	name: string,
	signal: AbortSignal,
) {
	const response = await client.readOriginPoolInventoryObject("pool", query.namespace, name, signal);
	if (response.status === 401 || response.status === 403)
		throw new ConsoleInventoryError("denied", "Access to this inventory was denied.", response.status);
	const object = readNamed(response, scope, name);
	return {
		...inventoryCollectionRows(object ? [object] : [], query, scope, true),
		...(response.status === 404 && { originPoolReadStatus: 404 as const }),
	};
}

export async function readOriginPoolInventory(
	client: Client,
	route: ConsoleInventoryRoute,
	query: InventoryQuery,
	scope: InventorySubject,
	signal: AbortSignal,
) {
	const name = query.filters.exactName;
	if (isInventoryObjectName(name)) {
		const { rows, incomplete, originPoolReadStatus } = await readNamedPool(client, query, scope, name, signal);
		return {
			...projectConsoleRows(rows, query, incomplete, scope.secrets, scope.contextUsername),
			...(originPoolReadStatus && { originPoolReadStatus }),
		};
	}
	const response = await client.readConsoleInventory(route.id, query.namespace, signal, {
		systemMetadata: query.columns.some(id => id === "creatorId" || id === "createdAt" || id === "modifiedAt"),
		spec: originPoolSpecRequired(query),
	});
	return readConsoleCollection(response, query, scope, signal);
}

export function loadBalancerPoolWeights(kind: LoadBalancerKind, spec: Record<string, unknown>) {
	const weights: unknown[] = [];
	const routeRefs: Record<string, unknown>[] = [];
	let incomplete = false;
	const add = (entries: unknown) => {
		if (entries == null) return;
		if (Array.isArray(entries)) {
			for (const entry of entries) weights.push(entry);
		} else incomplete = true;
	};
	if (kind === "tcp") {
		if (!Array.isArray(spec.origin_pools_weights)) incomplete = true;
		else add(spec.origin_pools_weights);
		if (spec.origin_pools != null && (!Array.isArray(spec.origin_pools) || spec.origin_pools.length))
			incomplete = true;
	} else {
		add(spec.default_route_pools);
		add(apiFields(spec.default_pool_list)?.pools);
		if (Array.isArray(spec.routes)) {
			for (const route of spec.routes) {
				const entry = apiFields(route);
				const simple = apiFields(entry?.simple_route);
				const routeRef = apiFields(apiFields(entry?.custom_route_object)?.route_ref);
				if (simple) add(simple.origin_pools);
				else if (routeRef) routeRefs.push(routeRef);
				else if (!apiFields(entry?.redirect_route) && !apiFields(entry?.direct_response_route)) incomplete = true;
			}
		} else if (spec.routes != null) incomplete = true;
		if (
			!("routes" in spec) &&
			!("default_route_pools" in spec) &&
			!apiFields(spec.default_pool_list) &&
			!["http", "https", "https_auto_cert"].some(key => apiFields(spec[key]))
		)
			incomplete = true;
	}
	return { weights, routeRefs, incomplete };
}

function loadBalancerReferences(
	kind: LoadBalancerKind,
	spec: Record<string, unknown>,
	namespace: string,
	scope: InventorySubject,
) {
	const { weights, routeRefs, incomplete: partial } = loadBalancerPoolWeights(kind, spec);
	// Origin Pool inventory does not yet expand custom route objects.
	let incomplete = partial || routeRefs.length > 0;
	const refs = new Map<string, Reference>();
	for (const weight of weights) {
		const member = apiFields(weight);
		if (apiFields(member?.cluster) && member?.pool == null) {
			// A cluster reference is a different resource type.
			continue;
		}
		const ref = apiFields(member?.pool);
		const target = ref?.namespace === "" ? namespace : (ref?.namespace ?? namespace);
		if (
			!isInventoryObjectName(ref?.name) ||
			typeof target !== "string" ||
			!isNamespaceName(target) ||
			!inventoryTenantMatches(scope, ref?.tenant === "" ? undefined : ref?.tenant) ||
			!ref
		) {
			incomplete = true;
			continue;
		}
		const entry = { namespace: target, name: ref.name };
		refs.set(referenceKey(entry), entry);
	}
	return { refs: [...refs.values()], incomplete };
}

async function namedLoadBalancer(
	client: Client,
	kind: LoadBalancerKind,
	namespace: string,
	name: string,
	scope: InventorySubject,
	signal: AbortSignal,
) {
	const response = await (kind === "http"
		? client.readHttpLoadBalancerInventory(namespace, { name }, crypto.randomUUID(), signal)
		: client.readOriginPoolInventoryObject("tcp", namespace, name, signal));
	const result = readNamed(response, { ...scope, namespace }, name);
	if (result) return loadBalancerReferences(kind, apiFields(result.item.spec)!, namespace, scope);
}

async function readBatches<T, R>(
	values: readonly T[],
	read: (value: T) => Promise<R>,
	checkCurrent: () => void,
	signal: AbortSignal,
) {
	const outcomes: PromiseSettledResult<R>[] = [];
	for (let index = 0; index < values.length; index += 4) {
		checkCurrent();
		signal.throwIfAborted();
		outcomes.push(...(await Promise.allSettled(values.slice(index, index + 4).map(read))));
	}
	checkCurrent();
	signal.throwIfAborted();
	return outcomes;
}

export async function readOriginPoolRelationships(
	client: Client,
	query: InventoryQuery,
	scope: InventorySubject,
	checkCurrent: () => void,
	signal: AbortSignal,
) {
	const relationship = query.originPoolRelationship!;
	const allNamespaces = query.namespaceScope === "all";
	const requiredNamespaceInventory = allNamespaces || relationship.kind === "reverse";
	const inventory = requiredNamespaceInventory
		? await client.readNamespaceInventory(signal).catch(error => {
				if (allNamespaces) throw error;
				return undefined;
			})
		: undefined;
	checkCurrent();
	signal.throwIfAborted();
	const tenantScope = { ...scope, tenantId: scope.tenantId ?? inventory?.tenantId };
	const namespaces = allNamespaces ? inventory!.names : [query.namespace];
	let incomplete = requiredNamespaceInventory && !inventory;
	let namespaceFailures = 0;
	let note: string | undefined;
	const rows: ConsoleRow[] = [];
	const readPools = async (refs: Reference[], verify = false) => {
		const known = new Set(inventory?.names ?? [query.namespace]);
		const others = verify
			? [...new Set(refs.map(ref => ref.namespace))].filter(namespace => !known.has(namespace))
			: [];
		if (verify && !inventory) {
			const results = await readBatches(
				others,
				namespace => client.readNamespace(namespace, signal, tenantScope.tenantId),
				checkCurrent,
				signal,
			);
			for (const [index, outcome] of results.entries()) {
				if (outcome.status === "fulfilled" && outcome.value) known.add(others[index]!);
			}
		}
		const results = await readBatches(
			refs,
			async ({ namespace, name }) => {
				if (verify && !known.has(namespace)) return;
				return readNamedPool(client, { ...query, namespace }, { ...tenantScope, namespace }, name, signal);
			},
			checkCurrent,
			signal,
		);
		for (const outcome of results) {
			if (outcome.status === "rejected" || !outcome.value) {
				// A single exact request retains its denied or failed state.
				if (!verify && !allNamespaces && outcome.status === "rejected") throw outcome.reason;
				incomplete = true;
				if (!verify) namespaceFailures++;
				continue;
			}
			rows.push(...outcome.value.rows);
			incomplete ||= outcome.value.incomplete || (verify && !outcome.value.rows.length);
		}
	};
	if (relationship.kind === "forward") {
		const outcomes = await readBatches(
			namespaces,
			namespace =>
				namedLoadBalancer(client, relationship.loadBalancer, namespace, relationship.name, tenantScope, signal),
			checkCurrent,
			signal,
		);
		const refs = new Map<string, Reference>();
		let found = false;
		for (const outcome of outcomes) {
			if (outcome.status === "rejected") {
				if (!allNamespaces) throw outcome.reason;
				incomplete = true;
				namespaceFailures++;
				continue;
			}
			if (!outcome.value) continue;
			found = true;
			incomplete ||= outcome.value.incomplete;
			for (const ref of outcome.value.refs) refs.set(referenceKey(ref), ref);
		}
		if (!found && !incomplete) note = "The named load balancer was not found in the requested scope.";
		await readPools([...refs.values()], true);
	} else {
		const name = query.filters.exactName!;
		await readPools(namespaces.map(namespace => ({ namespace, name })));
		if (rows.length) {
			const kinds = relationship.loadBalancer === "all" ? loadBalancerKinds : [relationship.loadBalancer];
			const poolRows = new Map(rows.map(row => [referenceKey({ namespace: String(row.namespace), name }), row]));
			const jobs = (inventory?.names ?? []).flatMap(namespace => kinds.map(kind => ({ namespace, kind })));
			const incompleteKinds = new Set<LoadBalancerKind>();
			const unavailableNamespaces = new Set<string>();
			let remainingNamedReads = 100;
			const hits = await readBatches(
				jobs,
				async ({ namespace, kind }) => {
					const response = await (kind === "http"
						? client.readHttpLoadBalancerInventory(namespace, { spec: true }, crypto.randomUUID(), signal)
						: client.readConsoleInventory(tcpInventoryRoute.id, namespace, signal, { spec: true }));
					const listScope = { ...tenantScope, namespace };
					const { verified, incomplete: partial } = scopedInventoryCollection(response, listScope, signal);
					let missing = partial;
					const matches: { key: string; loadBalancer: string }[] = [];
					for (const item of verified) {
						if (!isInventoryObjectName(item.name)) {
							missing = true;
							continue;
						}
						const spec = apiFields(item.item.get_spec);
						let references = spec && loadBalancerReferences(kind, spec, namespace, tenantScope);
						if ((!references || references.incomplete) && remainingNamedReads > 0) {
							remainingNamedReads--;
							checkCurrent();
							signal.throwIfAborted();
							const named = await namedLoadBalancer(
								client,
								kind,
								namespace,
								item.name,
								tenantScope,
								signal,
							).catch(() => undefined);
							references = named ?? (references && { ...references, incomplete: true });
						}
						missing ||= !references || references.incomplete;
						for (const ref of references?.refs ?? []) {
							const key = referenceKey(ref);
							if (poolRows.has(key)) matches.push({ key, loadBalancer: `${namespace}/${item.name}` });
						}
					}
					return { matches, missing };
				},
				checkCurrent,
				signal,
			);
			const names = new Map<string, Set<string>>();
			for (const [index, hit] of hits.entries()) {
				const { namespace, kind } = jobs[index]!;
				if (hit.status === "rejected") unavailableNamespaces.add(namespace);
				if (hit.status === "rejected" || hit.value.missing) incompleteKinds.add(kind);
				if (hit.status === "rejected") continue;
				for (const { key, loadBalancer } of hit.value.matches) {
					const mapKey = JSON.stringify([kind, key]);
					const found = names.get(mapKey) ?? new Set<string>();
					found.add(loadBalancer);
					names.set(mapKey, found);
				}
			}
			incomplete ||= incompleteKinds.size > 0;
			namespaceFailures += unavailableNamespaces.size;
			for (const [key, row] of poolRows) {
				for (const kind of kinds) {
					const found = names.get(JSON.stringify([kind, key]));
					row[originPoolRelationshipColumns[kind].id] = found?.size
						? [...found].sort().join(", ")
						: inventory && !incompleteKinds.has(kind)
							? "None"
							: undefined;
				}
			}
		}
	}
	return {
		...projectConsoleRows(rows, query, incomplete, scope.secrets, scope.contextUsername, true),
		...(namespaceFailures && { namespaceFailures }),
		...(note && { note }),
	};
}
