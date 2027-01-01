import { visibleWidth } from "./utils";

const FRAME_PREFIX = "\x1b]777;xcsh-image-frame;";
const KITTY_PREFIX = "\x1b_G";

interface ImageFrame {
	id: number;
	revision: number;
	rows: number;
	widthPx: number;
	heightPx: number;
	columns?: number;
	markerStart: number;
	markerEnd: number;
	controlStart: number;
	controlEnd: number;
	parameters: Record<string, string>;
}

export function imageFrameMarker(
	id: number,
	revision: number,
	rows: number,
	widthPx: number,
	heightPx: number,
	columns?: number,
): string {
	const geometry = [id, revision, rows, widthPx, heightPx];
	if (columns !== undefined) geometry.push(columns);
	return `${FRAME_PREFIX + geometry.join(";")}\x07`;
}

function imageFrame(line: string): ImageFrame | undefined {
	const controlStart = line.slice(0, 128).indexOf(KITTY_PREFIX);
	if (controlStart < 0) return;
	const controlEnd = line.indexOf(";", controlStart);
	if (controlEnd < 0 || controlEnd - controlStart > 256) return;
	const parameters = Object.fromEntries(
		line
			.slice(controlStart + KITTY_PREFIX.length, controlEnd)
			.split(",")
			.map(value => value.split("=")),
	);
	if (parameters.a !== "T") return;
	const markerStart = line.lastIndexOf(FRAME_PREFIX);
	if (markerStart < 0) return;
	const markerEnd = line.indexOf("\x07", markerStart);
	if (markerEnd < 0) return;
	const [id, revision, rows, widthPx, heightPx, columns] = line
		.slice(markerStart + FRAME_PREFIX.length, markerEnd)
		.split(";")
		.map(Number);
	if (!Number.isInteger(id) || id! <= 0 || Number(parameters.i) !== id) return;
	return {
		id: id!,
		revision: revision!,
		rows: rows!,
		widthPx: widthPx!,
		heightPx: heightPx!,
		columns,
		markerStart,
		markerEnd: markerEnd + 1,
		controlStart,
		controlEnd,
		parameters,
	};
}

function cropFrame(line: string, frame: ImageFrame, skipped: number, rows: number): string {
	const sourceTop = Number(frame.parameters.y ?? 0);
	const sourceHeight = Number(frame.parameters.h ?? frame.heightPx);
	const top = Math.max(0, Math.floor(sourceTop + (skipped * sourceHeight) / frame.rows));
	const bottom = Math.min(frame.heightPx, Math.ceil(sourceTop + ((skipped + rows) * sourceHeight) / frame.rows));
	const parameters = { ...frame.parameters, r: String(rows), y: String(top), h: String(Math.max(1, bottom - top)) };
	const prefix = line.slice(0, frame.controlStart).replace(/\x1b\[\d+A$/u, "");
	const move = rows > 1 ? `\x1b[${rows - 1}A` : "";
	const control =
		KITTY_PREFIX +
		Object.entries(parameters)
			.map(([key, value]) => `${key}=${value}`)
			.join(",");
	return (
		prefix +
		move +
		control +
		line.slice(frame.controlEnd, frame.markerStart) +
		imageFrameMarker(frame.id, frame.revision, rows, frame.widthPx, frame.heightPx, frame.columns) +
		line.slice(frame.markerEnd)
	);
}

/** Keep the displayed rectangle and cursor advance inside the projected transcript. */
export function projectImageFrames(lines: string[], top: number, height: number): string[] {
	const end = top + height;
	const visible = top === 0 && lines.length <= height ? lines : lines.slice(top, end);
	if (height <= 0) return visible;
	for (let index = 0; index < lines.length; index++) {
		const frame = imageFrame(lines[index]!);
		if (!frame) {
			// iTerm2 and SIXEL place the entire raster at the escape sequence's
			// cursor origin. Suppress a partially visible placement to keep it
			// from painting into the preceding component.
			const line = lines[index]!;
			const prefix = line.slice(0, 128);
			if (!prefix.includes("\x1b]1337;File") && !/\x1bP[0-9;]*q/u.test(prefix)) continue;
			const markerStart = line.lastIndexOf(FRAME_PREFIX);
			if (markerStart < 0 || index < top || index >= end) continue;
			const rows = Number(
				line.slice(markerStart + FRAME_PREFIX.length, markerStart + FRAME_PREFIX.length + 96).split(";")[2],
			);
			if (Number.isInteger(rows) && index - rows + 1 < top) visible[index - top] = "";
			continue;
		}
		if (
			!Number.isInteger(frame.rows) ||
			frame.rows <= 0 ||
			!Number.isFinite(frame.widthPx) ||
			!Number.isFinite(frame.heightPx) ||
			frame.widthPx <= 0 ||
			frame.heightPx <= 0
		)
			continue;
		const start = index - frame.rows + 1;
		const first = Math.max(start, top);
		const last = Math.min(index + 1, end);
		if (first >= last || (first === start && last === index + 1)) continue;
		visible[last - top - 1] = cropFrame(lines[index]!, frame, first - start, last - first);
	}
	return visible;
}

interface OverlayBounds {
	row: number;
	col: number;
	width: number;
	height: number;
}

interface Drawing {
	start: number;
	end: number;
	column: number;
	above: number;
	rows: number;
	columns?: number;
	kittyId?: number;
	terminatesWithBell?: boolean;
	bytes: string;
}

const DRAW = /\x1b(?:_G(?:[^;\x1b]{0,128},)?a=[Tp](?=[,;])|\]1337;(?:MultipartFile=|File(?:=|Part=|End))|P[\d;]*q)/gu;
const ST = "\x1b\\";

function graphicEnd(line: string, from: number, acceptsBell: boolean): number {
	const st = line.indexOf(ST, from);
	const bell = acceptsBell ? line.indexOf("\x07", from) : -1;
	if (bell >= 0 && (st < 0 || bell < st)) return bell + 1;
	return st < 0 ? -1 : st + ST.length;
}

function drawingOnRow(line: string, from: number): Drawing | undefined {
	DRAW.lastIndex = from;
	const draw = DRAW.exec(line);
	if (!draw) return;
	const at = draw.index;
	const kitty = draw[0].startsWith(KITTY_PREFIX);
	let end = graphicEnd(line, at, !kitty);
	// Continuation packets belong to the same drawing and must stay intact.
	while (kitty && end >= 0 && line.startsWith("\x1b_Gm=", end)) end = graphicEnd(line, end, false);
	const unterminated = end < 0;
	if (unterminated) end = line.length;
	const markerEnd = line.startsWith(FRAME_PREFIX, end) ? line.indexOf("\x07", end) : -1;
	const marker =
		markerEnd >= 0
			? line
					.slice(end + FRAME_PREFIX.length, markerEnd)
					.split(";")
					.map(Number)
			: undefined;
	if (markerEnd >= 0) end = markerEnd + 1;
	const up = /\x1b\[(\d+)A$/u.exec(line.slice(0, at));
	const start = up?.index ?? at;
	const saved = /\x1b7\x1b\[(\d+)G$/u.exec(line.slice(0, start));
	const id = kitty && marker ? Number(/,i=(\d+)/u.exec(line.slice(at, line.indexOf(";", at)))?.[1]) : undefined;
	const columns =
		marker?.[5] ??
		(kitty && marker ? Number(/,c=(\d+)/u.exec(line.slice(at, line.indexOf(";", at)))?.[1]) : undefined);
	return {
		start: saved?.index ?? start,
		end: saved && line.startsWith("\x1b8", end) ? end + 2 : end,
		column: saved ? Number(saved[1]) - 1 : visibleWidth(line.slice(0, start)),
		above: Number(up?.[1] ?? 0),
		rows: marker?.[2] ?? 1,
		columns: Number.isInteger(columns) && columns! > 0 ? columns : undefined,
		kittyId: id && id === marker?.[0] ? id : undefined,
		terminatesWithBell: unterminated ? !kitty : undefined,
		bytes: line.slice(start, end),
	};
}

/** Remove covered graphics before composing text. Position surviving shared-row graphics afterward. */
export function maskOverlayImages(
	lines: string[],
	origin: { row: number; col: number },
	higherLayers: readonly OverlayBounds[],
	positioned: Map<number, string[]>,
	{ detach = false, firstRow = 0 }: { detach?: boolean; firstRow?: number } = {},
): void {
	let continuation: boolean | undefined;
	for (let index = firstRow; index < lines.length; index++) {
		let line = lines[index]!;
		if (continuation !== undefined) {
			const end = graphicEnd(line, 0, continuation);
			lines[index] = end < 0 ? "" : line.slice(end);
			if (end < 0) continue;
			continuation = undefined;
			line = lines[index]!;
		}
		const row = origin.row + index;
		const sharesRow = higherLayers.some(layer => layer.row <= row && row < layer.row + layer.height);
		let kept = "";
		let from = 0;
		for (let graphic = drawingOnRow(line, 0); graphic; graphic = drawingOnRow(line, graphic.end)) {
			const col = origin.col + graphic.column;
			const top = row - graphic.above;
			const bottom = top + graphic.rows;
			const columns = graphic.columns;
			const covered = higherLayers.some(layer => {
				if (columns === undefined) return true;
				return (
					top < layer.row + layer.height &&
					layer.row < bottom &&
					col < layer.col + layer.width &&
					layer.col < col + columns
				);
			});
			if (!covered && !sharesRow && !detach) continue;
			kept += line.slice(from, graphic.start);
			from = graphic.end;
			if (graphic.terminatesWithBell !== undefined) {
				continuation = graphic.terminatesWithBell;
			} else if (!covered) {
				const draws = positioned.get(row) ?? [];
				draws.push("\x1b7\x1b[" + (col + 1) + "G" + graphic.bytes + "\x1b8");
				positioned.set(row, draws);
			}
		}
		if (from) lines[index] = kept + line.slice(from);
	}
}

function* visibleDrawings(lines: string[], height: number): IterableIterator<[row: number, graphic: Drawing]> {
	const top = Math.max(0, lines.length - height);
	for (let i = top; i < lines.length; i++) {
		const line = lines[i]!;
		for (let graphic = drawingOnRow(line, 0); graphic; graphic = drawingOnRow(line, graphic.end)) {
			yield [i - top, graphic];
		}
	}
}

/** Only retire Kitty placements owned by Image components. */
export function visibleImageIds(lines: string[], height: number): Set<number> {
	const ids = new Set<number>();
	for (const [, graphic] of visibleDrawings(lines, height)) {
		if (graphic.kittyId !== undefined) ids.add(graphic.kittyId);
	}
	return ids;
}

/** Formats without a managed deletion need a repaint if an existing drawing is lost or moved. */
export function losesRasterDrawing(previous: string[], next: string[], height: number): boolean {
	const active = new Map<number, Drawing[]>();
	for (const [row, graphic] of visibleDrawings(next, height)) {
		if (graphic.kittyId !== undefined) continue;
		const drawings = active.get(row) ?? [];
		drawings.push(graphic);
		active.set(row, drawings);
	}
	for (const [row, graphic] of visibleDrawings(previous, height)) {
		if (graphic.kittyId !== undefined) continue;
		if (!active.get(row)?.some(candidate => candidate.column === graphic.column && candidate.bytes === graphic.bytes))
			return true;
	}
	return false;
}
