import {
	type Component,
	type PaintedTableRows,
	renderTable,
	sliceByColumn,
	type TableTheme,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import {
	cardColumnLabel,
	consoleInventoryNamespaceLink,
	consoleInventoryRoute,
} from "../../services/console-inventory";
import { httpLoadBalancerFields } from "../../services/http-load-balancer-fields";
import type { InventoryCard, InventoryQuery } from "../../services/http-load-balancer-inventory";
import { originPoolOverrideFields } from "../../services/origin-pool-inventory";
import { consoleLinkForeground, getSymbolTheme, highlightCode, theme } from "../theme/theme";

function inventoryTitle(card: InventoryCard): string {
	return card.breadcrumbs.join(" › ") || card.title;
}

function renderHeading(title: string, width: number, link?: string): string[] {
	const lines = wrapTextWithAnsi(title, width);
	if (!link) return lines.map(line => theme.bold(line));
	const foreground = consoleLinkForeground();
	return lines.map(line => {
		const label = theme.bold(`${foreground}\x1b[4m${line}\x1b[24m\x1b[39m`);
		return `\x1b]8;;${link}\x07${label}\x1b]8;;\x07`;
	});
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

function timestampTime(timestamp: string): number {
	return isoTimestamp.test(timestamp) ? Date.parse(timestamp) : NaN;
}

function formatTableTimestamp(timestamp: string): string {
	const time = timestampTime(timestamp);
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

function rowsByNamespace(card: InventoryCard): [string, number[]][] {
	const namespaceColumn = card.query.columns.findIndex(isNamespaceColumn);
	const groups = new Map<string, number[]>();
	for (const [index, row] of card.rows.entries()) {
		const namespace = card.rowNamespaces?.[index] ?? row[namespaceColumn] ?? "";
		const group = groups.get(namespace);
		if (group) group.push(index);
		else groups.set(namespace, [index]);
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

interface InventoryRowDisclosure {
	id: string;
	row: number;
	start: number;
	end: number;
	detailEnd?: number;
}

interface TableColumn {
	id: string;
	index: number;
	timestamp: boolean;
	latestOf?: readonly [number, number];
}

function tableColumns(ids: readonly string[]): TableColumn[] {
	const columns = ids.map((id, index): TableColumn => ({ id, index, timestamp: timestampColumn(id) }));
	const created = ids.findIndex(id => id === "createdAt" || id === "system_metadata.creation_timestamp");
	const modified = ids.findIndex(id => id === "modifiedAt" || id === "system_metadata.modification_timestamp");
	if (created < 0 || modified < 0) return columns;
	const first = Math.min(created, modified);
	columns[first] = { ...columns[first]!, timestamp: true, latestOf: [created, modified] };
	columns.splice(Math.max(created, modified), 1);
	return columns;
}

function tableCell(row: InventoryCard["rows"][number] | undefined, column: TableColumn): string | null | undefined {
	if (!column.latestOf) return row?.[column.index];
	let latest: string | undefined;
	let latestTime = -Infinity;
	for (const index of column.latestOf) {
		const candidate = row?.[index]?.trim();
		if (!candidate) continue;
		const time = timestampTime(candidate);
		if (time > latestTime) {
			latest = candidate;
			latestTime = time;
		}
	}
	return latest;
}

interface InventoryRowAction {
	column: string;
	label: string;
	open(): void;
}

export class InventoryCardComponent implements Component {
	#expanded?: ReadonlySet<string>;
	readonly rowDisclosures: InventoryRowDisclosure[] = [];
	readonly rowActions: (InventoryRowDisclosure & { label: string; open(): void })[] = [];

	constructor(
		public card: InventoryCard,
		private readonly options?: { rowAction(row: number): InventoryRowAction | undefined },
	) {}

	setExpandedRows(expanded: ReadonlySet<string>): void {
		this.#expanded = expanded;
	}

	invalidate(): void {}

	render(width: number): string[] {
		this.rowDisclosures.length = 0;
		this.rowActions.length = 0;
		const { card } = this;
		const { query } = card;
		const lines = ["", ...renderHeading(inventoryTitle(card), width, card.link)];
		const wrap = (text: string) => lines.push(...wrapTextWithAnsi(text, width));
		const filters = filterSummary(query);
		if (filters) wrap(filters);
		for (const note of inventoryCoverage(card)) wrap(note);
		if (card.view === "details") {
			for (const line of fullRows(card)) wrap(line);
		} else if (card.rows.length) {
			const tableTheme: TableTheme = {
				symbols: getSymbolTheme().table,
				bold: text => theme.bold(text),
				border: this.options ? text => theme.fg("muted", text) : undefined,
			};
			const grouped =
				query.namespaceScope === "all" &&
				(!query.routeId || consoleInventoryRoute(query.routeId)?.scope.kind === "namespace");
			const showNamespaceColumn = !grouped && !query.namespace;
			const columns = tableColumns(query.columns).filter(({ id }) => showNamespaceColumn || !isNamespaceColumn(id));
			const groups = grouped ? rowsByNamespace(card) : [["", card.rows.map((_, index) => index)] as const];
			for (const [namespace, rows] of groups) {
				if (!this.options || grouped) lines.push("");
				if (grouped) {
					const link = consoleInventoryNamespaceLink(card.link, namespace);
					lines.push(...renderHeading(namespace || "Namespace unavailable", width, link), "");
				}
				const populated = columns.filter(column => {
					if (column.id === "disabled" || column.id === "metadata.disable")
						return rows.some(row => tableCell(card.rows[row], column) === "true");
					return rows.some(row => tableCell(card.rows[row], column)?.trim());
				});
				if (!populated.length) {
					wrap("No table columns to display for this result.");
					continue;
				}
				this.#renderTable(lines, populated, rows, width, tableTheme);
			}
		}
		return lines;
	}

	#renderTable(
		lines: string[],
		columns: readonly TableColumn[],
		rows: readonly number[],
		width: number,
		tableTheme: TableTheme,
	): void {
		const { card } = this;
		const nameColumn = columns.findIndex(({ id }) => id === "name" || id === "metadata.name");
		const disclosures = rows.map(rowIndex => {
			if (nameColumn < 0 || !card.rowConfigurations?.[rowIndex]) return undefined;
			const name = card.rows[rowIndex]?.[columns[nameColumn]!.index];
			if (!name) return undefined;
			const namespace = card.rowNamespaces?.[rowIndex] ?? card.query.namespace;
			const id = "inventory:" + JSON.stringify([card.id, namespace, name]);
			const expanded = this.#expanded?.has(id) === true;
			return { id, expanded, marker: expanded ? theme.nav.collapse : theme.nav.expand };
		});
		const actions = rows.map(index => this.options?.rowAction(index));
		const painted: PaintedTableRows | undefined =
			disclosures.some(Boolean) || actions.some(Boolean) ? new Map() : undefined;
		const details = new Map<number, string[]>();
		for (const [row, disclosure] of disclosures.entries()) {
			if (!disclosure?.expanded) continue;
			const configuration = card.rowConfigurations?.[rows[row]!];
			const json = JSON.stringify(configuration, null, 2);
			details.set(row, this.options ? highlightCode(json, "json") : json.split("\n"));
		}
		const detailEndRows = new Map<number, number>();
		const headers = columns.map(column => (column.latestOf ? "Timestamp" : cardColumnLabel(card, column.id)));
		const values = rows.map((rowIndex, tableRow) =>
			columns.map((column, index) => {
				const text = value(tableCell(card.rows[rowIndex], column) ?? "");
				const disclosure = disclosures[tableRow];
				if (index === nameColumn && disclosure) return theme.fg("accent", disclosure.marker) + " " + text;
				return column.timestamp ? text.split(", ").map(formatTableTimestamp).join(", ") : text;
			}),
		);
		// Keep the tenant inventory legible after empty columns disappear. The table
		// renderer stacks each record when its unwrapped cells cannot fit.
		const sizing = this.options
			? headers.map((label, index) => ({
					minWidth: values.reduce(
						(max, row) => Math.max(max, visibleWidth(row[index] ?? "")),
						visibleWidth(label),
					),
				}))
			: undefined;
		const table = renderTable(
			headers,
			values,
			width,
			tableTheme,
			undefined,
			sizing,
			painted,
			details.size ? { rows: details, endRows: detailEndRows } : undefined,
		);
		const tableStart = lines.length;
		lines.push(...table);
		if (!painted) return;

		const registered = new Set<number>();
		for (const [line, cells] of painted) {
			for (const cell of cells) {
				const row = cell.row - 1;
				const action = actions[row];
				const label = cell.text.trimEnd();
				if (!action || action.column !== columns[cell.column]?.id || !label) continue;
				const outputRow = tableStart + line;
				const end = cell.start + visibleWidth(label);
				const rendered = lines[outputRow]!;
				const before = sliceByColumn(rendered, 0, cell.start, true);
				const after = sliceByColumn(rendered, end, width - end, true);
				lines[outputRow] = `${before}${consoleLinkForeground()}\x1b[4m${label}\x1b[24m\x1b[39m${after}`;
				this.rowActions.push({
					id: `inventory-action:${card.id}:${rows[row]}`,
					row: outputRow,
					start: cell.start,
					end,
					label: action.label,
					open: action.open,
				});
			}
			const name = cells.find(cell => cell.column === nameColumn);
			const row = (name?.row ?? 0) - 1;
			const disclosure = disclosures[row];
			if (!name || !disclosure || !name.text.startsWith(disclosure.marker) || registered.has(row)) continue;
			const detailEnd = detailEndRows.get(row);
			const buttonWidth = visibleWidth(disclosure.marker);
			this.rowDisclosures.push({
				id: disclosure.id,
				row: tableStart + line,
				start: name.start,
				end: name.start + buttonWidth,
				detailEnd: detailEnd === undefined ? undefined : tableStart + detailEnd,
			});
			registered.add(row);
		}
	}
}
