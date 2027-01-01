import type { ConsoleAccess } from "../../internal-urls/console-link-types";
import { consoleNamedInventoryMappings } from "../../internal-urls/console-links";
import { apiFields, hasContinuation } from "../../tools/xcsh-api-presentation";
import {
	consoleInventoryRoutes,
	type InventorySubject,
	inventoryTenantMatches,
	isInventoryNameForRoute,
	namedInventoryItem,
	scopedInventoryCollection,
} from "../console-inventory";
import { isInventoryObjectName } from "../http-load-balancer-inventory";
import type { XCSHApiClient } from "../xcsh-api-client";
import { retryAfterMs, type SurveyCatalog, type SurveyFixtures, type SurveyResult } from "./survey-queue";

export async function qualifyCdnPerformanceFixture(
	client: Pick<XCSHApiClient, "readCdnDistributionInventory">,
	subject: InventorySubject & { namespace: string },
	signal: AbortSignal,
): Promise<{ fixture: { name: string; namespace: string } } | { result: SurveyResult }> {
	const failure = (response: { status: number; retryAfter?: string }) => {
		if (response.status === 429) {
			const wait = Math.max(1000, retryAfterMs(response.retryAfter, 0));
			return { result: { outcome: "rate-limited", retryAt: Date.now() + wait } } as const;
		}
		if (response.status === 401 || response.status === 403) return { result: { outcome: "access-denied" } } as const;
	};
	const inconclusive = { result: { outcome: "inconclusive" } } as const;
	try {
		const list = await client.readCdnDistributionInventory(subject.namespace, signal);
		const rejected = failure(list);
		if (rejected) return rejected;
		const collection = scopedInventoryCollection(list, subject, signal);
		if (!collection.incomplete && collection.verified.length === 0)
			return { result: { outcome: "fixture-unavailable" } };
		const names = collection.verified
			.map(row => row.name)
			.filter(isInventoryObjectName)
			.sort();
		for (const name of names.slice(0, 3)) {
			const detail = await client.readCdnDistributionInventory(subject.namespace, signal, name);
			const rejected = failure(detail);
			if (rejected) return rejected;
			if (namedInventoryItem(detail, subject, name)) return { fixture: { name, namespace: subject.namespace } };
		}
	} catch {
		signal.throwIfAborted();
	}
	return inconclusive;
}

type FixtureClient = Pick<
	XCSHApiClient,
	"readConsoleInventory" | "readConsoleInventoryObject" | "readHttpLoadBalancerInventory"
>;
type Outcome =
	| "existing"
	| "verified"
	| "reader-unavailable"
	| "access-denied"
	| "empty"
	| "list-unverified"
	| "subject-unconfirmed";

export class SurveyFixtureRateLimited extends Error {}

function collectionReaders(mode: ConsoleAccess) {
	const routes = new Map(consoleInventoryRoutes().map(route => [route.id, route]));
	const readers = new Map<string, Map<string, NonNullable<ReturnType<typeof routes.get>>>>();
	for (const [path, kind, , , listIds] of consoleNamedInventoryMappings()) {
		for (const id of listIds) {
			const route = routes.get(id);
			if (
				route?.scope.kind !== "namespace" ||
				route.reader?.kind !== "collection" ||
				route.reader.path !== path ||
				!route.reader.modes.includes(mode)
			)
				continue;
			const sameKind = readers.get(kind) ?? new Map();
			if (!sameKind.has(path)) sameKind.set(path, route);
			readers.set(kind, sameKind);
		}
	}
	return readers;
}

export const PROTECTED_DOMAIN_DRAWER =
	"/web/workspaces/client-side-defense/namespaces/{ns}/manage/configuration(overlay:object-editor;mode=view;name={name};namespace={ns};objectType=protected_domain)";

export async function confirmProtectedDomainIdentityBoundary(
	client: Pick<XCSHApiClient, "readConsoleInventory">,
	mode: ConsoleAccess,
	subject: InventorySubject & { namespace: "default" },
	signal: AbortSignal,
) {
	const readers = collectionReaders(mode).get("protected_domain");
	const route = readers?.size === 1 ? readers.values().next().value : undefined;
	if (
		route?.reader?.kind !== "collection" ||
		route.reader.path !== "/api/shape/csd/namespaces/{namespace}/protected_domains"
	)
		return;
	let initialRows: number | undefined;
	try {
		for (const phase of ["initial", "replay"]) {
			const response = await client.readConsoleInventory(route.id, subject.namespace, signal);
			signal.throwIfAborted();
			if (response.status === 429)
				return {
					outcome: "rate-limited" as const,
					retryAt: Date.now() + Math.max(1000, retryAfterMs(response.retryAfter, 0)),
				};
			if (response.status === 401 || response.status === 403) return { outcome: "access-denied" as const };
			const body = apiFields(response.body);
			if (
				response.status !== 200 ||
				response.invalidBody ||
				!body ||
				!Array.isArray(body.items) ||
				!inventoryTenantMatches(subject, body.tenant) ||
				(body.namespace != null && body.namespace !== subject.namespace) ||
				hasContinuation(body) ||
				(body.next != null && body.next !== "") ||
				body.has_more === true ||
				body.partial === true ||
				(body.total_count != null && body.total_count !== body.items.length) ||
				(body.errors != null && (!Array.isArray(body.errors) || body.errors.length > 0))
			)
				return;
			const blank = body.items.every(value => {
				const row = apiFields(value);
				const metadata = apiFields(row?.metadata);
				const system = apiFields(row?.system_metadata);
				const tenants = [row?.tenant, metadata?.tenant, system?.tenant].map(id => (id === "" ? undefined : id));
				return (
					row?.name === "" &&
					row.namespace === "" &&
					(metadata?.name == null || metadata.name === "") &&
					(metadata?.namespace == null || metadata.namespace === "") &&
					(system?.name == null || system.name === "") &&
					(system?.namespace == null || system.namespace === "") &&
					inventoryTenantMatches(subject, ...tenants)
				);
			});
			if (!blank) return;
			if (phase === "initial") initialRows = body.items.length;
			else if (initialRows === body.items.length)
				return {
					outcome: initialRows === 0 ? ("fixture-unavailable" as const) : ("policy-blocked" as const),
					initialRows,
					replayRows: body.items.length,
				};
		}
	} catch {
		signal.throwIfAborted();
	}
}

export async function prepareSurveyFixtures(
	client: FixtureClient,
	catalog: Pick<SurveyCatalog, "routes">,
	mode: ConsoleAccess,
	subject: InventorySubject & { namespace: string },
	prior: SurveyFixtures,
	signal: AbortSignal,
) {
	const available = collectionReaders(mode);
	const kinds = new Set<string>();
	for (const [template, route] of catalog.routes) {
		if (!template.includes("/namespaces/{ns}") || (!route.object_view && !template.includes("{name}"))) continue;
		const kind = route.kinds.length === 1 ? route.kinds[0] : /;objectType=([\w.-]+)\)$/.exec(template)?.[1];
		if (kind) kinds.add(kind);
	}
	const fixtures = { ...prior };
	const outcomes: Partial<Record<Outcome, number>> = {};
	const record = (outcome: Outcome) => {
		outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
	};
	for (const kind of [...kinds].sort()) {
		signal.throwIfAborted();
		const key = `${subject.namespace}:${kind}`;
		if (fixtures[key]?.namespace === subject.namespace || fixtures[kind]?.namespace === subject.namespace) {
			record("existing");
			continue;
		}
		const readers = available.get(kind);
		const route = readers?.size === 1 ? readers.values().next().value : undefined;
		const loadBalancer = kind === "http_loadbalancer";
		if (!route && !loadBalancer) {
			record("reader-unavailable");
			continue;
		}
		const response = loadBalancer
			? await client.readHttpLoadBalancerInventory(subject.namespace, {}, crypto.randomUUID(), signal)
			: await client.readConsoleInventory(route!.id, subject.namespace, signal);
		if (response.status === 429) throw new SurveyFixtureRateLimited();
		if (response.status === 401 || response.status === 403) {
			record("access-denied");
			continue;
		}
		let collection: ReturnType<typeof scopedInventoryCollection>;
		try {
			collection = scopedInventoryCollection(response, subject, signal);
		} catch (_) {
			signal.throwIfAborted();
			record("list-unverified");
			continue;
		}
		const names = collection.verified
			.map(row => row.name)
			.filter(name => (loadBalancer ? isInventoryObjectName(name) : isInventoryNameForRoute(route, name)))
			.sort();
		if (!names.length) {
			record(collection.incomplete || collection.verified.length ? "list-unverified" : "empty");
			continue;
		}
		for (const name of names.slice(0, 3)) {
			const detail = loadBalancer
				? await client.readHttpLoadBalancerInventory(subject.namespace, { name }, crypto.randomUUID(), signal)
				: await client.readConsoleInventoryObject(route!.id, subject.namespace, name, signal);
			if (detail.status === 429) throw new SurveyFixtureRateLimited();
			if (detail.status === 404) continue;
			try {
				if (namedInventoryItem(detail, subject, name)) {
					fixtures[key] = { name, namespace: subject.namespace };
					break;
				}
			} catch (_) {
				signal.throwIfAborted();
				break;
			}
		}
		record(fixtures[key]?.namespace === subject.namespace ? "verified" : "subject-unconfirmed");
	}
	return { fixtures, outcomes };
}
