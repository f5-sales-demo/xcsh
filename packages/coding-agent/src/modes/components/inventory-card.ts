import {
	type Component,
	renderTable,
	type TableTheme,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { cardColumnLabel } from "../../services/console-inventory";
import {
	INVENTORY_PAGE_SIZES,
	type InventoryCard,
	type InventoryQuery,
} from "../../services/http-load-balancer-inventory";
import { getSymbolTheme, theme } from "../theme/theme";

export function inventoryCount(card: InventoryCard): string {
	const { query, matched, examined, rows } = card;
	const first = rows.length ? (query.page - 1) * query.pageSize + 1 : 0;
	const shown = rows.length ? `${first}–${first + rows.length - 1}` : "0";
	return `${shown} of ${matched} matching · ${examined} examined · Page ${query.page} · ${query.pageSize} per page`;
}

function inventoryCoverage(card: InventoryCard): string[] {
	return [
		...(card.note ? [card.note] : []),
		...(card.incomplete ? ["Partial coverage. Counts include verified rows only."] : []),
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

const scopeLine = (card: InventoryCard) =>
	card.query.namespace ? `Tenant ${card.tenant} · Namespace ${card.query.namespace}` : `Tenant ${card.tenant}`;

const fullRows = (card: InventoryCard) =>
	card.rows.flatMap((row, index) => [
		"",
		`Row ${(card.query.page - 1) * card.query.pageSize + index + 1}`,
		...card.query.columns.map((id, column) => `${cardColumnLabel(card, id)}: ${value(row[column])}`),
	]);

export function inventoryDetails(card: InventoryCard): string {
	return [
		card.breadcrumbs.join(" › "),
		scopeLine(card),
		filterSummary(card.query),
		...(!card.state ? [inventoryCount(card)] : []),
		...inventoryCoverage(card),
		...(card.link ? [card.link] : []),
		...fullRows(card),
	]
		.filter((line, i, lines) => line || lines[i + 1]?.startsWith("Row "))
		.join("\n");
}

export interface InventoryControl {
	id: string;
	row: number;
	start: number;
	end: number;
	action: () => void;
}

export class InventoryCardComponent implements Component {
	controls: InventoryControl[] = [];

	constructor(
		public card: InventoryCard,
		private readonly actions: {
			columns(card: InventoryCard): void;
			details(card: InventoryCard): void;
			page(card: InventoryCard, query: InventoryQuery): void;
		},
	) {}

	invalidate(): void {}

	render(width: number): string[] {
		const { card } = this;
		const { query } = card;
		const lines: string[] = [];
		this.controls = [];
		const wrap = (text: string) => lines.push(...wrapTextWithAnsi(text, width));
		wrap(theme.bold(card.title));
		wrap(theme.fg("muted", card.breadcrumbs.join(" › ")));
		wrap(scopeLine(card));
		const filters = filterSummary(query);
		if (filters) wrap(filters);
		if (!card.state) wrap(inventoryCount(card));
		for (const note of inventoryCoverage(card)) wrap(note);
		lines.push("");
		if (card.view === "details") {
			for (const line of fullRows(card)) wrap(line);
		} else if (card.rows.length) {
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
			lines.push("");
		}
		if (card.link) {
			const label = truncateToWidth("Open in Console", width);
			lines.push(`\x1b]8;;${card.link}\x07${theme.fg("accent", label)}\x1b]8;;\x07`);
		}
		if (card.state) return lines;
		let line = "";
		const action = (label: string, run: () => void) => {
			const item = truncateToWidth(label, width);
			if (visibleWidth(line) + visibleWidth(item) + 2 > width && line) {
				lines.push(line);
				line = "";
			}
			if (line) line += "  ";
			const start = visibleWidth(line);
			line += theme.fg("accent", item);
			this.controls.push({
				id: `${card.id}:${label}`,
				row: lines.length,
				start,
				end: visibleWidth(line),
				action: run,
			});
		};
		action("Columns", () => this.actions.columns(card));
		if (card.rows.length) action("Full values", () => this.actions.details(card));
		if (query.page > 1) action("Previous", () => this.actions.page(card, { ...query, page: query.page - 1 }));
		if (query.page * query.pageSize < card.matched)
			action("Next", () => this.actions.page(card, { ...query, page: query.page + 1 }));
		for (const size of INVENTORY_PAGE_SIZES) {
			if (size !== query.pageSize)
				action(`${size} per page`, () => this.actions.page(card, { ...query, pageSize: size, page: 1 }));
		}
		if (line) lines.push(line);
		return lines;
	}
}
