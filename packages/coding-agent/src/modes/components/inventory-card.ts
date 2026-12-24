import { type Component, renderTable, type TableTheme, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { cardColumnLabel, consoleInventoryRoute } from "../../services/console-inventory";
import { httpLoadBalancerFields } from "../../services/http-load-balancer-fields";
import type { InventoryCard, InventoryQuery } from "../../services/http-load-balancer-inventory";
import { originPoolOverrideFields } from "../../services/origin-pool-inventory";
import { getSymbolTheme, theme } from "../theme/theme";

function inventoryTitle(card: InventoryCard): string {
	return card.breadcrumbs.join(" › ") || card.title;
}

function inventoryCoverage(card: InventoryCard): string[] {
	return [
		...(card.note ? [card.note] : []),
		...(card.incomplete ? ["Partial coverage. Some rows or values may be unavailable."] : []),
		...(card.namespaceFailures ? [`Namespaces unavailable: ${card.namespaceFailures}.`] : []),
		...(card.unclassified ? [`${card.unclassified} rows could not be evaluated against the filters.`] : []),
		...(!card.state && !card.rows.length && !card.incomplete
			? [card.query.routeId ? "No matching rows." : "No matching HTTP load balancers."]
			: []),
	];
}

const value = (cell: string | null | undefined) => (cell == null ? "Unavailable" : cell.trim() ? cell : "—");
const timestampColumn = (id: string) =>
	id === "createdAt" ||
	id === "updatedAt" ||
	id === "modifiedAt" ||
	httpLoadBalancerFields().get(id)?.format === "date-time";

const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

function formatTableTimestamp(timestamp: string): string {
	if (!isoTimestamp.test(timestamp)) return timestamp;
	const time = Date.parse(timestamp);
	return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 16).replace("T", "-") : timestamp;
}

const filterSummary = ({ filters }: InventoryQuery) =>
	[
		filters.discovery === undefined ? undefined : `API Discovery ${filters.discovery ? "enabled" : "disabled"}`,
		filters.dns && `DNS ${filters.dns}`,
		filters.name && `Name contains ${filters.name}`,
		filters.exactName && `Name is ${filters.exactName}`,
	]
		.filter(Boolean)
		.join(" · ");

const fullRows = (card: InventoryCard) =>
	card.rows.flatMap((row, index) => [
		"",
		`Row ${index + 1}`,
		...card.query.columns.flatMap((id, column) =>
			originPoolOverrideFields.has(id) && !row[column]?.trim()
				? []
				: [`${cardColumnLabel(card, id)}: ${value(row[column])}`],
		),
	]);

const isNamespaceColumn = (id: string) => id === "namespace" || id === "metadata.namespace";

function rowsByNamespace(card: InventoryCard): [string, InventoryCard["rows"]][] {
	const namespaceColumn = card.query.columns.findIndex(isNamespaceColumn);
	const groups = new Map<string, InventoryCard["rows"]>();
	for (const [index, row] of card.rows.entries()) {
		const namespace = card.rowNamespaces?.[index] ?? row[namespaceColumn] ?? "";
		const group = groups.get(namespace);
		if (group) group.push(row);
		else groups.set(namespace, [row]);
	}
	return [...groups].sort(([left], [right]) => left.localeCompare(right));
}

export function inventoryDetails(card: InventoryCard): string {
	return [
		inventoryTitle(card),
		filterSummary(card.query),
		...inventoryCoverage(card),
		...(card.link ? [card.link] : []),
		...fullRows(card),
	]
		.filter((line, i, lines) => line || lines[i + 1]?.startsWith("Row "))
		.join("\n");
}

export class InventoryCardComponent implements Component {
	constructor(public card: InventoryCard) {}

	invalidate(): void {}

	render(width: number): string[] {
		const { card } = this;
		const { query } = card;
		const lines = [
			"",
			...wrapTextWithAnsi(inventoryTitle(card), width).map(line =>
				card.link
					? `\x1b]8;;${card.link}\x07${theme.bold(theme.fg("accent", theme.underline(line)))}\x1b]8;;\x07`
					: theme.bold(line),
			),
		];
		const wrap = (text: string) => lines.push(...wrapTextWithAnsi(text, width));
		const filters = filterSummary(query);
		if (filters) wrap(filters);
		for (const note of inventoryCoverage(card)) wrap(note);
		if (card.view === "details") {
			for (const line of fullRows(card)) wrap(line);
		} else if (card.rows.length) {
			const tableTheme: TableTheme = { symbols: getSymbolTheme().table, bold: text => theme.bold(text) };
			const grouped =
				query.namespaceScope === "all" &&
				(!query.routeId || consoleInventoryRoute(query.routeId)?.scope.kind === "namespace");
			const showNamespaceColumn = !grouped && !query.namespace;
			const columns = query.columns
				.map((id, index) => ({ id, index, timestamp: timestampColumn(id) }))
				.filter(({ id }) => showNamespaceColumn || !isNamespaceColumn(id));
			const groups = grouped ? rowsByNamespace(card) : [["", card.rows] as const];
			for (const [namespace, rows] of groups) {
				lines.push("");
				if (grouped) {
					wrap(theme.bold(namespace || "Namespace unavailable"));
					lines.push("");
				}
				const populated = columns.filter(({ id, index }) => {
					if (id === "disabled" || id === "metadata.disable") return rows.some(row => row[index] === "true");
					return rows.some(row => row[index]?.trim());
				});
				if (!populated.length) {
					wrap("No table columns to display for this result.");
					continue;
				}
				lines.push(
					...renderTable(
						populated.map(({ id }) => cardColumnLabel(card, id)),
						rows.map(row =>
							populated.map(({ index, timestamp }) => {
								const cell = value(row[index]);
								return timestamp ? cell.split(", ").map(formatTableTimestamp).join(", ") : cell;
							}),
						),
						width,
						tableTheme,
					),
				);
			}
		}
		return lines;
	}
}
