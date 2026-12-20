import {
	Container,
	Ellipsis,
	Input,
	matchesKey,
	renderTable,
	type SgrMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import type { QuotaCategory, QuotaRow } from "@f5-sales-demo/xcsh-f5-core";
import {
	type QuotaSort,
	type QuotaStatus,
	quotaCategories,
	quotaCategoryCoverage,
	quotaCategoryLabel,
	quotaCategoryStatus,
	quotaComparison,
	quotaComparisonSummary,
	quotaDecision,
	quotaEndpoints,
	quotaInventory,
	quotaRecovery,
	quotaReportScope,
	quotaRowFields,
	quotaStatus,
	sortQuotaRows,
} from "../../services/tenant-quota-report";
import { quotaObjectPressure, type TenantQuotaReport } from "../../services/tenant-quotas";
import { F5_TOOL_BORDER_COLOR, renderOutputBlock } from "../../tui";
import { type Theme, theme } from "../theme/theme";
import {
	matchesSelectorKey,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorNavigationHint,
} from "./selector-frame";

const sorts: readonly QuotaSort[] = ["Priority", "Key", "Used / rate", "Limit / burst"];
const statuses: readonly ("All" | QuotaStatus)[] = [
	"All",
	"Exhausted",
	"Tight",
	"Available",
	"Reported",
	"No finite cap",
	"Unknown",
	"Conflict",
];
const headers: Record<QuotaCategory, string[]> = {
	objects: ["Counter", "Used", "Limit", "Remaining"],
	resources: ["Counter", "Used", "Limit"],
	apis: ["Counter", "Rate", "Burst", "Unit"],
};

function wrap(lines: readonly string[], width: number): string[] {
	return lines.flatMap(line => wrapTextWithAnsi(line.replaceAll(" · ", theme.sep.dot), width));
}

function compactTableTheme() {
	return {
		compact: true,
		symbols: theme.boxSharp,
		border: (value: string) => theme.fg("dim", value),
		bold: (value: string) => theme.bold(value),
	};
}

function wrapCounterFields(fields: string[], width: number): string[] {
	const lines: string[] = [];
	let line = "";
	for (const field of fields) {
		const joined = line ? line + theme.sep.dot + field : field;
		if (line && visibleWidth(joined) > width) {
			lines.push(line);
			line = field;
		} else {
			line = joined;
		}
	}
	return [...lines, line].flatMap(text => wrapTextWithAnsi(text, width));
}

function counterLayout(category: QuotaCategory, rows: QuotaRow[], width: number, fullKeys = false) {
	const labels = headers[category];
	const values = rows.map(row => quotaRowFields(row, true).map(([, value]) => value));
	const widths = labels.map((label, index) =>
		index === 0
			? 0
			: values.reduce(
					(required, fields) => Math.max(required, visibleWidth(fields[index - 1])),
					visibleWidth(label),
				),
	);
	const minimum = widths.slice(1).reduce((sum, cell) => sum + cell, 0) + 4 * labels.length - 2;
	widths[0] = width - minimum;
	const keyLabel = (key: string, available: number) =>
		truncateToWidth(key, available, theme.getSymbolPreset() === "ascii" ? Ellipsis.Ascii : Ellipsis.Unicode);
	if (widths[0] < 14 || width < 50) {
		return {
			header: [],
			records: rows.map((row, index) => [
				...(fullKeys ? wrapTextWithAnsi(row.key, width) : [keyLabel(row.key, width)]),
				...wrapCounterFields(
					values[index].map((value, cell) => `${labels[cell + 1]} ${value}`),
					width,
				),
			]),
		};
	}
	const alignment =
		category === "apis"
			? (["left", "right", "right", "left"] as const)
			: (["left", "right", "right", "right"] as const);
	const sizing = widths.map(minWidth => ({ minWidth, maxWidth: minWidth }));
	const lines = renderTable(
		labels,
		rows.map((row, index) => [fullKeys ? row.key : keyLabel(row.key, widths[0]), ...values[index]]),
		width,
		compactTableTheme(),
		alignment,
		sizing,
	);
	return { header: lines.slice(0, 2), records: lines.slice(2).map(line => [line]) };
}

function quotaCoverageTable(report: TenantQuotaReport, width: number): string[] {
	const labels = { objects: "Objects", resources: "Resources", apis: "API limits" };
	return renderTable(
		["Category", "Rows", "Coverage"],
		quotaCategories(report).map(category => {
			const total = report.rows.filter(row => row.category === category).length;
			return [labels[category], String(total), quotaCategoryCoverage(report, category, total)];
		}),
		width,
		compactTableTheme(),
		["left", "right", "left"],
		[{ minWidth: 9 }, { minWidth: 4 }, { minWidth: 11 }],
	);
}

function counterSection(title: string, category: QuotaCategory, rows: QuotaRow[], width: number): string[] {
	const { header, records } = counterLayout(category, rows, width, true);
	return [theme.bold(title), ...header, ...records.flat()];
}

function evidenceSections(report: TenantQuotaReport): string[][] {
	const comparison = quotaComparisonSummary(report);
	const inventory = quotaInventory(report);
	const recovery = quotaRecovery(report);
	return [
		...(recovery ? [[recovery]] : []),
		comparison.length ? ["Endpoint comparison", ...comparison] : quotaEndpoints(report),
		...(inventory.length ? [["Namespace inventory", ...inventory]] : []),
	];
}

function overviewSections(report: TenantQuotaReport, width: number): string[][] {
	return quotaCategories(report).map(category => {
		const rows = sortQuotaRows(
			report.rows.filter(row => row.category === category),
			"Priority",
		);
		const summary = quotaCategoryStatus(report, category, rows.length);
		const heading = [theme.bold(quotaCategoryLabel[category]), ...wrap([summary], width)];
		if (!rows.length) return heading;
		const { header, records } = counterLayout(category, rows.slice(0, 2), width);
		return [...heading, ...header, ...records.flat()];
	});
}

const quotaCardCache = new WeakMap<TenantQuotaReport, { width: number; theme: Theme; lines: string[] }>();

export function renderQuotaCard(report: TenantQuotaReport, width: number): string[] {
	const cached = quotaCardCache.get(report);
	if (cached?.width === width && cached.theme === theme) return cached.lines;

	const inner = Math.max(1, width - 3);
	const withSymbols = (lines: string[]) => lines.map(line => line.replaceAll(" · ", theme.sep.dot));
	const sections = [
		withSymbols([...quotaReportScope(report), report.completeness]),
		withSymbols(quotaDecision(report)),
	];
	const evidence = evidenceSections(report).map(withSymbols);
	const showEvidenceFirst = Boolean(
		report.key || report.verifyLimits || report.inventory || report.usage.status !== 200,
	);
	if (showEvidenceFirst) sections.push(...evidence);
	sections.push(quotaCoverageTable(report, inner));

	const { exhausted, tight, available, unknown, uncapped } = quotaObjectPressure(report.rows);
	if (exhausted.length + tight.length + available + unknown + uncapped > 0) {
		sections.push(
			wrapCounterFields(
				[
					`${exhausted.length} exhausted`,
					`${tight.length} tight`,
					`${available} available`,
					`${unknown} unknown`,
					`${uncapped} no finite cap`,
				],
				inner,
			),
		);
	}
	if (exhausted.length) sections.push(counterSection("Exhausted object quotas", "objects", exhausted, inner));
	if (tight.length) sections.push(counterSection("Tight object quotas", "objects", tight, inner));
	const priority = new Set([...exhausted, ...tight]);
	for (const category of quotaCategories(report)) {
		const rows = report.rows.filter(row => row.category === category);
		const remaining = sortQuotaRows(
			rows.filter(row => !priority.has(row)),
			"Priority",
		);
		if (remaining.length) {
			const title = category === "objects" && priority.size ? "Other object quotas" : quotaCategoryLabel[category];
			sections.push(counterSection(title, category, remaining, inner));
		} else if (!rows.length) {
			sections.push([theme.bold(quotaCategoryLabel[category]), quotaCategoryStatus(report, category, 0)]);
		}
	}
	if (!showEvidenceFirst) sections.push(...evidence);
	sections.push([
		`${report.rows.length} ${report.rows.length === 1 ? "counter" : "counters"} captured`,
		`/tenant-quotas --last${theme.sep.dot}search/export`,
	]);
	const lines = renderOutputBlock(
		{
			header: theme.fg("toolTitle", theme.bold("Tenant quota report")),
			width,
			borderColor: F5_TOOL_BORDER_COLOR,
			sections: sections.filter(lines => lines.length).map(lines => ({ lines })),
		},
		theme,
	);
	quotaCardCache.set(report, { width, theme, lines });
	return lines;
}

export type TenantQuotaReportAction = "export";

export class TenantQuotaReportComponent extends Container {
	notice = "";
	#view: "overview" | "counters" | "inspect" = "overview";
	#categories: readonly QuotaCategory[];
	#category = 0;
	#selected = 0;
	#offset = 0;
	#pageSize = 1;
	#lastOffset = 0;
	#sort = 0;
	#status = 0;
	#search = new Input();

	constructor(
		private readonly report: TenantQuotaReport,
		private readonly done: (action?: TenantQuotaReportAction) => void,
		private readonly height: () => number,
	) {
		super();
		this.#categories = quotaCategories(report);
		const firstPopulated = report.rows[0]?.category;
		if (firstPopulated) this.#category = Math.max(0, this.#categories.indexOf(firstPopulated));
	}

	set focused(value: boolean) {
		this.#search.focused = value;
	}
	get focused(): boolean {
		return this.#search.focused;
	}

	#rows(category: QuotaCategory): QuotaRow[] {
		const search = this.#search.getValue().toLowerCase().trim();
		const status = statuses[this.#status];
		return sortQuotaRows(
			this.report.rows.filter(
				row =>
					row.category === category &&
					(status === "All" || quotaStatus(row) === status) &&
					(!search ||
						[row.key, ...quotaRowFields(row).map(([, value]) => value)].some(value =>
							value.toLowerCase().includes(search),
						)),
			),
			sorts[this.#sort],
		);
	}

	override render(width: number): string[] {
		const inner = selectorFrameContentWidth(width);
		const height = this.height();
		const category = this.#categories[this.#category];
		const rows = this.#rows(category);
		const row = rows[this.#selected];
		const scope = wrap([...quotaReportScope(this.report), ...quotaDecision(this.report)], inner);
		let title = "Tenant quotas";
		const navigation = [...scope, ...(this.notice ? [truncateToWidth(this.notice, inner)] : [])];
		let footer: string[];
		let body: { line: string; selected?: boolean }[];
		let sticky = 0;
		if (this.#view === "counters") {
			title = "Tenant quota details";
			const searchLabel = "Search ";
			navigation.push(
				quotaCategoryLabel[category],
				`${searchLabel}${this.#search.render(Math.max(1, inner - searchLabel.length))[0] ?? ""}`,
			);
			footer = [
				`F2 ${sorts[this.#sort]} · F3 ${statuses[this.#status]}`,
				"F2 sort · F3 filter · F4 export",
				...(this.#categories.length > 1 ? ["Tab / Shift+Tab: category"] : []),
				selectorCancelHint(this.#search.getValue() ? "clear search" : "overview"),
				selectorNavigationHint("inspect"),
			].filter(Boolean);
			if (height < 18) footer = [selectorCancelHint(this.#search.getValue() ? "clear search" : "overview")];
			const { header, records } = counterLayout(category, rows, inner);
			const rowHeight = records.reduce((height, record) => Math.max(height, record.length), 1);
			const capacity = height - 4 - navigation.length - wrap(footer, inner).length;
			const useFullRecords = capacity >= rowHeight + header.length;
			const tableHeader = useFullRecords ? header : [];
			sticky = tableHeader.length;
			this.#pageSize = Math.max(1, Math.floor((capacity - sticky) / (useFullRecords ? rowHeight : 1)));
			const from = Math.floor(this.#selected / this.#pageSize) * this.#pageSize;
			const page = records.slice(from, from + this.#pageSize);
			const selectedRows = page.flatMap((record, index) =>
				(useFullRecords ? record : [truncateToWidth(rows[from + index].key, inner)]).map(line => ({
					line,
					selected: index + from === this.#selected,
				})),
			);
			body = [...tableHeader.map(line => ({ line })), ...selectedRows];
			if (!rows.length) {
				const total = this.report.rows.filter(row => row.category === category).length;
				body = wrap(
					[total ? "No matching counters" : quotaCategoryStatus(this.report, category, total)],
					inner,
				).map(line => ({ line }));
			}
			const position = rows.length ? `${this.#selected + 1}/${rows.length}` : "0 matches";
			navigation[navigation.length - 2] = truncateToWidth(`${quotaCategoryLabel[category]} · ${position}`, inner);
		} else {
			const inspect = this.#view === "inspect" && row;
			title = inspect ? "Quota counter" : title;
			const evidenceFirst = this.report.usage.status !== 200 || this.report.verifyLimits;
			const sections = inspect
				? [
						[
							row.key,
							`Status · ${quotaStatus(row)}`,
							...quotaRowFields(row).map(([label, value]) => `${label} ${value}`),
						],
						row.comparison ? quotaComparison(this.report, row) : quotaEndpoints(this.report),
						quotaInventory(this.report),
					]
				: [
						[this.report.completeness],
						...(evidenceFirst ? evidenceSections(this.report) : overviewSections(this.report, inner)),
						...(evidenceFirst ? overviewSections(this.report, inner) : evidenceSections(this.report)),
					];
			footer = [
				...(inspect ? [] : [`${selectorKeys("confirm")} to open quota details`, "F4 export"]),
				selectorCancelHint(inspect ? "counters" : "close"),
			];
			const lines = sections.flatMap(section => wrap(section, inner));
			const capacity = Math.max(1, height - 4 - navigation.length - wrap(footer, inner).length);
			if (lines.length > capacity) footer.push(`${selectorKeys("pageUp")}/${selectorKeys("pageDown")}: more`);
			this.#pageSize = Math.max(1, height - 4 - navigation.length - wrap(footer, inner).length);
			this.#lastOffset = Math.max(0, lines.length - this.#pageSize);
			this.#offset = Math.min(this.#lastOffset, this.#offset);
			body = lines.slice(this.#offset, this.#offset + this.#pageSize).map(line => ({ line }));
		}
		const selected = body.findIndex(item => item.selected);
		return selectorFrame(
			width,
			height,
			title,
			"",
			navigation,
			body.map(item => selectorCompactRow(item.line, item.selected)),
			[],
			footer,
			{
				stickyBodyRows: sticky,
				selectedBodyIndex: selected,
				selectedBodyEndIndex: body.findLastIndex(item => item.selected),
			},
		);
	}

	handleInput(data: string): void {
		if (this.#view !== "inspect" && matchesKey(data, "f4")) {
			this.done("export");
			return;
		}
		if (matchesSelectorKey(data, "cancel")) {
			if (this.#view === "inspect") this.#view = "counters";
			else if (this.#view === "counters" && this.#search.getValue()) {
				this.#search.setValue("");
				this.#selected = 0;
			} else if (this.#view === "counters") this.#view = "overview";
			else this.done();
			this.#offset = 0;
			return;
		}
		if (matchesSelectorKey(data, "confirm")) {
			if (this.#view === "overview") this.#view = "counters";
			else if (this.#view === "counters" && this.#rows(this.#categories[this.#category]).length)
				this.#view = "inspect";
			this.#offset = 0;
			return;
		}
		const delta = matchesSelectorKey(data, "pageDown")
			? this.#pageSize
			: matchesSelectorKey(data, "pageUp")
				? -this.#pageSize
				: matchesSelectorKey(data, "down")
					? 1
					: matchesSelectorKey(data, "up")
						? -1
						: 0;
		if (delta) {
			this.#move(delta);
			return;
		}
		if (this.#view !== "counters") return;
		if (matchesKey(data, "f2")) this.#sort = (this.#sort + 1) % sorts.length;
		else if (matchesKey(data, "f3")) this.#status = (this.#status + 1) % statuses.length;
		else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			const step = matchesKey(data, "tab") ? 1 : -1;
			this.#category = (this.#category + step + this.#categories.length) % this.#categories.length;
		} else {
			const query = this.#search.getValue();
			this.#search.handleInput(data);
			if (query === this.#search.getValue()) return;
		}
		this.#selected = 0;
	}

	routeMouse(event: SgrMouseEvent): void {
		if (event.wheel !== null && !event.release) this.#move(event.wheel);
	}

	#move(delta: number): void {
		if (this.#view === "counters") {
			const last = Math.max(0, this.#rows(this.#categories[this.#category]).length - 1);
			this.#selected = Math.max(0, Math.min(last, this.#selected + delta));
		} else {
			this.#offset = Math.max(0, Math.min(this.#lastOffset, this.#offset + delta));
		}
	}
}
