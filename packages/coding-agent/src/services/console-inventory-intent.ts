import { normalizeConsoleTerm as normalize } from "../internal-urls/console-link-types";
import {
	consoleInventoryColumns,
	consoleInventoryRoute,
	consoleInventoryRoutes,
	inventoryQueryForOptions,
	inventoryRouteLabel,
	isHealthCheckRoute,
	isOriginPoolRoute,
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
	| { kind: "clarify"; message: string };

function followUp(text: string, card: InventoryCard): LocalIntent | undefined {
	const query = card.query;
	const route = query.routeId ? consoleInventoryRoute(query.routeId) : undefined;
	if (!route || route.reader?.kind === "http-load-balancers" || card.state) return;
	const update = (changes: Partial<InventoryQuery>): LocalIntent => ({
		kind: "update",
		query: { ...query, ...changes },
		cardId: card.id,
	});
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
				: WAAP_INVENTORY_ROUTES.openApiFiles,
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
