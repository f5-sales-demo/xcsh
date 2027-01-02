import type { ConsoleAccess } from "../../internal-urls/console-link-types";
import { consoleNamedInventoryMappings } from "../../internal-urls/console-links";
import { apiFields, hasContinuation } from "../../tools/xcsh-api-presentation";
import {
	consoleInventoryRoutes,
	type InventoryResponse,
	type InventorySubject,
	inventoryTenantMatches,
	isInventoryNameForRoute,
	namedInventoryItem,
	scopedInventoryCollection,
	scopedInventoryItem,
} from "../console-inventory";
import { isInventoryObjectName } from "../http-load-balancer-inventory";
import type { XCSHApiClient } from "../xcsh-api-client";
import {
	retryAfterMs,
	type SurveyCatalog,
	type SurveyFixture,
	type SurveyFixtures,
	type SurveyResult,
} from "./survey-queue";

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
	"readConsoleInventory" | "readConsoleInventoryObject" | "readHttpLoadBalancerInventory" | "readTenantVirtualSite"
>;
type Outcome =
	| "existing"
	| "verified"
	| "reader-unavailable"
	| "access-denied"
	| "empty"
	| "list-unverified"
	| "shared-ownership-boundary"
	| "subject-unconfirmed";

type FixtureQualification =
	| { outcome: "verified"; fixture: SurveyFixture }
	| { outcome: "shared-ownership-boundary"; initialRows: number; replayRows: number; foreignRows: number }
	| { outcome: Exclude<Outcome, "existing" | "verified" | "shared-ownership-boundary"> };

export class SurveyFixtureRateLimited extends Error {
	readonly retryAt: number;

	constructor(retryAfter?: string) {
		super("Namespace fixture qualification was rate limited.");
		this.retryAt = Date.now() + Math.max(1000, retryAfterMs(retryAfter, 0));
	}
}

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
	subject: InventorySubject & { namespace: string },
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
			const items = completeInventoryItems(response, subject);
			if (!items) return;
			const blank = items.every(value => {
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
			if (phase === "initial") initialRows = items.length;
			else if (initialRows === items.length)
				return {
					outcome: initialRows === 0 ? ("fixture-unavailable" as const) : ("policy-blocked" as const),
					initialRows,
					replayRows: items.length,
				};
		}
	} catch {
		signal.throwIfAborted();
	}
}

function completeInventoryItems(response: InventoryResponse, subject: InventorySubject) {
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
	return body.items;
}

function sharedVirtualSiteInventory(response: InventoryResponse, subject: InventorySubject) {
	const items = completeInventoryItems(response, subject);
	if (!items) return;
	const identities = new Set<string>();
	let foreignRows = 0;
	for (const value of items) {
		const item = apiFields(value);
		const metadata = apiFields(item?.metadata);
		const system = apiFields(item?.system_metadata);
		const owner = item?.tenant;
		const name = item?.name;
		if (
			item?.namespace !== "shared" ||
			typeof name !== "string" ||
			!isInventoryObjectName(name) ||
			typeof owner !== "string" ||
			!owner.trim()
		)
			return;
		const owned = inventoryTenantMatches(subject, owner);
		if (
			[metadata, system].some(
				fields =>
					(fields?.name != null && fields.name !== name) ||
					(fields?.namespace != null && fields.namespace !== "shared") ||
					(fields?.tenant != null &&
						fields.tenant !== owner &&
						(!owned || !inventoryTenantMatches(subject, fields.tenant))),
			)
		)
			return;
		identities.add(JSON.stringify([owned ? subject.tenantId : owner, name]));
		if (!owned) foreignRows++;
	}
	if (foreignRows && identities.size === items.length) return { identities: [...identities].sort(), foreignRows };
}

function isInheritedRegistry(value: unknown, subject: InventorySubject): boolean {
	const item = apiFields(value);
	const metadata = apiFields(item?.metadata);
	const system = apiFields(item?.system_metadata);
	const matchesTenant = [item?.tenant, metadata?.tenant, system?.tenant].some(
		id => typeof id === "string" && (id === subject.tenant || id === subject.tenantId),
	);
	return (
		matchesTenant &&
		(item?.namespace ?? metadata?.namespace) === "shared" &&
		scopedInventoryItem(value, { ...subject, namespace: "shared" }) !== undefined
	);
}

async function qualifyFixture(
	client: FixtureClient,
	kind: string,
	readers: ReturnType<typeof collectionReaders>,
	subject: InventorySubject & { namespace: string },
	signal: AbortSignal,
): Promise<FixtureQualification> {
	const matching = readers.get(kind);
	const route = matching?.size === 1 ? matching.values().next().value : undefined;
	const loadBalancer = kind === "http_loadbalancer";
	if (!route && !loadBalancer) return { outcome: "reader-unavailable" };
	let collection: ReturnType<typeof scopedInventoryCollection>;
	try {
		const response = loadBalancer
			? await client.readHttpLoadBalancerInventory(subject.namespace, {}, crypto.randomUUID(), signal)
			: await client.readConsoleInventory(route!.id, subject.namespace, signal);
		if (response.status === 429) throw new SurveyFixtureRateLimited(response.retryAfter);
		if (response.status === 401 || response.status === 403) return { outcome: "access-denied" };
		if (
			kind === "virtual_site" &&
			subject.namespace !== "shared" &&
			route?.reader?.kind === "collection" &&
			route.reader.path === "/api/config/namespaces/{namespace}/virtual_sites"
		) {
			const initial = sharedVirtualSiteInventory(response, subject);
			if (initial) {
				const replay = await client.readConsoleInventory(route.id, subject.namespace, signal);
				signal.throwIfAborted();
				if (replay.status === 429) throw new SurveyFixtureRateLimited(replay.retryAfter);
				if (replay.status === 401 || replay.status === 403) return { outcome: "access-denied" };
				const confirmed = sharedVirtualSiteInventory(replay, subject);
				return confirmed &&
					confirmed.foreignRows === initial.foreignRows &&
					JSON.stringify(confirmed.identities) === JSON.stringify(initial.identities)
					? {
							outcome: "shared-ownership-boundary",
							initialRows: initial.identities.length,
							replayRows: confirmed.identities.length,
							foreignRows: confirmed.foreignRows,
						}
					: { outcome: "list-unverified" };
			}
		}
		// Namespace Registry lists can include inherited rows whose drawers belong to Shared Configuration.
		const include =
			kind === "container_registry" && subject.namespace !== "shared"
				? (value: unknown) => !isInheritedRegistry(value, subject)
				: undefined;
		collection = scopedInventoryCollection(response, subject, signal, include);
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof SurveyFixtureRateLimited) throw error;
		return { outcome: "list-unverified" };
	}
	if (!collection.incomplete && !collection.verified.length) return { outcome: "empty" };
	const names = collection.verified
		.map(row => row.name)
		.filter(name => (loadBalancer ? isInventoryObjectName(name) : isInventoryNameForRoute(route, name)))
		.sort();
	for (const name of names.slice(0, 3)) {
		try {
			const detail = loadBalancer
				? await client.readHttpLoadBalancerInventory(subject.namespace, { name }, crypto.randomUUID(), signal)
				: kind === "virtual_site"
					? await client.readTenantVirtualSite(subject.namespace, name, signal)
					: await client.readConsoleInventoryObject(route!.id, subject.namespace, name, signal);
			if (detail.status === 429) throw new SurveyFixtureRateLimited(detail.retryAfter);
			if (namedInventoryItem(detail, subject, name))
				return { outcome: "verified", fixture: { name, namespace: subject.namespace } };
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof SurveyFixtureRateLimited) throw error;
		}
	}
	return { outcome: names.length ? "subject-unconfirmed" : "list-unverified" };
}

export function qualifySurveyFixture(
	client: FixtureClient,
	kind: string,
	mode: ConsoleAccess,
	subject: InventorySubject & { namespace: string },
	signal: AbortSignal,
) {
	return qualifyFixture(client, kind, collectionReaders(mode), subject, signal);
}

export async function prepareSurveyFixtures(
	client: FixtureClient,
	catalog: Pick<SurveyCatalog, "routes" | "fixtureKind">,
	mode: ConsoleAccess,
	subject: InventorySubject & { namespace: string },
	prior: SurveyFixtures,
	signal: AbortSignal,
) {
	const readers = collectionReaders(mode);
	const kinds = new Set<string>();
	for (const [template, route] of catalog.routes) {
		if (!template.includes("/namespaces/{ns}") || (!route.object_view && !template.includes("{name}"))) continue;
		const kind = catalog.fixtureKind(template);
		if (kind) kinds.add(kind);
	}
	const fixtures = { ...prior };
	const outcomes: Partial<Record<Outcome, number>> = {};
	const record = (outcome: Outcome) => {
		outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
	};
	for (const kind of [...kinds].sort()) {
		signal.throwIfAborted();
		const key = [subject.namespace, kind].join(":");
		if (fixtures[key]?.namespace === subject.namespace || fixtures[kind]?.namespace === subject.namespace) {
			record("existing");
			continue;
		}
		const qualified = await qualifyFixture(client, kind, readers, subject, signal);
		record(qualified.outcome);
		if (qualified.outcome === "verified") fixtures[key] = qualified.fixture;
	}
	return { fixtures, outcomes };
}
