import type { ContextExecutionSnapshot } from "../services/context-execution";
import type {
	ApiConsoleMapping,
	ConsoleAccess,
	ConsoleCatalogFacts,
	ConsoleCollection,
	ConsoleRoute,
	ConsoleSearchEntry,
	ConsoleSearchIndex,
} from "./console-link-types";
import { normalizeConsoleTerm as normalize } from "./console-link-types";

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const suffix = ".console.ves.volterra.io";
export interface ConsoleContext {
	base: string;
	mode: ConsoleAccess;
	namespace?: string;
}

export function consoleContext(snapshot: ContextExecutionSnapshot): ConsoleContext | undefined {
	if (snapshot.authority !== "context") return undefined;
	const configured = snapshot.environment.XCSH_API_URL;
	if (!configured || !URL.canParse(configured)) return undefined;
	const url = new URL(configured);
	const slug = url.hostname.slice(0, -suffix.length);
	if (
		url.protocol !== "https:" ||
		!url.hostname.endsWith(suffix) ||
		!dnsLabel.test(slug) ||
		url.username ||
		url.password ||
		url.port ||
		url.search ||
		url.hash
	)
		return undefined;

	const tenant = snapshot.delegatedTenant;
	const path = tenant ? `/managed_tenant/${tenant.routeName}` : "";
	if (tenant && !dnsLabel.test(tenant.routeName)) return undefined;
	if (configured !== url.origin + path && configured !== `${url.origin + path}/`) return undefined;
	return {
		base: url.origin + path,
		mode: tenant ? "managed_support" : "direct",
		namespace: snapshot.environment.XCSH_NAMESPACE,
	};
}

const words = (normalized: string) => normalized.split(" ").filter(Boolean);
const modeIndex = (mode: ConsoleAccess) => (mode === "direct" ? 0 : 1);
const byId = <T extends [string, ...unknown[]]>(items: T[]) => new Map(items.map(item => [item[0], item]));

interface ConsoleIndex {
	routes: Map<string, ConsoleRoute>;
	kinds: Map<string, ConsoleRoute[]>;
	mappings: Map<string, ApiConsoleMapping>;
}
let index: ConsoleIndex | null | undefined;
function consoleIndex(): ConsoleIndex | null {
	if (index !== undefined) return index;
	try {
		const routes = byId(require("./console-links.generated.json") as ConsoleRoute[]);
		const mappings = byId(require("./console-api-crosswalk.generated.json") as ApiConsoleMapping[]);
		const kinds = new Map<string, ConsoleRoute[]>();
		for (const [id, route] of routes) {
			if (
				!/^route-[a-f0-9]{20}$/.test(id) ||
				typeof route[1] !== "string" ||
				typeof route[3] !== "string" ||
				!Array.isArray(route[4]) ||
				!Array.isArray(route[6]) ||
				!Array.isArray(route[7])
			) {
				throw new Error("Invalid Console route projection");
			}
		}
		for (const [path, mapping] of mappings) {
			if (
				!path.startsWith("/api/") ||
				!Array.isArray(mapping[4]) ||
				!Array.isArray(mapping[5]) ||
				[...mapping[4], ...mapping[5]].some(id => !routes.has(id))
			) {
				throw new Error("Invalid Console API crosswalk");
			}
		}
		for (const route of routes.values()) {
			for (const kind of route[4]) {
				const key = normalize(kind);
				const values = kinds.get(key) ?? [];
				values.push(route);
				kinds.set(key, values);
			}
		}
		index = { routes, kinds, mappings };
	} catch {
		index = null;
	}
	return index;
}

export interface ConsoleLink {
	url: string;
	routeId: string;
	label: string;
	workspace: string | null;
	mode: ConsoleAccess;
	evidence: string;
	type: "link" | "list";
}

interface Bindings {
	name?: string;
	namespace?: string;
	objectNamespace?: string;
}

function segment(value: string | undefined): string | undefined {
	if (
		!value ||
		value.length > 253 ||
		value.trim() !== value ||
		value === "." ||
		value === ".." ||
		/[/%\\\p{Cc}\p{Cf}]/u.test(value) ||
		!value.isWellFormed()
	)
		return undefined;
	return encodeURIComponent(value).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function renderLink(route: ConsoleRoute, context: ConsoleContext, bindings: Bindings): ConsoleLink | undefined {
	const [routeId, template, workspace, label, , type, evidence] = route;
	const receipt = evidence[modeIndex(context.mode)];
	if (!receipt || !/^\/web\/[A-Za-z0-9_./{}():=;,-]+$/.test(template)) return undefined;
	const [page, overlay] = template.split("(overlay:", 2);
	const pageNamespace = bindings.namespace ?? context.namespace;
	const fixedPage = /\/namespaces\/([^/;]+)/.exec(page!)?.[1];
	const fixedObject = /;namespace=([^;]+)/.exec(overlay ?? "")?.[1];
	if (fixedObject && fixedObject !== "{ns}" && bindings.objectNamespace && bindings.objectNamespace !== fixedObject)
		return undefined;
	if (fixedPage && fixedPage !== "{ns}" && bindings.namespace && bindings.namespace !== fixedPage) return undefined;
	const fill = (value: string, namespace?: string) =>
		value
			.replaceAll("{ns}", () => segment(namespace) ?? "{ns}")
			.replaceAll("{name}", () => segment(bindings.name) ?? "{name}");
	const path =
		fill(page!, pageNamespace) +
		(overlay ? `(overlay:${fill(overlay, bindings.objectNamespace ?? pageNamespace)}` : "");
	if (/[{}]/.test(path) || path.includes("//") || /\/\.{1,2}(?:\/|$)/.test(path)) return undefined;
	return {
		url: context.base + path,
		routeId,
		label,
		workspace,
		mode: context.mode,
		evidence: receipt,
		type: type === "list" ? "list" : "link",
	};
}

function fallback(route: ConsoleRoute, data: ConsoleIndex, context: ConsoleContext, bindings: Bindings) {
	const id = route[7][modeIndex(context.mode)];
	const target = id ? data.routes.get(id) : undefined;
	return target?.[5] === "list" ? renderLink(target, context, bindings) : undefined;
}

function uniqueLinks(links: (ConsoleLink | undefined)[]): ConsoleLink[] {
	return [...new Map(links.flatMap(link => (link ? [[link.url, link] as const] : []))).values()];
}

let navigation: ConsoleSearchIndex | undefined;
let metadata: ConsoleSearchIndex | undefined;

export type ConsoleQuery = Bindings & {
	action: "search" | "link";
	query: string;
	workspace?: string;
	collection?: ConsoleCollection;
};
export interface ConsoleMatch {
	category: ConsoleSearchEntry[0];
	id: string;
	label: string;
	workspace: string | null;
	destination?: string | null;
	parent?: string;
	facts?: ConsoleCatalogFacts;
}
export interface ConsoleLookup {
	message: string;
	links: ConsoleLink[];
	matches: ConsoleMatch[];
}
const result = (message: string, links: ConsoleLink[] = [], matches: ConsoleMatch[] = []): ConsoleLookup => ({
	message,
	links,
	matches,
});

function matchesWorkspace(actual: string | null, requested: string | undefined) {
	const key = (value: string) => normalize(value.replaceAll("&", " and "));
	return !requested || (actual !== null && key(actual) === key(requested));
}
function matchesNamespace(route: ConsoleRoute | undefined, namespace: string | undefined) {
	const fixed = /\/namespaces\/([^/(;]+)/.exec(route?.[1] ?? "")?.[1];
	return !namespace || !fixed || fixed === "{ns}" || fixed === namespace;
}

function getSearchIndex(collection?: ConsoleCollection) {
	if (collection) {
		metadata ??= require("./console-search-metadata.generated.json") as ConsoleSearchIndex;
		return metadata;
	}
	navigation ??= require("./console-navigation.generated.json") as ConsoleSearchIndex;
	return navigation;
}

function search(
	data: ConsoleIndex,
	context: ConsoleContext | undefined,
	query: ConsoleQuery,
	exactOnly = false,
): ConsoleLookup {
	const key = normalize(query.query);
	if (!key) return result("Enter a Console search term.");
	const source = getSearchIndex(query.collection);
	const mode = modeIndex(context?.mode ?? "direct");
	const exact = new Set(Object.hasOwn(source.exact, key) ? source.exact[key] : undefined);
	const termIndexes = (exactOnly ? [] : words(key)).map(word => {
		if (Object.hasOwn(source.tokens, word)) return new Set(source.tokens[word]);
		const prefixes = new Set<number>();
		for (const [token, rows] of Object.entries(source.tokens)) {
			if (token.startsWith(word)) for (const row of rows) prefixes.add(row);
		}
		return prefixes;
	});
	const candidates = new Set(exact);
	for (const row of termIndexes[0] ?? []) {
		if (termIndexes.every(rows => rows.has(row))) candidates.add(row);
	}
	const scored = [...candidates].flatMap(i => {
		const [category, id, label, workspace, targets, parent, availability] = source.entries[i]!;
		const target = targets[mode];
		const route = data.routes.get(target ?? parent ?? "");
		if (
			(availability !== undefined && (availability & (1 << mode)) === 0) ||
			(query.collection && category !== query.collection) ||
			!matchesWorkspace(workspace, query.workspace) ||
			!matchesNamespace(route, query.namespace)
		)
			return [];
		const facts = source.facts?.[`${category}:${id}`];
		const match: ConsoleMatch = {
			category,
			id,
			label,
			workspace,
			destination: target,
			...(facts && { facts }),
			...(parent ? { parent: data.routes.get(parent)?.[3] ?? parent } : {}),
		};
		const score =
			normalize(id) === key
				? 0
				: exact.has(i)
					? 1
					: normalize(label) === key
						? 2
						: normalize(label).startsWith(key)
							? 3
							: 4;
		return [{ match, score, parent }];
	});
	scored.sort(
		(a, b) =>
			a.score - b.score ||
			a.match.label.localeCompare(b.match.label, "en") ||
			a.match.id.localeCompare(b.match.id, "en"),
	);
	const exactMatches = query.collection ? scored.filter(entry => entry.score <= 2) : [];
	const destinations = new Set<string>();
	const matches = (exactMatches.length ? exactMatches : scored)
		.flatMap(({ match, parent }) => {
			const identity = match.destination ?? (parent ? `${parent}:${match.label}` : match.id);
			if (destinations.has(identity)) return [];
			destinations.add(identity);
			return [match];
		})
		.slice(0, 20);
	return result(matches.length ? "Console catalog matches" : "No Console catalog matches.", [], matches);
}

export function lookupConsole(context: ConsoleContext | undefined, query: ConsoleQuery): ConsoleLookup {
	const data = consoleIndex();
	if (!data) return result("Console catalog unavailable.");
	try {
		if (query.action === "search") return search(data, context, query);
		if (!context) return result("Select a supported HTTPS Console context.");
		const term = query.query.trim();
		const exact = data.routes.get(term);
		const kind = data.kinds.get(normalize(term));
		const aliases =
			!exact && !kind
				? search(data, context, query, true).matches.flatMap(match => {
						const route = match.destination && data.routes.get(match.destination);
						return route ? [route] : [];
					})
				: [];
		const candidates = exact ? [exact] : (kind ?? aliases);
		const scoped = candidates.filter(
			route => matchesWorkspace(route[2], query.workspace) && matchesNamespace(route, query.namespace),
		);
		const subjects = exact
			? scoped
			: scoped.filter(route =>
					query.name ? route[5] === "object" : kind ? route[5] === "list" : route[5] !== "object",
				);
		let links = uniqueLinks(
			subjects.map(route => {
				const link = renderLink(route, context, query);
				if (link || query.name) return link;
				const target = route[8]?.[modeIndex(context.mode)];
				const destination = target ? data.routes.get(target) : undefined;
				return destination &&
					destination[5] !== "object" &&
					matchesWorkspace(destination[2], query.workspace) &&
					matchesNamespace(destination, query.namespace)
					? renderLink(destination, context, query)
					: undefined;
			}),
		);
		if (!links.length && query.name) {
			links = uniqueLinks(subjects.map(route => fallback(route, data, context, query)));
			if (!links.length && subjects.length) {
				const collections = [...data.mappings.values()].filter(entry =>
					exact ? entry[5].includes(exact[0]) : normalize(entry[1]) === normalize(term),
				);
				const workspace = query.workspace ?? exact?.[2] ?? undefined;
				links = uniqueLinks(
					collections.flatMap(entry =>
						entry[4]
							.map(id => data.routes.get(id))
							.filter((route): route is ConsoleRoute => !!route && matchesWorkspace(route[2], workspace))
							.map(route => renderLink(route, context, query)),
					),
				);
			}
		}
		if (links.length === 1) return result(links[0]!.type === "list" ? "Open Console list" : "Open in Console", links);
		if (links.length > 1)
			return result(
				"Multiple Console destinations. Choose a route ID or filter by workspace.",
				[],
				links
					.slice(0, 20)
					.map(link => ({ category: "route", id: link.routeId, label: link.label, workspace: link.workspace })),
			);
		return result("No verified Console destination for this lookup.");
	} catch {
		return result("Console catalog unavailable.");
	}
}

/** Suggest existing, currently renderable destinations for a paraphrased link request. */
export function consoleLinkCandidates(context: ConsoleContext | undefined, query: ConsoleQuery): ConsoleMatch[] {
	const data = consoleIndex();
	if (!data || !context || query.action !== "link") return [];
	const subject = normalize(query.query);
	const tokens = new Set(
		words(subject).filter(
			word =>
				word.length > 3 &&
				!/^(?:find|finds|where|which|thing|things|that|with|from|page|pages|console|workspace|named|need|want|would|should|could|like|open|link)$/.test(
					word,
				),
		),
	);
	const scores = new Map<string, { match: ConsoleMatch; score: number }>();
	for (const token of [...tokens].slice(0, 8)) {
		for (const match of search(data, context, { ...query, query: token }).matches) {
			if (!match.destination) continue;
			const route = data.routes.get(match.destination);
			if (
				!route ||
				(query.name ? route[5] !== "object" : route[5] === "object") ||
				!renderLink(route, context, query)
			)
				continue;
			const score = scores.get(route[0])?.score ?? 0;
			scores.set(route[0], {
				match: { category: "route", id: route[0], label: route[3], workspace: route[2] },
				score: score + 1,
			});
		}
	}
	const ranked = [...scores.values()].sort((a, b) => b.score - a.score || a.match.id.localeCompare(b.match.id));
	const best = ranked[0]?.score;
	const shortlist = ranked.filter(entry => entry.score === best);
	return shortlist.length <= 8 ? shortlist.map(entry => entry.match) : [];
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function field(item: Record<string, unknown>, key: string): string | undefined {
	const top = item[key];
	const nested = object(item.metadata)?.[key];
	if (
		(top !== undefined && typeof top !== "string") ||
		(nested !== undefined && typeof nested !== "string") ||
		(top !== undefined && nested !== undefined && top !== nested)
	)
		return undefined;
	return typeof top === "string" ? top : typeof nested === "string" ? nested : undefined;
}

export type ConsoleApiIdentity = { path: string; name?: string; namespace?: string };

function apiOperation(data: ConsoleIndex, rawPath: string) {
	const pathname = rawPath.split(/[?#]/, 1)[0]?.replace(/\/$/, "") ?? "";
	const parts = pathname.split("/");
	const namespaceIndex = parts.indexOf("namespaces") + 1;
	try {
		const namespace =
			namespaceIndex && parts[namespaceIndex] ? decodeURIComponent(parts[namespaceIndex]!) : undefined;
		const scoped = parts.slice();
		if (namespace !== undefined) {
			if (!segment(namespace)) return undefined;
			scoped[namespaceIndex] = "{namespace}";
		}
		const collection = data.mappings.get(pathname) ?? data.mappings.get(scoped.join("/"));
		if (collection) return { mapping: collection, namespace, name: undefined };
		const name = decodeURIComponent(parts.pop() ?? "");
		if (!segment(name)) return undefined;
		scoped.pop();
		const mapping = data.mappings.get(parts.join("/")) ?? data.mappings.get(scoped.join("/"));
		return mapping?.[3] ? { mapping, namespace, name } : undefined;
	} catch {
		return undefined;
	}
}

export function consoleNamedInventoryMappings(): ApiConsoleMapping[] {
	const mappings = consoleIndex()?.mappings;
	return mappings ? Array.from(mappings.values()).filter(mapping => Boolean(mapping[3])) : [];
}

/** Bind a named GET only when the API crosswalk attests the same collection and operation. */
export function consoleNamedInventoryPath(routeId: string, collectionPath: string, name: string): string | undefined {
	const data = consoleIndex();
	const operation = data && apiOperation(data, collectionPath);
	if (!operation?.namespace || operation.name || !operation.mapping[3] || !operation.mapping[4].includes(routeId))
		return;
	const encoded = segment(name);
	if (encoded) return `${collectionPath}/${encoded}`;
}

/** Select only identities attested by the parsed response and pinned GET contract. */
export function consoleApiIdentity(path: string, body: unknown, row = false): ConsoleApiIdentity | undefined {
	const data = consoleIndex();
	const parsed = object(body);
	const operation = data && apiOperation(data, path);
	if (!operation || !parsed) return undefined;
	const { name, namespace } = operation;
	if (!name && !row) return Array.isArray(parsed.items) ? { path, namespace } : undefined;
	const confirmedName = field(parsed, "name");
	if (
		!confirmedName ||
		!namespace ||
		field(parsed, "namespace") !== namespace ||
		(name && confirmedName !== name) ||
		!segment(confirmedName)
	)
		return undefined;
	const kind = field(parsed, "kind");
	if ((parsed.kind !== undefined || object(parsed.metadata)?.kind !== undefined) && kind !== operation.mapping[1])
		return undefined;
	return { path, name: confirmedName, namespace };
}

export function resolveConsoleApiIdentity(
	context: ConsoleContext | undefined,
	identity: ConsoleApiIdentity,
	objectRouteId?: string,
): ConsoleLink | undefined {
	const data = consoleIndex();
	if (!context || !data) return undefined;
	const operation = apiOperation(data, identity.path);
	if (!operation || operation.namespace !== identity.namespace || (operation.name && operation.name !== identity.name))
		return undefined;
	const [, kind, , , listIds, objectIds] = operation.mapping;
	const bindings = { name: identity.name, namespace: identity.namespace, objectNamespace: identity.namespace };
	if (objectRouteId) {
		const route = identity.name && objectIds.includes(objectRouteId) && data.routes.get(objectRouteId);
		return route ? renderLink(route, context, bindings) : undefined;
	}
	const objects = identity.name
		? uniqueLinks(
				objectIds.map(id => {
					const route = data.routes.get(id);
					return route && renderLink(route, context, bindings);
				}),
			)
		: [];
	const lists = uniqueLinks(
		listIds.map(id => {
			const route = data.routes.get(id);
			return route && renderLink(route, context, bindings);
		}),
	);
	// For cross-workspace duplicates the application configuration workspace is a stable default.
	// Require the exact API collection and a verified view in that workspace.
	const preferredWorkspace =
		kind === "global_log_receiver" ? "multi-cloud-network-connect" : "multi-cloud-app-connect";
	const preferredObject = objects.filter(link => link.workspace === preferredWorkspace);
	if (objects.length === 1 || preferredObject.length === 1) return preferredObject[0] ?? objects[0];
	const fallbackLinks = identity.name
		? uniqueLinks(
				objectIds.map(id => {
					const route = data.routes.get(id);
					return route && fallback(route, data, context, bindings);
				}),
			)
		: [];
	const choices = fallbackLinks.length ? fallbackLinks : lists;
	const preferredLists = choices.filter(link => link.workspace === preferredWorkspace);
	return choices.length === 1 || preferredLists.length === 1 ? (preferredLists[0] ?? choices[0]) : undefined;
}

export function resolveConsoleApiRead(
	context: ConsoleContext | undefined,
	path: string,
	body: unknown,
	objectRouteId?: string,
) {
	const identity = consoleApiIdentity(path, body);
	return identity && resolveConsoleApiIdentity(context, identity, objectRouteId);
}

function formatConsoleFacts(facts: ConsoleCatalogFacts): string[] {
	switch (facts.collection) {
		case "forms":
			return facts.fields.map(
				field =>
					"  - " +
					[
						field.name,
						field.section,
						field.widget,
						field.required === true ? "required" : field.required === false ? "optional" : undefined,
					]
						.filter(Boolean)
						.join(" · "),
			);
		case "api-fields":
			return [`  - ${[facts.resource, facts.section, facts.type].join(" · ")}`];
		case "workflows":
			return [`  - ${[facts.operation, facts.confidence, ...facts.resources].join(" · ")}`];
	}
}

export function formatConsoleLookup(lookup: ConsoleLookup): string {
	return [
		lookup.message,
		...lookup.links.map(link => `${link.label} · ${link.url}`),
		...lookup.matches.flatMap(match => [
			[
				`${match.label} [${match.category}]`,
				match.workspace,
				match.id,
				match.destination && match.destination !== match.id ? match.destination : undefined,
				match.parent ? `on ${match.parent}` : undefined,
			]
				.filter(Boolean)
				.join(" · "),
			...(match.facts && lookup.matches.length === 1 ? formatConsoleFacts(match.facts) : []),
		]),
	].join("\n");
}
