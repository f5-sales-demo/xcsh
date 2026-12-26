import { inventoryDetails } from "../modes/components/inventory-card";
import { InventoryColumnsComponent } from "../modes/components/inventory-columns";
import { ReportDetailsComponent } from "../modes/components/selector-frame";
import type { InteractiveModeContext } from "../modes/types";
import {
	consoleInventoryColumns,
	consoleInventoryRoute,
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
	if (!current) return ctx.showWarning("Run /inventory in this XC context first.");
	if (ctx.session.isStreaming) return ctx.showWarning("Wait for the current turn to finish.");
	const route = current.query.routeId ? consoleInventoryRoute(current.query.routeId) : undefined;
	const fields = route ? consoleInventoryColumns(route) : [...httpLoadBalancerFields().values()];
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
	if (columns && columns.join("\0") !== current.query.columns.join("\0"))
		await updateInventoryCard(ctx, current, { ...current.query, columns });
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
		if (!card) return ctx.showWarning("Run /inventory in this XC context first.");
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
		await ctx.session.showInventory(
			newConsoleInventoryQuery(selected.route, selected.namespace),
			`/inventory ${args}`,
		);
		return;
	}
	const match = /^([a-z][a-z0-9-]*)?$/.exec(args);
	const namespace = match?.[1] ?? ctx.session.contextService?.getStatus().activeContextNamespace;
	if (!match)
		return ctx.showWarning(
			"Usage: /inventory [NAMESPACE] · /inventory get KIND NAMESPACE/NAME · /inventory routes [QUERY] · /inventory --route ROUTE_ID [--namespace NAMESPACE] · /inventory columns · /inventory details",
		);
	if (!namespace || !isNamespaceName(namespace)) return ctx.showWarning("Select an XC context and namespace first.");
	if (ctx.session.isStreaming) return ctx.showWarning("Wait for the current turn to finish.");
	await ctx.session.showInventory(
		{ ...newInventoryQuery(namespace), namespaceScope: match[1] ? "explicit" : "selected" },
		args ? `/inventory ${args}` : "/inventory",
	);
}
