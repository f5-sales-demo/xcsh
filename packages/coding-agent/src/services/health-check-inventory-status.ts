import { apiFields } from "../tools/xcsh-api-presentation";
import {
	type InventorySubject,
	inventoryTenantMatches,
	namedInventoryItem,
	scopedInventoryCollection,
} from "./console-inventory";
import {
	healthCheckReference,
	healthChecksBySite,
	objectList,
	readReportedSiteChecks,
	type SiteHealthReport,
	siteReportLimit,
} from "./health-check-site-reports";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import { type InventoryDocumentText, joinInventorySections } from "./inventory-resource-document";
import type { XCSHApiClient } from "./xcsh-api-client";
import { isNamespaceName } from "./xcsh-namespace";

type Client = Pick<XCSHApiClient, "readOriginPoolChildCollection" | "readNamespaceInventory">;
type Check = NonNullable<ReturnType<typeof namedInventoryItem>>;
type Scope = InventorySubject & { namespace: string };
type Endpoint = {
	name: string;
	namespace: string;
	refUid: unknown;
	owner?: Record<string, unknown>;
};

const namespaceLimit = 64;
const endpointLimit = 32;
const concurrency = 4;

export async function readHealthCheckSiteSummary(
	client: Client,
	check: Check,
	scope: Scope,
	text: InventoryDocumentText,
	checkCurrent: () => void,
	signal: AbortSignal,
): Promise<string> {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
	const available = () => {
		checkCurrent();
		signal.throwIfAborted();
	};
	const namespaces = new Set([scope.namespace]);
	let partial = false;
	for (const ref of objectList(check.item.referring_objects)) {
		if (
			(ref.kind === "cluster" || ref.kind === "origin_pool") &&
			typeof ref.namespace === "string" &&
			isNamespaceName(ref.namespace) &&
			inventoryTenantMatches(scope, ref.tenant)
		)
			namespaces.add(ref.namespace);
	}
	if (scope.namespace === "shared") {
		const inventory = await client.readNamespaceInventory(deadline).catch(() => undefined);
		available();
		if (inventory && inventoryTenantMatches(scope, inventory.tenantId)) {
			for (const namespace of inventory.names) namespaces.add(namespace);
		} else {
			partial = true;
		}
	}
	const allowedNamespaces = [...namespaces].slice(0, namespaceLimit);
	const endpoints = new Map<string, Endpoint>();
	const wantedCheck = (ref: Record<string, unknown>, sourceScope: Scope) =>
		(ref.kind == null || ref.kind === "healthcheck") &&
		healthCheckReference(ref, sourceScope) ===
			(sourceScope.namespace === scope.namespace ? check.name : scope.namespace + "/" + check.name) &&
		(!ref.uid || ref.uid === check.systemMetadata?.uid);

	async function readBatches<T>(values: readonly T[], read: (value: T) => Promise<void>) {
		for (let offset = 0; offset < values.length && !deadline.aborted; offset += concurrency) {
			available();
			const results = await Promise.allSettled(values.slice(offset, offset + concurrency).map(read));
			available();
			partial ||= results.some(result => result.status === "rejected");
		}
		partial ||= deadline.aborted;
	}

	await readBatches(allowedNamespaces, async namespace => {
		const local = { ...scope, namespace };
		const response = await client.readOriginPoolChildCollection("clusters", namespace, undefined, deadline, {
			spec: true,
		});
		available();
		const { verified, incomplete } = scopedInventoryCollection(response, local, deadline, value => {
			const item = apiFields(value);
			const reportedNamespace = item?.namespace ?? apiFields(item?.metadata)?.namespace;
			// The cluster list can include shared objects from another namespace.
			return reportedNamespace == null || reportedNamespace === namespace;
		});
		partial ||= incomplete;
		for (const { item, systemMetadata } of verified) {
			const spec = apiFields(item.get_spec);
			if (!spec) {
				partial = true;
				continue;
			}
			if (!objectList(spec.health_checks).some(ref => wantedCheck(ref, local))) continue;
			const owner = apiFields(item.owner_view ?? systemMetadata?.owner_view);
			for (const ref of objectList(spec.endpoints)) {
				const endpointNamespace = ref.namespace || namespace;
				if (
					ref.kind !== "endpoint" ||
					!isInventoryObjectName(ref.name) ||
					typeof endpointNamespace !== "string" ||
					!isNamespaceName(endpointNamespace) ||
					!inventoryTenantMatches(scope, ref.tenant || undefined)
				) {
					partial = true;
					continue;
				}
				const key = endpointNamespace + "/" + ref.name;
				if (endpoints.has(key)) continue;
				if (endpoints.size >= endpointLimit) {
					partial = true;
					break;
				}
				endpoints.set(key, {
					name: ref.name,
					namespace: endpointNamespace,
					refUid: ref.uid,
					owner: owner?.kind === "origin_pool" ? owner : undefined,
				});
			}
		}
	});
	partial ||= namespaces.size > namespaceLimit;

	const reports: SiteHealthReport[] = [];
	let latest = 0;
	await readBatches([...endpoints.values()], async ({ name, namespace, refUid, owner }) => {
		const local = { ...scope, namespace };
		const response = await client.readOriginPoolChildCollection("endpoints", namespace, name, deadline);
		available();
		const endpoint = namedInventoryItem(response, local, name);
		const actualOwner = apiFields(endpoint?.systemMetadata?.owner_view);
		if (
			!endpoint ||
			(refUid && endpoint.systemMetadata?.uid !== refUid) ||
			(owner &&
				(!owner.uid ||
					actualOwner?.kind !== "origin_pool" ||
					actualOwner.name !== owner.name ||
					actualOwner.namespace !== owner.namespace ||
					actualOwner.uid !== owner.uid))
		) {
			partial = true;
			return;
		}
		let versionsSeen = 0;
		for (const report of objectList(endpoint.item.status)) {
			const stale = apiFields(report.metadata)?.vtrp_stale === true;
			for (const version of objectList(report.ver_status)) {
				if (++versionsSeen > siteReportLimit) {
					partial = true;
					return;
				}
				const site = text(version.site);
				if (!site) continue;
				const { checks, checksPartial } = readReportedSiteChecks(version, local, text, ref =>
					wantedCheck(ref, local),
				);
				if (!checks.length) {
					partial ||= checksPartial;
					continue;
				}
				if (!stale) for (const result of checks) if (result.updatedAt > latest) latest = result.updatedAt;
				reports.push({
					site,
					stale,
					checks: checks.map(result => ({ ...result, name: check.name })),
					checksPartial,
				});
			}
		}
	});
	available();
	const summary = healthChecksBySite(reports, new Set([check.name]), text, partial)?.markdown;
	return joinInventorySections([
		summary ?? "",
		latest ? "Latest check update · " + new Date(latest).toISOString() : "",
		partial ? "Partial site coverage. Some probe reports or their sources could not be verified." : "",
	]);
}
