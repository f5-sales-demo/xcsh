import { apiFields } from "../tools/xcsh-api-presentation";
import { type InventorySubject, inventoryTenantMatches, namedInventoryItem } from "./console-inventory";
import {
	healthChecksBySite,
	objectList,
	readReportedSiteChecks,
	type SiteHealthReport,
	siteReportLimit,
} from "./health-check-site-reports";
import { type HealthCheckUsage, referencesHealthCheck } from "./health-check-usage";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import { type InventoryDocumentText, joinInventorySections } from "./inventory-resource-document";
import type { XCSHApiClient } from "./xcsh-api-client";
import { isNamespaceName } from "./xcsh-namespace";

type Client = Pick<XCSHApiClient, "readOriginPoolChildCollection">;
type Check = NonNullable<ReturnType<typeof namedInventoryItem>>;
type Scope = InventorySubject & { namespace: string };
type Endpoint = {
	name: string;
	namespace: string;
	refUid: unknown;
	owner?: Record<string, unknown>;
};

const endpointLimit = 32;
const concurrency = 4;

export async function readHealthCheckSiteSummary(
	client: Client,
	check: Check,
	scope: Scope,
	usage: HealthCheckUsage,
	text: InventoryDocumentText,
	checkCurrent: () => void,
	signal: AbortSignal,
) {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
	const available = () => {
		checkCurrent();
		signal.throwIfAborted();
	};
	let partial = usage.incomplete.clusters;
	const endpoints = new Map<string, Endpoint>();
	for (const { namespace, spec, owner } of usage.resources.clusters) {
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

	const reports: SiteHealthReport[] = [];
	let latest = 0;
	const readEndpoint = async ({ name, namespace, refUid, owner }: Endpoint) => {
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
					referencesHealthCheck(ref, check, scope, namespace),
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
	};
	const targets = [...endpoints.values()];
	for (let offset = 0; offset < targets.length && !deadline.aborted; offset += concurrency) {
		available();
		const results = await Promise.allSettled(targets.slice(offset, offset + concurrency).map(readEndpoint));
		available();
		partial ||= results.some(result => result.status === "rejected");
	}
	available();
	partial ||= deadline.aborted;
	const summary = healthChecksBySite(reports, new Set([check.name]), text, partial);
	const priorities = new Map<string, number>();
	for (const { site, stale, checks } of reports) {
		if (stale || !isInventoryObjectName(site)) continue;
		const priority = checks.some(check => check.result === "Failing") ? 0 : 1;
		priorities.set(site, Math.min(priorities.get(site) ?? priority, priority));
	}
	return {
		markdown: joinInventorySections([
			summary?.markdown ?? "",
			latest ? "Latest check update · " + new Date(latest).toISOString() : "",
			partial ? "Partial site coverage. Some probe reports or their sources could not be verified." : "",
		]),
		probeReports: {
			partial,
			siteCounts: summary?.countsByCheck.get(check.name) ?? {},
			failureReasons: summary?.failureReasonsByCheck.get(check.name) ?? [],
		},
		sites: [...priorities].sort(([a, left], [b, right]) => left - right || a.localeCompare(b)).map(([site]) => site),
	};
}
