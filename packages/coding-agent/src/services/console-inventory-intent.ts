import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import { normalizeConsoleTerm as normalize } from "../internal-urls/console-link-types";
import {
	consoleInventoryColumns,
	consoleInventoryDrawer,
	consoleInventoryRoute,
	consoleInventoryRoutes,
	inventoryCardRowNamespace,
	inventoryQueryForOptions,
	inventoryRouteLabel,
	isHealthCheckRoute,
	isOriginPoolRoute,
	isSharedInventory,
	newConsoleInventoryQuery,
	parseInventoryRouteSelection,
} from "./console-inventory";
import { HEALTH_CHECK_DEFAULT_ROUTE } from "./health-check-inventory";
import { type InventoryCard, type InventoryQuery, isInventoryObjectName } from "./http-load-balancer-inventory";

import {
	allInventoryNamespaces,
	type InventoryNamespaceScope,
	namedInventoryNamespace,
	requestsAllInventoryNamespaces,
	selectedInventoryNamespace,
} from "./inventory-namespace-intent";
import { originPoolIntent } from "./origin-pool-intent";
import { WAAP_INVENTORY_ROUTES } from "./waap-inventory-fields";
import { isNamespaceName } from "./xcsh-namespace";

type LocalIntent =
	| {
			kind: "list" | "detail";
			routeId: string;
			namespace?: string;
			namespaceScope: InventoryNamespaceScope;
			object?: string;
	  }
	| { kind: "origin-pool"; query: InventoryQuery }
	| { kind: "query"; query: InventoryQuery }
	| { kind: "update"; query: InventoryQuery; cardId: string }
	| { kind: "details"; card: InventoryCard }
	| { kind: "compound"; reads: (InventoryQuery | "first-row")[] }
	| { kind: "clarify"; message: string };

const firstRow = /^(?:open|show|inspect|describe)(?: me)? (?:the )?first (?:one|result|row)$/i;
const narrowNames =
	/^(?:only (?:the )?(?:ones|rows|results) with names? containing|(?:filter (?:by )?)?names? contain(?:s|ing)?)\s+["'`]?([\w.@ -]{1,253}?)["'`]?$/i;

export function firstInventoryRow(card: InventoryCard): Extract<LocalIntent, { kind: "query" | "clarify" }> {
	const route = card.query.routeId ? consoleInventoryRoute(card.query.routeId) : undefined;
	const name = card.rowNames?.[0] ?? card.rows[0]?.[card.query.columns.indexOf("name")];
	if (
		!route ||
		card.state ||
		!isInventoryObjectName(name) ||
		(route.reader?.kind !== "openapi-files" && !(route.reader?.kind === "collection" && route.reader.detail))
	)
		return { kind: "clarify", message: "This inventory has no verified named first row to open." };
	const namespace = inventoryCardRowNamespace(card, 0, route);
	return {
		kind: "query",
		query: { ...newConsoleInventoryQuery(route, namespace ?? undefined), filters: { exactName: name } },
	};
}

function followUp(text: string, card: InventoryCard): LocalIntent | undefined {
	const query = card.query;
	const route = query.routeId ? consoleInventoryRoute(query.routeId) : undefined;
	if (!route || route.reader?.kind === "http-load-balancers" || card.state) return;
	const update = (changes: Partial<InventoryQuery>): LocalIntent => ({
		kind: "update",
		query: { ...query, ...changes },
		cardId: card.id,
	});
	if (firstRow.test(text) && isSharedInventory(route)) return firstInventoryRow(card);
	const narrowed = narrowNames.exec(text)?.[1];
	if (narrowed && isSharedInventory(route)) return update({ filters: { ...query.filters, name: narrowed } });
	if (/^(?:(?:show|open)(?: me)? (?:the )?)?(?:details|full values)$/i.test(text)) return { kind: "details", card };
	if (/^(?:clear|reset|remove)(?: all)? (?:the )?filters$/i.test(text))
		return update({
			filters: query.originPoolRelationship?.kind === "reverse" ? { exactName: query.filters.exactName } : {},
		});
	const named =
		/^(?:(?:show (?:the )?)?details (?:for|of)|(?:filter(?: by)? name(?: contains)?|names containing))\s+["']?([\w.@ -]{1,253}?)["']?$/i.exec(
			text,
		);
	if (named) {
		const exact = /details/i.test(text.split(/\s+(?:of|for)\s+/i)[0]!);
		return update({
			filters: exact
				? { exactName: named[1] }
				: {
						name: named[1],
						...(query.originPoolRelationship?.kind === "reverse" && { exactName: query.filters.exactName }),
					},
			...(exact && {
				columns: consoleInventoryColumns(route, query.originPoolRelationship).map(column => column.id),
				customColumns: false,
			}),
		});
	}
	const columns = /^(?:show (?:only )?|(?:set|use|show)(?: the)? columns(?: to|:)? )(.+?)(?: columns)?$/i.exec(text);
	if (columns) {
		const requested = columns[1]!.split(/\s*,\s*|\s+and\s+/i);
		const fields = consoleInventoryColumns(route, query.originPoolRelationship);
		const ids = requested.map(
			value =>
				fields.find(field => [field.id, field.label].some(label => normalize(label) === normalize(value)))?.id,
		);
		if (ids.every((id): id is string => id !== undefined))
			return update({ columns: [...new Set(ids)], customColumns: true });
		if (/\bcolumns?\b/i.test(text))
			return {
				kind: "clarify",
				message: `Available columns for ${route.label} are ${fields.map(field => field.label).join(", ")}.`,
			};
	}
}

export function consoleInventoryIntent(
	question: string,
	prior?: InventoryCard,
	originPoolRoute?: string,
	adjacentCards: readonly InventoryCard[] = [],
	includeShared = true,
): LocalIntent | undefined {
	const text = question
		.trim()
		.replace(/[?.!]$/, "")
		.trimEnd()
		.replace(/^please\s+/i, "")
		.replace(
			/^(?:could|would|can) you (?:please )?(?:show|list|display|fetch|retrieve|pull up|bring up|get|find|view)(?: me)?\s+(?=(?:(?:all|every|the|my)\s+)*health[ -]?checks\s+(?:with names? containing|where (?:the )?name contains)\s+)/i,
			"show ",
		);
	if (/^\/inventory\s+--route(?:\s|$)/.test(text)) {
		const selected = parseInventoryRouteSelection(text.replace(/^\/inventory\s+/, ""));
		return selected
			? {
					kind: isOriginPoolRoute(selected.route) ? "origin-pool" : "query",
					query: inventoryQueryForOptions(selected.route, selected),
				}
			: {
					kind: "clarify",
					message: "Use /inventory --route ROUTE_ID [--namespace NAMESPACE] with a registered Console route ID.",
				};
	}
	if (
		adjacentCards.length > 1 &&
		adjacentCards.some(card => isSharedInventory(consoleInventoryRoute(card.query.routeId ?? ""))) &&
		adjacentCards.some(card => followUp(text, card))
	) {
		return {
			kind: "clarify",
			message: "Which inventory should I use? " + adjacentCards.map(card => card.title).join(", ") + ".",
		};
	}
	if (prior) {
		if (
			/^(?:(?:show|go to) (?:me )?(?:the )?)?(?:(?:next|previous|first|last) page|page \d+)$|^(?:(?:show|use|set) )?(?:\d+ (?:rows )?per page|(?:a )?page size of \d+)$/i.test(
				text,
			)
		)
			return { kind: "clarify", message: "Use scrollback to browse the inventory." };
		const intent = followUp(text, prior);
		if (intent) return intent;
	}
	const shared = includeShared ? sharedConfigurationIntent(text) : undefined;
	if (shared) return shared;
	const origin = originPoolIntent(text, originPoolRoute, true);
	if (origin) return origin;
	const request =
		/^(?:show(?: me)?|list|display|view|get|give me (?:a list of)|what (?:are|is))\s+(?:(?:all|every|the|my)\s+)*(.*)$/i.exec(
			text,
		);
	const detail =
		/^(?:(?:show|display)(?: me)? (?:the )?details (?:for|of)|get|inspect|describe)\s+(?:the )?(.+?)\s+named\s+["']?([a-z0-9][a-z0-9_.-]{0,62})["']?(\s+.*)?$/i.exec(
			text,
		);
	if (!request && !detail) return;
	let subject = detail ? detail[1]! + (detail[3] ?? "") : request![1]!;
	const namespace = namedInventoryNamespace.exec(subject);
	const otherNamespace =
		namespace &&
		/\b(?:and|or)\s+(?:the\s+)?namespace\s+[a-z]/i.test(subject.slice(namespace.index + namespace[0].length));
	if (otherNamespace) {
		const kind = normalize(subject.slice(0, namespace.index));
		if (
			consoleInventoryRoutes().some(route =>
				[route.id, route.label, ...route.aliases].some(alias => normalize(alias) === kind),
			)
		)
			return { kind: "clarify", message: "Give one exact namespace name for this inventory." };
	}
	const all = requestsAllInventoryNamespaces(text);
	const selected = selectedInventoryNamespace.test(subject);
	if (namespace) subject = subject.slice(0, namespace.index) + subject.slice(namespace.index + namespace[0].length);
	subject = subject.replace(allInventoryNamespaces, "").replace(selectedInventoryNamespace, "");
	const waap = waapInventoryRequest(subject.trim().replace(/\s+please$/i, ""), detail?.[2]);
	if (waap) {
		if (otherNamespace) return { kind: "clarify", message: "Give one exact namespace name for this inventory." };
		const explicit = namespace?.[1]?.toLowerCase();
		if ((all && (namespace || selected)) || (namespace && selected) || (explicit && !isNamespaceName(explicit)))
			return { kind: "clarify", message: "Choose one namespace or request all namespaces." };
		return {
			kind: "query",
			query: {
				...newConsoleInventoryQuery(waap.route, explicit),
				namespaceScope: all ? "all" : explicit ? "explicit" : "selected",
				filters: waap.filters,
			},
		};
	}
	const localStatus =
		/^(?:(?:local status|site status|site conditions) (?:for|of) (?:the )?health[ -]?check\s+(?:(?:named|called)\s+)?["'`]?([a-z0-9.-]+)["'`]?|health[ -]?check\s+["'`]?([a-z0-9.-]+)["'`]?\s+(?:local status|site status|site conditions))(?:\s+(?:at|for|on|in)\s+(?:site\s+)?["'`]?([a-z0-9.-]+)["'`]?)?$/i.exec(
			subject.trim(),
		);
	const followUpSite = /^local status\s+(?:at|for|on|in)\s+(?:site\s+)?["'`]?([a-z0-9.-]+)["'`]?$/i.exec(
		subject.trim(),
	)?.[1];
	const priorRoute = prior?.query.routeId ? consoleInventoryRoute(prior.query.routeId) : undefined;
	const priorCheck = isHealthCheckRoute(priorRoute) ? prior?.query.filters.exactName : undefined;
	const healthRoute =
		isHealthCheckRoute(priorRoute) && priorRoute?.scope.kind === "namespace"
			? priorRoute
			: consoleInventoryRoute(HEALTH_CHECK_DEFAULT_ROUTE)!;
	const statusCheck = localStatus?.[1] ?? localStatus?.[2] ?? (followUpSite ? priorCheck : undefined);
	if (followUpSite && !isInventoryObjectName(statusCheck))
		return { kind: "clarify", message: "Name one Health Check for Local Status." };
	if (isInventoryObjectName(statusCheck)) {
		const site = localStatus?.[3] ?? followUpSite;
		if (!isInventoryObjectName(site))
			return {
				kind: "clarify",
				message:
					"Give a site name for an exact Local Status report. The Health Check sidebar summarizes reporting sites.",
			};
		if (all || (namespace && selected))
			return { kind: "clarify", message: "Local Status requires one Health Check namespace." };
		const requestedNamespace =
			namespace?.[1]?.toLowerCase() ??
			(!selected && statusCheck === priorCheck ? prior?.query.namespace : undefined);
		return {
			kind: "query",
			query: {
				...newConsoleInventoryQuery(healthRoute, requestedNamespace),
				namespaceScope: requestedNamespace ? "explicit" : "selected",
				filters: { exactName: statusCheck },
				healthCheckSite: site,
			},
		};
	}
	const healthCheckName = /^health[ -]?check\s+(?:(?:named|called)\s+)?["'`]?([a-z0-9.-]+)["'`]?$/i.exec(
		subject.trim(),
	)?.[1];
	if (isInventoryObjectName(healthCheckName)) {
		if ((all && (namespace || selected)) || (namespace && selected))
			return { kind: "clarify", message: "Choose one namespace or request all namespaces." };
		return {
			kind: "query",
			query: {
				...newConsoleInventoryQuery(healthRoute, namespace?.[1]?.toLowerCase()),
				namespaceScope: all ? "all" : namespace ? "explicit" : "selected",
				filters: { exactName: healthCheckName },
			},
		};
	}
	const healthFilter =
		/^health[ -]?checks\s+(?:with names? containing|where (?:the )?name contains)\s+["'`]?([a-z0-9_.@-]+)["'`]?$/i.exec(
			subject.trim(),
		)?.[1];
	if (healthFilter) {
		if ((all && (namespace || selected)) || (namespace && selected))
			return { kind: "clarify", message: "Choose one namespace or request all namespaces." };
		return {
			kind: "query",
			query: {
				...newConsoleInventoryQuery(healthRoute, namespace?.[1]?.toLowerCase()),
				namespaceScope: all ? "all" : namespace ? "explicit" : "selected",
				filters: { name: healthFilter },
			},
		};
	}
	const terms = normalize(subject.replace(/\s+please$/i, "")).replace(/^health\s?checks?$/, "health checks");
	if (!terms) return;
	const candidates = consoleInventoryRoutes().filter(route => {
		const workspace = [route.workspace, route.breadcrumbs[0]].filter(Boolean).map(value => normalize(value!));
		return (
			terms === normalize(route.id) ||
			[route.id, route.label, ...route.aliases].some(alias => {
				const key = normalize(alias);
				if (!key || key.length < 4) return false;
				return (
					terms === key ||
					workspace.some(
						area =>
							terms === `${key} in ${area}` ||
							terms === `${key} in ${area} workspace` ||
							terms === `${key} from ${area}` ||
							terms === `${area} ${key}`,
					)
				);
			})
		);
	});
	// An explicit namespace excludes fixed variants belonging to a different namespace.
	const matches =
		(namespace || all || selected) && candidates.some(route => route.scope.kind === "namespace")
			? candidates.filter(
					route => route.scope.kind !== "fixed" || route.scope.namespace === namespace?.[1]?.toLowerCase(),
				)
			: candidates;
	if (matches.length && ((all && (namespace || selected)) || (namespace && selected)))
		return { kind: "clarify", message: "Choose one namespace or request all namespaces." };
	const defaultHttp = /^(?:https? )?load balancers?$/.test(terms)
		? matches.find(
				route =>
					route.reader?.kind === "http-load-balancers" &&
					route.workspace === "web-app-and-api-protection" &&
					route.scope.kind === "namespace",
			)
		: undefined;
	const unqualifiedHealthChecks = /^(?:health checks?|healthchecks?)$/.test(terms);
	const match =
		matches.length === 1
			? matches[0]
			: (matches.find(route => route.id === prior?.query.routeId) ??
				(unqualifiedHealthChecks ? matches.find(route => route.id === HEALTH_CHECK_DEFAULT_ROUTE) : undefined) ??
				defaultHttp);
	if (match && detail && all) return { kind: "clarify", message: "Give one namespace for this Console object." };
	if (match)
		return {
			kind: detail ? "detail" : "list",
			...(detail && { object: detail[2] }),
			routeId: match.id,
			namespace: namespace?.[1]?.toLowerCase(),
			namespaceScope: all ? "all" : namespace ? "explicit" : "selected",
		};
	if (matches.length > 1)
		return {
			kind: "clarify",
			message: `Choose a Console destination:\n${matches.map(inventoryRouteLabel).join("\n")}`,
		};
}

const sharedWorkspace = /\b(?:in|from|within|under)\s+(?:the\s+)?shared configuration(?:\s+workspace)?\b/i;
const sharedReadVerb =
	/^(?:(?:could|would|can) you\s+)?(?:please\s+)?(?:show|list|display|fetch|retrieve|pull up|bring up|get|find|view|open|inspect|describe|what (?:are|is))(?: me)?\s+/i;
const leadingQuantity = /^(?:(?:all|every|the|my)\s+)+/i;

function sharedConfigurationIntent(text: string): LocalIntent | undefined {
	const workspace = sharedWorkspace.test(text);
	const verb = sharedReadVerb.exec(text);
	if (!verb) return;
	const subject = text.slice(verb[0].length);
	const parts = subject.split(
		/\s*;\s*|,?\s+(?:and\s+)?then\s+|,?\s+and\s+(?=(?:(?:please\s+)?(?:show|list|display|fetch|retrieve|pull up|get|find|view|inspect|describe)\s+)|[a-z])/i,
	);
	const intents = parts.map(clause => {
		const ownWorkspace = sharedWorkspace.test(clause);
		if (firstRow.test(clause.trim())) return "first-row" as const;
		const terms = clause.replace(sharedReadVerb, "");
		const shared = sharedConfigurationRead(
			terms,
			ownWorkspace || (workspace && !/\b(?:in|from)\b.+\bworkspace\b/i.test(terms)),
		);
		if (shared || ownWorkspace || !workspace || !/\b(?:in|from|within)\b/i.test(terms)) return shared;
		const other = consoleInventoryIntent("Show " + terms, undefined, undefined, [], false);
		if (other?.kind === "origin-pool" || other?.kind === "query")
			return { kind: "query" as const, query: other.query };
		if (other?.kind !== "list" || !other.routeId) return undefined;
		const route = consoleInventoryRoute(other.routeId);
		if (route)
			return {
				kind: "query" as const,
				query: { ...newConsoleInventoryQuery(route, other.namespace), namespaceScope: other.namespaceScope },
			};
		return undefined;
	});
	if (parts.length > 1 && intents.some(intent => intent && intent !== "first-row")) {
		const reads: (InventoryQuery | "first-row")[] = [];
		for (const intent of intents) {
			if (intent && intent !== "first-row" && intent.kind === "query") reads.push(intent.query);
			else if (intent === "first-row" && reads.length === 1) reads.push(intent);
			else
				return intent && intent !== "first-row" && intent.kind === "clarify"
					? intent
					: { kind: "clarify", message: "Give the Console destination and scope for each inventory read." };
		}
		return { kind: "compound", reads };
	}
	return (
		sharedConfigurationRead(subject, workspace) ??
		(workspace
			? {
					kind: "clarify",
					message: "Which Shared Configuration inventory should I open? Give its Console page name.",
				}
			: undefined)
	);
}

function sharedConfigurationRead(
	subject: string,
	qualified: boolean,
): Extract<LocalIntent, { kind: "query" | "clarify" }> | undefined {
	const namespace = namedInventoryNamespace.exec(subject);
	const selected = selectedInventoryNamespace.test(subject);
	const all = allInventoryNamespaces.test(subject);
	let words = subject
		.replace(leadingQuantity, "")
		.replace(sharedWorkspace, "")
		.replace(namedInventoryNamespace, "")
		.replace(allInventoryNamespaces, "")
		.replace(selectedInventoryNamespace, "")
		.replace(/^(?:the )?details? (?:for|of)\s+/i, "")
		.replace(/\s+please$/i, "")
		.trim();
	const nameFilter =
		/\s+(?:with names? containing|where (?:the )?name contains)\s+["'`]?([\w.@ -]{1,253}?)["'`]?$/i.exec(words);
	if (nameFilter) words = words.slice(0, nameFilter.index).trim();
	const named = /\s+(?:named|called)\s+["'`]?([a-z][a-z0-9-]{0,62})["'`]?$/i.exec(words);
	if (named) words = words.slice(0, named.index).trim();
	const columns = /\s+(?:with|showing)\s+(?:only\s+)?(.+?)\s+columns?$/i.exec(words);
	if (columns) words = words.slice(0, columns.index).trim();
	const drawer = consoleInventoryDrawer(words);
	const routes = consoleInventoryRoutes().filter(route => isSharedInventory(route));
	const normalized = normalize(words);
	const exact = routes.filter(
		route => route.id === words || (qualified && sharedRouteNames(route).includes(normalized)),
	);
	if (!qualified && !drawer && !exact.length) return;
	if (drawer && !named)
		return { kind: "clarify", message: "Give one exact object name for this Console configuration view." };
	const candidates = drawer ? [drawer] : exact;
	if (candidates.length > 1)
		return {
			kind: "clarify",
			message: "Choose a Console destination:\n" + candidates.map(inventoryRouteLabel).join("\n"),
		};
	const route = candidates[0];
	if (!route) return;
	const requested = namespace?.[1]?.toLowerCase();
	if (route.scope.kind === "fixed" && (all || selected || (requested && requested !== route.scope.namespace)))
		return { kind: "clarify", message: "This Console destination uses namespace " + route.scope.namespace + "." };
	if ((all || selected || requested) && route.scope.kind === "tenant")
		return { kind: "clarify", message: "This Console destination does not use a namespace selector." };
	if (named && (!isInventoryObjectName(named[1]) || !route.reader))
		return { kind: "clarify", message: "Give a valid object name for a Console destination with inventory rows." };
	const query = newConsoleInventoryQuery(route, requested);
	if (requested) query.namespaceScope = "explicit";
	if (named) query.filters.exactName = named[1];
	if (nameFilter) query.filters.name = nameFilter[1];
	if (columns) {
		const fields = consoleInventoryColumns(route);
		const ids = columns[1]!
			.split(/\s*,\s*|\s+and\s+/i)
			.map(
				value =>
					fields.find(field => [field.id, field.label].some(label => normalize(label) === normalize(value)))?.id,
			);
		if (!ids.every((id): id is string => id !== undefined))
			return {
				kind: "clarify",
				message:
					"Available columns for " + route.label + " are " + fields.map(field => field.label).join(", ") + ".",
			};
		query.columns = [...new Set(ids)];
		query.customColumns = true;
	}
	return { kind: "query", query };
}

function sharedRouteNames(route: ConsoleInventoryRoute) {
	const labels = [
		route.label,
		...route.aliases,
		...route.breadcrumbs.slice(2).map((_label, index, rest) => rest.slice(index).join(" ")),
	];
	return labels.map(normalize);
}

function waapInventoryRequest(subject: string, named?: string) {
	const resource =
		/^(?:(?:waap|web app (?:&|and) api protection) )?(app firewalls?|rate[ -]limiter polic(?:y|ies)|openapi files?)(?=\s|$)/i.exec(
			subject,
		);
	if (!resource) return;
	const kind = normalize(resource[1]!);
	const route = consoleInventoryRoute(
		kind.startsWith("app firewall")
			? WAAP_INVENTORY_ROUTES.appFirewall
			: kind.startsWith("rate limiter")
				? WAAP_INVENTORY_ROUTES.rateLimiterPolicy
				: WAAP_INVENTORY_ROUTES.files,
	);
	if (!route) return;
	const suffix = subject
		.slice(resource[0].length)
		.trim()
		.replace(/(?:^|\s+)(?:in|from) (?:the )?(?:waap|web app (?:&|and) api protection)(?: workspace)?$/i, "");
	const contains = /^(?:with names? containing|where (?:the )?name contains)\s+(.+)$/i
		.exec(suffix)?.[1]
		?.replace(/^(["'`])(.*)\1$/, "$2");
	const exact =
		named ??
		/^(?:named|called)\s+(.+)$/i.exec(suffix)?.[1]?.replace(/^(["'`])(.*)\1$/, "$2") ??
		(/(?:firewall|policy|file)$/.test(kind) ? suffix.replace(/^(["'`])(.*)\1$/, "$2") : undefined);
	if (contains && /^[\w.@ -]{1,253}$/.test(contains) && contains.trim()) return { route, filters: { name: contains } };
	if (isInventoryObjectName(exact)) return { route, filters: { exactName: exact } };
	if (!suffix && !named) return { route, filters: {} };
}
