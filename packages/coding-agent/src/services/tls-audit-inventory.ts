import { type ResourceClient, toManifest } from "@f5-sales-demo/pi-resource-management";
import { kindResolver } from "@f5-sales-demo/xcsh-f5-core";
import {
	auditEndpoint,
	auditListenerConfiguration,
	type ListenerMode,
	type LiveAudit,
	maxTlsAuditTargets,
	parseAuditEndpoint,
	resourceName,
	type Tls13Policy,
} from "./tls-audit";

export type InventoryIntent = "list" | "assess" | "verify-public" | "verify-all" | "remaining" | "continue";

export interface InventoryListener {
	name: string;
	listener: ListenerMode;
	policy?: string;
	tls13: Tls13Policy;
	publicVip?: boolean;
	endpoint?: string;
	gap?: string;
}

export interface InventoryAudit {
	namespace: string;
	coverage: "observed" | "partial" | "unavailable";
	entries: InventoryListener[];
	gaps: string[];
}

type InventoryTarget = { name: string; endpoint: string };

export interface InventoryProbeBatch {
	publicOnly: boolean;
	targets: InventoryTarget[];
	remaining: InventoryTarget[];
	gaps: string[];
}

export function unavailableInventory(namespace: string, gap: string): InventoryAudit {
	return { namespace, coverage: "unavailable", entries: [], gaps: [gap] };
}

export async function auditInventory(
	client: Pick<ResourceClient, "get">,
	namespace: string,
	signal: AbortSignal,
	cancellation?: AbortSignal,
): Promise<InventoryAudit> {
	const kind = kindResolver.resolveKind("http_loadbalancer");
	const result = await client.get(kind, undefined, namespace);
	cancellation?.throwIfAborted();
	if (!result.items)
		return unavailableInventory(
			namespace,
			`HTTP load balancer list failed (${result.error?.kind ?? "unavailable"}).`,
		);

	const gaps: string[] = [];
	const names = new Set<string>();
	if (result.listIncomplete) gaps.push("The XC inventory response was incomplete.");
	for (const item of result.items) {
		const { metadata } = toManifest(item ?? {}, "http_loadbalancer");
		const name = metadata.name ?? item?.name;
		const itemNamespace = metadata.namespace ?? item?.namespace;
		if (!resourceName(name) || (itemNamespace != null && itemNamespace !== namespace)) {
			if (!gaps.includes("Skipped entries without a valid identity in the active namespace."))
				gaps.push("Skipped entries without a valid identity in the active namespace.");
		} else {
			names.add(name);
		}
	}
	const entries: InventoryListener[] = [];
	const read = async (name: string): Promise<InventoryListener> => {
		const failure = (gap: string): InventoryListener => ({ name, listener: "unknown", tls13: "unknown", gap });
		if (signal.aborted) return failure("Configuration read deadline reached.");
		const result = await client.get(kind, name, namespace);
		if (!result.resource) return failure(`Configuration read failed (${result.error?.kind ?? "unavailable"}).`);
		const { metadata, spec } = toManifest(result.resource, "http_loadbalancer");
		if (metadata.name !== name || metadata.namespace !== namespace)
			return failure("Configuration response did not confirm this load balancer's identity.");
		const { mode, effectivePolicy, configuredEndpoint } = auditListenerConfiguration(spec, namespace);
		const disabled = metadata.disable === true;
		const publicVip = spec.advertise_on_public_default_vip != null || spec.advertise_on_public != null;
		return {
			name,
			listener: mode,
			...effectivePolicy,
			publicVip,
			endpoint: disabled ? undefined : configuredEndpoint,
			gap: disabled
				? "Load balancer disabled in configuration."
				: mode === "unknown"
					? "Listener type unavailable."
					: mode !== "http" && !configuredEndpoint
						? "Select a concrete HTTPS hostname and port for live verification."
						: undefined,
		};
	};
	const orderedNames = [...names].sort();
	for (let start = 0; start < orderedNames.length; start += 8) {
		entries.push(...(await Promise.all(orderedNames.slice(start, start + 8).map(read))));
		cancellation?.throwIfAborted();
	}
	const coverage =
		gaps.length || entries.some(entry => entry.listener === "unknown" || entry.tls13 === "unknown")
			? "partial"
			: "observed";
	return { namespace, coverage, entries, gaps };
}

export function planInventoryProbes(
	inventory: InventoryAudit,
	publicOnly: boolean,
	pending?: InventoryTarget[],
): InventoryProbeBatch {
	const eligible = inventory.entries.flatMap(({ name, endpoint, listener, publicVip }) =>
		endpoint && (listener === "https" || listener === "https_auto_cert") && (!publicOnly || publicVip)
			? [{ name, endpoint }]
			: [],
	);
	const eligibleKeys = new Set(eligible.map(({ name, endpoint }) => `${name}/${endpoint}`));
	const current = pending ?? eligible;
	const gaps: string[] = [];
	const targets = current.filter(({ name, endpoint }) => {
		if (eligibleKeys.has(`${name}/${endpoint}`)) return true;
		gaps.push(`${name} was removed or its listener scope changed. Select its current endpoint explicitly.`);
		return false;
	});
	return {
		publicOnly,
		targets: targets.slice(0, maxTlsAuditTargets),
		remaining: targets.slice(maxTlsAuditTargets),
		gaps,
	};
}

export async function probeInventoryBatch(
	batch: InventoryProbeBatch,
	signal: AbortSignal,
	headers: boolean,
): Promise<LiveAudit[]> {
	const results: LiveAudit[] = [];
	for (let start = 0; start < batch.targets.length; start += 3) {
		signal.throwIfAborted();
		const wave = await Promise.all(
			batch.targets
				.slice(start, start + 3)
				.map(({ name, endpoint }) =>
					auditEndpoint(
						parseAuditEndpoint(endpoint),
						"Client to listener",
						headers,
						AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
						signal,
					).then(live => ({ ...live, resource: name })),
				),
		);
		results.push(...wave);
	}
	return results;
}
