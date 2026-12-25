import { getKeybindings } from "../keybindings";
import { type MouseRoutable, routeSelectListMouse, type SgrMouseEvent } from "../mouse";
import type { SymbolTheme } from "../symbols";
import type { Component } from "../tui";
import {
	Ellipsis,
	padding,
	replaceTabs,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../utils";

const DEFAULT_PRIMARY_COLUMN_WIDTH = 32;
const PRIMARY_COLUMN_GAP = 2;
const MIN_DESCRIPTION_WIDTH = 10;

function sanitizeSingleLine(text: string): string {
	return replaceTabs(text)
		.replace(/[\r\n]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function sanitizePath(text: string): string {
	return replaceTabs(text).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ");
}

function truncatePath(text: string, maxWidth: number, extensionWidth = 0): string {
	const width = visibleWidth(text);
	if (width <= maxWidth) return text;
	if (maxWidth <= 0) return "";

	const contentWidth = maxWidth - 1;
	const tailWidth = Math.max(Math.floor(contentWidth / 2), extensionWidth < contentWidth ? extensionWidth : 0);
	const head = sliceByColumn(text, 0, contentWidth - tailWidth, true);
	const tail = sliceByColumn(text, width - tailWidth, tailWidth, true);
	return `${head}…${tail}`;
}

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(value, max));

export interface SelectItem {
	unselectedEnter?: "wait" | "submit-typed";
	/** How an explicitly selected slash argument behaves on Enter or click. */
	argumentCompletion?: "continue" | "submit";
	value: string;
	label: string;
	description?: string;
	detail?: string;
	/** Dim hint text shown inline after cursor when this item is selected */
	hint?: string;
}

export interface SelectListTheme {
	selectedPrefix: (text: string) => string;
	selectedText: (text: string) => string;
	description: (text: string) => string;
	scrollInfo: (text: string) => string;
	noMatch: (text: string) => string;
	symbols: SymbolTheme;
	hovered?: (text: string) => string;
}

export interface SelectListTruncatePrimaryContext {
	text: string;
	maxWidth: number;
	columnWidth: number;
	item: SelectItem;
	isSelected: boolean;
}

export interface SelectListLayoutOptions {
	presentation: "wrapped-prose" | "compact-with-selected-detail" | "file-suggestions" | "slash-commands";
	matchPrefix?: string;
	minPrimaryColumnWidth?: number;
	maxPrimaryColumnWidth?: number;
	truncatePrimary?: (context: SelectListTruncatePrimaryContext) => string;
}

export class SelectList implements Component, MouseRoutable {
	#filteredItems: ReadonlyArray<SelectItem>;
	#selectedIndex: number = 0;
	#hoveredIndex: number | null = null;
	#hitRows: (number | undefined)[] = [];

	onSelect?: (item: SelectItem) => void;
	onCancel?: () => void;
	onSelectionChange?: (item: SelectItem) => void;

	constructor(
		private readonly items: ReadonlyArray<SelectItem>,
		private readonly maxVisible: number,
		private readonly theme: SelectListTheme,
		private readonly layout: SelectListLayoutOptions,
	) {
		if (
			layout.presentation !== "wrapped-prose" &&
			layout.presentation !== "compact-with-selected-detail" &&
			layout.presentation !== "file-suggestions" &&
			layout.presentation !== "slash-commands"
		) {
			throw new TypeError("SelectList requires an explicit presentation policy.");
		}
		this.#filteredItems = items;
	}

	setFilter(filter: string): void {
		this.#filteredItems = this.items.filter(item => item.value.toLowerCase().startsWith(filter.toLowerCase()));
		// Reset selection when filter changes
		this.#selectedIndex = 0;
	}

	setSelectedIndex(index: number): void {
		this.#selectedIndex = Math.max(0, Math.min(index, this.#filteredItems.length - 1));
	}

	hitTest(line: number): number | undefined {
		return this.#hitRows[line];
	}

	setHoverIndex(index: number | null): void {
		this.#hoveredIndex = index;
	}

	handleWheel(delta: -1 | 1): void {
		if (this.#filteredItems.length === 0) return;
		const next = clamp(this.#selectedIndex + delta, 0, this.#filteredItems.length - 1);
		if (next === this.#selectedIndex) return;
		this.#selectedIndex = next;
		this.#notifySelectionChange();
	}

	clickItem(index: number): void {
		const item = this.#filteredItems[index];
		if (!item) return;
		if (index !== this.#selectedIndex) {
			this.#selectedIndex = index;
			this.#notifySelectionChange();
		}
		this.onSelect?.(item);
	}

	routeMouse(event: SgrMouseEvent, line: number, _col: number): void {
		routeSelectListMouse(this, event, line);
	}

	invalidate(): void {
		// No cached state to invalidate currently
	}

	render(width: number, maxRows = Number.POSITIVE_INFINITY): string[] {
		const lines: string[] = [];
		let selectedDetailLines: string[] = [];
		this.#hitRows = [];

		// If no items match filter, show message
		if (this.#filteredItems.length === 0) {
			lines.push(this.theme.noMatch("  No matching commands"));
			return lines;
		}

		const { presentation } = this.layout;
		if (presentation === "slash-commands") return this.#renderSlashCommands(width, maxRows);
		const primaryColumnWidth = presentation === "compact-with-selected-detail" ? this.#getPrimaryColumnWidth() : 0;

		// Calculate visible range with scrolling
		const startIndex = Math.max(
			0,
			Math.min(this.#selectedIndex - Math.floor(this.maxVisible / 2), this.#filteredItems.length - this.maxVisible),
		);
		const endIndex = Math.min(startIndex + this.maxVisible, this.#filteredItems.length);

		// Render visible items
		for (let i = startIndex; i < endIndex; i++) {
			const item = this.#filteredItems[i];
			if (!item) continue;

			const isSelected = i === this.#selectedIndex;
			if (presentation !== "compact-with-selected-detail") {
				const itemLines =
					presentation === "file-suggestions"
						? this.#renderFileItem(item, isSelected, width)
						: this.#renderWrappedItem(item, isSelected, width);
				for (const rendered of itemLines) {
					this.#hitRows[lines.length] = i;
					lines.push(
						!isSelected && i === this.#hoveredIndex && this.theme.hovered
							? this.theme.hovered(rendered)
							: rendered,
					);
				}
				continue;
			}

			const descriptionText = item.description ? sanitizeSingleLine(item.description) : undefined;
			const rendered = this.#renderCompactItem(item, isSelected, width, descriptionText, primaryColumnWidth);
			this.#hitRows[lines.length] = i;
			lines.push(
				!isSelected && i === this.#hoveredIndex && this.theme.hovered
					? this.theme.hovered(rendered.line)
					: rendered.line,
			);
			if (isSelected && rendered.omitted) {
				const detail = descriptionText
					? `${this.#getDisplayValue(item)} — ${descriptionText}`
					: this.#getDisplayValue(item);
				selectedDetailLines = wrapTextWithAnsi(detail, Math.max(1, width - 2)).map(detailLine =>
					this.theme.description(`  ${detailLine}`),
				);
			}
		}
		for (const detailLine of selectedDetailLines) {
			this.#hitRows[lines.length] = undefined;
			lines.push(detailLine);
		}

		// Add scroll indicators if needed
		if (startIndex > 0 || endIndex < this.#filteredItems.length) {
			const scrollText = `  (${this.#selectedIndex + 1}/${this.#filteredItems.length})`;
			// Truncate if too long for terminal
			lines.push(this.theme.scrollInfo(truncateToWidth(scrollText, width - 2, Ellipsis.Omit)));
		}

		return lines;
	}

	#renderSlashCommands(width: number, maxRows: number): string[] {
		const prefixWidth = visibleWidth(this.theme.symbols.cursor) + 1;
		const widestName = this.#filteredItems.reduce(
			(widthSoFar, item) => Math.max(widthSoFar, visibleWidth(this.#getDisplayValue(item))),
			0,
		);
		const nameColumnWidth = clamp(widestName + 2, 12, Math.max(12, Math.min(36, Math.floor(width * 0.48))));
		const rendered = this.#filteredItems.map((item, index) =>
			this.#renderSlashItem(item, index === this.#selectedIndex, width, prefixWidth, nameColumnWidth),
		);
		const rowBudget = Math.max(1, Math.floor(maxRows));
		let start = Math.max(
			0,
			Math.min(this.#selectedIndex - Math.floor(this.maxVisible / 2), this.#filteredItems.length - this.maxVisible),
		);
		while (
			start < this.#selectedIndex &&
			rendered.slice(start, this.#selectedIndex + 1).reduce((sum, rows) => sum + rows.length, 0) > rowBudget
		) {
			start++;
		}
		const lines: string[] = [];
		this.#hitRows = [];
		for (let index = start; index < rendered.length && index < start + this.maxVisible; index++) {
			const itemLines = rendered[index]!;
			if (lines.length + itemLines.length > rowBudget && lines.length > 0) break;
			for (const line of itemLines.slice(0, rowBudget - lines.length)) {
				this.#hitRows[lines.length] = index;
				lines.push(
					index === this.#hoveredIndex && index !== this.#selectedIndex && this.theme.hovered
						? this.theme.hovered(line)
						: line,
				);
			}
			if (lines.length >= rowBudget) break;
		}
		return lines;
	}

	#renderSlashItem(
		item: SelectItem,
		isSelected: boolean,
		width: number,
		prefixWidth: number,
		nameColumnWidth: number,
	): string[] {
		const cursor = `${this.theme.symbols.cursor} `;
		const prefix = isSelected ? cursor : padding(prefixWidth);
		const name = this.#getDisplayValue(item);
		const matched = this.layout.matchPrefix;
		const styledName =
			matched && name.toLowerCase().startsWith(matched.toLowerCase())
				? `\x1b[1m${name.slice(0, matched.length)}\x1b[22m${name.slice(matched.length)}`
				: name;
		const description = item.description ? sanitizeSingleLine(item.description) : "";
		if (width < 50) {
			const available = Math.max(0, width - prefixWidth);
			const label = truncateToWidth(styledName, available);
			const gap = "  ";
			const remaining = available - visibleWidth(label) - gap.length;
			const preview =
				remaining >= 12 && description
					? `${gap}${this.theme.description(truncateToWidth(description, remaining))}`
					: "";
			const line = `${prefix}${label}${preview}`;
			return [isSelected ? this.theme.selectedText(line) : line];
		}
		const inline =
			description &&
			visibleWidth(name) <= nameColumnWidth - 2 &&
			width - prefixWidth - nameColumnWidth >= MIN_DESCRIPTION_WIDTH;
		const descriptionIndent = prefixWidth + nameColumnWidth;
		const descriptionWidth = Math.max(1, width - descriptionIndent - 1);
		const lines: string[] = [];
		if (inline) {
			const nameSpacing = padding(nameColumnWidth - visibleWidth(name));
			const wrapped = wrapTextWithAnsi(description, descriptionWidth);
			const first = `${prefix}${styledName}${nameSpacing}${wrapped[0] ?? ""}`;
			lines.push(
				isSelected
					? this.theme.selectedText(first)
					: `${prefix}${styledName}${nameSpacing}${wrapped[0] ? this.theme.description(wrapped[0]) : ""}`,
			);
			for (const continuation of wrapped.slice(1)) {
				const line = `${padding(descriptionIndent)}${continuation}`;
				lines.push(isSelected ? this.theme.selectedText(line) : this.theme.description(line));
			}
		} else {
			const nameLines = wrapTextWithAnsi(styledName, Math.max(1, width - prefixWidth - 1));
			for (const [index, nameLine] of nameLines.entries()) {
				const line = `${index === 0 ? prefix : padding(prefixWidth)}${nameLine}`;
				lines.push(isSelected ? this.theme.selectedText(line) : line);
			}
		}
		if (!inline && description) {
			for (const continuation of wrapTextWithAnsi(description, Math.max(1, width - prefixWidth - 1))) {
				const line = `${padding(prefixWidth)}${continuation}`;
				lines.push(isSelected ? this.theme.selectedText(line) : this.theme.description(line));
			}
		}
		if (isSelected && item.detail) {
			for (const detail of wrapTextWithAnsi(sanitizeSingleLine(item.detail), Math.max(1, width - prefixWidth - 1))) {
				lines.push(this.theme.description(`${padding(prefixWidth)}${detail}`));
			}
		}
		return lines;
	}

	moveSelectionWrapped(delta: -1 | 1): void {
		const count = this.#filteredItems.length;
		if (count === 0) return;
		this.#selectedIndex = (this.#selectedIndex + delta + count) % count;
		this.#notifySelectionChange();
	}

	handleInput(keyData: string): void {
		if (this.#filteredItems.length === 0) return;
		const kb = getKeybindings();
		// Up arrow - wrap to bottom when at top
		if (kb.matches(keyData, "tui.select.up")) {
			this.moveSelectionWrapped(-1);
		}
		// Down arrow - wrap to top when at bottom
		else if (kb.matches(keyData, "tui.select.down")) {
			this.moveSelectionWrapped(1);
		}
		// PageUp - jump up by one visible page
		else if (kb.matches(keyData, "tui.select.pageUp")) {
			this.#selectedIndex = Math.max(0, this.#selectedIndex - this.maxVisible);
			this.#notifySelectionChange();
		}
		// PageDown - jump down by one visible page
		else if (kb.matches(keyData, "tui.select.pageDown")) {
			this.#selectedIndex = Math.min(this.#filteredItems.length - 1, this.#selectedIndex + this.maxVisible);
			this.#notifySelectionChange();
		}
		// Enter
		else if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			const selectedItem = this.#filteredItems[this.#selectedIndex];
			if (selectedItem && this.onSelect) {
				this.onSelect(selectedItem);
			}
		}
		// Escape or Ctrl+C
		else if (kb.matches(keyData, "tui.select.cancel")) {
			if (this.onCancel) {
				this.onCancel();
			}
		}
	}

	#renderCompactItem(
		item: SelectItem,
		isSelected: boolean,
		width: number,
		descriptionSingleLine: string | undefined,
		primaryColumnWidth: number,
	): { line: string; omitted: boolean } {
		const prefix = isSelected
			? `${this.theme.symbols.cursor} `
			: padding(visibleWidth(this.theme.symbols.cursor) + 1);
		const prefixWidth = visibleWidth(prefix);

		if (descriptionSingleLine && width > 40) {
			const effectivePrimaryColumnWidth = Math.max(1, Math.min(primaryColumnWidth, width - prefixWidth - 4));
			const maxPrimaryWidth = Math.max(1, effectivePrimaryColumnWidth - PRIMARY_COLUMN_GAP);
			const truncatedValue = this.#truncatePrimary(item, isSelected, maxPrimaryWidth, effectivePrimaryColumnWidth);
			const truncatedValueWidth = visibleWidth(truncatedValue);
			const spacing = padding(Math.max(1, effectivePrimaryColumnWidth - truncatedValueWidth));
			const descriptionStart = prefixWidth + truncatedValueWidth + spacing.length;
			const remainingWidth = width - descriptionStart - 2; // -2 for safety

			if (remainingWidth > MIN_DESCRIPTION_WIDTH) {
				const truncatedDesc = truncateToWidth(descriptionSingleLine, remainingWidth, Ellipsis.Omit);
				const omitted =
					visibleWidth(this.#getDisplayValue(item)) > maxPrimaryWidth ||
					visibleWidth(descriptionSingleLine) > remainingWidth;
				if (isSelected) {
					return {
						line: this.theme.selectedText(`${prefix}${truncatedValue}${spacing}${truncatedDesc}`),
						omitted,
					};
				}

				const descText = this.theme.description(spacing + truncatedDesc);
				return { line: prefix + truncatedValue + descText, omitted };
			}
		}

		const maxWidth = width - prefixWidth - 2;
		const truncatedValue = this.#truncatePrimary(item, isSelected, maxWidth, maxWidth);
		const omitted = visibleWidth(this.#getDisplayValue(item)) > maxWidth || descriptionSingleLine !== undefined;
		if (isSelected) {
			return { line: this.theme.selectedText(`${prefix}${truncatedValue}`), omitted };
		}

		return { line: prefix + truncatedValue, omitted };
	}

	#renderFileItem(item: SelectItem, isSelected: boolean, width: number): string[] {
		const cursor = `${this.theme.symbols.cursor} `;
		const indent = padding(visibleWidth(cursor));
		const prefix = isSelected ? cursor : indent;
		const contentWidth = width - indent.length;
		if (contentWidth <= 0) {
			const marker = truncateToWidth(prefix, Math.max(0, width), Ellipsis.Omit);
			return [isSelected ? this.theme.selectedText(marker) : marker];
		}

		const name = sanitizePath(item.label || item.value);
		const parent = item.description ? sanitizePath(item.description) : "";
		const parentWidth = visibleWidth(parent);
		const fitsInline = visibleWidth(name) + PRIMARY_COLUMN_GAP + parentWidth <= contentWidth;
		const showBelow = isSelected && parentWidth > 0 && !fitsInline;
		const inlineWidth = showBelow
			? 0
			: fitsInline
				? parentWidth
				: Math.max(0, Math.min(parentWidth, Math.floor(contentWidth / 3), contentWidth - PRIMARY_COLUMN_GAP - 1));
		const extensionStart = name.lastIndexOf(".");
		const extensionWidth = extensionStart > 0 && !name.endsWith("/") ? visibleWidth(name.slice(extensionStart)) : 0;
		const labelWidth = inlineWidth > 0 ? contentWidth - PRIMARY_COLUMN_GAP - inlineWidth : contentWidth;
		const label = prefix + truncatePath(name, labelWidth, extensionWidth);
		const line = isSelected ? this.theme.selectedText(label) : label;
		if (showBelow) {
			return [line, indent + this.theme.description(truncatePath(parent, contentWidth))];
		}
		const context =
			inlineWidth > 0 ? padding(PRIMARY_COLUMN_GAP) + this.theme.description(truncatePath(parent, inlineWidth)) : "";
		return [line + context];
	}

	#renderWrappedItem(item: SelectItem, isSelected: boolean, width: number): string[] {
		const description = item.description ? sanitizeSingleLine(item.description) : undefined;
		const cursor = `${this.theme.symbols.cursor} `;
		const prefixWidth = visibleWidth(cursor);
		const content = description ? `${this.#getDisplayValue(item)} — ${description}` : this.#getDisplayValue(item);
		return wrapTextWithAnsi(content, Math.max(1, width - prefixWidth - 2)).map((wrapped, index) => {
			const prefix = index === 0 && isSelected ? cursor : padding(prefixWidth);
			const line = `${prefix}${wrapped}`;
			return isSelected ? this.theme.selectedText(line) : line;
		});
	}

	#getPrimaryColumnWidth(): number {
		const { min, max } = this.#getPrimaryColumnBounds();
		const widestPrimary = this.#filteredItems.reduce((widest, item) => {
			return Math.max(widest, visibleWidth(this.#getDisplayValue(item)) + PRIMARY_COLUMN_GAP);
		}, 0);

		return clamp(widestPrimary, min, max);
	}

	#getPrimaryColumnBounds(): { min: number; max: number } {
		const rawMin =
			this.layout.minPrimaryColumnWidth ?? this.layout.maxPrimaryColumnWidth ?? DEFAULT_PRIMARY_COLUMN_WIDTH;
		const rawMax =
			this.layout.maxPrimaryColumnWidth ?? this.layout.minPrimaryColumnWidth ?? DEFAULT_PRIMARY_COLUMN_WIDTH;

		return {
			min: Math.max(1, Math.min(rawMin, rawMax)),
			max: Math.max(1, Math.max(rawMin, rawMax)),
		};
	}

	#truncatePrimary(item: SelectItem, isSelected: boolean, maxWidth: number, columnWidth: number): string {
		const displayValue = this.#getDisplayValue(item);
		const truncatedValue = this.layout.truncatePrimary
			? this.layout.truncatePrimary({
					text: displayValue,
					maxWidth,
					columnWidth,
					item,
					isSelected,
				})
			: truncateToWidth(displayValue, maxWidth, Ellipsis.Omit);

		return truncateToWidth(truncatedValue, maxWidth, Ellipsis.Omit);
	}

	#getDisplayValue(item: SelectItem): string {
		return sanitizeSingleLine(item.label || item.value);
	}

	#notifySelectionChange(): void {
		const selectedItem = this.#filteredItems[this.#selectedIndex];
		if (selectedItem && this.onSelectionChange) {
			this.onSelectionChange(selectedItem);
		}
	}

	getSelectedItem(): SelectItem | null {
		const item = this.#filteredItems[this.#selectedIndex];
		return item || null;
	}
}
