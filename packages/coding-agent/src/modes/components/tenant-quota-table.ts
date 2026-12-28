import {
	Container,
	Ellipsis,
	Input,
	matchesKey,
	type PaintedTableRows,
	renderTable,
	type SgrMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import type { QuotaCategory, QuotaRow } from "@f5-sales-demo/xcsh-f5-core";
import {
	type QuotaSort,
	quotaCategoryStatus,
	quotaEndpoints,
	quotaStatus,
	quotaStatuses,
	sortQuotaRows,
} from "../../services/tenant-quota-report";
import type { TenantQuotaReport } from "../../services/tenant-quotas";
import { theme } from "../theme/theme";
import {
	matchesSelectorKey,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
} from "./selector-frame";

const tabs = [
	{ category: "objects", label: "Object Limits", heading: "Quota Type" },
	{ category: "apis", label: "API Limits", heading: "API Endpoint" },
	{ category: "resources", label: "Resource Limits", heading: "Resource Name" },
] as const;
const sorts: readonly QuotaSort[] = ["Key", "Used / rate", "Limit / burst", "Priority"];
const statuses = ["All", ...quotaStatuses] as const;
const percentage = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 0 });

function headings(tab: (typeof tabs)[number]): string[] {
	return [
		tab.heading,
		"Object Name",
		...(tab.category === "apis" ? ["Rate Limit", "Burst"] : ["Quota Value", "Current Usage", "Quota Used"]),
		"Description",
	];
}

function utilization(row: QuotaRow, withBar: boolean): string {
	if (row.used == null || row.maximum == null || row.maximum <= 0) return "N/A";
	const ratio = row.used / row.maximum;
	const formatted = percentage.format(ratio);
	const label = row.used > 0 && formatted === "0%" ? "~0%" : formatted;
	if (!withBar) return label;
	const full = Math.round(Math.min(1, ratio) * 5);
	const ascii = theme.getSymbolPreset() === "ascii";
	return `${(ascii ? "#" : "█").repeat(full)}${(ascii ? "-" : "░").repeat(5 - full)} ${label}`;
}

function quotaCells(row: QuotaRow, withBar = true): string[] {
	return [
		row.displayName ?? "N/A",
		row.key,
		...(row.category === "apis"
			? [
					row.rate == null ? "N/A" : `${row.rate} ${row.unit?.replaceAll("-", " ") ?? "(unit unavailable)"}`,
					String(row.burst ?? "N/A"),
				]
			: [
					row.maximum === -1 ? "Not applicable" : String(row.maximum ?? "N/A"),
					String(row.used ?? "N/A"),
					utilization(row, withBar),
				]),
		row.description ?? "N/A",
	];
}

function narrowRow(columns: string[], cells: string[], width: number): string[] {
	const field = (index: number) => `${theme.bold(columns[index])}: ${cells[index]}`;
	const lines = [field(0), field(1)];
	let metrics = "";
	for (let index = 2; index < columns.length - 1; index++) {
		const label = field(index);
		const joined = metrics ? metrics + theme.sep.dot + label : label;
		if (metrics && visibleWidth(joined) > width) {
			lines.push(metrics);
			metrics = label;
		} else metrics = joined;
	}
	lines.push(metrics, field(columns.length - 1));
	return lines.flatMap(line => wrap(line, width));
}

function layout(columns: string[], rows: QuotaRow[], width: number) {
	const minimum = columns.reduce((sum, label) => sum + visibleWidth(label) + 4, 12);
	const aligned = width >= minimum;
	const ellipsis = theme.getSymbolPreset() === "ascii" ? Ellipsis.Ascii : Ellipsis.Unicode;
	const cells = rows.map(row => quotaCells(row));
	// Keep the preview short enough for other rows. Inspection retains the full description.
	const preview = (row: string[], limit: number) => [
		...row.slice(0, -1),
		truncateToWidth(row.at(-1)!, limit, ellipsis),
	];
	const reflow = () => ({
		header: [],
		records: cells.map(row => narrowRow(columns, preview(row, Math.max(15, width - 13)), width)),
	});
	if (!aligned) return reflow();

	const painted: PaintedTableRows = new Map();
	const records = rows.map((): string[] => []);
	const header: string[] = [];
	const nameSpace = Math.min(12, Math.floor((width - minimum) / 2));
	const sizing = columns.map((label, index) => ({
		minWidth: visibleWidth(label) + (index === 0 ? nameSpace : 0),
		maxWidth: index === 0 ? 30 : index === 1 ? 46 : index === columns.length - 1 ? 54 : undefined,
	}));
	const lines = renderTable(
		columns,
		cells.map(row => preview(row, 100)),
		width,
		{
			compact: true,
			symbols: theme.boxSharp,
			border: line => theme.fg("dim", line),
			bold: line => theme.bold(line),
		},
		columns.map((_, index) => (index > 1 && index < columns.length - 1 ? "right" : "left")),
		sizing,
		painted,
	);
	// The shared renderer can reflow when long values compete for space.
	if (painted.get(0)?.[0]?.row !== 0) return reflow();
	for (const [index, line] of lines.entries()) {
		const row = painted.get(index)?.[0]?.row;
		if (row) records[row - 1].push(line);
		else header.push(line);
	}
	return { header, records };
}

interface TabState {
	search: Input;
	selected: number;
	sort: number;
	status: number;
}

export type TenantQuotaTableAction = "export" | "pressure";

export class TenantQuotaTable extends Container {
	report?: TenantQuotaReport;
	refreshing = false;
	refreshError = "";
	notice = "";
	#tab: number;
	#states = tabs.map((): TabState => ({ search: new Input(), selected: 0, sort: 0, status: 0 }));
	#focused = false;
	#inspect = false;
	#detailPage = 1;
	#detailOffset = 0;
	#detailEnd = 0;
	#nextPage = 0;
	#previousPage = 0;
	#cache?: { width: number; rows: QuotaRow[]; result: ReturnType<typeof layout> };
	#matches?: QuotaRow[];

	constructor(
		start: QuotaCategory,
		private readonly tenant: string,
		private readonly done: (action?: TenantQuotaTableAction) => void,
		private readonly refresh: () => void,
		private readonly height: () => number,
	) {
		super();
		this.#tab = tabs.findIndex(tab => tab.category === start);
	}

	get category(): QuotaCategory {
		return tabs[this.#tab].category;
	}

	get #state(): TabState {
		return this.#states[this.#tab];
	}

	set focused(value: boolean) {
		this.#focused = value;
		this.#state.search.focused = value && !this.#inspect;
	}

	get focused(): boolean {
		return this.#focused;
	}

	update(report: TenantQuotaReport): void {
		const keys = this.#states.map((state, index) => this.#rows(index)[state.selected]?.key);
		this.report = report;
		for (const [index, state] of this.#states.entries()) {
			const rows = this.#rows(index);
			const selected = rows.findIndex(row => row.key === keys[index]);
			state.selected = selected < 0 ? Math.min(state.selected, Math.max(0, rows.length - 1)) : selected;
		}
		this.#matches = undefined;
	}

	#rows(index: number): QuotaRow[] {
		const state = this.#states[index];
		const query = state.search.getValue().trim().toLowerCase();
		const status = statuses[state.status];
		const category = tabs[index].category;
		const rows = (this.report?.rows ?? []).filter(
			row =>
				row.category === category &&
				(status === "All" || quotaStatus(row) === status) &&
				(!query ||
					[...quotaCells(row, false), quotaStatus(row)].some(value => value.toLowerCase().includes(query))),
		);
		return state.sort === 0
			? rows.toSorted((a, b) => (a.key < b.key ? -1 : Number(a.key > b.key)))
			: sortQuotaRows(rows, sorts[state.sort]);
	}

	#currentRows(): QuotaRow[] {
		this.#matches ??= this.#rows(this.#tab);
		return this.#matches;
	}

	override render(width: number): string[] {
		const height = this.height();
		const inner = selectorFrameContentWidth(width, true);
		const rows = this.#currentRows();
		const tab = tabs[this.#tab];
		const columns = headings(tab);
		const scope = [`Tenant ${this.report?.tenant ?? this.tenant}`];
		if (this.report) {
			scope.push(`Observed ${this.report.observedAt}`);
			if (this.report.targetNamespace && (inner >= 76 || this.#inspect))
				scope.push(`Selected namespace ${this.report.targetNamespace}`);
		}
		const navigation = wrap(scope.join(theme.sep.dot), inner);
		const notice = this.refreshError || this.notice;
		if (notice) navigation.push(...wrap(notice, inner));
		const row = rows[this.#state.selected];
		if (this.#inspect && row) return this.#renderDetails(width, height, inner, navigation, columns, row);

		const tabLine = tabs
			.map(({ label }, index) => (index === this.#tab ? theme.bold(theme.fg("accent", `[${label}]`)) : label))
			.join(theme.sep.dot);
		navigation.unshift(...wrap(tabLine, inner));
		const searchLabel = "Search ";
		navigation.push(searchLabel + (this.#state.search.render(Math.max(1, inner - searchLabel.length))[0] ?? ""), " ");
		const narrow = inner < 76;
		const footer = [
			`F2 sort: ${sorts[this.#state.sort]}${theme.sep.dot}F3 filter: ${statuses[this.#state.status]}`,
			["F4 export", "F5 refresh", narrow ? "F6 pressure" : "F6 pressure overview"].join(theme.sep.dot),
			[
				narrow ? "Tab/Shift+Tab" : "Tab / Shift+Tab: category",
				narrow ? "PgUp/PgDn" : `${selectorKeys("pageUp")}/${selectorKeys("pageDown")}: page`,
				rows.length ? `${selectorKeys("confirm")} to inspect` : "",
				selectorCancelHint(this.#state.search.getValue() ? "clear search" : "close"),
			]
				.filter(Boolean)
				.join(theme.sep.dot),
		];
		const capacity = this.#capacity(inner, navigation, footer);
		const body = [];
		if (rows.length) {
			const table = this.#layout(width, inner, rows, columns);
			const selected = this.#state.selected;
			const available = Math.max(1, capacity - table.header.length);
			let start = 0;
			let end = 0;
			let occupied = 0;
			this.#previousPage = 0;
			for (const record of table.records) {
				if (occupied && occupied + record.length > available) {
					if (end > selected) break;
					this.#previousPage = start;
					start = end;
					occupied = 0;
				}
				occupied += record.length;
				end++;
			}
			this.#nextPage = end < rows.length ? end : selected;
			body.push(
				...table.header.map(line => selectorCompactRow(line)),
				...table.records
					.slice(start, end)
					.flatMap((record, index) =>
						record.slice(0, available).map(line => selectorCompactRow(line, start + index === selected)),
					),
			);
			navigation[navigation.length - 1] =
				`Rows ${start + 1}-${end} of ${rows.length}${theme.sep.dot}Selected ${selected + 1}`;
		} else {
			navigation[navigation.length - 1] = "0 rows";
			const total = this.report?.rows.filter(row => row.category === this.category).length ?? 0;
			const empty = total
				? "No matching counters"
				: this.report
					? quotaCategoryStatus(this.report, this.category, total)
					: this.refreshing
						? "Reading tenant quotas"
						: "";
			body.push(...wrap(empty, inner).map(line => selectorCompactRow(line)));
		}
		if (this.refreshing && this.report) navigation[navigation.length - 1] += `${theme.sep.dot}Refreshing`;
		return selectorFrame(width, height, "Tenant quotas", "", navigation, body, [], footer, { fullWidth: true });
	}

	#layout(width: number, inner: number, rows: QuotaRow[], columns: string[]) {
		if (this.#cache?.width !== width || this.#cache?.rows !== rows)
			this.#cache = { width, rows, result: layout(columns, rows, inner) };
		return this.#cache.result;
	}

	#capacity(inner: number, navigation: string[], footer: string[]): number {
		return Math.max(1, this.height() - 4 - navigation.length - footer.flatMap(line => wrap(line, inner)).length);
	}

	#renderDetails(
		width: number,
		height: number,
		inner: number,
		navigation: string[],
		columns: string[],
		row: QuotaRow,
	): string[] {
		const values = quotaCells(row, false);
		const lines = [`Exact key ${row.key}`, `Status ${quotaStatus(row)}`];
		for (const [index, label] of columns.entries()) {
			if (label === "Object Name") continue;
			lines.push(label === "Description" ? label : `${label} ${values[index]}`);
			if (label === "Description") lines.push(values[index]);
		}
		if (this.report) lines.push(...quotaEndpoints(this.report));
		const detail = lines.flatMap(line => wrap(line, inner));
		const footer = [selectorCancelHint("table"), `${selectorKeys("pageUp")}/${selectorKeys("pageDown")}: more`];
		this.#detailPage = this.#capacity(inner, navigation, footer);
		this.#detailEnd = Math.max(0, detail.length - this.#detailPage);
		this.#detailOffset = Math.min(this.#detailEnd, this.#detailOffset);
		const body = detail.slice(this.#detailOffset, this.#detailOffset + this.#detailPage);
		return selectorFrame(
			width,
			height,
			"Quota details",
			"",
			navigation,
			body.map(line => selectorCompactRow(line)),
			[],
			footer,
			{ fullWidth: true },
		);
	}

	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) {
			if (this.#inspect) {
				this.#inspect = false;
				this.focused = this.#focused;
			} else if (this.#state.search.getValue()) {
				this.#state.search.setValue("");
				this.#reset();
			} else this.done();
			return;
		}
		if (matchesSelectorKey(data, "up")) return this.#move(-1);
		if (matchesSelectorKey(data, "down")) return this.#move(1);
		const next = matchesSelectorKey(data, "pageDown");
		if (next || matchesSelectorKey(data, "pageUp")) {
			if (this.#inspect) this.#move(this.#detailPage * (next ? 1 : -1));
			else if (this.#currentRows().length) this.#state.selected = next ? this.#nextPage : this.#previousPage;
			return;
		}
		if (this.#inspect) return;
		if (matchesSelectorKey(data, "confirm")) {
			if (!this.#currentRows().length) return;
			this.#inspect = true;
			this.#detailOffset = 0;
			this.focused = this.#focused;
			return;
		}
		if (matchesKey(data, "f4")) {
			if (this.report) this.done("export");
		} else if (matchesKey(data, "f5")) this.refresh();
		else if (matchesKey(data, "f6")) {
			if (this.report) this.done("pressure");
		} else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			this.#state.search.focused = false;
			const step = matchesKey(data, "tab") ? 1 : -1;
			this.#tab = (this.#tab + step + tabs.length) % tabs.length;
			this.#matches = undefined;
			this.focused = this.#focused;
		} else if (matchesKey(data, "f2")) {
			this.#state.sort = (this.#state.sort + 1) % sorts.length;
			this.#reset();
		} else if (matchesKey(data, "f3")) {
			this.#state.status = (this.#state.status + 1) % statuses.length;
			this.#reset();
		} else {
			const before = this.#state.search.getValue();
			this.#state.search.handleInput(data);
			if (before !== this.#state.search.getValue()) this.#reset();
		}
	}

	routeMouse(event: SgrMouseEvent): void {
		if (event.wheel !== null && !event.release) this.#move(event.wheel);
	}

	#reset(): void {
		this.#matches = undefined;
		this.#state.selected = 0;
	}

	#move(delta: number): void {
		if (this.#inspect) this.#detailOffset = Math.max(0, Math.min(this.#detailEnd, this.#detailOffset + delta));
		else {
			const end = Math.max(0, this.#currentRows().length - 1);
			this.#state.selected = Math.max(0, Math.min(end, this.#state.selected + delta));
		}
	}
}

function wrap(text: string, width: number): string[] {
	return text ? wrapTextWithAnsi(text.replaceAll(" · ", theme.sep.dot), width) : [];
}
