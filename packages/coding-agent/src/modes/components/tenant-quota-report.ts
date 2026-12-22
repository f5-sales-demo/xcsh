import {
	Container,
	Ellipsis,
	Input,
	matchesKey,
	padding,
	renderTable,
	type SgrMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { type QuotaCategory, type QuotaRow, quotaMetadataText } from "@f5-sales-demo/xcsh-f5-core";
import {
	type QuotaSort,
	quotaCategories,
	quotaCategoryCoverage,
	quotaCategoryLabel,
	quotaCategoryStatus,
	quotaComparison,
	quotaComparisonSummary,
	quotaDecision,
	quotaEndpoints,
	quotaInventory,
	quotaPressureGroups,
	quotaPressureSummary,
	quotaRecovery,
	quotaReportScope,
	quotaRowContext,
	quotaRowFields,
	quotaStatus,
	quotaStatuses,
	quotaTightDetails,
	quotaUnusedSummary,
	sortQuotaRows,
} from "../../services/tenant-quota-report";
import type { TenantQuotaReport } from "../../services/tenant-quotas";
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
const statuses = ["All", ...quotaStatuses] as const;
const figureLabels: Record<QuotaCategory, string[]> = {
	objects: ["Used", "Limit", "Remaining"],
	resources: ["Used", "Limit"],
	apis: ["Rate", "Burst", "Unit"],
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

function descriptionPreview(text: string, width: number, limit = 2): string[] {
	if (limit < 1) return [];
	const lines = wrapTextWithAnsi(text, width);
	if (lines.length <= limit) return lines;
	const marker = theme.getSymbolPreset() === "ascii" && width >= 3 ? "..." : "…";
	const end = truncateToWidth(lines[limit - 1], width - marker.length, Ellipsis.Omit).trimEnd();
	return [...lines.slice(0, limit - 1), end + marker];
}

function counterLayout(
	category: QuotaCategory,
	rows: QuotaRow[],
	width: number,
	{ maxRows = Infinity, includeType = false } = {},
) {
	const labels = figureLabels[category];
	const entries = rows.map(row => ({
		key: row.key,
		values: quotaRowFields(row, true).map(([, value]) => value),
		description: quotaMetadataText(row.description) ?? quotaMetadataText(row.displayName),
		context: [...quotaTightDetails(row), quotaRowContext(row, includeType)].filter(Boolean).join(theme.sep.dot),
	}));
	const gap = "   ";
	const valueWidths = labels.map((label, index) =>
		entries.reduce((required, entry) => Math.max(required, visibleWidth(entry.values[index])), visibleWidth(label)),
	);
	const figureSpace = valueWidths.reduce((sum, cell) => sum + cell + gap.length, 0);
	const naturalKeyWidth = entries.reduce((required, entry) => Math.max(required, visibleWidth(entry.key)), 7);
	const keyWidth = Math.min(36, naturalKeyWidth, width - figureSpace);
	const indent = width > 2 ? "  " : "";
	const addDetails = (lines: string[], context: string, description?: string) => {
		for (const detail of [description, context]) {
			if (!detail) continue;
			const preview = descriptionPreview(detail, width - indent.length, Math.min(2, maxRows - lines.length));
			lines.push(...preview.map(line => indent + theme.fg("muted", line)));
		}
		return lines;
	};
	if (keyWidth < Math.min(14, naturalKeyWidth)) {
		return {
			header: [],
			records: entries.map(({ key, values, description, context }) =>
				addDetails(
					[
						...wrapTextWithAnsi(key, width),
						...wrapCounterFields(
							values.map((value, index) => `${labels[index]} ${value}`),
							width,
						),
					],
					context,
					description,
				),
			),
		};
	}
	const descriptionWidth = Math.min(52, width - keyWidth - figureSpace - gap.length);
	const hasDescriptionColumn = descriptionWidth >= 28 && entries.some(entry => entry.description);
	const widths = [keyWidth, ...valueWidths, ...(hasDescriptionColumn ? [descriptionWidth] : [])];
	const aligned = (cells: string[]) =>
		cells
			.map((text, index) => {
				const pad = padding(widths[index] - visibleWidth(text));
				const label = labels[index - 1];
				return label && label !== "Unit" ? pad + text : text + pad;
			})
			.join(gap)
			.trimEnd();
	return {
		header: entries.length
			? [
					theme.bold(aligned(["Counter", ...labels, ...(hasDescriptionColumn ? ["Description"] : [])])),
					theme.fg("dim", widths.map(cell => theme.boxSharp.horizontal.repeat(cell)).join(gap)),
				]
			: [],
		records: entries.map(({ key, values, description, context }) => {
			const keyLines = wrapTextWithAnsi(key, keyWidth);
			const preview = hasDescriptionColumn && description ? descriptionPreview(description, descriptionWidth) : [];
			const lines = Array.from({ length: Math.max(keyLines.length, preview.length) }, (_, index) =>
				aligned([
					keyLines[index] ?? "",
					...(index === 0 ? values : labels.map(() => "")),
					...(preview[index] ? [preview[index]] : []),
				]),
			);
			return addDetails(lines, context, hasDescriptionColumn ? undefined : description);
		}),
	};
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
	const { header, records } = counterLayout(category, rows, width);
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

function counterTables(rows: QuotaRow[], width: number): string[] {
	// Mixed categories can appear in the same priority group. Keep the row order
	// while giving adjacent counters with the same units a shared column header.
	const runs: QuotaRow[][] = [];
	for (const row of rows) {
		const last = runs.at(-1);
		if (last?.[0].category === row.category) last.push(row);
		else runs.push([row]);
	}
	return runs.flatMap(run => {
		const { header, records } = counterLayout(run[0].category, run, width, { includeType: true });
		return [...header, ...records.flat()];
	});
}

function pressureSections(groups: ReturnType<typeof quotaPressureGroups>, width: number, preview = false): string[][] {
	return groups.map(({ title, rows }) => [
		theme.bold(title),
		...[...Map.groupBy(preview ? rows.slice(0, 2) : rows, quotaStatus)].flatMap(([status, matches]) => [
			theme.fg("muted", status),
			...counterTables(matches, width),
		]),
	]);
}

function overviewSections(report: TenantQuotaReport, width: number): string[][] {
	const groups = quotaPressureGroups(report.rows);
	const priority = new Set(groups.flatMap(group => group.rows));
	const unallocated = report.rows.filter(row => quotaStatus(row) === "No quota allocated");
	const unused = quotaUnusedSummary(report.rows);
	return [
		wrap([quotaPressureSummary(report.rows, true)], width),
		...pressureSections(groups, width, true),
		...quotaCategories(report).map(category => {
			const rows = report.rows.filter(row => row.category === category);
			const summary = quotaCategoryStatus(report, category, rows.length);
			const remaining = rows.filter(row => !priority.has(row) && !unallocated.includes(row));
			const preview = sortQuotaRows(remaining, "Priority").slice(0, 2);
			return [theme.bold(quotaCategoryLabel[category]), ...wrap([summary], width), ...counterTables(preview, width)];
		}),
		...(unused ? [wrap([unused], width)] : []),
		...(unallocated.length ? [wrap([`No quota allocated · ${unallocated.length}`], width)] : []),
	];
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
	const groups = quotaPressureGroups(report.rows);
	sections.push(wrapCounterFields(quotaPressureSummary(report.rows).split(" · "), inner));
	sections.push(...pressureSections(groups, inner));
	sections.push(quotaCoverageTable(report, inner));
	const unused = quotaUnusedSummary(report.rows);
	if (unused) sections.push(wrap([unused], inner));

	const priority = new Set(groups.flatMap(group => group.rows));
	const unallocated = sortQuotaRows(
		report.rows.filter(row => quotaStatus(row) === "No quota allocated"),
		"Key",
	);
	const neutral = new Set(unallocated);
	for (const category of quotaCategories(report)) {
		const rows = report.rows.filter(row => row.category === category);
		const remaining = sortQuotaRows(
			rows.filter(row => !priority.has(row) && !neutral.has(row)),
			"Priority",
		);
		if (remaining.length) {
			const label = quotaCategoryLabel[category];
			const title = remaining.length < rows.length ? `Other ${label.toLowerCase()}` : label;
			sections.push(counterSection(title, category, remaining, inner));
		} else if (!rows.length) {
			sections.push([theme.bold(quotaCategoryLabel[category]), quotaCategoryStatus(report, category, 0)]);
		}
	}
	if (unallocated.length)
		sections.push([theme.bold(`No quota allocated · ${unallocated.length}`), ...counterTables(unallocated, inner)]);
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
	#pageStart = 0;
	#pageEnd = 0;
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
		const firstPopulated = sortQuotaRows(report.rows, "Priority")[0]?.category;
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
						[
							row.key,
							quotaStatus(row),
							quotaRowContext(row),
							quotaMetadataText(row.description),
							quotaMetadataText(row.displayName),
							...quotaRowFields(row).map(([, value]) => value),
						].some(value => value?.toLowerCase().includes(search))),
			),
			sorts[this.#sort],
		);
	}

	override render(width: number): string[] {
		const inner = selectorFrameContentWidth(width, true);
		const height = this.height();
		const category = this.#categories[this.#category];
		const rows = this.#rows(category);
		const row = rows[this.#selected];
		const reportScope = quotaReportScope(this.report);
		const shortCounterView = this.#view === "counters" && height < 18;
		const decisions = quotaDecision(this.report);
		const scope = wrap(
			[
				...(shortCounterView ? reportScope.slice(0, -1) : reportScope),
				...(this.report.checks ? decisions.slice(0, 1) : decisions),
			],
			inner,
		);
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
			if (shortCounterView) footer = [selectorCancelHint(this.#search.getValue() ? "clear search" : "overview")];
			const capacity = Math.max(1, height - 4 - navigation.length - wrap(footer, inner).length);
			const { header, records } = counterLayout(category, rows, inner, { maxRows: capacity });
			const tableHeader = capacity >= (records[this.#selected]?.length ?? 1) + header.length ? header : [];
			sticky = tableHeader.length;
			const available = capacity - sticky;
			let from = 0;
			let to = 0;
			let occupied = 0;
			for (const record of records) {
				if (occupied && occupied + record.length > available) {
					if (to > this.#selected) break;
					from = to;
					occupied = 0;
				}
				occupied += record.length;
				to++;
			}
			this.#pageStart = from;
			this.#pageEnd = to;
			const page = records.slice(from, to);
			const selectedRows = page.flatMap((record, index) =>
				record.slice(0, available).map(line => ({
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
			const displayName = inspect && quotaMetadataText(row.displayName);
			const description = inspect && quotaMetadataText(row.description);
			const evidence = evidenceSections(this.report).flatMap(section => wrap(section, inner));
			const overview = inspect ? [] : overviewSections(this.report, inner).flat();
			const lines = inspect
				? [
						...wrap(
							[
								row.key,
								`Status · ${quotaStatus(row)}`,
								...quotaRowFields(row).map(([label, value]) => `${label} ${value}`),
							],
							inner,
						),
						...(displayName ? wrapTextWithAnsi(`${theme.bold("Display name")}  ${displayName}`, inner) : []),
						...(description ? [theme.bold("Description"), ...wrapTextWithAnsi(description, inner)] : []),
						...wrap([...quotaTightDetails(row, row.category !== "objects"), quotaRowContext(row) ?? ""], inner),
						...wrap(row.comparison ? quotaComparison(this.report, row) : quotaEndpoints(this.report), inner),
						...wrap(quotaInventory(this.report), inner),
					]
				: [
						...wrap([this.report.completeness], inner),
						...(evidenceFirst ? [...evidence, ...overview] : [...overview, ...evidence]),
					];
			footer = [
				...(inspect ? [] : [`${selectorKeys("confirm")} to open quota details`, "F4 export"]),
				selectorCancelHint(inspect ? "counters" : "close"),
			];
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
				fullWidth: true,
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
		if (this.#view === "counters") {
			if (matchesSelectorKey(data, "pageDown")) {
				this.#move(Math.max(1, this.#pageEnd - this.#selected));
				return;
			}
			if (matchesSelectorKey(data, "pageUp")) {
				this.#move(Math.min(-1, this.#pageStart - this.#selected - 1));
				return;
			}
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
