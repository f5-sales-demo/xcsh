import {
	type Component,
	getImageDimensions,
	Image,
	matchesKey,
	padding,
	type SgrMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { TERMINAL } from "@f5-sales-demo/pi-tui/terminal-capabilities";
import {
	type BrowserScreenshotRecord,
	browserScreenshotLabel,
	readBrowserScreenshot,
} from "../../services/browser-screenshots";
import { theme } from "../theme/theme";
import type { ArtifactPanel } from "./artifact-reader";
import { ImageInspector } from "./image-inspector";

export type SavedScreenshot = Extract<BrowserScreenshotRecord, { path: string }>;
const MAX_SCREENSHOT_PIXELS = 16_000_000;
const THUMBNAIL_COLUMNS = 28;

export function showScreenshotThumbnails(showImages: boolean): boolean {
	return showImages && !!TERMINAL.imageProtocol;
}

/** Keep original pixels on disk and retain only the small display raster in the thumbnail. */
export class ScreenshotThumbnail {
	#image?: Image;
	#started = false;
	#disposed = false;
	failed = false;

	constructor(
		private readonly cwd: string,
		private readonly record: SavedScreenshot,
		private readonly rows: number,
		private readonly cols: number,
		private readonly changed: () => void,
	) {}

	async #load(): Promise<void> {
		try {
			const bytes = await readBrowserScreenshot(this.cwd, this.record);
			if (this.#disposed || !this.rows) return;
			const png = new Bun.Image(bytes, { maxPixels: MAX_SCREENSHOT_PIXELS, autoOrient: false });
			const { width, height } = await png.metadata();
			if (this.#disposed) return;
			const scale = Math.min(1, 384 / Math.max(width, height));
			const thumbnail = await png
				.resize(Math.max(1, Math.floor(width * scale)), Math.max(1, Math.floor(height * scale)))
				.png()
				.bytes();
			if (this.#disposed) return;
			this.#image = new Image(
				thumbnail.toBase64(),
				"image/png",
				{ fallbackColor: text => theme.fg("dim", text) },
				{
					filename: "Screenshot",
					maxHeightCells: this.rows,
					maxWidthCells: this.cols,
					onReady: this.changed,
				},
			);
		} catch {
			this.failed = true;
		} finally {
			if (!this.#disposed) this.changed();
		}
	}

	render(width: number): { lines: string[]; area?: { left: number; cols: number } } {
		if (!this.#started) {
			this.#started = true;
			void this.#load();
		}
		const image = this.#image;
		if (!image) return { lines: [] };
		const lines = image.render(width);
		return {
			lines,
			area: lines.some(line => TERMINAL.isImageLine(line)) ? { left: 0, cols: image.renderedColumns } : undefined,
		};
	}

	dispose(): void {
		this.#disposed = true;
		this.#image?.dispose();
		this.#image = undefined;
	}
}

export interface ScreenshotOverlay {
	rows(): number;
	show(component: Component): () => void;
}

export class ScreenshotGallery implements ArtifactPanel {
	readonly preferredWidth = THUMBNAIL_COLUMNS + 2;
	#order: number;
	#start = 0;
	#tileRows = 0;
	#thumbnails = new Map<SavedScreenshot, ScreenshotThumbnail>();
	#tiles: { record: SavedScreenshot; start: number; end: number }[] = [];
	#pressed?: SavedScreenshot;
	#closeViewer?: () => void;

	constructor(
		order: number,
		private readonly cwd: string,
		private readonly records: () => readonly SavedScreenshot[],
		private readonly showImages: () => boolean,
		private readonly requestRender: () => void,
		private readonly overlay?: ScreenshotOverlay,
		private readonly caption: (record: SavedScreenshot) => string = browserScreenshotLabel,
	) {
		this.#order = order;
	}

	footer(width: number): string {
		const selected = this.records().find(record => record.order === this.#order);
		if (!selected) return "Esc close";
		const caption = this.caption(selected);
		const hint = "Enter · ";
		return (visibleWidth(hint + caption) <= width ? hint : "↵ · ") + caption;
	}

	select(order: number): void {
		this.#order = order;
		this.requestRender();
	}

	get hasMouseCapture(): boolean {
		return this.#pressed !== undefined;
	}
	leaveMouse(): void {}

	suspend(): void {
		const close = this.#closeViewer;
		this.#closeViewer = undefined;
		close?.();
		for (const thumbnail of this.#thumbnails.values()) thumbnail.dispose();
		this.#thumbnails.clear();
		this.#tiles = [];
		this.#pressed = undefined;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "enter")) {
			this.#openViewer();
			return;
		}
		const back = matchesKey(data, "up") || matchesKey(data, "left");
		if (!back && !matchesKey(data, "down") && !matchesKey(data, "right")) return;
		const records = this.records();
		const index = records.findIndex(record => record.order === this.#order);
		const next = records[index + (back ? -1 : 1)];
		if (next) this.select(next.order);
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		if (event.wheel !== null) {
			this.handleInput(event.wheel < 0 ? "\x1b[A" : "\x1b[B");
			return;
		}
		const tile = col >= 0 ? this.#tiles.find(tile => row >= tile.start && row < tile.end)?.record : undefined;
		if (event.motion && this.#pressed !== tile) this.#pressed = undefined;
		if (event.leftClick) this.#pressed = tile;
		if (event.release) {
			const pressed = this.#pressed;
			this.#pressed = undefined;
			if (event.button !== 0 || !tile || tile !== pressed) return;
			this.select(tile.order);
			this.#openViewer();
		}
	}

	#openViewer(): void {
		const overlay = this.overlay;
		if (!overlay || this.#closeViewer) return;
		const captures = this.records();
		const initialIndex = captures.findIndex(record => record.order === this.#order);
		if (initialIndex < 0) return;
		const images = captures.map(record => ({
			id: String(record.order),
			label: this.caption(record),
			path: record.path,
			data: "",
			mimeType: "image/png",
		}));
		const inspector = new ImageInspector(images, {
			rows: () => overlay.rows(),
			changed: this.requestRender,
			done: () => this.#closeViewer?.(),
			closed: () => {
				this.#closeViewer = undefined;
			},
			lightbox: {
				initialIndex,
				selected: index => this.select(captures[index]!.order),
				showImages: this.showImages,
			},
			resolve: async source => {
				const record = captures.find(capture => String(capture.order) === source.id);
				if (!record || !this.records().includes(record)) throw new Error("Screenshot unavailable.");
				const data = (await readBrowserScreenshot(this.cwd, record)).toString("base64");
				const dimensions = getImageDimensions(data, "image/png");
				if (!dimensions || dimensions.widthPx * dimensions.heightPx > MAX_SCREENSHOT_PIXELS)
					throw new Error("Unsupported screenshot dimensions.");
				return { ...source, data };
			},
		});
		this.#closeViewer = overlay.show(inspector);
	}

	render(width: number, height: number): string[] {
		this.#tiles = [];
		if (height < 1) return [];
		const records = this.records();
		const index = records.findIndex(record => record.order === this.#order);
		const selected = records[index];
		if (!selected) {
			this.suspend();
			return [truncateToWidth("Screenshot unavailable.", width)];
		}
		const graphics = showScreenshotThumbnails(this.showImages()) && height >= 3;
		const labelInset = width > 1 ? " " : "";
		const previewInset = padding(Math.min(2, Math.max(0, width - 1)));
		const previewWidth = Math.max(1, width - previewInset.length);
		const fallbackPath = wrapTextWithAnsi(theme.fg("dim", selected.path), previewWidth);
		const pathRows = !graphics && height > 1 ? Math.min(fallbackPath.length, height - 1) : 0;
		const imageRows = graphics ? Math.min(7, height - 2) : 0;
		const tileRows = imageRows + 1 + Number(graphics);
		const capacity = Math.max(1, Math.floor((height - pathRows) / tileRows));
		this.#start = Math.max(0, Math.min(this.#start, records.length - capacity, index));
		if (index >= this.#start + capacity) this.#start = index - capacity + 1;
		const visible = records.slice(this.#start, this.#start + capacity);
		for (const [record, thumbnail] of this.#thumbnails) {
			if (this.#tileRows !== imageRows || (graphics ? !visible.includes(record) : record !== selected)) {
				thumbnail.dispose();
				this.#thumbnails.delete(record);
			}
		}
		this.#tileRows = imageRows;
		const lines: string[] = [];
		if (!graphics) {
			let check = this.#thumbnails.get(selected);
			if (!check) {
				check = new ScreenshotThumbnail(this.cwd, selected, 0, 0, this.requestRender);
				this.#thumbnails.set(selected, check);
			}
			check.render(width);
			if (check.failed && height - visible.length > pathRows)
				lines.push(previewInset + theme.fg("warning", truncateToWidth("Screenshot unavailable.", previewWidth)));
		}
		for (const record of visible) {
			const label = truncateToWidth(this.caption(record), width - labelInset.length);
			const start = lines.length;
			lines.push(labelInset + theme.fg("text", label));
			if (graphics) {
				let thumbnail = this.#thumbnails.get(record);
				if (!thumbnail) {
					thumbnail = new ScreenshotThumbnail(this.cwd, record, imageRows, THUMBNAIL_COLUMNS, this.requestRender);
					this.#thumbnails.set(record, thumbnail);
				}
				const preview = thumbnail.render(previewWidth);
				const body = thumbnail.failed
					? [
							theme.fg("warning", truncateToWidth("Screenshot unavailable.", previewWidth)),
							...(record === selected ? fallbackPath : []),
						]
					: preview.lines.length
						? preview.lines
						: [theme.fg("dim", truncateToWidth("Loading…", previewWidth))];
				for (let row = 0; row < imageRows; row++) lines.push(body[row] ? previewInset + body[row] : "");
			}
			this.#tiles.push({ record, start, end: lines.length });
			if (graphics) lines.push("");
		}
		return [...lines, ...fallbackPath.slice(0, pathRows).map(line => previewInset + line)];
	}
}
