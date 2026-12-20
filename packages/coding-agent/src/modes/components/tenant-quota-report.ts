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
import { theme } from "../theme/theme";
import { editorKey } from "./keybinding-hints";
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
	return wrap([...lines, line], width);
}

function counterLayout(
	category: QuotaCategory,
	rows: QuotaRow[],
	width: number,
	keyLimit = Infinity,
	fullKeys = false,
) {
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
	widths[0] = Math.min(keyLimit, width - minimum);
	const keyLabel = (key: string, available: number) =>
		truncateToWidth(key, available, theme.getSymbolPreset() === "ascii" ? Ellipsis.Ascii : Ellipsis.Unicode);
	if (widths[0] < 14 || width < 50 || (fullKeys && rows.some(row => visibleWidth(row.key) > widths[0]))) {
		return {
			header: [],
			records: rows.map((row, index) => [
				...(fullKeys ? wrap([row.key], width) : [keyLabel(row.key, Math.min(width, keyLimit))]),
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
		rows.map((row, index) => [keyLabel(row.key, widths[0]), ...values[index]]),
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

function quotaPressureLines(report: TenantQuotaReport, width: number, expanded: boolean): string[] {
	const { exhausted, tight, available, uncapped, unknown } = quotaObjectPressure(report.rows);
	const total = exhausted.length + tight.length;
	const status =
		available || unknown || uncapped
			? wrapCounterFields([`${available} available`, `${unknown} unknown`, `${uncapped} no finite cap`], width)
			: [];
	if (!total) return [...(available ? ["No exhausted or tight object quotas"] : []), ...status];
	const counts = `${exhausted.length} exhausted · ${tight.length} tight`;
	if (expanded) {
		const group = (title: string, rows: QuotaRow[]) => {
			if (!rows.length) return [];
			const { header, records } = counterLayout("objects", rows, width, Infinity, true);
			return [theme.bold(title), ...header, ...records.flat()];
		};
		return [
			counts,
			...status,
			...group("Exhausted object quotas", exhausted),
			...group("Tight object quotas", tight),
		];
	}
	const limit = width < 50 ? 2 : 4;
	const exhaustedShown = Math.min(exhausted.length, limit - Math.min(tight.length, limit / 2));
	const rows = [...exhausted.slice(0, exhaustedShown), ...tight.slice(0, limit - exhaustedShown)];
	const { header, records } = counterLayout("objects", rows, width, 32);
	const expand =
		rows.length < total || rows.some(row => visibleWidth(row.key) > 32) ? editorKey("app.tools.expand") : "";
	return [
		`${counts} · ${rows.length}/${total} shown`,
		...status,
		...header,
		...records.flat(),
		...(expand ? [`${expand} for all priority counters`] : []),
	];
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

function overviewSections(report: TenantQuotaReport, width: number, limit: number): string[][] {
	return quotaCategories(report).map(category => {
		const rows = sortQuotaRows(
			report.rows.filter(row => row.category === category),
			"Priority",
		);
		const label = quotaCategoryLabel[category];
		const summary = quotaCategoryStatus(report, category, rows.length);
		const heading = [theme.bold(label), ...wrap([summary], width)];
		if (!rows.length) return heading;
		const { header, records } = counterLayout(category, rows.slice(0, limit), width);
		return [...heading, ...header, ...records.flat()];
	});
}

export function renderQuotaCard(
	report: TenantQuotaReport,
	width: number,
	expanded: boolean,
	condensed: boolean,
): string[] {
	const cardWidth = Math.min(width, 100);
	const inner = Math.max(1, cardWidth - 3);
	const browse = ["/tenant-quotas --last · browse/export"];
	const scope = [...quotaReportScope(report), report.completeness];
	const evidence = evidenceSections(report);
	const decision = quotaDecision(report);
	const focusEvidence = report.verifyLimits || report.inventory ? evidence : [];
	const sections: string[][] = [];
	// Keep the focused counter's status and values together in the transcript preview.
	if (condensed && !expanded) {
		sections.push(scope, ["Expand for quota report"], browse);
	} else {
		if (decision.length) sections.push(decision);
		sections.push(...focusEvidence, scope);
	}
	if (!condensed || expanded) {
		if (!report.key && !report.category) {
			sections.push(quotaCoverageTable(report, inner), quotaPressureLines(report, inner, expanded));
		} else if (report.rows.length === 1 && !expanded) {
			const row = report.rows[0];
			sections.push([
				row.key,
				...wrapCounterFields(
					quotaRowFields(row).map(([label, value]) => `${label.toLowerCase()} ${value}`),
					inner,
				),
			]);
		} else {
			sections.push(...overviewSections(report, inner, expanded ? Infinity : 2));
		}
		if (!focusEvidence.length) sections.push(...evidence);
		sections.push(browse);
	}
	return renderOutputBlock(
		{
			header: theme.fg("toolTitle", theme.bold("Tenant quota report")),
			width: cardWidth,
			borderColor: F5_TOOL_BORDER_COLOR,
			sections: sections
				.filter(lines => lines.length)
				.map(lines => ({
					lines: lines.map(line => line.replaceAll(" · ", theme.sep.dot)),
				})),
		},
		theme,
	);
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
						...(evidenceFirst ? evidenceSections(this.report) : overviewSections(this.report, inner, 2)),
						...(evidenceFirst ? overviewSections(this.report, inner, 2) : evidenceSections(this.report)),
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
