import { apiFields } from "../tools/xcsh-api-presentation";
import {
	checkInventoryResponse,
	type InventorySubject,
	inventoryTenantMatches,
	scopedInventoryItem,
} from "./console-inventory";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import {
	type InventoryDocumentText,
	inventoryDocumentTable,
	joinInventorySections,
} from "./inventory-resource-document";
import type { XCSHApiClient } from "./xcsh-api-client";

type Client = Pick<XCSHApiClient, "readLocalStatusSites" | "readHealthCheckStatusAtSite">;

export async function healthCheckSites(client: Client, scope: InventorySubject, signal: AbortSignal) {
	const response = await client.readLocalStatusSites(signal);
	signal.throwIfAborted();
	checkInventoryResponse(response.status);
	const body = apiFields(response.body);
	if (
		response.invalidBody ||
		!body ||
		!inventoryTenantMatches(scope, body.tenant) ||
		(body.items !== null && !Array.isArray(body.items))
	)
		throw new Error("XC returned an invalid site collection.");
	return new Map(
		(body.items ?? []).flatMap((item: unknown) => {
			const fields = apiFields(item);
			const metadata = apiFields(fields?.metadata);
			const type = apiFields(fields?.get_spec)?.site_type;
			if ((fields?.namespace ?? metadata?.namespace) !== "system") return [];
			if (type !== "REGIONAL_EDGE" && type !== "CUSTOMER_EDGE") return [];
			if (type === "REGIONAL_EDGE" && (fields?.tenant ?? metadata?.tenant) !== "ves-io") return [];
			// Regional Edges in the system catalog are owned by the XC platform.
			const site = scopedInventoryItem(
				item,
				type === "REGIONAL_EDGE" ? { namespace: "system", tenant: "ves-io" } : { ...scope, namespace: "system" },
			);
			return site?.namespace === "system" && isInventoryObjectName(site.name) ? [[site.name, type] as const] : [];
		}),
	);
}

export async function readHealthCheckLocalStatus(
	client: Client,
	name: string,
	site: string,
	scope: InventorySubject & { namespace: string },
	text: InventoryDocumentText,
	checkCurrent: () => void,
	signal: AbortSignal,
): Promise<string> {
	const heading = `### Local Status · ${text(site) ?? "Site"}`;
	const sites = await healthCheckSites(client, scope, signal);
	checkCurrent();
	signal.throwIfAborted();
	const type = sites.get(site);
	if (!type) return joinInventorySections([heading, "XC could not verify this site in the active context."]);
	const response = await client.readHealthCheckStatusAtSite(scope.namespace, name, site, type, signal);
	checkCurrent();
	signal.throwIfAborted();
	const body = apiFields(response.body);
	const code = apiFields(body?.error)?.code;
	if (
		response.status !== 200 ||
		response.invalidBody ||
		(code && code !== "EOK") ||
		!body ||
		!Array.isArray(body.conditions)
	)
		return joinInventorySections([heading, "XC could not read Local Status at this site."]);
	const groups = new Map<string, { type: string; result: string; count: number }>();
	let latest = 0;
	for (const value of body.conditions) {
		const condition = apiFields(value);
		const type = text(condition?.type);
		const status = text(condition?.status);
		const reason = text(condition?.reason);
		if (!type || !status) continue;
		const result = reason && reason.toLowerCase() !== status.toLowerCase() ? `${status} · ${reason}` : status;
		const key = JSON.stringify([type, result]);
		const group = groups.get(key) ?? { type, result, count: 0 };
		group.count++;
		groups.set(key, group);
		const at = typeof condition?.last_update_time === "string" ? Date.parse(condition.last_update_time) : NaN;
		if (at > latest) latest = at;
	}
	return joinInventorySections([
		heading,
		groups.size
			? inventoryDocumentTable(
					["Condition", "Result", "Reports"],
					[...groups.values()]
						.sort((a, b) => a.type.localeCompare(b.type) || a.result.localeCompare(b.result))
						.map(group => [group.type, group.result, String(group.count)]),
				)
			: "XC returned no conditions for this site.",
		latest ? `Latest update · ${new Date(latest).toISOString()}` : "",
	]);
}
