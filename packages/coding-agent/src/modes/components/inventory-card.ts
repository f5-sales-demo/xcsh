import { type Component, renderTable, type TableTheme, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { cardColumnLabel } from "../../services/console-inventory";
import type { InventoryCard, InventoryQuery } from "../../services/http-load-balancer-inventory";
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

const value = (cell: string | null | undefined) => (cell === null || cell === undefined ? "Unavailable" : cell || "—");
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
		...card.query.columns.map((id, column) => `${cardColumnLabel(card, id)}: ${value(row[column])}`),
	]);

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
			lines.push("");
			const tableTheme: TableTheme = { symbols: getSymbolTheme().table, bold: text => theme.bold(text) };
			const headers = query.columns.map(id => cardColumnLabel(card, id));
			lines.push(
				...renderTable(
					headers,
					card.rows.map(row => row.map(value)),
					width,
					tableTheme,
				),
			);
		}
		return lines;
	}
}
