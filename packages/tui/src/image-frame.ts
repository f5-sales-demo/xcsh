const FRAME_PREFIX = "\x1b]777;xcsh-image-frame;";
const KITTY_PREFIX = "\x1b_G";

interface ImageFrame {
	id: number;
	revision: number;
	rows: number;
	widthPx: number;
	heightPx: number;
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
): string {
	return `${FRAME_PREFIX + [id, revision, rows, widthPx, heightPx].join(";")}\x07`;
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
	const [id, revision, rows, widthPx, heightPx] = line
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
		imageFrameMarker(frame.id, frame.revision, rows, frame.widthPx, frame.heightPx) +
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

/** Only manage image placements emitted by Image components in the physical viewport. */
export function visibleImageIds(lines: string[], height: number): Set<number> {
	const ids = new Set<number>();
	for (let index = Math.max(0, lines.length - height); index < lines.length; index++) {
		const frame = imageFrame(lines[index]!);
		if (frame) ids.add(frame.id);
	}
	return ids;
}
