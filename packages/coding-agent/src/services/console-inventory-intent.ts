import { normalizeConsoleTerm as normalize } from "../internal-urls/console-link-types";
import {
	consoleInventoryColumns,
	consoleInventoryRoute,
	consoleInventoryRoutes,
	inventoryRouteLabel,
	parseInventoryRouteSelection,
} from "./console-inventory";
import type { InventoryCard, InventoryPageSize, InventoryQuery } from "./http-load-balancer-inventory";

type LocalIntent =
	| { kind: "list"; routeId: string; namespace?: string }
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
	const paging = /^(?:(?:show|go to) (?:the )?)?(?:(next|previous|first) page|page (\d+))$/i.exec(text);
	if (paging) {
		const page = paging[2] ? Number(paging[2]) : query.page + (paging[1]?.toLowerCase() === "next" ? 1 : -1);
		return update({ page: paging[1]?.toLowerCase() === "first" ? 1 : Math.max(1, page) });
	}
	const size = /^(?:(?:show|use|set) )?(10|50|100) (?:rows )?per page$/i.exec(text);
	if (size) return update({ page: 1, pageSize: Number(size[1]) as InventoryPageSize });
	if (/^(?:clear|reset|remove)(?: all)? (?:the )?filters$/i.test(text)) return update({ filters: {}, page: 1 });
	const named =
		/^(?:(?:show (?:the )?)?details (?:for|of)|(?:filter(?: by)? name(?: contains)?|names containing))\s+["']?([\w.@ -]{1,253}?)["']?$/i.exec(
			text,
		);
	if (named) {
		const exact = /details/i.test(text.split(/\s+(?:of|for)\s+/i)[0]!);
		return update({
			filters: exact ? { exactName: named[1] } : { name: named[1] },
			page: 1,
			...(exact && { columns: consoleInventoryColumns(route).map(column => column.id) }),
		});
	}
	const columns = /^(?:show (?:only )?|(?:set|use|show)(?: the)? columns(?: to|:)? )(.+?)(?: columns)?$/i.exec(text);
	if (columns) {
		const requested = columns[1]!.split(/\s*,\s*|\s+and\s+/i);
		const fields = consoleInventoryColumns(route);
		const ids = requested.map(
			value =>
				fields.find(field => [field.id, field.label].some(label => normalize(label) === normalize(value)))?.id,
		);
		if (ids.every((id): id is string => id !== undefined)) return update({ columns: [...new Set(ids)] });
		if (/\bcolumns?\b/i.test(text))
			return {
				kind: "clarify",
				message: `Available columns for ${route.label} are ${fields.map(field => field.label).join(", ")}.`,
			};
	}
}

export function consoleInventoryIntent(question: string, prior?: InventoryCard): LocalIntent | undefined {
	const text = question
		.trim()
		.replace(/[?.!]$/, "")
		.trimEnd()
		.replace(/^please\s+/i, "");
	if (/^\/inventory\s+--route(?:\s|$)/.test(text)) {
		const selected = parseInventoryRouteSelection(text.replace(/^\/inventory\s+/, ""));
		return selected
			? { kind: "list", routeId: selected.route.id, namespace: selected.namespace }
			: {
					kind: "clarify",
					message: "Use /inventory --route ROUTE_ID [--namespace NAMESPACE] with a registered Console route ID.",
				};
	}
	if (prior) {
		const intent = followUp(text, prior);
		if (intent) return intent;
	}
	const request = /^(?:show(?: me)?|list|display|give me (?:a list of)|what are)\s+(?:(?:all|the|my)\s+)*(.*)$/i.exec(
		text,
	);
	if (!request) return;
	let subject = request[1]!;
	const namespace =
		/(?:\s+(?:in|for)\s+(?:the\s+)?namespace\s+|\s+--namespace\s+)["']?([a-z][a-z0-9-]*)["']?(?=\s|$)/i.exec(subject);
	if (namespace) subject = subject.slice(0, namespace.index) + subject.slice(namespace.index + namespace[0].length);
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
		namespace && candidates.some(route => route.scope.kind === "namespace")
			? candidates.filter(route => route.scope.kind !== "fixed" || route.scope.namespace === namespace[1])
			: candidates;
	if (matches.length === 1) return { kind: "list", routeId: matches[0]!.id, namespace: namespace?.[1] };
	if (matches.length > 1)
		return {
			kind: "clarify",
			message: `Choose a Console destination:\n${matches.map(inventoryRouteLabel).join("\n")}`,
		};
}
