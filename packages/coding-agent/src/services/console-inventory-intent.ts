import { normalizeConsoleTerm as normalize } from "../internal-urls/console-link-types";
import {
	consoleInventoryColumns,
	consoleInventoryRoute,
	consoleInventoryRoutes,
	inventoryQueryForOptions,
	inventoryRouteLabel,
	parseInventoryRouteSelection,
} from "./console-inventory";
import type { InventoryCard, InventoryQuery } from "./http-load-balancer-inventory";

import {
	allInventoryNamespaces,
	type InventoryNamespaceScope,
	namedInventoryNamespace,
	requestsAllInventoryNamespaces,
	selectedInventoryNamespace,
} from "./inventory-namespace-intent";
import { originPoolIntent } from "./origin-pool-intent";

type LocalIntent =
	| { kind: "list"; routeId: string; namespace?: string; namespaceScope: InventoryNamespaceScope }
	| { kind: "origin-pool"; query: InventoryQuery }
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
		.replace(/^please\s+/i, "");
	if (/^\/inventory\s+--route(?:\s|$)/.test(text)) {
		const selected = parseInventoryRouteSelection(text.replace(/^\/inventory\s+/, ""));
		return selected
			? {
					kind: "origin-pool",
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
	const origin = originPoolIntent(text, originPoolRoute);
	if (origin) return origin;
	const request =
		/^(?:show(?: me)?|list|display|give me (?:a list of)|what are)\s+(?:(?:all|every|the|my)\s+)*(.*)$/i.exec(text);
	if (!request) return;
	let subject = request[1]!;
	const namespace = namedInventoryNamespace.exec(subject);
	const all = requestsAllInventoryNamespaces(text);
	const selected = selectedInventoryNamespace.test(subject);
	if (namespace) subject = subject.slice(0, namespace.index) + subject.slice(namespace.index + namespace[0].length);
	subject = subject.replace(allInventoryNamespaces, "").replace(selectedInventoryNamespace, "");
	const terms = normalize(subject.replace(/\s+please$/i, ""));
	if (!terms) return;
	const candidates = consoleInventoryRoutes().filter(route => {
		// Unqualified HTTP load balancers and their analysis continue through the established classifier.
		if (
			route.reader?.kind === "http-load-balancers" &&
			terms !== normalize(route.id) &&
			[route.label, ...route.aliases].some(alias => terms === normalize(alias))
		)
			return false;
		const workspace = [route.workspace, route.breadcrumbs[0]].filter(Boolean).map(value => normalize(value!));
		return (
			terms === normalize(route.id) ||
			[route.label, ...route.aliases].some(alias => {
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
	const match = matches.length === 1 ? matches[0] : matches.find(route => route.id === prior?.query.routeId);
	if (match)
		return {
			kind: "list",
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
