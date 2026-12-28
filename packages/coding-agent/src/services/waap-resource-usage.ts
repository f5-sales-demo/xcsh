import { apiFields } from "../tools/xcsh-api-presentation";
import { type InventorySubject, namedInventoryItem, scopedInventoryCollection } from "./console-inventory";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import { readInventoryDependencyNamespaces, referenceLocation, uidMatches } from "./inventory-resource-dependencies";
import type { APP_FIREWALL_PATH } from "./waap-inventory-fields";
import { type OpenApiFile, openApiVersionIdentity } from "./waap-inventory-read";
import type { XCSHApiClient } from "./xcsh-api-client";

type Scope = InventorySubject & { namespace: string };
type Fields = Record<string, unknown>;
type Client = Pick<
	XCSHApiClient,
	"readNamespaceInventory" | "readConsoleInventoryObject" | "readConsoleInventory" | "readHttpLoadBalancerInventory"
>;
type Match = { label: string; path: string; item: Fields; detail?: string };
type Target = { name: string; item: Fields };

const ROUTES = "route-2f9f0bb3a8c6b7b3df6c";
const DEFINITION_INVENTORY_ROUTE = "route-355ce173f606d1956419";

function matchesFirewall(value: unknown, namespace: string, scope: Scope, target: Target) {
	const ref = apiFields(value);
	const location = referenceLocation(ref, namespace, "app_firewall", scope);
	return (
		!!ref && location?.namespace === scope.namespace && location.name === target.name && uidMatches(ref, target.item)
	);
}

function firewallReference(spec: Fields) {
	const type = apiFields(spec.waf_type);
	const nested = apiFields(type?.app_firewall)?.app_firewall;
	if (spec.disable_waf != null || type?.disable_waf != null || type?.inherit_waf != null) return;
	return spec.app_firewall ?? (Array.isArray(nested) && nested.length === 1 ? nested[0] : undefined);
}

export async function readWaapUsage(
	client: Client,
	scope: Scope,
	target: { kind: typeof APP_FIREWALL_PATH; profile: Target } | { kind: "openapi"; file: OpenApiFile },
	checkCurrent: () => void,
	signal: AbortSignal,
) {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
	const available = () => {
		checkCurrent();
		signal.throwIfAborted();
	};
	const coverage = await readInventoryDependencyNamespaces(client, scope, () => [], checkCurrent, signal, deadline);
	let incomplete = coverage.incomplete;
	const matches: Match[] = [];
	const routeReads = new Map<string, ReturnType<Client["readConsoleInventoryObject"]>>();
	const readRoute = (namespace: string, name: string) => {
		const key = `${namespace}/${name}`;
		const existing = routeReads.get(key);
		if (existing) return existing;
		if (routeReads.size >= 64 || deadline.aborted) return;
		const read = client.readConsoleInventoryObject(ROUTES, namespace, name, deadline);
		routeReads.set(key, read);
		return read;
	};
	const apiVersions = new Set(target.kind === "openapi" ? target.file.versions.map(version => version.version) : []);
	const options = { spec: true, systemMetadata: true };
	for (let offset = 0; offset < coverage.namespaces.length; offset += 4) {
		available();
		if (deadline.aborted) {
			incomplete = true;
			break;
		}
		const outcomes = await Promise.allSettled(
			coverage.namespaces.slice(offset, offset + 4).map(async namespace => {
				const response = await (target.kind === "openapi"
					? client.readConsoleInventory(DEFINITION_INVENTORY_ROUTE, namespace, deadline, options)
					: client.readHttpLoadBalancerInventory(namespace, options, crypto.randomUUID(), deadline));
				available();
				const collection = scopedInventoryCollection(response, { ...scope, namespace }, deadline);
				incomplete ||= collection.incomplete;
				const found: Match[] = [];
				for (const { item, metadata, name } of collection.verified) {
					const spec = apiFields(item.get_spec);
					if (!spec || (item.namespace ?? metadata?.namespace) !== namespace || !isInventoryObjectName(name)) {
						incomplete = true;
						continue;
					}
					const label = `${namespace}/${name}`;
					const path = `/api/config/namespaces/${namespace}/${target.kind === "openapi" ? "api_definitions" : "http_loadbalancers"}/${name}`;
					if (target.kind === "openapi") {
						if (spec.swagger_specs == null) continue;
						if (!Array.isArray(spec.swagger_specs)) {
							incomplete = true;
							continue;
						}
						const versions = new Set<string>();
						for (const value of spec.swagger_specs) {
							const ref = openApiVersionIdentity(value, target.file.origin, true);
							if (
								ref?.namespace === target.file.namespace &&
								ref.name === target.file.name &&
								apiVersions.has(ref.version)
							)
								versions.add(ref.version);
						}
						if (versions.size) found.push({ label, path, item, detail: [...versions].join(", ") });
						continue;
					}
					if (matchesFirewall(firewallReference(spec), namespace, scope, target.profile))
						found.push({ label, path, item, detail: "Load balancer" });
					if (spec.routes == null) continue;
					if (!Array.isArray(spec.routes)) {
						incomplete = true;
						continue;
					}
					for (const [index, value] of spec.routes.entries()) {
						const route = apiFields(value);
						const simple = apiFields(route?.simple_route);
						const custom = apiFields(route?.custom_route_object);
						const detail = `Route ${index + 1}`;
						if (simple) {
							const settings = apiFields(simple.advanced_options);
							if (settings && matchesFirewall(firewallReference(settings), namespace, scope, target.profile))
								found.push({ label, path, item, detail });
						} else if (custom) {
							const ref = apiFields(custom.route_ref);
							const location = referenceLocation(ref, namespace, "route", scope);
							if (!ref || !location) {
								incomplete = true;
								continue;
							}
							try {
								const read = readRoute(location.namespace, location.name);
								const response = read && (await read);
								available();
								const object =
									response &&
									namedInventoryItem(response, { ...scope, namespace: location.namespace }, location.name);
								if (!object || !uidMatches(ref, object.item) || !Array.isArray(object.spec.routes)) {
									incomplete = true;
									continue;
								}
								for (const [ruleIndex, value] of object.spec.routes.entries()) {
									const rule = apiFields(value);
									if (!rule) incomplete = true;
									else if (matchesFirewall(firewallReference(rule), location.namespace, scope, target.profile))
										found.push({
											label,
											path,
											item,
											detail:
												detail +
												" · " +
												location.namespace +
												"/" +
												location.name +
												" · rule " +
												(ruleIndex + 1),
										});
								}
							} catch {
								available();
								incomplete = true;
							}
						} else if (!apiFields(route?.redirect_route) && !apiFields(route?.direct_response_route)) {
							incomplete = true;
						}
					}
				}
				return found;
			}),
		);
		available();
		for (const outcome of outcomes) {
			if (outcome.status === "fulfilled") matches.push(...outcome.value);
			else incomplete = true;
		}
	}
	return { matches, incomplete };
}
