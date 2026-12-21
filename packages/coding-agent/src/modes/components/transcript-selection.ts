import {
	getDefaultTabWidth,
	getSegmenter,
	isKeyRelease,
	matchesKey,
	parseKittySequence,
	type SgrMouseEvent,
	sliceByColumn,
	TERMINAL,
	visibleWidth,
} from "@f5-sales-demo/pi-tui";
import type { ClipboardDeliveryResult } from "../../utils/clipboard";

interface Point {
	row: number;
	col: number;
}

interface TranscriptFrame {
	lines: string[];
	sourceTop: number;
	screenRow: number;
	width: number;
	height: number;
}

interface SelectedRow {
	row: number;
	start: number;
	end: number;
	text: string;
}

interface Gesture {
	anchor: Point;
	end: Point;
	pressed: boolean;
	dragged: boolean;
}

export interface TranscriptSelectionOptions {
	copyOnRelease: boolean;
	copy(text: string): Promise<ClipboardDeliveryResult>;
	requestRender(): void;
}

function plain(line: string): string {
	if (TERMINAL.isImageLine(line)) return "";
	return Array.from(Bun.stripANSI(line), char => {
		if (char === "\t") return " ".repeat(getDefaultTabWidth());
		const code = char.codePointAt(0)!;
		return code < 32 || (code >= 127 && code <= 159) ? "" : char;
	})
		.join("")
		.replace(/ +$/u, "");
}

function rowRange(line: string, row: number, start: number, end: number): SelectedRow {
	let col = 0;
	let left = start;
	let right = start;
	let text = "";
	for (const { segment } of getSegmenter().segment(plain(line))) {
		const next = col + visibleWidth(segment);
		if (col >= end) break;
		if (next > start) {
			if (!text) left = col;
			text += segment;
			right = next;
		}
		col = next;
	}
	return { row, start: left, end: right, text };
}

function selectedRows(frame: TranscriptFrame, { anchor, end }: Gesture): SelectedRow[] {
	const forward = anchor.row < end.row || (anchor.row === end.row && anchor.col <= end.col);
	const [first, last] = forward ? [anchor, end] : [end, anchor];
	const rows: SelectedRow[] = [];
	for (let row = first.row; row <= last.row; row++) {
		rows.push(
			rowRange(
				frame.lines[row] ?? "",
				row,
				row === first.row ? first.col : 0,
				row === last.row ? last.col + 1 : frame.width,
			),
		);
	}
	return rows;
}

function highlight(line: string, { start, end }: SelectedRow, width: number): string {
	const before = start ? sliceByColumn(line, 0, start, true) : "";
	const selected = sliceByColumn(line, start, end - start, true);
	const after = sliceByColumn(line, end, width - end + 1, true);
	return `${before}\x1b[7m${selected.replace(/\x1b\[[0-9:;]*m/gu, "$&\x1b[7m")}\x1b[0m${after}`;
}

function samePoint(a: Point, b: Point): boolean {
	return a.row === b.row && a.col === b.col;
}

function isCopyKey(data: string): boolean {
	if (matchesKey(data, "ctrl+c") || matchesKey(data, "ctrl+shift+c")) return true;
	const key = parseKittySequence(data);
	// Kitty encodes Command as Super. Ignore Caps Lock and Num Lock.
	return !!key && (key.baseLayoutKey ?? key.codepoint) === 99 && (key.modifier & ~192) === 8 && key.eventType !== 3;
}

export class TranscriptSelection {
	#frame?: TranscriptFrame;
	#gesture?: Gesture;
	#copyQueue: Promise<void> = Promise.resolve();

	constructor(private readonly options: TranscriptSelectionOptions) {}

	get hasMouseCapture(): boolean {
		return this.#gesture?.pressed === true;
	}

	clear(): boolean {
		const active = this.#gesture !== undefined;
		this.#gesture = undefined;
		return active;
	}

	paint(frame: TranscriptFrame): string[] {
		const previous = this.#frame;
		this.#frame = frame;
		const gesture = this.#gesture;
		if (!previous || !gesture) return frame.lines;
		if (
			previous.sourceTop !== frame.sourceTop ||
			previous.screenRow !== frame.screenRow ||
			previous.width !== frame.width ||
			previous.height !== frame.height ||
			gesture.anchor.row >= frame.lines.length ||
			gesture.end.row >= frame.lines.length
		) {
			this.clear();
			return frame.lines;
		}
		if (!gesture.dragged) {
			if (previous.lines[gesture.anchor.row] !== frame.lines[gesture.anchor.row]) this.clear();
			return frame.lines;
		}
		const rows = selectedRows(frame, gesture);
		const previousRows = selectedRows(previous, gesture);
		const changed = rows.some(({ start, end, text }, index) => {
			const old = previousRows[index]!;
			return old.start !== start || old.end !== end || old.text !== text;
		});
		if (changed) {
			this.clear();
			return frame.lines;
		}
		const lines = frame.lines.slice();
		for (const row of rows) {
			if (row.text) lines[row.row] = highlight(lines[row.row]!, row, frame.width);
		}
		return lines;
	}

	routeMouse(event: SgrMouseEvent, point: Point): Point | undefined {
		const frame = this.#frame;
		if (!frame?.lines.length) return;
		const first = Math.max(0, -frame.screenRow);
		const last = Math.min(frame.lines.length, frame.height - frame.screenRow) - 1;
		if (last < first) return;
		if (event.leftClick && event.button === 0 && point.row >= first && point.row <= last) {
			this.#gesture = { anchor: point, end: point, pressed: true, dragged: false };
			return;
		}
		const gesture = this.#gesture;
		if (!gesture?.pressed || (event.button & 3) !== 0 || (!event.motion && !event.release)) return;
		if (event.release && !gesture.dragged && samePoint(gesture.anchor, point)) {
			this.clear();
			return event.button === 0 ? point : undefined;
		}
		if (event.motion || !samePoint(gesture.anchor, point)) gesture.dragged = true;
		gesture.end = {
			row: Math.max(first, Math.min(last, point.row)),
			col: point.row < first ? 0 : point.row > last ? frame.width - 1 : point.col,
		};
		if (event.release) {
			gesture.pressed = false;
			if (this.options.copyOnRelease) this.#copy(gesture, false);
		}
		return undefined;
	}

	handleKey(data: string): boolean {
		if (isKeyRelease(data)) return false;
		if (matchesKey(data, "escape")) return this.clear();
		const gesture = this.#gesture;
		return !!gesture?.dragged && isCopyKey(data) && this.#copy(gesture, true);
	}

	#copy(gesture: Gesture, explicit: boolean): boolean {
		if (!this.#frame) return false;
		const rows = selectedRows(this.#frame, gesture);
		if (!rows.some(row => row.text)) return false;
		const text = rows.map(row => row.text).join("\n");
		const end = gesture.end;
		this.#copyQueue = this.#copyQueue
			.then(async () => {
				const result = await this.options.copy(text);
				if (
					explicit &&
					result.ok &&
					result.delivery === "copied" &&
					this.#gesture === gesture &&
					gesture.end === end
				) {
					this.clear();
					this.options.requestRender();
				}
			})
			.catch(() => {});
		return true;
	}
}
