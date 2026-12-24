import { inventoryDetails } from "../modes/components/inventory-card";
import { InventoryColumnsComponent } from "../modes/components/inventory-columns";
import { ReportDetailsComponent } from "../modes/components/selector-frame";
import type { InteractiveModeContext } from "../modes/types";
import { httpLoadBalancerFields } from "../services/http-load-balancer-fields";
import { newInventoryQuery } from "../services/http-load-balancer-intent";
import {
	INVENTORY_PAGE_SIZES,
	type InventoryCard,
	type InventoryPageSize,
	type InventoryQuery,
} from "../services/http-load-balancer-inventory";
import { isNamespaceName } from "../services/xcsh-namespace";

export async function updateInventoryCard(ctx: InteractiveModeContext, card: InventoryCard, query: InventoryQuery) {
	if (ctx.session.isStreaming) return ctx.showWarning("Wait for the current turn to finish.");
	try {
		await ctx.session.showHttpLoadBalancerInventory(query, undefined, card.id);
	} catch {
		ctx.showError("Unable to update the HTTP load balancer inventory.");
	}
}

export async function openInventoryColumns(ctx: InteractiveModeContext, card?: InventoryCard) {
	const current = ctx.session.getInventoryCard(card?.id);
	if (!current) return ctx.showWarning("Run /inventory in this XC context first.");
	if (ctx.session.isStreaming) return ctx.showWarning("Wait for the current turn to finish.");
	const columns = await ctx.showHookCustom<string[] | undefined>(
		(ui, _theme, _keys, done) =>
			new InventoryColumnsComponent(
				[...httpLoadBalancerFields().values()],
				current.query.columns,
				done,
				() => ui.terminal.rows,
			),
	);
	if (columns && columns.join("\0") !== current.query.columns.join("\0"))
		await updateInventoryCard(ctx, current, { ...current.query, columns });
}

export async function openInventoryDetails(ctx: InteractiveModeContext, card: InventoryCard) {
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

export async function handleInventoryCommand(args: string, ctx: InteractiveModeContext) {
	if (args === "columns") return openInventoryColumns(ctx);
	if (args === "details") {
		const card = ctx.session.getInventoryCard();
		if (!card) return ctx.showWarning("Run /inventory in this XC context first.");
		return openInventoryDetails(ctx, card);
	}
	const match = /^(?:([a-z][a-z0-9-]*)\s*)?(?:--page-size\s+(10|50|100))?$/.exec(args);
	const namespace = match?.[1] ?? ctx.session.contextService?.getStatus().activeContextNamespace;
	const size = Number(match?.[2] ?? 10) as InventoryPageSize;
	if (!match || !INVENTORY_PAGE_SIZES.includes(size))
		return ctx.showWarning(
			"Usage: /inventory [NAMESPACE] [--page-size 10|50|100] · /inventory columns · /inventory details",
		);
	if (!namespace || !isNamespaceName(namespace)) return ctx.showWarning("Select an XC context and namespace first.");
	if (ctx.session.isStreaming) return ctx.showWarning("Wait for the current turn to finish.");
	await ctx.session.showHttpLoadBalancerInventory(
		newInventoryQuery(namespace, size),
		args ? `/inventory ${args}` : "/inventory",
	);
}
