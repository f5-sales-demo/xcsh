import { type ConsoleContext, consoleApiIdentity, resolveConsoleApiIdentity } from "../internal-urls/console-links";
import type { InventoryResourceDocument } from "../modes/components/artifact-destination";
import { apiFields } from "../tools/xcsh-api-presentation";
import { type InventorySubject, namedInventoryItem } from "./console-inventory";
import { InventoryReadError, isInventoryDns, isInventoryObjectName } from "./http-load-balancer-inventory";
import { type AnalyzeInventory, analyzeLoadBalancerFacts } from "./inventory-analysis";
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

export async function readTcpLoadBalancerResource(
	client: Pick<XCSHApiClient, "readOriginPoolInventoryObject">,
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
	const path = `${TCP_LOAD_BALANCER_COLLECTION_PATH.replace("{namespace}", namespace)}/${name}`;
	checkCurrent();
	signal.throwIfAborted();
	const response = await client.readOriginPoolInventoryObject("tcp", namespace, name, signal);
	checkCurrent();
	signal.throwIfAborted();
	const object = namedInventoryItem(response, scope, name);
	if (!object) return { markdown: `## ${text(title)}\n\nXC could not find this TCP load balancer.` };
	const identity = consoleApiIdentity(path, response.body);
	if (!identity) throw new InventoryReadError("XC could not verify the requested TCP load balancer identity.");

	const destination = resolveConsoleApiIdentity(console, identity);
	const hasObjectLink = destination?.type === "link";
	const { spec } = object;
	const listenerOptions = Object.entries(transportOptions).filter(([key]) => apiFields(spec[key]));
	const [key, mode] = listenerOptions.length === 1 ? listenerOptions[0]! : [];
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
	const { weights, incomplete } = loadBalancerPoolWeights("tcp", spec);
	const pools = weights.flatMap(weight => {
		const fields = apiFields(weight);
		const ref = referenceLocation(apiFields(fields?.pool), namespace, "origin_pool", scope);
		if (!ref || !isInventoryObjectName(ref.name)) return [];
		const weightValue = fields?.weight;
		const weightCell =
			typeof weightValue === "number" && Number.isSafeInteger(weightValue) && weightValue >= 0
				? text(weightValue)
				: undefined;
		return [[text(`${ref.namespace}/${ref.name}`), weightCell]];
	});
	const coverage =
		incomplete || pools.length !== weights.length || !mode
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
		origins: `${pools.length} origin pool references were verified in the configuration.`,
		...(tlsPolicy && { tls: `Configured TLS policy is ${tlsPolicy}.` }),
	};
	return {
		markdown: joinInventorySections([
			`## ${hasObjectLink ? link(title, path, response.body) : text(title)}`,
			destination?.type === "list"
				? link("Open the TCP Load Balancers collection in Console", path, response.body, undefined, true)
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
			]),
			"### Origin pools",
			pools.length
				? inventoryDocumentTable(["Origin pool", "Weight"], pools)
				: "No origin pool references were verified.",
			coverage,
		]),
		consoleLinks,
		...(analyze && {
			analyze: (analysisSignal: AbortSignal) =>
				analyzeLoadBalancerFacts("TCP Load Balancer", facts, coverage, analyze, analysisSignal),
		}),
	};
}
