import {
	extractSegments,
	getSegmenter,
	isKeyRelease,
	matchesKey,
	parseKittySequence,
	type SgrMouseEvent,
	sliceByColumn,
	TERMINAL,
	visibleWidth,
} from "@f5-sales-demo/pi-tui";
import type { MarkdownTranscriptRow } from "@f5-sales-demo/pi-tui/components/markdown";
import type { ClipboardDeliveryResult } from "../../utils/clipboard";
import { safeToolText } from "./tool-evidence";

export interface TranscriptPoint {
	row: number;
	col: number;
}

export interface TranscriptRange {
	anchor: TranscriptPoint;
	end: TranscriptPoint;
}

export interface TranscriptFrame {
	lines: string[];
	rows?: ReadonlyMap<number, MarkdownTranscriptRow>;
	sourceTop: number;
	screenRow: number;
	width: number;
	height: number;
	visible: number;
}

interface SelectedRow {
	row: number;
	start: number;
	end: number;
	text: string;
	after: string;
}

interface Gesture extends TranscriptRange {
	pressed: boolean;
	dragged: boolean;
	keyboard?: boolean;
	word?: string;
	mode?: "line" | "character" | "cell";
}

export interface TranscriptSelectionOptions {
	copyOnRelease: boolean;
	copy(text: string, html?: string): Promise<ClipboardDeliveryResult>;
	requestRender(): void;
}

export function transcriptText(line: string): string {
	return TERMINAL.isImageLine(line)
		? ""
		: Bun.stripANSI(line)
				.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")
				.trimEnd();
}

export function safeTranscriptCopy(text: string): string {
	return safeToolText(text).replace(/\bdata:image\/[\w.+-]+(?:;[\w=-]+)*,[^\s<>"')]+/giu, "[Image omitted]");
}

export function offsetTranscriptRow(
	entry: MarkdownTranscriptRow,
	offset: number,
	safe: boolean,
): MarkdownTranscriptRow {
	return {
		...entry,
		start: entry.start + offset,
		text: safe ? entry.text : "",
		links: entry.links?.map(link => ({ ...link, start: link.start + offset, end: link.end + offset })),
		table:
			safe && entry.table
				? {
						id: entry.table.id,
						cells: entry.table.cells.map(cell => ({ ...cell, start: cell.start + offset })),
					}
				: undefined,
	};
}

function rowContents(frame: Pick<TranscriptFrame, "lines" | "rows">, row: number): MarkdownTranscriptRow {
	return frame.rows?.get(row) ?? { start: 0, text: transcriptText(frame.lines[row] ?? ""), after: "\n" };
}

const DOUBLE_CLICK_INTERVAL_MS = 500;
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

const samePoint = (a: TranscriptPoint, b: TranscriptPoint) => a.row === b.row && a.col === b.col;
const comparePoint = (a: TranscriptPoint, b: TranscriptPoint) => a.row - b.row || a.col - b.col;
const colEnd = ({ start, text }: MarkdownTranscriptRow) => start + visibleWidth(text);

export function findTranscriptRanges(frame: Pick<TranscriptFrame, "lines" | "rows">, query: string): TranscriptRange[] {
	if (!query.trim()) return [];
	const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
	const matches: TranscriptRange[] = [];
	let pieces: { row: number; offset: number; entry: MarkdownTranscriptRow }[] = [];
	let logical = "";
	const flush = () => {
		const position = (offset: number, end: boolean): TranscriptPoint => {
			const piece = pieces.findLast(piece => (end ? piece.offset < offset : piece.offset <= offset)) ?? pieces[0]!;
			return {
				row: piece.row,
				col: piece.entry.start + visibleWidth(piece.entry.text.slice(0, offset - piece.offset)) - Number(end),
			};
		};
		for (const match of logical.matchAll(pattern)) {
			matches.push({ anchor: position(match.index, false), end: position(match.index + match[0].length, true) });
		}
		pieces = [];
		logical = "";
	};
	for (let row = 0; row < frame.lines.length; row++) {
		const entry = rowContents(frame, row);
		for (const cell of entry.table?.cells ?? []) {
			for (const match of cell.text.matchAll(pattern)) {
				const start = cell.start + visibleWidth(cell.text.slice(0, match.index));
				matches.push({ anchor: { row, col: start }, end: { row, col: start + visibleWidth(match[0]) - 1 } });
			}
		}
		pieces.push({ row, offset: logical.length, entry });
		logical += entry.text;
		if (entry.after === "\n") flush();
		else logical += entry.after;
	}
	flush();
	return matches;
}

function rowRange(frame: TranscriptFrame, row: number, start: number, end: number): SelectedRow {
	const entry = rowContents(frame, row);
	if (entry.table) {
		const cells = entry.table.cells.filter(cell => cell.start < end && cell.start + visibleWidth(cell.text) > start);
		return { row, start, end, text: cells.map(cell => cell.text).join("\t"), after: "\n" };
	}
	let col = entry.start;
	let left = start;
	let right = start;
	let text = "";
	for (const { segment } of getSegmenter().segment(entry.text)) {
		const next = col + visibleWidth(segment);
		if (col >= end) break;
		if (next > start) {
			if (!text) left = col;
			text += segment;
			right = next;
		}
		col = next;
	}
	return { row, start: left, end: right, text, after: entry.after };
}

function tableCellAt(frame: TranscriptFrame, point: TranscriptPoint) {
	const table = rowContents(frame, point.row).table;
	const cell = table?.cells.find(
		cell => point.col >= cell.start && point.col < cell.start + Math.max(1, visibleWidth(cell.text)),
	);
	return table && cell ? { id: table.id, cell } : undefined;
}

function tableRange(frame: TranscriptFrame, range: TranscriptRange) {
	const a = tableCellAt(frame, range.anchor);
	const b = tableCellAt(frame, range.end);
	if (!a || !b || a.id !== b.id) return;
	return {
		id: a.id,
		firstRow: Math.min(a.cell.row, b.cell.row),
		lastRow: Math.max(a.cell.row, b.cell.row),
		firstColumn: Math.min(a.cell.column, b.cell.column),
		lastColumn: Math.max(a.cell.column, b.cell.column),
	};
}

function inTableRange(range: NonNullable<ReturnType<typeof tableRange>>, row: number, column: number): boolean {
	return row >= range.firstRow && row <= range.lastRow && column >= range.firstColumn && column <= range.lastColumn;
}

function escapeHtml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function tablePayload(frame: TranscriptFrame, range: NonNullable<ReturnType<typeof tableRange>>) {
	const values = new Map<number, Map<number, string>>();
	for (const row of frame.rows?.values() ?? []) {
		if (row.table?.id !== range.id) continue;
		for (const cell of row.table.cells) {
			if (!inTableRange(range, cell.row, cell.column)) continue;
			const byColumn = values.get(cell.row) ?? new Map<number, string>();
			byColumn.set(cell.column, safeToolText(cell.value));
			values.set(cell.row, byColumn);
		}
	}
	const lines = [...values.entries()]
		.sort(([a], [b]) => a - b)
		.map(([row, cells]) => ({
			row,
			columns: Array.from(
				{ length: range.lastColumn - range.firstColumn + 1 },
				(_, index) => cells.get(index + range.firstColumn) ?? "",
			),
		}));
	return {
		text: lines.map(line => line.columns.join("\t")).join("\n"),
		html:
			"<table>" +
			lines
				.map(({ row, columns }) => {
					const tag = row === 0 ? "th" : "td";
					return `<tr>${columns.map(text => `<${tag}>${escapeHtml(text)}</${tag}>`).join("")}</tr>`;
				})
				.join("") +
			"</table>",
	};
}

function selectedRows(frame: TranscriptFrame, { anchor, end }: TranscriptRange): SelectedRow[] {
	const [first, last] = comparePoint(anchor, end) <= 0 ? [anchor, end] : [end, anchor];
	const rows: SelectedRow[] = [];
	for (let row = first.row; row <= last.row; row++) {
		rows.push(rowRange(frame, row, row === first.row ? first.col : 0, row === last.row ? last.col + 1 : Infinity));
	}
	return rows;
}

export function highlightTranscript(line: string, start: number, end: number, width: number): string {
	if (end <= start || TERMINAL.isImageLine(line)) return line;
	const before = start ? sliceByColumn(line, 0, start, true) : "";
	const selected = sliceByColumn(line, start, end - start, true);
	// Restore the foreground at the boundary. OSC spans use the hyperlink-aware slicer.
	const afterLength = Math.max(0, width - end + 1);
	const after =
		line.includes("\x1b]") || line.includes("\x9d")
			? sliceByColumn(line, end, afterLength, true)
			: extractSegments(line, 0, end, afterLength, true).after;
	return `${before}\x1b[7m${selected.replace(/\x1b\[[0-9:;]*m/gu, "$&\x1b[7m")}\x1b[0m${after}`;
}

function isCopyKey(data: string): boolean {
	if (matchesKey(data, "ctrl+c") || matchesKey(data, "ctrl+shift+c")) return true;
	const key = parseKittySequence(data);
	return !!key && (key.baseLayoutKey ?? key.codepoint) === 99 && (key.modifier & ~192) === 8 && key.eventType !== 3;
}

export class TranscriptSelection {
	#frame?: TranscriptFrame;
	#gesture?: Gesture;
	#click?: { point: TranscriptPoint; time: number; count: number; word?: string; wordStart?: number };
	#copyQueue: Promise<void> = Promise.resolve();

	constructor(private readonly options: TranscriptSelectionOptions) {}

	get active(): boolean {
		return this.#gesture !== undefined;
	}
	get hasMouseCapture(): boolean {
		return this.#gesture?.pressed === true;
	}

	clear(): boolean {
		const active = this.#gesture !== undefined;
		this.#gesture = undefined;
		this.#click = undefined;
		return active;
	}

	reset(): void {
		this.clear();
		this.#frame = undefined;
	}

	paint(lines: string[], frame: TranscriptFrame, emphasis?: TranscriptRange): string[] {
		const previous = this.#frame;
		this.#frame = frame;
		if (
			previous &&
			(previous.width !== frame.width ||
				previous.height !== frame.height ||
				previous.screenRow !== frame.screenRow ||
				previous.sourceTop !== frame.sourceTop)
		) {
			this.#click = undefined;
		}
		const gesture = this.#gesture;
		if (previous && gesture) {
			const current = selectedRows(frame, gesture);
			if (
				previous.width !== frame.width ||
				previous.height !== frame.height ||
				(gesture.pressed && previous.screenRow !== frame.screenRow) ||
				[gesture.anchor, gesture.end].some(point => point.row >= frame.lines.length) ||
				selectedRows(previous, gesture).some((old, index) => {
					const row = current[index];
					return (
						!row ||
						old.start !== row.start ||
						old.end !== row.end ||
						old.text !== row.text ||
						old.after !== row.after
					);
				})
			)
				this.clear();
		}
		let range = this.#gesture ?? emphasis;
		if (!range || (range === this.#gesture && !this.#gesture?.dragged)) return lines;
		if (this.#gesture?.mode === "line") range = this.#logicalRange(frame, range);
		const table = this.#gesture && !this.#gesture.word ? tableRange(frame, range) : undefined;
		const first = Math.max(frame.sourceTop, Math.min(range.anchor.row, range.end.row));
		const last = Math.min(frame.sourceTop + frame.visible - 1, Math.max(range.anchor.row, range.end.row));
		if (last < first) return lines;
		const ascending = comparePoint(range.anchor, range.end) <= 0;
		const a = ascending ? range.anchor : range.end;
		const b = ascending ? range.end : range.anchor;
		const painted = lines.slice();
		for (
			let row = table ? frame.sourceTop : first;
			row <= (table ? frame.sourceTop + frame.visible - 1 : last);
			row++
		) {
			const local = row - frame.sourceTop;
			const entry = rowContents(frame, row);
			if (entry.table && (!table || entry.table.id === table.id)) {
				for (const cell of entry.table.cells) {
					if (table && !inTableRange(table, cell.row, cell.column)) continue;
					const start = table || row !== a.row ? cell.start : Math.max(cell.start, a.col);
					const right = cell.start + visibleWidth(cell.text);
					const end = table || row !== b.row ? right : Math.min(right, b.col + 1);
					painted[local] = highlightTranscript(painted[local]!, start, end, frame.width);
				}
			} else if (!table) {
				const hit = rowRange(frame, row, row === a.row ? a.col : 0, row === b.row ? b.col + 1 : Infinity);
				if (hit.text) painted[local] = highlightTranscript(painted[local]!, hit.start, hit.end, frame.width);
			}
		}
		return painted;
	}

	routeMouse(event: SgrMouseEvent, local: TranscriptPoint, control = false): boolean {
		const frame = this.#frame;
		if (!frame?.visible) return false;
		const first = Math.max(0, -frame.screenRow);
		const last = Math.min(frame.visible, frame.height - frame.screenRow) - 1;
		if (last < first) return false;
		const inBounds = local.row >= first && local.row <= last;
		const point = {
			row: frame.sourceTop + Math.max(first, Math.min(last, local.row)),
			col: local.row < first ? 0 : local.row > last ? frame.width - 1 : local.col,
		};
		if (!event.release && !event.motion && event.button === 2 && this.#gesture?.dragged) {
			this.#copy(this.#gesture, false);
			return false;
		}
		if (event.leftClick && inBounds && (event.button & ~4) === 0) {
			if (event.button === 4 && this.#gesture?.dragged) {
				this.#gesture = { anchor: this.#gesture.anchor, end: point, pressed: true, dragged: true };
			} else {
				this.#gesture = { anchor: point, end: point, pressed: true, dragged: false };
			}
			return false;
		}
		const gesture = this.#gesture;
		if (!gesture?.pressed || (event.button & 3) !== 0 || (!event.motion && !event.release)) return false;
		if (event.release && !gesture.dragged && samePoint(gesture.anchor, point)) {
			this.#gesture = undefined;
			if (control || event.button !== 0 || !inBounds) {
				this.#click = undefined;
				return control && event.button === 0 && inBounds;
			}
			const now = performance.now();
			const word = this.#wordAt(frame, point);
			const previous = this.#click;
			const consecutive =
				previous &&
				now - previous.time <= DOUBLE_CLICK_INTERVAL_MS &&
				previous.point.row === point.row &&
				previous.word === word?.text &&
				previous.wordStart === word?.range.anchor.col &&
				(samePoint(previous.point, point) || (word && Math.abs(previous.point.col - point.col) <= 1));
			const count = consecutive ? previous.count + 1 : 1;
			this.#click =
				count < 3 ? { time: now, count, point, word: word?.text, wordStart: word?.range.anchor.col } : undefined;
			if (count === 2 && word) {
				this.#gesture = { ...word.range, word: word.text, dragged: true, pressed: false };
			}
			if (count === 3) this.#selectLine(frame, point.row);
			if (this.#gesture && this.options.copyOnRelease) this.#copy(this.#gesture, false);
			return false;
		}
		gesture.dragged ||= !samePoint(gesture.anchor, point);
		if (gesture.dragged || event.release) this.#click = undefined;
		gesture.end = point;
		if (event.release) {
			gesture.pressed = false;
			if (gesture.dragged && this.options.copyOnRelease) this.#copy(gesture, false);
		}
		return false;
	}

	#wordAt(frame: TranscriptFrame, point: TranscriptPoint): { text: string; range: TranscriptRange } | undefined {
		const row = rowContents(frame, point.row);
		if (row.copy === false) return;
		const entry = tableCellAt(frame, point)?.cell ?? row;
		for (const { index, segment, isWordLike } of wordSegmenter.segment(entry.text)) {
			const start = entry.start + visibleWidth(entry.text.slice(0, index));
			const end = start + visibleWidth(segment) - 1;
			if (!isWordLike || point.col < start || point.col > end) continue;
			return {
				text: segment,
				range: { anchor: { row: point.row, col: start }, end: { row: point.row, col: end } },
			};
		}
	}

	#line(frame: TranscriptFrame, row: number): TranscriptRange {
		let first = row;
		let last = row;
		while (first > 0 && rowContents(frame, first - 1).after !== "\n") first--;
		while (last < frame.lines.length - 1 && rowContents(frame, last).after !== "\n") last++;
		return { anchor: { row: first, col: 0 }, end: { row: last, col: colEnd(rowContents(frame, last)) - 1 } };
	}

	#logicalRange(frame: TranscriptFrame, range: TranscriptRange): TranscriptRange {
		return {
			anchor: this.#line(frame, Math.min(range.anchor.row, range.end.row)).anchor,
			end: this.#line(frame, Math.max(range.anchor.row, range.end.row)).end,
		};
	}

	#selectLine(frame: TranscriptFrame, row: number): void {
		this.#gesture = { ...this.#line(frame, row), dragged: true, pressed: false };
	}

	start(point?: TranscriptPoint): boolean {
		const frame = this.#frame;
		if (!frame?.visible) return false;
		const row = Math.min(frame.lines.length - 1, frame.sourceTop + Math.max(0, -frame.screenRow));
		const entry = rowContents(frame, row);
		const cursor = point ?? { row, col: entry.table?.cells[0]?.start ?? entry.start };
		this.#gesture = { anchor: cursor, end: cursor, keyboard: true, dragged: true, pressed: false };
		return true;
	}

	handleKey(data: string, reveal: (row: number) => void, follow: () => void): boolean {
		if (isKeyRelease(data)) return false;
		if (matchesKey(data, "escape")) return this.clear();
		const gesture = this.#gesture;
		if (!gesture?.dragged) return false;
		if (isCopyKey(data)) return this.#copy(gesture, true);
		if (!gesture.keyboard || !this.#frame) return false;
		const frame = this.#frame;
		if (matchesKey(data, "enter") || matchesKey(data, "y")) {
			const toTail = matchesKey(data, "enter");
			this.#copy(gesture, true, toTail ? follow : undefined);
			return true;
		}
		if (matchesKey(data, "o")) {
			this.#gesture = { ...gesture, anchor: gesture.end, end: gesture.anchor };
			reveal(gesture.anchor.row);
			return true;
		}
		const key = (...keys: Parameters<typeof matchesKey>[1][]) => keys.some(value => matchesKey(data, value));
		if (key("v", "shift+v", "ctrl+v")) {
			const mode = key("shift+v") ? "line" : key("ctrl+v") ? "cell" : "character";
			this.#gesture = { ...gesture, anchor: gesture.end, mode: gesture.mode === mode ? undefined : mode };
			return true;
		}
		let { row, col } = gesture.end;
		const entry = rowContents(frame, row);
		if (key("up", "k")) row--;
		else if (key("down", "j")) row++;
		else if (key("pageUp")) row -= Math.max(1, frame.visible - 1);
		else if (key("pageDown")) row += Math.max(1, frame.visible - 1);
		else if (key("home", "0")) col = entry.start;
		else if (key("end", "$")) col = colEnd(entry) - 1;
		else if (key("left", "h", "right", "l", "w", "b")) {
			const columns = Array.from(
				getSegmenter().segment(entry.text),
				({ index }) => entry.start + visibleWidth(entry.text.slice(0, index)),
			);
			if (entry.table) {
				columns.splice(0, columns.length, ...entry.table.cells.map(cell => cell.start));
			} else if (key("w", "b")) {
				columns.splice(
					0,
					columns.length,
					...Array.from(
						entry.text.matchAll(/\S+/gu),
						match => entry.start + visibleWidth(entry.text.slice(0, match.index)),
					),
				);
			}
			const back = key("left", "h", "b");
			const next = back ? columns.findLast(column => column < col) : columns.find(column => column > col);
			if (next === undefined) {
				row += back ? -1 : 1;
				if (row < 0 || row >= frame.lines.length) return true;
				const adjacent = rowContents(frame, row);
				col = back ? colEnd(adjacent) - 1 : adjacent.start;
			} else col = next;
		} else return true;
		row = Math.max(0, Math.min(frame.lines.length - 1, row));
		const destination = rowContents(frame, row);
		if (destination.table?.cells.length) {
			const cells = destination.table.cells;
			col = cells.findLast(cell => cell.start <= col)?.start ?? cells[0]!.start;
		} else col = Math.max(destination.start, Math.min(col, colEnd(destination) - 1));
		const end = { row, col };
		this.#gesture = { ...gesture, anchor: gesture.mode ? gesture.anchor : end, end };
		reveal(row);
		return true;
	}

	copyText(text: string, current: () => boolean, confirmed: () => void, html?: string): void {
		const safe = safeTranscriptCopy(text);
		if (!safe.trim()) return;
		this.#copyQueue = this.#copyQueue
			.then(async () => {
				if (!current()) return;
				const result = await this.options.copy(safe, safe === text ? html : undefined);
				if (result.ok && result.delivery === "copied" && current()) confirmed();
			})
			.catch(() => {});
	}

	#copy(gesture: Gesture, explicit: boolean, follow?: () => void): boolean {
		if (!this.#frame) return false;
		const frame = this.#frame;
		const range = gesture.mode === "line" ? this.#logicalRange(frame, gesture) : gesture;
		const table = gesture.word ? undefined : tableRange(frame, range);
		const payload = table ? tablePayload(frame, table) : undefined;
		const rows = payload || gesture.word ? [] : selectedRows(frame, range);
		const copyable = rows.filter(row => frame.rows?.get(row.row)?.copy !== false);
		const text =
			gesture.word ??
			payload?.text ??
			copyable.map((row, index) => row.text + (index < copyable.length - 1 ? row.after : "")).join("");
		if (!text.trim()) return false;
		const end = gesture.end;
		this.copyText(
			text,
			() => this.#gesture === gesture && gesture.end === end,
			() => {
				if (explicit) {
					this.clear();
					follow?.();
					this.options.requestRender();
				}
			},
			payload?.html,
		);
		return true;
	}
}
