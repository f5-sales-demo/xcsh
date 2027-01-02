import type { ConsoleAccess } from "../../internal-urls/console-link-types";
import { apiFields } from "../../tools/xcsh-api-presentation";
import { consoleInventoryRoutes, namedInventoryItem, scopedInventoryCollection } from "../console-inventory";
import { isInventoryObjectName } from "../http-load-balancer-inventory";
import { type XCSHApiClient, XCSHApiError } from "../xcsh-api-client";
import { isNamespaceName } from "../xcsh-namespace";
import type { SurveyFixture } from "./survey-queue";

export function isNamespaceAlertPoliciesDrawer(path: string): boolean {
	return /\/alert_config\/active_alert_policies\(overlay:object-editor;mode=view;name=[\w{}.-]+;namespace=[\w{}.-]+;objectType=namespace\)$/.test(
		path,
	);
}

export const SUPPORT_DETAIL_TEMPLATE = "/web/workspaces/administration/support/requests/{name}";
export const NAMESPACE_DETAIL_TEMPLATE = "/web/workspaces/administration/personal-management/namespaces/{name}";
const virtualSiteCollection = "/web/workspaces/distributed-apps/namespaces/default/applications/virtual_sites";
const virtualSiteDetail = virtualSiteCollection + "/{name}";
const virtualSiteSubviews = new Map([
	["config_map", ["config maps", "configmaps", "config map"]],
	["crds", ["crds"]],
	["cron_job", ["cron jobs"]],
	["custom_resources", ["custom resources"]],
	["daemon_set", ["daemon sets"]],
	["deployment", ["deployments"]],
	["job", ["jobs"]],
	["persistent_volume_claim", ["pvcs", "persistent volume claims"]],
	["pod", ["pods"]],
	["replica_set", ["replica sets"]],
	["secret", ["secrets"]],
	["service", ["services"]],
	["service_account", ["service accounts"]],
	["site_map", ["site map"]],
	["stateful_set", ["stateful sets"]],
]);

export function virtualSiteTabSubview(label: string): string | undefined {
	for (const [view, titles] of virtualSiteSubviews) {
		if (titles.some(title => label === title || label === `${title} ${title}`)) return view;
	}
	return undefined;
}

export function virtualSiteSubview(template: string): string | undefined {
	if (template === virtualSiteDetail) return "";
	const prefix = virtualSiteDetail + "/";
	if (!template.startsWith(prefix)) return;
	const subview = template.slice(prefix.length);
	return virtualSiteSubviews.has(subview) ? subview : undefined;
}

export function isScopedVirtualSiteTemplate(template: string): boolean {
	const route = "/web/workspaces/distributed-apps/namespaces/{ns}/applications/virtual_sites";
	if (!template.startsWith(route)) return false;
	const drawer = "(overlay:object-editor;mode=view;name={name};namespace={ns};objectType=virtual_site)";
	return (
		template === route + drawer ||
		virtualSiteSubview(virtualSiteCollection + template.slice(route.length)) !== undefined
	);
}

export function virtualSiteView(path: string) {
	const match =
		/^(\/web\/workspaces\/distributed-apps\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/applications\/virtual_sites)\/([^/]+)(?:\/([a-z_]+))?$/.exec(
			path,
		);
	if (!match) return;
	const [, collection, namespace, name, subview] = match;
	if (!name || !isInventoryObjectName(name) || (subview && !virtualSiteSubviews.has(subview))) return;
	if (namespace !== "default" && subview && subview !== "site_map" && subview !== "config_map") return;
	return { collection: collection!, namespace: namespace!, name, subview, base: collection + "/" + name };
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
			return { outcome: "rate-limited", retryAt: fixtureRetryAt(reply.retryAfter) };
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

const supportApi = "/api/web/namespaces/system";

export function supportDetailReadPath(mode: ConsoleAccess, name: string): string | undefined {
	if (!/^[\w.-]{1,128}$/.test(name) || name === "." || name === "..") return;
	const collection = mode === "direct" ? "/customer_supports/" : "/managed_client/customer_supports/";
	return supportApi + collection + name;
}

export async function qualifySupportDetail(
	client: Pick<XCSHApiClient, "readSupport">,
	mode: ConsoleAccess,
	tenant: string,
	tenantId: string,
	signal: AbortSignal,
): Promise<ObjectBinding> {
	const scope = mode === "direct" ? "/admin" : "/managed_client";
	const authorities = (item: Record<string, unknown>) =>
		[item.tenant, apiFields(item.metadata)?.tenant, apiFields(item.system_metadata)?.tenant].filter(
			value => value != null,
		);
	const owned = (authorities: unknown[]) => authorities.every(owner => owner === tenant || owner === tenantId);
	try {
		const list = await client.readSupport(supportApi + scope + "/customer_supports?report_fields=spec", signal);
		if (list.status === 429) return { outcome: "rate-limited", retryAt: fixtureRetryAt(list.retryAfter) };
		const body = apiFields(list.body);
		if (list.status !== 200 || list.invalidBody || !Array.isArray(body?.items) || !owned(authorities(body)))
			return { outcome: "unverified" };
		const candidates = body.items.flatMap(value => {
			const row = apiFields(value);
			if (!row) return [];
			const evidence = [...authorities(body), ...authorities(row)];
			const id = apiFields(row.get_spec)?.tp_id;
			if (!evidence.length || !owned(evidence) || typeof id !== "string") return [];
			const path = supportDetailReadPath(mode, id);
			return path ? [{ id, path, objectName: row.name ?? apiFields(row.metadata)?.name }] : [];
		});
		for (const candidate of candidates.slice(0, 3)) {
			const detail = await client.readSupport(candidate.path, signal);
			if (detail.status === 429) return { outcome: "rate-limited", retryAt: fixtureRetryAt(detail.retryAfter) };
			const body = apiFields(detail.body);
			const spec = apiFields(body?.spec);
			if (detail.status !== 200 || detail.invalidBody || !body || !spec || !owned(authorities(body))) continue;
			if (
				spec.tp_id === candidate.id ||
				(spec.tp_id == null &&
					typeof candidate.objectName === "string" &&
					apiFields(body.metadata)?.name === candidate.objectName)
			)
				return { outcome: "verified", fixture: { namespace: "system", name: candidate.id } };
		}
	} catch {
		signal.throwIfAborted();
	}
	return { outcome: "unverified" };
}

function fixtureRetryAt(header: string | undefined) {
	const now = Date.now();
	const seconds = header && /^\d+$/.test(header) ? Number(header) * 1000 : NaN;
	const date = header ? Date.parse(header) : NaN;
	return Math.max(now + 1000, Number.isFinite(seconds) ? now + seconds : date || 0);
}
