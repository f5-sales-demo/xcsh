import type { ConsoleAccess } from "../../internal-urls/console-link-types";
import { consoleNamedInventoryMappings } from "../../internal-urls/console-links";
import {
	consoleInventoryRoutes,
	type InventorySubject,
	isInventoryNameForRoute,
	namedInventoryItem,
	scopedInventoryCollection,
} from "../console-inventory";
import { isInventoryObjectName } from "../http-load-balancer-inventory";
import type { XCSHApiClient } from "../xcsh-api-client";
import { retryAfterMs, type SurveyCatalog, type SurveyFixture, type SurveyFixtures } from "./survey-queue";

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

type FixtureQualification =
	| { outcome: "verified"; fixture: SurveyFixture }
	| { outcome: Exclude<Outcome, "existing" | "verified"> };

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
		collection = scopedInventoryCollection(response, subject, signal);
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
