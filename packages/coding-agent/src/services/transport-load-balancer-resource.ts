import { type ConsoleContext, consoleApiIdentity, resolveConsoleApiIdentity } from "../internal-urls/console-links";
import type { InventoryResourceDocument } from "../modes/components/artifact-destination";
import { apiFields } from "../tools/xcsh-api-presentation";
import { type InventorySubject, namedInventoryItem } from "./console-inventory";
import { InventoryReadError, isInventoryDns, isInventoryObjectName } from "./http-load-balancer-inventory";
import { type AnalyzeInventory, analyzeInventoryFacts } from "./inventory-analysis";
import { referenceLocation } from "./inventory-resource-dependencies";
import {
	inventoryDocumentTable,
	inventoryResourceDocument,
	inventoryValuesTable,
	joinInventorySections,
} from "./inventory-resource-document";
import { TCP_LOAD_BALANCER_COLLECTION_PATH } from "./origin-pool-inventory";
import { loadBalancerPoolWeights } from "./origin-pool-inventory-read";
import { effectiveListenerPolicy } from "./tls-audit";
import type { XCSHApiClient } from "./xcsh-api-client";

export const UDP_LOAD_BALANCER_COLLECTION_PATH = "/api/config/namespaces/{namespace}/udp_loadbalancers";

const udpHashPolicies = {
	hash_policy_choice_random: "Random",
	hash_policy_choice_round_robin: "Round Robin",
	hash_policy_choice_source_ip_stickiness: "Source IP Stickiness",
} as const;

const transportOptions = {
	tcp: "TCP passthrough",
	tls_tcp: "TCP with TLS termination",
	tls_tcp_auto_cert: "TCP with automatic TLS certificate",
} as const;

function validPort(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535;
}

function portRanges(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 160) return;
	const parts = value.split(",").map(part => part.trim());
	if (
		!parts.every(part => {
			if (!/^\d{1,5}(?:-\d{1,5})?$/.test(part)) return false;
			const [first, last = first] = part.split("-").map(Number);
			return validPort(first) && validPort(last) && first <= last;
		})
	)
		return;
	return parts.join(", ");
}

export async function readTransportLoadBalancerResource(
	client: Pick<XCSHApiClient, "readOriginPoolInventoryObject" | "readConsoleInventoryObject">,
	routeId: string,
	protocol: "TCP" | "UDP",
	name: string,
	scope: InventorySubject & { namespace: string },
	checkCurrent: () => void,
	signal: AbortSignal,
	console?: ConsoleContext,
	analyze?: AnalyzeInventory,
): Promise<InventoryResourceDocument> {
	const { namespace, secrets = [] } = scope;
	const { text, link, consoleLinks } = inventoryResourceDocument(secrets, console);
	const title = `${namespace}/${name}`;
	const isUdp = protocol === "UDP";
	const collection = isUdp ? UDP_LOAD_BALANCER_COLLECTION_PATH : TCP_LOAD_BALANCER_COLLECTION_PATH;
	const path = `${collection.replace("{namespace}", namespace)}/${name}`;
	checkCurrent();
	signal.throwIfAborted();
	const response = await (isUdp
		? client.readConsoleInventoryObject(routeId, namespace, name, signal)
		: client.readOriginPoolInventoryObject("tcp", namespace, name, signal));
	checkCurrent();
	signal.throwIfAborted();
	const object = namedInventoryItem(response, scope, name);
	if (!object) return { markdown: `## ${text(title)}\n\nXC could not find this ${protocol} load balancer.` };
	const identity = consoleApiIdentity(path, response.body);
	if (!identity) throw new InventoryReadError(`XC could not verify the requested ${protocol} load balancer identity.`);

	const destination = resolveConsoleApiIdentity(console, identity);
	const hasObjectLink = destination?.type === "link";
	const { spec } = object;
	const listenerOptions = Object.entries(transportOptions).filter(([key]) => apiFields(spec[key]));
	const [key, reportedMode] = !isUdp && listenerOptions.length === 1 ? listenerOptions[0]! : [];
	const mode = isUdp ? "UDP" : reportedMode;
	const udpHash = isUdp ? Object.entries(udpHashPolicies).filter(([selector]) => apiFields(spec[selector])) : [];
	const hashPolicy = udpHash.length === 1 ? udpHash[0]![1] : undefined;
	const idleTimeout =
		isUdp &&
		typeof spec.idle_timeout === "number" &&
		Number.isSafeInteger(spec.idle_timeout) &&
		spec.idle_timeout >= 0
			? spec.idle_timeout
			: undefined;
	const config = key ? apiFields(spec[key]) : undefined;
	const tlsSelectors = ["tls_parameters", "tls_cert_params"].filter(selector => apiFields(config?.[selector]));
	const tls =
		key === "tls_tcp_auto_cert"
			? config
			: key === "tls_tcp" && tlsSelectors.length === 1
				? apiFields(config?.[tlsSelectors[0]!])
				: undefined;
	const tlsPolicy = tls && effectiveListenerPolicy(tls.tls_config).policy;
	const port = validPort(spec.listen_port) ? String(spec.listen_port) : undefined;
	const ranges = portRanges(spec.port_ranges);
	const domains = Array.isArray(spec.domains)
		? [...new Set(spec.domains.filter((item): item is string => typeof item === "string" && isInventoryDns(item)))]
		: undefined;
	const disabled = object.metadata?.disable === true;
	const { weights, incomplete } = isUdp
		? {
				weights: Array.isArray(spec.origin_pools_weights) ? spec.origin_pools_weights : [],
				incomplete: !Array.isArray(spec.origin_pools_weights),
			}
		: loadBalancerPoolWeights("tcp", spec);
	const backendNumber = (value: unknown) =>
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? text(value) : undefined;
	const backends = weights.flatMap(weight => {
		const fields = apiFields(weight);
		const pool = apiFields(fields?.pool);
		const cluster = apiFields(fields?.cluster);
		if (Boolean(pool) === Boolean(cluster)) return [];
		const connection = referenceLocation(pool ?? cluster, namespace, pool ? "origin_pool" : "cluster", scope);
		if (!connection || !isInventoryObjectName(connection.name)) return [];
		return [
			{
				kind: pool ? "Origin pool" : "Cluster",
				cells: [
					text(`${connection.namespace}/${connection.name}`),
					backendNumber(fields?.weight),
					backendNumber(fields?.priority),
				],
			},
		];
	});
	const hasPriority = backends.some(({ cells }) => cells[2] !== undefined);
	const hasClusters = backends.some(({ kind }) => kind === "Cluster");
	const backendHeaders = [
		...(hasClusters ? ["Type", "Backend"] : ["Origin pool"]),
		"Weight",
		...(hasPriority ? ["Priority"] : []),
	];
	const backendRows = backends.map(({ kind, cells }) => [
		...(hasClusters ? [kind] : []),
		...cells.slice(0, hasPriority ? 3 : 2),
	]);
	const coverage =
		incomplete ||
		backends.length !== weights.length ||
		!mode ||
		(isUdp &&
			(udpHash.length > 1 || Boolean(port && ranges) || (spec.idle_timeout != null && idleTimeout === undefined)))
			? "Configuration coverage is partial. Some listener or origin settings could not be verified."
			: "";
	const facts = {
		listener:
			(disabled ? "Disabled configuration. " : "") +
			(mode ? `Listener mode is ${mode}.` : "Listener mode was not reported."),
		ports:
			port || ranges
				? `Reported listener ports: ${[port, ranges].filter(Boolean).join(", ")}.`
				: "Listener ports were not reported.",
		origins: `${backends.length} backend references were verified in the configuration.`,
		...(tlsPolicy && { tls: `Configured TLS policy is ${tlsPolicy}.` }),
		...(hashPolicy && { hash: `Configured hash policy is ${hashPolicy}.` }),
		...(idleTimeout !== undefined && { idle: `Configured idle timeout is ${idleTimeout} ms.` }),
	};
	return {
		markdown: joinInventorySections([
			`## ${hasObjectLink ? link(title, path, response.body) : text(title)}`,
			destination?.type === "list"
				? link(`Open the ${protocol} Load Balancers collection in Console`, path, response.body, undefined, true)
				: "",
			inventoryValuesTable([
				["Listener", mode ?? "Unreported"],
				["Port", port],
				["Port ranges", ranges],
				["Configuration", disabled ? "Disabled" : undefined],
				[
					"Domains",
					domains?.length
						? text(domains.join(", "))
						: Array.isArray(spec.domains) && !spec.domains.length
							? "None configured"
							: "Unreported",
				],
				["TLS policy", text(tlsPolicy)],
				["Hash policy", isUdp ? (text(hashPolicy) ?? "Unreported") : undefined],
				["Idle timeout", idleTimeout === undefined ? undefined : `${idleTimeout} ms`],
			]),
			hasClusters ? "### Origin pools and clusters" : "### Origin pools",
			backends.length ? inventoryDocumentTable(backendHeaders, backendRows) : "No backend references were verified.",
			coverage,
		]),
		consoleLinks,
		...(analyze && {
			analyze: (analysisSignal: AbortSignal) =>
				analyzeInventoryFacts(`${protocol} Load Balancer`, facts, coverage, analyze, checkCurrent, analysisSignal),
		}),
	};
}
