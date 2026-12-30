import {
	Container,
	getKeybindings,
	isKeyRepeat,
	matchesKey,
	type SgrMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { theme } from "../theme/theme";

export interface SelectorFrameRow {
	kind: "compact-row";
	content: string;
	selected: boolean;
	fullDetail: string;
	truncated: boolean;
}

export interface SelectorFrameProse {
	kind: "wrapped-prose";
	content: string;
	tone: "text" | "muted";
}

export type SelectorFrameLine = SelectorFrameRow | SelectorFrameProse;

interface RenderedBodyLine {
	content: string;
	selected: boolean;
	sourceIndex: number;
}

interface PickerLayout {
	/** Maximum action count for this view, including pending and filtered states. */
	actionRows: number;
	selectedActionIndex?: number;
	confirm?: string;
	confirmLabels: readonly string[];
	cancel: string;
	/** Model status belongs above search in spacious panes and in details in shorter panes. */
	summary?: string[];
}

export interface SelectorFrameOptions {
	/** Labels and fixed controls that stay visible while the result rows scroll. */
	bodyHeading?: string;
	detailHeading?: string;
	actions?: SelectorFrameLine[];
	/** Allow data tables to use the available pane width. */
	fullWidth?: boolean;
	/** Index of the selected row in `body`; used to retain it when the frame is height-constrained. */
	selectedBodyIndex?: number;
	/** Last body row belonging to the selection when it spans several rows. */
	selectedBodyEndIndex?: number;
	/** Keep the highlighted row with its group heading when space permits. */
	selectedBodyStartIndex?: number;
	/** Reports each visible body line's frame row and original body index. */
	onBodyLine?: (frameRow: number, sourceIndex: number) => void;
	onNavigationLine?: (frameRow: number, navigationIndex: number) => void;
	/** Leading body rows, such as table headings, that remain visible while the choices scroll. */
	stickyBodyRows?: number;
	/** Receives the number of visible body rows excluding sticky headings. */
	onBodyViewport?: (rows: number) => void;
	/** Optional upper bound for body rows in otherwise tall terminals. */
	maxBodyRows?: number;
	/** Intentional stable detail area for asynchronous status updates. Empty caller entries are still discarded. */
	minimumDetailRows?: number;
	/** Reserve a blank line before the footer when a body row fits alongside it. */
	footerGap?: boolean;
	/** Contextual paging controls, included only when the body actually overflows. */
	overflowHint?: string;
	/** The caller supplies and pages the selected compact row's complete detail text. */
	selectedDetail?: "automatic" | "provided" | "none";
	/** Page the details in the space left by the highlighted result, Actions and controls. */
	detailPager?: SelectorDetailPager;
	pickerLayout?: PickerLayout;
	/** Keep the browse list, optional side pane, Actions and controls in terminal-sized regions. */
	fixedBrowse?: { sidePane?: { width: number; lines: string[]; overflowHint?: string } };
}

function selectorFrameColumns(width: number, fullWidth = false): number {
	return Math.max(4, fullWidth ? width : Math.min(100, width));
}

export function selectorFramePadding(width: number): number {
	return selectorFrameColumns(width) >= 80 ? 2 : 1;
}

/** Width available to aligned headings, rows, details and controls inside the shared gutters. */
export function selectorFrameContentWidth(width: number, fullWidth = false): number {
	const columns = selectorFrameColumns(width, fullWidth);
	return Math.max(1, columns - 2 - selectorFramePadding(columns) * 2);
}

function hasVisibleContent(value: string): boolean {
	return visibleWidth(value.replace(/[\r\n]+/g, "").trim()) > 0;
}

function normalizeLine(value: string): string {
	return value.replace(/[\r\n]+/g, " · ");
}

function wrapSection(values: string[], width: number): string[] {
	return values.flatMap(value => {
		if (!hasVisibleContent(value)) return [];
		return wrapTextWithAnsi(normalizeLine(value), width).filter(hasVisibleContent);
	});
}

function windowBody(
	body: RenderedBodyLine[],
	visibleRows: number,
	selectedIndex: number,
	selectedEndIndex: number,
	stickyRows: number,
	selectedStartIndex?: number,
): RenderedBodyLine[] {
	if (visibleRows <= 0) return [];
	if (body.length <= visibleRows) return body;
	const stickyCount = Math.min(stickyRows, visibleRows - 1, body.length);
	const capacity = visibleRows - stickyCount;
	const selected = Math.max(stickyCount, Math.min(selectedIndex, body.length - 1));
	const selectedEnd = Math.max(selected, selectedEndIndex);
	const start = Math.max(
		stickyCount,
		Math.min(selected, Math.max(selectedStartIndex ?? 0, selectedEnd - capacity + 1), body.length - capacity),
	);
	return [...body.slice(0, stickyCount), ...body.slice(start, start + capacity)];
}

/** A single bounded frame shared by provider, model and connection choices. */
export function selectorFrame(
	width: number,
	height: number,
	title: string,
	purpose: string,
	navigation: string[],
	body: SelectorFrameLine[],
	details: string[],
	footer: string[],
	options: SelectorFrameOptions = {},
): string[] {
	const columns = selectorFrameColumns(width, options.fullWidth);
	const padding = selectorFramePadding(columns);
	const contentWidth = selectorFrameContentWidth(columns, options.fullWidth);
	const box = theme.boxRound;
	const sharp = theme.boxSharp;
	const border = (value: string) => theme.fg("border", value);
	const edge = border(box.vertical);
	const top = border(`${box.topLeft}${box.horizontal.repeat(columns - 2)}${box.topRight}`);
	const divider = border(`${sharp.teeRight}${box.horizontal.repeat(columns - 2)}${sharp.teeLeft}`);
	const bottom = border(`${box.bottomLeft}${box.horizontal.repeat(columns - 2)}${box.bottomRight}`);
	const line = (value: string, selected = false) => {
		const fitted = truncateToWidth(normalizeLine(value), contentWidth);
		const content = `${" ".repeat(padding)}${fitted}${" ".repeat(
			Math.max(0, contentWidth - visibleWidth(fitted)),
		)}${" ".repeat(padding)}`;
		return selected ? `${edge}${theme.selected(content, "text")}${edge}` : `${edge}${content}${edge}`;
	};

	const labeledBorder = (left: string, label: string, right: string) => {
		const fitted = truncateToWidth(` ${label} `, columns - 3);
		return (
			border(left + box.horizontal) +
			theme.bold(theme.fg("text", fitted)) +
			border(box.horizontal.repeat(columns - 3 - visibleWidth(fitted)) + right)
		);
	};

	const heading = [theme.bold(normalizeLine(title))];
	const purposeLines = wrapSection(purpose ? [purpose] : [], contentWidth)
		.slice(0, 2)
		.map(value => theme.fg("muted", value));
	const navigationLines = navigation.filter(hasVisibleContent).map(normalizeLine);
	const renderNavigation = (offset: number) =>
		navigationLines.map((value, index) => {
			options.onNavigationLine?.(offset + index, index);
			return line(value);
		});
	const selectedSourceIndex =
		options.selectedBodyIndex ?? body.findIndex(value => value.kind === "compact-row" && value.selected);
	const selectedRow = selectedSourceIndex >= 0 ? body[selectedSourceIndex] : undefined;
	if (
		options.selectedDetail === "provided" &&
		selectedRow?.kind === "compact-row" &&
		(selectedRow.truncated || visibleWidth(normalizeLine(selectedRow.content)) > contentWidth) &&
		!details.some(hasVisibleContent)
	) {
		throw new TypeError("A truncating compact row requires complete selected detail text.");
	}
	const selectedDetail =
		!options.fixedBrowse &&
		(options.selectedDetail ?? "automatic") === "automatic" &&
		selectedRow?.kind === "compact-row" &&
		(selectedRow.truncated || visibleWidth(normalizeLine(selectedRow.content)) > contentWidth)
			? [selectedRow.fullDetail]
			: [];
	const actionDetail = (options.actions ?? []).flatMap(value =>
		value.kind === "compact-row" &&
		value.selected &&
		(value.truncated || visibleWidth(normalizeLine(value.content)) > contentWidth)
			? [value.fullDetail]
			: [],
	);
	const picker = options.pickerLayout;
	const showSummary = !!picker?.summary && height >= 22;
	const detailText = [
		...selectedDetail,
		...actionDetail,
		...details,
		...(!showSummary ? (picker?.summary ?? []) : []),
	];
	const renderSection = (values: SelectorFrameLine[]) =>
		values.flatMap<RenderedBodyLine>((value, sourceIndex) => {
			if (!value || typeof value !== "object" || !("kind" in value)) {
				throw new TypeError("Frame body text must use selectorProse() or selectorRow().");
			}
			if (value.kind === "wrapped-prose") {
				return wrapSection([value.content], contentWidth).map(content => ({
					content: theme.fg(value.tone, content),
					selected: false,
					sourceIndex,
				}));
			}
			if (value.kind !== "compact-row") {
				throw new TypeError("Frame body text must use selectorProse() or selectorRow().");
			}
			return [{ content: value.content, selected: value.selected, sourceIndex }];
		});
	const normalizedBody = renderSection(body);
	const actions = renderSection(options.actions ?? []);
	const actionIndex = actions.findIndex(value =>
		picker?.selectedActionIndex === undefined ? value.selected : value.sourceIndex === picker.selectedActionIndex,
	);
	const sectionLabel = (value: string) => theme.bold(theme.fg("muted", value));
	const selectedStartIndex =
		options.selectedBodyStartIndex === undefined
			? undefined
			: normalizedBody.findIndex(value => value.sourceIndex === options.selectedBodyStartIndex);
	const selectedRenderedIndex = normalizedBody.findIndex(value => value.sourceIndex === selectedSourceIndex);
	const selectedEndIndex =
		options.selectedBodyEndIndex === undefined
			? selectedRenderedIndex
			: normalizedBody.findLastIndex(value => value.sourceIndex === options.selectedBodyEndIndex);
	const stickyRows = Math.max(0, options.stickyBodyRows ?? 0);
	const renderBody = (rows: number, offset: number, pad = false) => {
		const visible = windowBody(
			normalizedBody,
			rows,
			selectedRenderedIndex,
			selectedEndIndex,
			stickyRows,
			selectedStartIndex,
		);
		options.onBodyViewport?.(Math.max(0, visible.length - stickyRows));
		const rendered = visible.map((value, index) => {
			options.onBodyLine?.(offset + index, value.sourceIndex);
			return line(value.content, value.selected);
		});
		while (pad && rendered.length < rows) rendered.push(line(""));
		return rendered;
	};

	if (options.fixedBrowse) {
		const side = options.fixedBrowse.sidePane;
		const sideWidth = side?.width ?? 0;
		const listWidth = contentWidth - (side ? sideWidth + 3 : 0);
		const header = height < 18 ? [labeledBorder(box.topLeft, title, box.topRight)] : [top, line(heading[0]!)];
		header.push(...renderNavigation(header.length), divider);
		const actionHeading = labeledBorder(sharp.teeRight, "Actions", sharp.teeLeft);
		const controls = [...details, ...footer];
		const keepControls = Math.min(controls.length, Math.max(0, height - header.length - actions.length - 4));
		const resultRows = Math.max(0, height - header.length - actions.length - keepControls - 2);
		const results = windowBody(normalizedBody, resultRows, selectedRenderedIndex, selectedEndIndex, stickyRows);
		const resultLines = Array.from({ length: resultRows }, (_, index) => {
			const result = results[index];
			if (!side) return line(result?.content ?? "", result?.selected);
			const left = truncateToWidth(result?.content ?? "", listWidth);
			const padded = left + " ".repeat(Math.max(0, listWidth - visibleWidth(left)));
			const sideText =
				index === resultRows - 1 && resultRows > 1 && side.lines.length > resultRows
					? (side.overflowHint ?? side.lines[index])
					: side.lines[index];
			return line(
				(result?.selected ? theme.selected(padded) : padded) +
					border(` ${box.vertical} `) +
					truncateToWidth(sideText ?? "", sideWidth),
			);
		});
		const contents = [
			...header,
			...resultLines,
			actionHeading,
			...actions.map(value => line(value.content, value.selected)),
			...controls.slice(0, keepControls).map(value => line(value)),
		];
		return [...contents.slice(0, Math.max(0, height - 1)), bottom];
	}

	if (picker && options.detailPager) {
		const summary = showSummary ? [picker.summary?.[0] ?? "", picker.summary?.[1] ?? ""] : [];
		const controls = pickerControls(picker, actions.length > 0);
		// The minimum layout preserves a result, one page of details, and an action with its boundary.
		const minimumContent = 2 + (picker.actionRows > 0 ? 2 : 0);
		const controlRows = (group: PickerControl[]) =>
			group.reduce((rows, control) => rows + controlCapacity(control, contentWidth), 0);
		const spacious =
			height >=
			Math.max(
				16,
				5 +
					navigationLines.length +
					summary.length +
					minimumContent +
					Number(picker.actionRows > 0) +
					controlRows(controls.spacious),
			);
		const controlGroups = spacious ? controls.spacious : controls.compact;
		const reservedControls = controlRows(controlGroups);
		// In very short panes, put the title in the top border to give search and the keys a row.
		const titleRow = spacious || height >= 3 + navigationLines.length + minimumContent + reservedControls;
		const header = [
			titleRow ? top : labeledBorder(box.topLeft, title, box.topRight),
			...(titleRow ? [line(heading[0]!)] : []),
			...summary.map(value => line(theme.fg("muted", value))),
			...navigationLines.map(value => line(value)),
			...(spacious ? [divider] : []),
		];
		const separator =
			picker.actionRows === 0
				? []
				: spacious
					? [line(""), line(sectionLabel("Actions"))]
					: [labeledBorder(sharp.teeRight, "Actions", sharp.teeLeft)];
		const contentBudget = height - header.length - separator.length - 1 - Number(spacious);
		const footerBudget = Math.min(
			reservedControls,
			Math.max(0, contentBudget - minimumContent + Number(picker.actionRows > 0)),
		);
		const available = Math.max(0, contentBudget - footerBudget);
		const minimumResults = spacious ? Math.max(2, stickyRows + 1) : 1;
		const actionRows = Math.min(
			picker.actionRows,
			Math.max(0, available - 1),
			spacious ? Math.max(1, available - minimumResults - 1) : 1,
		);
		const detailRows = Math.min(
			spacious ? Math.floor(height / 5) : 1,
			Math.max(0, available - actionRows - minimumResults),
		);
		const resultRows = available - detailRows - actionRows;
		const page = options.detailPager.render(detailText, contentWidth, detailRows);
		const paging = options.detailPager.hasMultiplePages;
		const actionWindow = windowBody(actions, actionRows, actionIndex, actionIndex, 0);
		const footer = controlGroups.flatMap(control => {
			const text = control.text(paging);
			const values = wrapSection([text], contentWidth);
			while (values.length < controlCapacity(control, contentWidth)) values.push("");
			return values.map(value => line(theme.fg("muted", value)));
		});
		const contents = [
			...header,
			...renderBody(resultRows, header.length, true),
			...(spacious ? [line(sectionLabel("Details"))] : []),
			...Array.from({ length: detailRows }, (_, index) => line(page[index] ?? "")),
			...separator,
			...Array.from({ length: actionRows }, (_, index) =>
				line(actionWindow[index]?.content ?? "", actionWindow[index]?.selected),
			),
			...footer.slice(0, footerBudget),
		];
		return [...contents.slice(0, Math.max(0, height - 1)), bottom];
	}

	const detailLines = wrapSection(detailText, contentWidth);
	while (detailLines.length < (options.minimumDetailRows ?? 0)) detailLines.push("");
	const footerLines = wrapSection(footer, contentWidth).map(value => theme.fg("muted", value));
	const actionLines = options.detailPager
		? windowBody(actions, Math.max(height >= 12 ? 3 : 1, Math.floor(height / 5)), actionIndex, actionIndex, 0)
		: actions;
	const bodyHeading = options.bodyHeading && normalizedBody.length > 0 ? [sectionLabel(options.bodyHeading)] : [];
	const detailHeading = options.detailHeading && detailLines.length > 0 ? [sectionLabel(options.detailHeading)] : [];
	const actionHeading = actionLines.length ? [sectionLabel("Actions")] : [];

	const detailCount = detailLines.length;
	if (options.detailPager) {
		detailLines.length = 0;
		if (detailCount > 0 && detailHeading.length === 0) detailHeading.push(sectionLabel("Details"));
	}
	const gaps = {
		headingToNavigation: navigationLines.length > 0,
		bodyToDetails: normalizedBody.length > 0 && detailCount > 0,
		toActions: actionLines.length > 0,
		detailsToFooter: (detailCount > 0 || actionLines.length > 0) && footerLines.length > 0,
	};
	const gapCount = () => Object.values(gaps).filter(Boolean).length;
	const fixedRows = () =>
		2 +
		heading.length +
		purposeLines.length +
		navigationLines.length +
		1 +
		bodyHeading.length +
		detailHeading.length +
		detailLines.length +
		actionHeading.length +
		actionLines.length +
		footerLines.length +
		gapCount();
	const preferredBodyRows = Math.min(normalizedBody.length, options.maxBodyRows ?? normalizedBody.length);
	const hasSections = bodyHeading.length > 0 || detailHeading.length > 0 || actionHeading.length > 0;
	const minimumBodyRows = hasSections
		? Math.min(preferredBodyRows, Math.max(stickyRows + 1, options.selectedBodyStartIndex === undefined ? 1 : 2))
		: 0;
	const detailTarget = Math.max(1, Math.floor(height / 3));

	// Spacing is intentionally optional: preserve the information and controls before whitespace.
	for (const gap of ["headingToNavigation", "bodyToDetails", "toActions", "detailsToFooter"] as const) {
		const targetDetails = options.detailPager ? Math.min(detailCount, detailTarget) : 0;
		if (fixedRows() + preferredBodyRows + targetDetails <= height) break;
		gaps[gap] = false;
	}

	if (
		options.footerGap &&
		footerLines.length &&
		preferredBodyRows &&
		fixedRows() + Math.min(preferredBodyRows, stickyRows + 1) < height
	) {
		footerLines.unshift("");
	}

	if (options.detailPager) {
		// In a short split, keep the primary control and active row inside the frame.
		while (fixedRows() + minimumBodyRows + Number(detailCount > 0) > height && footerLines.length > 1) {
			footerLines.pop();
		}
		if (fixedRows() + minimumBodyRows + Number(detailCount > 0) > height) bodyHeading.length = 0;
		let capacity = Math.min(detailTarget, height - fixedRows() - minimumBodyRows);
		if (capacity < 1) {
			detailHeading.length = 0;
		} else {
			if (detailCount > capacity && capacity > 1) {
				const keys = selectorDetailKeys();
				if (visibleWidth(keys) <= contentWidth) {
					footerLines.push(theme.fg("muted", keys));
					capacity -= 1;
				}
			}
			detailLines.push(...options.detailPager.render(detailText, contentWidth, capacity));
		}
	} else {
		// Keep a result visible in the section layout. Other callers retain their detail budget.
		const overflow = fixedRows() + minimumBodyRows - height;
		if (overflow > 0) {
			detailLines.splice(Math.max(hasSections ? 0 : 1, detailLines.length - overflow));
			if (!detailLines.length) detailHeading.length = 0;
			const footerOverflow = fixedRows() + minimumBodyRows - height;
			if (hasSections && footerOverflow > 0) footerLines.splice(Math.max(0, footerLines.length - footerOverflow));
		}
	}
	const bodyRows = Math.min(preferredBodyRows, Math.max(0, height - fixedRows()));
	if (options.overflowHint && bodyRows < normalizedBody.length) {
		return selectorFrame(
			width,
			height,
			title,
			purpose,
			navigation,
			body,
			details,
			[...footer, options.overflowHint],
			{ ...options, overflowHint: undefined },
		);
	}

	const header = [
		top,
		...heading.map(value => line(value)),
		...purposeLines.map(value => line(value)),
		...(gaps.headingToNavigation ? [line("")] : []),
		...renderNavigation(1 + heading.length + purposeLines.length + Number(gaps.headingToNavigation)),
		divider,
		...bodyHeading.map(value => line(value)),
	];
	return [
		...header,
		...renderBody(bodyRows, header.length),
		...(gaps.bodyToDetails ? [line("")] : []),
		...detailHeading.map(value => line(value)),
		...detailLines.map(value => line(value)),
		...(gaps.toActions ? [line("")] : []),
		...actionHeading.map(value => line(value)),
		...actionLines.map(value => line(value.content, value.selected)),
		...(gaps.detailsToFooter ? [line("")] : []),
		...footerLines.map(value => line(value)),
		bottom,
	];
}

export function selectorProse(content: string, tone: "text" | "muted" = "text"): SelectorFrameProse {
	return { kind: "wrapped-prose", content, tone };
}

/** Static transcript content scrolls with the transcript rather than a bounded overlay. */
export function selectorTranscriptFrame(
	width: number,
	title: string,
	purpose: string,
	body: SelectorFrameLine[],
	footer: string[] = [],
): string[] {
	const prose = [...(purpose ? [selectorProse(purpose, "muted")] : []), ...body];
	const inner = selectorFrameContentWidth(width);
	const bodyRows = prose.reduce(
		(count, value) => count + (value.kind === "wrapped-prose" ? wrapSection([value.content], inner).length : 1),
		0,
	);
	return selectorFrame(width, bodyRows + wrapSection(footer, inner).length + 8, title, "", [], prose, [], footer);
}

export function selectorCompactRow(
	content: string,
	selected = false,
	fullDetail = content,
	truncated = false,
): SelectorFrameRow {
	if (truncated && !hasVisibleContent(fullDetail)) {
		throw new TypeError("A truncating compact row requires complete selected detail text.");
	}
	return { kind: "compact-row", content, selected, fullDetail, truncated };
}

export function selectorRow(
	cells: string[],
	widths: number[],
	selected = false,
	tone: "text" | "muted" = "text",
): SelectorFrameRow {
	let truncated = false;
	const row = cells
		.map((cell, index) => {
			const width = Math.max(0, widths[index] ?? 0);
			truncated ||= visibleWidth(cell) > width;
			const fitted = truncateToWidth(cell, width);
			return fitted + " ".repeat(Math.max(0, width - visibleWidth(fitted)));
		})
		.join("  ");
	const text = `${selected ? theme.nav.cursor : " "} ${row}`;
	return selectorCompactRow(theme.fg(tone, text), selected, cells.join("  "), truncated);
}

type SelectorAction = "up" | "down" | "confirm" | "cancel" | "pageUp" | "pageDown";
export function selectorKeys(action: SelectorAction): string {
	return getKeybindings()
		.getKeys(`tui.select.${action}`)
		.map(key =>
			key === "escape"
				? "Esc"
				: key
						.split("+")
						.map(part => part.charAt(0).toUpperCase() + part.slice(1))
						.join("+"),
		)
		.join("/");
}
export function matchesSelectorKey(data: string, action: SelectorAction): boolean {
	const keybindings = getKeybindings();
	return (
		keybindings.matches(data, `tui.select.${action}`) ||
		(action === "confirm" && data === "\n" && keybindings.getKeys("tui.select.confirm").includes("enter"))
	);
}
export function selectorNavigationHint(confirm = "select"): string {
	const bindings = getKeybindings();
	const standard = (action: SelectorAction, key: string) => {
		const keys = bindings.getKeys(`tui.select.${action}`);
		return keys.length === 1 && keys[0] === key;
	};
	return [
		...(!standard("up", "up") || !standard("down", "down")
			? [`${selectorKeys("up")}/${selectorKeys("down")}: navigate`]
			: []),
		...(!standard("confirm", "enter") ? [`${selectorKeys("confirm")}: ${confirm}`] : []),
	].join(" · ");
}
export function selectorCancelHint(action = "back"): string {
	return `${selectorKeys("cancel")}: ${action}`;
}

/** Keep the current primary action first so it survives compact frames. */
export function selectorPickerHints(confirm: string | undefined, hasActions: boolean, cancel: string): string[] {
	const movement = `${selectorKeys("up")}/${selectorKeys("down")}`;
	return [
		[confirm && `${selectorKeys("confirm")}: ${confirm}`, hasActions && "Tab: group"].filter(Boolean).join(" · "),
		`${movement === "Up/Down" ? "↑↓" : movement}: move · ${selectorCancelHint(cancel)}`,
	];
}

function selectorDetailKeys(): string {
	const keys = `${selectorKeys("pageUp")}/${selectorKeys("pageDown")}`;
	return `${keys === "Pageup/Pagedown" ? "PgUp/PgDn" : keys}: details`;
}

interface PickerControl {
	text: (paging: boolean) => string;
	examples: string[];
}

function controlCapacity(control: PickerControl, width: number): number {
	return Math.max(...control.examples.map(text => wrapSection([text], width).length));
}

function pickerControls(picker: PickerLayout, hasActions: boolean) {
	const movement = `${selectorKeys("up")}/${selectorKeys("down")}`;
	const move = movement === "Up/Down" ? "↑↓" : movement;
	const confirm = (label: string) => `${selectorKeys("confirm")}: ${label}`;
	const primary = picker.confirm ? confirm(picker.confirm) : "";
	const cancel = selectorCancelHint(picker.cancel);
	const longestCancel = selectorCancelHint("clear search");
	const tab = "Tab: group";
	const group = hasActions ? tab : "";
	const reservedGroup = picker.actionRows > 0 ? tab : "";
	const detailKeys = selectorDetailKeys();
	const join = (...values: string[]) => values.filter(Boolean).join(" · ");
	const confirmations = ["", ...picker.confirmLabels.map(confirm)];
	return {
		spacious: [
			{ text: () => join(primary, group), examples: confirmations.map(value => join(value, reservedGroup)) },
			{ text: () => join(`${move}: move`, cancel), examples: [join(`${move}: move`, longestCancel)] },
			{ text: (paging: boolean) => (paging ? detailKeys : ""), examples: [detailKeys] },
		],
		compact: [
			{ text: () => join(primary, cancel), examples: confirmations.map(value => join(value, longestCancel)) },
			{
				text: (paging: boolean) => join(move, group, paging ? detailKeys : ""),
				examples: [join(move, reservedGroup, detailKeys)],
			},
		],
	};
}

/** Two ordered groups with one focus and a remembered identity in each group. */
export class SelectorGroupSelection<Result, Action> {
	#group: "results" | "actions" = "results";
	#result?: Result;
	#action?: Action;

	constructor(state?: { group: "results" | "actions"; result?: Result; action?: Action }) {
		if (state) {
			this.#group = state.group;
			this.#result = state.result;
			this.#action = state.action;
		}
	}

	get state() {
		return { group: this.#group, result: this.#result, action: this.#action };
	}

	result(results: readonly Result[]): Result | undefined {
		this.#result ??= results[0];
		return this.#result !== undefined && results.includes(this.#result) ? this.#result : results[0];
	}

	action(actions: readonly Action[]): Action | undefined {
		this.#action ??= actions[0];
		return this.#action !== undefined && actions.includes(this.#action) ? this.#action : actions[0];
	}

	focusResults(): void {
		this.#group = "results";
	}

	selectResult(result: Result): void {
		this.#result = result;
		this.focusResults();
	}

	focusActions(): void {
		this.#group = "actions";
	}

	handleInput(data: string, results: readonly Result[], actions: readonly Action[]): boolean {
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			if (this.#group === "results" && actions.length) this.focusActions();
			else if (results.length) this.focusResults();
			return true;
		}
		const up = matchesSelectorKey(data, "up");
		if (!up && !matchesSelectorKey(data, "down")) return false;
		const step = up ? -1 : 1;
		if (this.#group === "results") {
			const result = this.result(results);
			if (result !== undefined)
				this.#result = results[Math.max(0, Math.min(results.length - 1, results.indexOf(result) + step))];
		} else {
			const action = this.action(actions);
			if (action !== undefined)
				this.#action = actions[Math.max(0, Math.min(actions.length - 1, actions.indexOf(action) + step))];
		}
		return true;
	}
}

export interface SelectorChoice {
	label: string;
	description?: string;
}

/** Bounded read-only report; long content remains reachable without changing the transcript. */
export class ReportDetailsComponent extends Container {
	#offset = 0;
	#capacity = 1;
	#length = 0;
	#closed = false;
	#width = 0;
	#sourceLines: number[] = [];
	constructor(
		private title: string,
		private purpose: string,
		private content: string,
		private onClose: () => void,
		private rows: () => number = () => process.stdout.rows || 24,
		private renderContent?: (content: string, width: number) => string[],
		private copySelector?: () => void,
	) {
		super();
	}
	override render(width: number): string[] {
		const inner = selectorFrameContentWidth(width);
		const anchor = this.#sourceLines[this.#offset];
		const sources: number[] = [];
		const sourceLines = this.renderContent
			? this.renderContent(this.content, inner)
			: this.content.split("\n").flatMap((line, index) => {
					const wrapped = line ? wrapTextWithAnsi(line, inner) : [""];
					sources.push(...wrapped.map(() => index));
					return wrapped;
				});
		const lines = sourceLines.flatMap((line, index) => {
			if (!this.renderContent) return [line];
			const wrapped = line ? wrapTextWithAnsi(line, inner) : [""];
			sources.push(...wrapped.map(() => index));
			return wrapped;
		});
		if (inner !== this.#width && anchor !== undefined) this.#offset = Math.max(0, sources.indexOf(anchor));
		this.#width = inner;
		this.#sourceLines = sources;
		this.#length = lines.length;
		this.#capacity = Math.max(1, this.rows() - 10);
		this.#offset = Math.min(this.#offset, Math.max(0, this.#length - this.#capacity));
		const overflow = this.#length > this.#capacity;
		return selectorFrame(
			width,
			this.rows(),
			this.title,
			this.purpose,
			[],
			lines.slice(this.#offset, this.#offset + this.#capacity).map(content => selectorCompactRow(content)),
			[],
			[
				...(overflow
					? [
							`${selectorKeys("pageUp")}/${selectorKeys("pageDown")}: details ${this.#offset + 1}–${Math.min(this.#length, this.#offset + this.#capacity)} of ${this.#length}`,
						]
					: []),
				...(this.copySelector ? ["C: copy selector"] : []),
				selectorCancelHint("close"),
			],
		);
	}
	routeMouse(event: SgrMouseEvent, _line: number, _col: number): void {
		if (!this.#closed && event.wheel !== null && !event.release)
			this.#offset = Math.max(0, Math.min(Math.max(0, this.#length - this.#capacity), this.#offset + event.wheel));
	}
	handleInput(data: string): void {
		if (this.#closed) return;
		if (matchesSelectorKey(data, "cancel")) {
			this.#closed = true;
			this.onClose();
			return;
		}
		if (this.copySelector && matchesKey(data, "c")) {
			this.#closed = true;
			this.copySelector();
			return;
		}
		const delta = matchesSelectorKey(data, "pageDown")
			? this.#capacity
			: matchesSelectorKey(data, "pageUp")
				? -this.#capacity
				: matchesSelectorKey(data, "down")
					? 1
					: matchesSelectorKey(data, "up")
						? -1
						: 0;
		this.#offset = Math.max(0, Math.min(Math.max(0, this.#length - this.#capacity), this.#offset + delta));
	}
}

/** Reusable viewport for complete selected prose without changing the selected item. */
export class SelectorDetailPager {
	#offset = 0;
	#capacity = 1;
	#length = 0;
	#source = "";

	reset(): void {
		this.#offset = 0;
	}

	render(text: string[], width: number, capacity: number): string[] {
		const source = text.join("\n");
		if (source !== this.#source) this.reset();
		this.#source = source;
		const lines = wrapSection(text, width);
		this.#length = lines.length;
		this.#capacity = Math.max(1, capacity);
		this.#offset = Math.min(this.#offset, Math.max(0, lines.length - this.#capacity));
		return lines.slice(this.#offset, this.#offset + this.#capacity);
	}

	handleInput(data: string): boolean {
		if (matchesSelectorKey(data, "pageUp")) this.page(-1);
		else if (matchesSelectorKey(data, "pageDown")) this.page(1);
		else return false;
		return true;
	}

	page(direction: -1 | 1): boolean {
		if (this.#length <= this.#capacity) return false;
		this.#offset = Math.max(0, Math.min(this.#length - this.#capacity, this.#offset + direction * this.#capacity));
		return true;
	}

	get hasNext(): boolean {
		return this.#offset + this.#capacity < this.#length;
	}

	get hasMultiplePages(): boolean {
		return this.#length > this.#capacity;
	}

	get hint(): string[] {
		return this.pagingHint(`${selectorKeys("pageUp")}/${selectorKeys("pageDown")}`);
	}

	pagingHint(keys: string): string[] {
		return this.hasMultiplePages
			? [
					`${keys}: details ${this.#offset + 1}–${Math.min(this.#length, this.#offset + this.#capacity)} of ${this.#length}`,
				]
			: [];
	}
}

export class ConnectionChoiceComponent extends Container {
	#selected: number;
	#details = new SelectorDetailPager();
	constructor(
		private title: string,
		private purpose: string,
		private choices: SelectorChoice[],
		private onSelect: (index: number) => void,
		private onCancel: () => void,
		private rows: () => number = () => process.stdout.rows || 24,
		private readonly navigation?: { selected?: number; confirm: string; cancel: string },
	) {
		super();
		this.#selected = navigation?.selected ?? 0;
	}
	override render(width: number): string[] {
		const contentWidth = selectorFrameContentWidth(width);
		const rows = this.rows();
		const choice = this.choices[this.#selected];
		const details = this.#details.render(
			[
				...(wrapSection([this.purpose], contentWidth).length > 2 ? [this.purpose] : []),
				choice?.label ?? "",
				choice?.description ?? "",
			],
			contentWidth,
			Math.max(1, Math.floor(rows / 5)),
		);
		return selectorFrame(
			width,
			rows,
			this.title,
			this.purpose,
			[],
			this.choices.map((choice, index) => selectorRow([choice.label], [contentWidth - 2], index === this.#selected)),
			details,
			[
				...(this.navigation
					? selectorPickerHints(this.navigation.confirm, false, this.navigation.cancel)
					: [selectorNavigationHint(), selectorCancelHint()]),
				...this.#details.hint,
			],
			{ selectedBodyIndex: this.#selected, selectedDetail: "provided" },
		);
	}
	handleInput(data: string): void {
		if (matchesSelectorKey(data, "pageUp") && this.#details.page(-1)) return;
		if (matchesSelectorKey(data, "pageDown") && this.#details.page(1)) return;
		if (matchesSelectorKey(data, "cancel")) this.onCancel();
		else if (matchesSelectorKey(data, "up"))
			this.#selected = (this.#selected - 1 + this.choices.length) % this.choices.length;
		else if (matchesSelectorKey(data, "down")) this.#selected = (this.#selected + 1) % this.choices.length;
		else if (matchesSelectorKey(data, "confirm") && !isKeyRepeat(data)) this.onSelect(this.#selected);
	}
}

/** Keep links, masked input and cancellation in one connection frame. */
export class ConnectionInputComponent extends Container {
	constructor(
		private title: string,
		public purpose: string,
		public input: import("@f5-sales-demo/pi-tui").Input,
		private rows: () => number,
		public content = new Container(),
	) {
		super();
	}
	override render(width: number): string[] {
		const inner = selectorFrameContentWidth(width);
		return selectorFrame(
			width,
			this.rows(),
			this.title,
			"",
			[],
			this.content.render(inner).map(content => selectorProse(content)),
			[this.purpose, ...this.input.render(inner)],
			[selectorNavigationHint("submit"), selectorCancelHint("cancel")],
		);
	}
	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) this.input.onEscape?.();
		else if (matchesSelectorKey(data, "confirm")) this.input.onSubmit?.(this.input.getValue());
		else if (!matchesKey(data, "enter")) this.input.handleInput(data);
	}
}
