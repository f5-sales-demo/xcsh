import type { BoxSymbols } from "../symbols";
import { padding, visibleWidth, wrapTextWithAnsi } from "../utils";

export interface TableTheme {
	symbols: BoxSymbols;
	bold(text: string): string;
	border?(text: string): string;
	compact?: boolean;
	bullet?: string;
}

export interface SpanningTableRow {
	label: string;
	text?: string;
	items?: readonly string[];
}
function longestWordWidth(text: string, maxWidth: number): number {
	return Math.min(maxWidth, Math.max(1, ...text.split(/\s+/).map(visibleWidth)));
}
export interface PaintedTableCell {
	start: number;
	text: string;
	row: number;
	column: number;
	value: string;
}

/** Optional cell map keyed by rendered line index. */
export type PaintedTableRows = Map<number, PaintedTableCell[]>;

export interface PaintedTableDetail {
	startRow: number;
	endRow: number;
	start: number;
}

export interface TableRowDetails {
	/** Full-width content keyed by zero-based data row, excluding the header. */
	rows: ReadonlyMap<number, readonly string[]>;
	painted?: Map<number, PaintedTableDetail>;
}

/** Width includes borders and cell padding. Narrow records reflow without losing fields. */
export function renderTable(
	headers: readonly string[],
	rows: readonly (readonly string[])[],
	availableWidth: number,
	theme: TableTheme,
	alignment?: readonly ("left" | "right" | "center" | null)[],
	columnSizing?: readonly { minWidth?: number; maxWidth?: number }[],
	painted?: PaintedTableRows,
	details?: TableRowDetails,
): string[] {
	const lines: string[] = [];
	const numCols = headers.length;

	if (numCols === 0) {
		return lines;
	}

	// Calculate border overhead: "│ " + (n-1) * " │ " + " │"
	// = 2 + (n-1) * 3 + 2 = 3n + 1
	const borderOverhead = theme.compact ? 4 * numCols - 2 : 3 * numCols + 1;
	const availableForCells = availableWidth - borderOverhead;
	const renderDetails = (row: number, width: number, decorate = (line: string) => line, start = 0) => {
		const content = details?.rows.get(row);
		if (!content?.length) return;
		const startRow = lines.length;
		for (const line of content) {
			for (const part of wrapTextWithAnsi(line, width)) lines.push(decorate(part));
		}
		details?.painted?.set(row, { startRow, endRow: lines.length - 1, start });
	};
	const reflow = (): string[] => {
		const records = rows.length ? rows : [headers.map(() => "")];
		for (const [rowIndex, row] of records.entries()) {
			for (let i = 0; i < numCols; i++) {
				const value = Bun.stripANSI(row[i] ?? "");
				const label = `${theme.bold(headers[i])}: `;
				const wrapped = wrapTextWithAnsi(label + (row[i] ?? ""), Math.max(1, availableWidth));
				let remainingLabel = Bun.stripANSI(label).length;
				for (const line of wrapped) {
					const plain = Bun.stripANSI(line);
					const prefix = Math.min(remainingLabel, plain.length);
					remainingLabel -= prefix;
					if (prefix === plain.length && remainingLabel === 1) remainingLabel = 0;
					painted?.set(lines.length, [
						{
							start: visibleWidth(plain.slice(0, prefix)),
							text: plain.slice(prefix),
							row: rowIndex + 1,
							column: i,
							value,
						},
					]);
					lines.push(line);
				}
			}
			renderDetails(rowIndex, Math.max(1, availableWidth));
			lines.push("");
		}
		return lines;
	};
	if (availableForCells < numCols * 6) return reflow();

	const maxUnbrokenWordWidth = 30;

	// Calculate natural column widths (what each column needs without constraints)
	const naturalWidths: number[] = [];
	const minWordWidths: number[] = [];
	for (let i = 0; i < numCols; i++) {
		const headerText = headers[i];
		naturalWidths[i] = visibleWidth(headerText);
		minWordWidths[i] = Math.max(1, longestWordWidth(headerText, maxUnbrokenWordWidth));
	}
	for (const row of rows) {
		for (let i = 0; i < row.length; i++) {
			const cellText = row[i];
			naturalWidths[i] = Math.max(naturalWidths[i] || 0, visibleWidth(cellText));
			minWordWidths[i] = Math.max(minWordWidths[i] || 1, longestWordWidth(cellText, maxUnbrokenWordWidth));
		}
	}
	const readableWidths = naturalWidths.map((natural, index) => {
		const declared = columnSizing?.[index]?.minWidth;
		return Number.isFinite(declared) ? Math.max(1, Math.floor(declared!)) : Math.min(6, natural);
	});
	if (readableWidths.reduce((sum, width) => sum + width, 0) > availableForCells) return reflow();
	for (let i = 0; i < numCols; i++) {
		const max = columnSizing?.[i]?.maxWidth;
		if (Number.isFinite(max))
			naturalWidths[i] = Math.min(naturalWidths[i], Math.max(readableWidths[i], Math.floor(max!)));
		naturalWidths[i] = Math.max(naturalWidths[i], readableWidths[i]);
		minWordWidths[i] = Math.max(readableWidths[i], Math.min(minWordWidths[i], naturalWidths[i]));
	}

	let minColumnWidths = minWordWidths;
	let minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);

	if (minCellsWidth > availableForCells) {
		minColumnWidths = new Array(numCols).fill(1);
		const remaining = availableForCells - numCols;

		if (remaining > 0) {
			const totalWeight = minWordWidths.reduce((total, width) => total + Math.max(0, width - 1), 0);
			const growth = minWordWidths.map(width => {
				const weight = Math.max(0, width - 1);
				return totalWeight > 0 ? Math.floor((weight / totalWeight) * remaining) : 0;
			});

			for (let i = 0; i < numCols; i++) {
				minColumnWidths[i] += growth[i] ?? 0;
			}

			const allocated = growth.reduce((total, width) => total + width, 0);
			let leftover = remaining - allocated;
			for (let i = 0; leftover > 0 && i < numCols; i++) {
				minColumnWidths[i]++;
				leftover--;
			}
		}

		minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);
	}

	// Calculate column widths that fit within available width
	const totalNaturalWidth = naturalWidths.reduce((a, b) => a + b, 0) + borderOverhead;
	let columnWidths: number[];

	if (totalNaturalWidth <= availableWidth) {
		// Everything fits naturally
		columnWidths = naturalWidths.map((width, index) => Math.max(width, minColumnWidths[index]));
	} else {
		// Need to shrink columns to fit
		const totalGrowPotential = naturalWidths.reduce((total, width, index) => {
			return total + Math.max(0, width - minColumnWidths[index]);
		}, 0);
		const extraWidth = Math.max(0, availableForCells - minCellsWidth);
		columnWidths = minColumnWidths.map((minWidth, index) => {
			const naturalWidth = naturalWidths[index];
			const minWidthDelta = Math.max(0, naturalWidth - minWidth);
			let grow = 0;
			if (totalGrowPotential > 0) {
				grow = Math.floor((minWidthDelta / totalGrowPotential) * extraWidth);
			}
			return minWidth + grow;
		});

		// Adjust for rounding errors - distribute remaining space
		const allocated = columnWidths.reduce((a, b) => a + b, 0);
		let remaining = availableForCells - allocated;
		while (remaining > 0) {
			let grew = false;
			for (let i = 0; i < numCols && remaining > 0; i++) {
				if (columnWidths[i] < naturalWidths[i]) {
					columnWidths[i]++;
					remaining--;
					grew = true;
				}
			}
			if (!grew) {
				break;
			}
		}
	}

	if (columnWidths.some((width, index) => width < readableWidths[index])) return reflow();

	const t = theme.symbols;
	const h = t.horizontal;
	const border = theme.border ?? ((text: string) => text);
	const v = border(t.vertical);

	const renderRow = (cells: string[]) =>
		theme.compact ? cells.map(cell => ` ${cell} `).join("  ") : `${v} ${cells.join(` ${v} `)} ${v}`;
	const cellMap = (row: number, cells: readonly string[], parts: string[], rightAligned: boolean[]) => {
		if (!painted) return;
		let start = theme.compact ? 1 : visibleWidth(v) + 1;
		painted.set(
			lines.length,
			parts.map((part, column) => {
				const width = columnWidths[column]!;
				const text = Bun.stripANSI(part);
				const cell = {
					start: start + (rightAligned[column] ? Math.max(0, width - visibleWidth(part)) : 0),
					text,
					row,
					column,
					value: Bun.stripANSI(cells[column] ?? ""),
				};
				start += width + (theme.compact ? 4 : visibleWidth(v) + 2);
				return cell;
			}),
		);
	};

	// Render top border
	const topBorderCells = columnWidths.map(w => h.repeat(w));
	if (!theme.compact)
		lines.push(border(`${t.topLeft}${h}${topBorderCells.join(`${h}${t.teeDown}${h}`)}${h}${t.topRight}`));

	// Render header with wrapping
	const headerCellLines: string[][] = headers.map((text, i) => wrapTextWithAnsi(text, columnWidths[i]));
	const headerLineCount = Math.max(...headerCellLines.map(c => c.length));

	for (let lineIdx = 0; lineIdx < headerLineCount; lineIdx++) {
		cellMap(
			0,
			headers,
			headerCellLines.map(cell => cell[lineIdx] ?? ""),
			[],
		);
		const rowParts = headerCellLines.map((cellLines, colIdx) => {
			const text = cellLines[lineIdx] || "";
			const padded = text + padding(Math.max(0, columnWidths[colIdx] - visibleWidth(text)));
			return theme.bold(padded);
		});
		lines.push(renderRow(rowParts));
	}

	// Render separator
	const separatorCells = columnWidths.map(w => h.repeat(w));
	const separator = (join: string) =>
		border(`${t.teeRight}${h}${separatorCells.join(`${h}${join}${h}`)}${h}${t.teeLeft}`);
	const separatorLine = separator(t.cross);
	lines.push(theme.compact ? border(columnWidths.map(width => h.repeat(width + 2)).join("  ")) : separatorLine);
	const tableWidth = columnWidths.reduce((sum, width) => sum + width, borderOverhead);
	const detailWidth = theme.compact ? tableWidth : tableWidth - 4;
	const detailStart = theme.compact ? 0 : visibleWidth(v) + 1;
	const decorateDetail = theme.compact
		? undefined
		: (part: string) => `${v} ${part}${padding(Math.max(0, detailWidth - visibleWidth(part)))} ${v}`;

	// Render rows with wrapping
	for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
		const row = rows[rowIndex];
		const rowCellLines: string[][] = headers.map((_, i) => wrapTextWithAnsi(row[i] ?? "", columnWidths[i]));
		const rowLineCount = Math.max(...rowCellLines.map(c => c.length));
		const rightAligned = headers.map(
			(_, column) =>
				alignment?.[column] === "right" ||
				(alignment?.[column] !== "left" &&
					rows.every(row => !row[column] || /^-?\d+(?:[.,]\d+)*%?$/.test(row[column]))),
		);

		for (let lineIdx = 0; lineIdx < rowLineCount; lineIdx++) {
			cellMap(
				rowIndex + 1,
				row,
				rowCellLines.map(cell => cell[lineIdx] ?? ""),
				rightAligned,
			);
			const rowParts = rowCellLines.map((cellLines, colIdx) => {
				const text = cellLines[lineIdx] || "";
				const pad = padding(Math.max(0, columnWidths[colIdx] - visibleWidth(text)));
				return rightAligned[colIdx] ? pad + text : text + pad;
			});
			lines.push(renderRow(rowParts));
		}

		const expanded = !!details?.rows.get(rowIndex)?.length;
		if (expanded) {
			if (!theme.compact) lines.push(separator(t.teeUp));
			renderDetails(rowIndex, detailWidth, decorateDetail, detailStart);
		}
		if (!theme.compact && rowIndex < rows.length - 1) {
			lines.push(expanded ? separator(t.teeDown) : separatorLine);
		}
	}

	// Render bottom border
	if (!theme.compact) {
		const bottom = details?.rows.get(rows.length - 1)?.length
			? h.repeat(tableWidth - 2)
			: h + separatorCells.join(`${h}${t.teeUp}${h}`) + h;
		lines.push(border(`${t.bottomLeft}${bottom}${t.bottomRight}`));
	}

	return lines;
}

/** One table perimeter around aligned columns and full-width detail rows. */
export function renderTableWithSpans(
	headers: readonly string[],
	rows: readonly (readonly string[])[],
	availableWidth: number,
	theme: TableTheme,
	title: string,
	spans: readonly SpanningTableRow[],
	alignment?: readonly ("left" | "right" | "center" | null)[],
	columnSizing?: readonly { minWidth?: number; maxWidth?: number }[],
): string[] {
	const t = theme.symbols;
	const border = theme.border ?? ((value: string) => value);
	const columnLines = renderTable(
		headers,
		rows,
		availableWidth,
		{ ...theme, compact: false },
		alignment,
		columnSizing,
	);
	const hasColumns = columnLines[0]?.includes(t.topLeft) && columnLines.at(-1)?.includes(t.bottomLeft);
	const tableWidth = hasColumns ? visibleWidth(columnLines[0]!) : Math.max(8, availableWidth);
	const innerWidth = Math.max(1, tableWidth - 4);
	const vertical = border(t.vertical);
	const lines: string[] = [];
	const label = ` ${title} `;
	const topLabel = visibleWidth(label) <= tableWidth - 4 ? theme.bold(label) : "";
	lines.push(
		`${border(`${t.topLeft}${t.horizontal.repeat(2)}`)}${topLabel}${border(`${t.horizontal.repeat(Math.max(0, tableWidth - 4 - visibleWidth(topLabel)))}${t.topRight}`)}`,
	);
	const content = (value: string) => {
		for (const part of wrapTextWithAnsi(value, innerWidth))
			lines.push(`${vertical} ${part}${padding(Math.max(0, innerWidth - visibleWidth(part)))} ${vertical}`);
	};
	const separator = () => lines.push(border(`${t.teeRight}${t.horizontal.repeat(tableWidth - 2)}${t.teeLeft}`));
	if (hasColumns) lines.push(...columnLines.slice(1, -1));
	else {
		for (const row of rows)
			for (const [index, header] of headers.entries()) content(`${theme.bold(header)}: ${row[index] ?? ""}`);
	}
	for (const span of spans) {
		separator();
		content(theme.bold(span.label));
		if (span.text !== undefined) content(span.text);
		for (const item of span.items ?? []) {
			const prefix = `${theme.bullet ?? "•"} `;
			const prefixWidth = visibleWidth(prefix);
			const wrapped = wrapTextWithAnsi(item, Math.max(1, innerWidth - prefixWidth));
			for (const [index, part] of wrapped.entries())
				content(`${index === 0 ? prefix : padding(prefixWidth)}${part}`);
		}
	}
	lines.push(border(`${t.bottomLeft}${t.horizontal.repeat(tableWidth - 2)}${t.bottomRight}`));
	return lines;
}
