import {
	type Component,
	Markdown,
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
	inventoryCardRowName,
	inventoryCardRowNamespace,
	inventoryFileCollectionNamespace,
	inventoryResourceRouteId,
	inventoryResourceType,
	inventoryTitle,
	isInventoryCollectionReport,
	isOriginPoolRoute,
	requiresCompleteDescription,
} from "../../services/console-inventory";
import { httpLoadBalancerFields } from "../../services/http-load-balancer-fields";
import type { InventoryCard } from "../../services/http-load-balancer-inventory";
import { originPoolOverrideFields, originPoolRelationshipColumns } from "../../services/origin-pool-inventory";
import { consoleLinkForeground, getConsoleMarkdownTheme, getSymbolTheme, highlightCode, theme } from "../theme/theme";
import type { InventoryResourceTarget } from "./artifact-destination";

function renderHeading(title: string, width: number, link?: string): string[] {
	const lines = wrapTextWithAnsi(title, width);
	if (!link) return lines.map(line => theme.bold(line));
	return lines.map(line => {
		const label = theme.bold(theme.link(line));
		return `\x1b]8;;${link}\x07${label}\x1b]8;;\x07`;
	});
}

export function inventoryNameLinkStyle(hovered = false): string {
	const foreground = consoleLinkForeground(hovered);
	return `${hovered && foreground === "\x1b[39m" ? theme.getFgAnsi("mdLink") : foreground}\x1b[4m`;
}

export class InventoryDocumentComponent extends Markdown {
	constructor(content: string, terminalLink: (href: string) => boolean) {
		super(content, 1, 1, getConsoleMarkdownTheme(), undefined, {
			omitEmptyTableHeaders: true,
			trackTranscript: true,
			terminalLink,
		});
	}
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
	id === "lastUpdated" ||
	httpLoadBalancerFields().get(id)?.format === "date-time";

const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

function timestampTime(timestamp: string): number {
	return isoTimestamp.test(timestamp) ? Date.parse(timestamp) : NaN;
}

function formatTableTimestamp(timestamp: string): string {
	const time = timestampTime(timestamp);
	return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 16).replace("T", "-") : timestamp;
}

function filterSummary({ query, rows }: InventoryCard): string {
	const { filters, originPoolRelationship } = query;
	const name = query.columns.findIndex(id => id === "name" || id === "metadata.name");
	const exactName = filters.exactName?.toLowerCase();
	const nameShown = exactName && name >= 0 && rows.some(row => row[name]?.trim().toLowerCase() === exactName);
	return [
		filters.discovery === undefined ? undefined : `API Discovery ${filters.discovery ? "enabled" : "disabled"}`,
		filters.dns && `DNS ${filters.dns}`,
		filters.name && `Name contains ${filters.name}`,
		filters.exactName && !nameShown && `Name is ${filters.exactName}`,
		filters.port !== undefined && `Port ${filters.port}`,
		filters.tls !== undefined && `TLS ${filters.tls ? "enabled" : "disabled"}`,
		filters.enabled !== undefined && `Origin pool ${filters.enabled ? "enabled" : "disabled"}`,
		originPoolRelationship?.kind === "forward" &&
			`For ${originPoolRelationship.loadBalancer.toUpperCase()} load balancer ${originPoolRelationship.name}`,
	]
		.filter(Boolean)
		.join(" · ");
}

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
		filterSummary(card),
		...inventoryCoverage(card),
		...(card.link ? [card.link] : []),
		...fullRows(card),
	]
		.filter((line, i, lines) => line || lines[i + 1]?.startsWith("Row "))
		.join("\n");
}

export interface InventoryResourceLink {
	column?: string;
	target: InventoryResourceTarget;
	row: number;
	start: number;
	end: number;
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

function tableColumns(ids: readonly string[], custom?: boolean): TableColumn[] {
	const columns = ids.map((id, index): TableColumn => ({ id, index, timestamp: timestampColumn(id) }));
	if (custom) return columns;
	const created = ids.findIndex(id => id === "createdAt" || id === "system_metadata.creation_timestamp");
	const modified = ids.findIndex(
		id => id === "modifiedAt" || id === "lastUpdated" || id === "system_metadata.modification_timestamp",
	);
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
	readonly resourceLinks: InventoryResourceLink[] = [];
	readonly rowActions: (InventoryRowDisclosure & { label: string; open(): void })[] = [];

	constructor(
		public card: InventoryCard,
		private readonly options?: { rowAction(row: number): InventoryRowAction | undefined; resourceLinks?: boolean },
	) {}

	setExpandedRows(expanded: ReadonlySet<string>): void {
		this.#expanded = expanded;
	}

	invalidate(): void {}

	render(width: number): string[] {
		this.rowDisclosures.length = this.resourceLinks.length = 0;
		this.rowActions.length = 0;
		const { card } = this;
		const { query } = card;
		const lines = ["", ...renderHeading(inventoryTitle(card), width, card.link)];
		const wrap = (text: string) => lines.push(...wrapTextWithAnsi(text, width));
		const filters = filterSummary(card);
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
			const route = query.routeId ? consoleInventoryRoute(query.routeId) : undefined;
			const grouped =
				(query.namespaceScope === "all" && (!query.routeId || route?.scope.kind === "namespace")) ||
				(query.originPoolRelationship?.kind === "forward" &&
					card.rowNamespaces?.some(namespace => namespace !== query.namespace));
			const columns = tableColumns(query.columns, query.customColumns).filter(
				({ id }) =>
					query.customColumns ||
					(!grouped && (!query.namespace || route?.reader?.kind === "openapi-files")) ||
					!isNamespaceColumn(id),
			);
			const groups = grouped ? rowsByNamespace(card) : [["", card.rows.map((_, index) => index)] as const];
			for (const [namespace, rows] of groups) {
				if (!this.options || grouped) lines.push("");
				if (grouped) {
					const link = consoleInventoryNamespaceLink(card.link, namespace);
					lines.push(...renderHeading(namespace || "Namespace unavailable", width, link), "");
				}
				const populated = query.customColumns
					? columns
					: columns.filter(column => {
							if (requiresCompleteDescription(route) && column.id === "description")
								return rows.every(row => tableCell(card.rows[row], column)?.trim());
							if (
								query.originPoolRelationship?.kind === "reverse" &&
								Object.values(originPoolRelationshipColumns).some(field => field.id === column.id)
							)
								return true;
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
		const route = card.query.routeId ? consoleInventoryRoute(card.query.routeId) : undefined;
		const namedColumn = columns.findIndex(({ id }) => id === "name" || id === "metadata.name" || id === "labelKey");
		const nameColumn = namedColumn < 0 && isInventoryCollectionReport(route) ? 0 : namedColumn;
		const originPool = isOriginPoolRoute(route);
		const fileVersions =
			route?.reader?.kind === "openapi-files" ? columns.findIndex(column => column.id === "versionCount") : -1;
		const resourceType = inventoryResourceType(route) ?? (card.query.routeId ? undefined : "http-load-balancers");
		const resourceRouteId = inventoryResourceRouteId(route);
		const collectionNamespace = inventoryFileCollectionNamespace(card, route);
		const targets = rows.map((row): InventoryResourceTarget | undefined => {
			const name = inventoryCardRowName(card, row);
			if (!name) return undefined;
			const rowKey = card.rowKeys?.[row];
			if (route?.reader?.kind === "collection" && route.reader.arrayField && !rowKey) return undefined;
			const namespace = inventoryCardRowNamespace(card, row, route);
			return {
				kind: "resource",
				context: card.scope,
				tenant: card.tenant === "Unavailable" ? undefined : card.tenant,
				resourceType,
				...(resourceRouteId && { route: resourceRouteId }),
				...(rowKey && { rowKey }),
				resourceLabel: card.title,
				namespace,
				...(collectionNamespace && { collectionNamespace }),
				name,
				report: card.id,
				row,
			};
		});
		const disclosures = targets.map((target, index) => {
			if (!target || !card.rowConfigurations?.[rows[index]!]) return undefined;
			const id = "inventory:" + JSON.stringify([card.id, target.namespace, target.name]);
			const expanded = this.#expanded?.has(id) === true;
			return { id, expanded, marker: expanded ? theme.nav.collapse : theme.nav.expand };
		});
		const actions = rows.map(index => this.options?.rowAction(index));
		const painted: PaintedTableRows | undefined =
			targets.some(Boolean) || actions.some(Boolean) ? new Map() : undefined;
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
				const cell = tableCell(card.rows[rowIndex], column);
				const showUnavailable =
					originPool &&
					(["originServers", "port", "tls"].includes(column.id) ||
						Object.values(originPoolRelationshipColumns).some(field => field.id === column.id));
				const text = value(showUnavailable ? cell : (cell ?? ""));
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
			: originPool && !card.query.customColumns
				? columns.map(column =>
						column.id === "description" ? { maxWidth: Math.max(7, Math.floor(width / 4)) } : {},
					)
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
				lines[outputRow] = `${before}${theme.link(label)}${after}`;
				this.rowActions.push({
					id: `inventory-action:${card.id}:${rows[row]}`,
					row: outputRow,
					start: cell.start,
					end,
					label: action.label,
					open: action.open,
				});
			}
			for (const cell of cells) {
				if (fileVersions < 0 || cell.column !== fileVersions || this.options?.resourceLinks === false) continue;
				const target = targets[cell.row - 1];
				const label = cell.text.trimEnd();
				if (!target || !label) continue;
				const outputRow = tableStart + line;
				const end = cell.start + visibleWidth(label);
				const rendered = lines[outputRow]!;
				this.resourceLinks.push({ column: "versionCount", target, row: outputRow, start: cell.start, end });
				const before = sliceByColumn(rendered, 0, cell.start, true);
				const after = sliceByColumn(rendered, end, width - end, true);
				lines[outputRow] = `${before}${inventoryNameLinkStyle()}${label}\x1b[24m\x1b[39m${after}`;
			}
			const name = cells.find(cell => cell.column === nameColumn);
			const row = (name?.row ?? 0) - 1;
			const target = targets[row];
			if (!name?.text || !target) continue;
			const disclosure = disclosures[row];
			let prefix = "";
			if (disclosure && !registered.has(row) && name.text.startsWith(disclosure.marker)) {
				const detailEnd = detailEndRows.get(row);
				this.rowDisclosures.push({
					id: disclosure.id,
					row: tableStart + line,
					start: name.start,
					end: name.start + visibleWidth(disclosure.marker),
					detailEnd: detailEnd === undefined ? undefined : tableStart + detailEnd,
				});
				registered.add(row);
				prefix = name.text.startsWith(disclosure.marker + " ") ? disclosure.marker + " " : disclosure.marker;
			}
			if (this.options?.resourceLinks === false) continue;
			const start = name.start + visibleWidth(prefix);
			const end = name.start + visibleWidth(name.text.trimEnd());
			if (end <= start) continue;
			const outputRow = tableStart + line;
			this.resourceLinks.push({ target, row: outputRow, start, end });
			const rendered = lines[outputRow]!;
			const before = sliceByColumn(rendered, 0, start, true);
			const label = name.text.slice(prefix.length).trimEnd();
			const after = sliceByColumn(rendered, end, width - end, true);
			lines[outputRow] = `${before}${inventoryNameLinkStyle()}${label}\x1b[24m\x1b[39m${after}`;
		}
	}
}
