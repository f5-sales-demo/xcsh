import { inventoryDetails } from "../modes/components/inventory-card";
import { InventoryColumnsComponent } from "../modes/components/inventory-columns";
import { ReportDetailsComponent } from "../modes/components/selector-frame";
import type { InteractiveModeContext } from "../modes/types";
import {
	consoleInventoryColumns,
	consoleInventoryRoute,
	inventoryQueryForOptions,
	inventoryRouteLabel,
	namedInventoryQuery,
	newConsoleInventoryQuery,
	parseInventoryRouteSelection,
	searchInventoryRoutes,
} from "../services/console-inventory";
import { httpLoadBalancerFields } from "../services/http-load-balancer-fields";
import { newInventoryQuery } from "../services/http-load-balancer-intent";
import type { InventoryCard, InventoryQuery } from "../services/http-load-balancer-inventory";
import { isNamespaceName } from "../services/xcsh-namespace";
import {
	type InventoryNavigationNode,
	inventoryNavigation,
	inventoryRowsUnavailable,
	parseInventoryPath,
} from "./inventory-navigation";

async function updateInventoryCard(ctx: InteractiveModeContext, card: InventoryCard, query: InventoryQuery) {
	if (ctx.session.isStreaming) return ctx.showWarning("Wait for the current turn to finish.");
	try {
		await ctx.session.showInventory(query, undefined, card.id);
	} catch {
		ctx.showError("Unable to update the inventory.");
	}
}

async function openInventoryColumns(ctx: InteractiveModeContext) {
	const current = ctx.session.getInventoryCard();
	if (!current) return ctx.showWarning("Run /inventory in this XC login profile first.");
	if (ctx.session.isStreaming) return ctx.showWarning("Wait for the current turn to finish.");
	const route = current.query.routeId ? consoleInventoryRoute(current.query.routeId) : undefined;
	const fields = route
		? consoleInventoryColumns(route, current.query.originPoolRelationship)
		: [...httpLoadBalancerFields().values()];
	if (!fields.length || current.state) return ctx.showWarning("Columns are unavailable for this inventory.");
	const columns = await ctx.showHookCustom<string[] | undefined>(
		(ui, _theme, _keys, done) =>
			new InventoryColumnsComponent(
				fields,
				current.query.columns,
				done,
				() => ui.terminal.rows,
				route ? newConsoleInventoryQuery(route).columns : undefined,
				route ? `${route.label} Columns` : undefined,
			),
	);
	if (columns && (!current.query.customColumns || columns.join("\0") !== current.query.columns.join("\0")))
		await updateInventoryCard(ctx, current, { ...current.query, columns, customColumns: true });
}

async function openInventoryDetails(ctx: InteractiveModeContext, card: InventoryCard) {
	await ctx.showHookCustom<void>(
		(ui, _theme, _keys, done) =>
			new ReportDetailsComponent(
				card.title,
				"Full values",
				inventoryDetails(card),
				() => done(),
				() => ui.terminal.rows,
			),
	);
}

async function browseInventory(ctx: InteractiveModeContext, path: InventoryNavigationNode[]) {
	const mode = ctx.session.contextService?.getStatus().activeManagedTenant ? "managed_support" : "direct";
	while (true) {
		const current = path.at(-1);
		const options = new Map<string, { node: InventoryNavigationNode; descend: boolean }>();
		const add = (node: InventoryNavigationNode, descend: boolean, label: string) => {
			if (inventoryRowsUnavailable(node, mode)) label += " · Rows unavailable";
			if (options.has(label)) label += ` (${node.segment})`;
			options.set(label, { node, descend });
		};
		if (current?.routeId) add(current, false, `List ${current.label}`);
		for (const child of current ? (current.children ?? []) : inventoryNavigation)
			add(child, Boolean(child.children?.length), child.children?.length ? `${child.label} ›` : child.label);

		const back = "‹ Back";
		const title = ["Console inventory", ...path.map(node => node.label)].join(" › ");
		const choices = path.length ? [back, ...options.keys()] : [...options.keys()];
		const selected = await ctx.showHookSelector(title, choices, { initialIndex: path.length ? 1 : 0 });
		if (selected === back) {
			path.pop();
			continue;
		}
		const choice = selected ? options.get(selected) : undefined;
		if (!choice) return;
		if (choice.descend) {
			path.push(choice.node);
			continue;
		}
		const route = choice.node.routeId && consoleInventoryRoute(choice.node.routeId);
		if (route) {
			if (ctx.session.isStreaming) return ctx.showWarning("Wait for the current turn to finish.");
			const tokens = (choice.node === current ? path : [...path, choice.node]).map(node => node.segment);
			await ctx.session.showInventory(
				{ ...newConsoleInventoryQuery(route), namespaceScope: "selected" },
				`/inventory ${tokens.join(" ")}`,
			);
		}
		return;
	}
}

export async function handleInventoryCommand(args: string, ctx: InteractiveModeContext, signal?: AbortSignal) {
	if (/^get(?:\s|$)/.test(args)) {
		if (signal?.aborted) return;
		if (ctx.session.isStreaming) return ctx.showWarning("Wait for the current turn to finish.");
		const target = /^get\s+([a-z][a-z0-9_]*)\s+([a-z][a-z0-9-]*)\/([a-z][a-z0-9-]*)$/.exec(args);
		if (!target) return ctx.showWarning("Use /inventory get KIND NAMESPACE/NAME.");
		const kind = target[1]!;
		const namespace = target[2]!;
		const name = target[3]!;
		const mode = ctx.session.contextService?.getStatus().activeManagedTenant ? "managed_support" : "direct";
		const query = namedInventoryQuery(kind, namespace, name, mode);
		if (!query) return ctx.showWarning("This resource has no verified named inventory reader in the active context.");
		await ctx.session.showInventoryObject(query, name, "/inventory " + args, signal);
		return;
	}
	if (args === "columns") return openInventoryColumns(ctx);
	if (args === "details") {
		const card = ctx.session.getInventoryCard();
		if (!card) return ctx.showWarning("Run /inventory in this XC login profile first.");
		return openInventoryDetails(ctx, card);
	}
	if (/^routes(?:\s|$)/.test(args)) {
		if (ctx.session.isStreaming) return ctx.showWarning("Wait for the current turn to finish.");
		const routes = searchInventoryRoutes(args.slice("routes".length));
		if (!routes.length) return ctx.showWarning("No matching Console destinations.");
		const mode = ctx.session.contextService?.getStatus().activeManagedTenant ? "managed_support" : "direct";
		const choices = new Map(
			routes.map(route => [
				`${inventoryRouteLabel(route)} · ${route.reader?.modes.includes(mode) ? "Rows available" : "Coverage only"}`,
				route,
			]),
		);
		const selected = await ctx.showHookSelector("Console inventory routes", [...choices.keys()]);
		const route = selected ? choices.get(selected) : undefined;
		if (route) await ctx.session.showInventory(newConsoleInventoryQuery(route), `/inventory --route ${route.id}`);
		return;
	}
	if (/^--route(?:\s|$)/.test(args)) {
		if (ctx.session.isStreaming) return ctx.showWarning("Wait for the current turn to finish.");
		const selected = parseInventoryRouteSelection(args);
		if (!selected)
			return ctx.showWarning(
				"Use /inventory --route ROUTE_ID [--namespace NAMESPACE] with a registered Console route ID.",
			);
		await ctx.session.showInventory(inventoryQueryForOptions(selected.route, selected), `/inventory ${args}`);
		return;
	}
	if (ctx.session.isStreaming) return ctx.showWarning("Wait for the current turn to finish.");
	const selected = parseInventoryPath(args);
	if (selected?.route) {
		await ctx.session.showInventory(inventoryQueryForOptions(selected.route, selected), `/inventory ${args}`);
		return;
	}
	if (selected) return browseInventory(ctx, selected.path);
	if (/^\S+(?:\s+\S+)*\s+origin-pools\b/.test(args))
		return ctx.showWarning(
			"Use --name NAME, --filter name|port|tls|enabled=VALUE, --for-load-balancer http:NAME|tcp:NAME, or --show-load-balancers http|tcp|all with --name.",
		);
	if (!isNamespaceName(args))
		return ctx.showWarning(
			"Usage: /inventory [WORKSPACE [MENU …]] · /inventory [NAMESPACE] · /inventory routes [QUERY] · /inventory --route ROUTE_ID · /inventory columns · /inventory details",
		);
	await ctx.session.showInventory({ ...newInventoryQuery(args), namespaceScope: "explicit" }, `/inventory ${args}`);
}
