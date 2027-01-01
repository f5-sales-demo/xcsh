import type { ConsoleAccess } from "../../internal-urls/console-link-types";
import { consoleInventoryRoutes, namedInventoryItem, scopedInventoryCollection } from "../console-inventory";
import { isInventoryObjectName } from "../http-load-balancer-inventory";
import { type XCSHApiClient, XCSHApiError } from "../xcsh-api-client";
import { isNamespaceName } from "../xcsh-namespace";
import type { SurveyFixture } from "./survey-queue";

export const NAMESPACE_DETAIL_TEMPLATE = "/web/workspaces/administration/personal-management/namespaces/{name}";
const virtualSiteDetail = "/web/workspaces/distributed-apps/namespaces/default/applications/virtual_sites/{name}";
const virtualSiteSubviews = new Set([
	"config_map",
	"crds",
	"cron_job",
	"custom_resources",
	"daemon_set",
	"deployment",
	"job",
	"persistent_volume_claim",
	"pod",
	"replica_set",
	"secret",
	"service",
	"service_account",
	"site_map",
	"stateful_set",
]);

export function virtualSiteSubview(template: string): string | undefined {
	if (template === virtualSiteDetail) return "";
	const prefix = virtualSiteDetail + "/";
	if (!template.startsWith(prefix)) return;
	const subview = template.slice(prefix.length);
	return virtualSiteSubviews.has(subview) ? subview : undefined;
}

type ObjectBinding =
	| { outcome: "verified"; fixture: SurveyFixture }
	| { outcome: "unverified" }
	| { outcome: "rate-limited"; retryAt: number };

export async function qualifyNamespaceDetail(
	client: Pick<XCSHApiClient, "readNamespace">,
	names: ReadonlySet<string>,
	tenantId: string,
	signal: AbortSignal,
): Promise<ObjectBinding> {
	const ordered = [...names].filter(isNamespaceName).sort();
	if (names.has("default")) {
		const index = ordered.indexOf("default");
		if (index > 0) ordered.unshift(ordered.splice(index, 1)[0]!);
	}
	for (const name of ordered.slice(0, 3)) {
		try {
			signal.throwIfAborted();
			const details = await client.readNamespace(name, signal, tenantId);
			if (details?.metadata.name === name) return { outcome: "verified", fixture: { name, namespace: name } };
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof XCSHApiError && error.status === 429)
				return { outcome: "rate-limited", retryAt: Date.now() + 1000 };
		}
	}
	return { outcome: "unverified" };
}

export async function qualifyVirtualSiteDetail(
	client: Pick<XCSHApiClient, "readConsoleInventory" | "readTenantVirtualSite">,
	mode: ConsoleAccess,
	names: ReadonlySet<string>,
	tenant: string,
	tenantId: string,
	signal: AbortSignal,
): Promise<ObjectBinding> {
	const collection = consoleInventoryRoutes().find(
		route =>
			route.scope.kind === "namespace" &&
			route.reader?.kind === "collection" &&
			route.reader.path === "/api/config/namespaces/{namespace}/virtual_sites" &&
			route.reader.modes.includes(mode),
	);
	if (!collection || !names.has("default")) return { outcome: "unverified" };
	try {
		const response = await client.readConsoleInventory(collection.id, "default", signal);
		const rateLimited = (reply: typeof response): ObjectBinding | undefined => {
			if (reply.status !== 429) return;
			const header = reply.retryAfter;
			const seconds = header && /^\d+$/.test(header) ? Number(header) * 1000 : NaN;
			const date = header ? Date.parse(header) : NaN;
			return {
				outcome: "rate-limited",
				retryAt: Math.max(Date.now() + 1000, Number.isFinite(seconds) ? Date.now() + seconds : date || 0),
			};
		};
		const delayed = rateLimited(response);
		if (delayed) return delayed;
		for (const namespace of ["default", "shared"]) {
			if (!names.has(namespace)) continue;
			const scope = { tenant, tenantId, namespace };
			const rows = scopedInventoryCollection(response, scope, signal);
			const candidates = rows.verified
				.filter(
					row =>
						isInventoryObjectName(row.name) &&
						(namespace === "default" ||
							((row.item.namespace ?? row.metadata?.namespace) === "shared" &&
								[row.item.tenant, row.metadata?.tenant, row.systemMetadata?.tenant].some(
									owner => owner === tenantId || owner === tenant,
								))),
				)
				.sort((left, right) => left.name.localeCompare(right.name));
			for (const row of candidates.slice(0, 3)) {
				const detail = await client.readTenantVirtualSite(namespace, row.name, signal);
				const delayed = rateLimited(detail);
				if (delayed) return delayed;
				try {
					if (namedInventoryItem(detail, scope, row.name))
						return { outcome: "verified", fixture: { namespace, name: row.name } };
				} catch {
					signal.throwIfAborted();
				}
			}
		}
	} catch {
		signal.throwIfAborted();
	}
	return { outcome: "unverified" };
}
