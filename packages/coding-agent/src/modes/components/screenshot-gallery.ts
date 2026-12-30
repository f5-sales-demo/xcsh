import {
	type Component,
	getImageDimensions,
	Image,
	matchesKey,
	type SgrMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { type BrowserScreenshotRecord, readBrowserScreenshot } from "../../services/browser-screenshots";
import { theme } from "../theme/theme";
import type { ArtifactPanel } from "./artifact-reader";
import { ImageInspector } from "./image-inspector";

type SavedScreenshot = Extract<BrowserScreenshotRecord, { path: string }>;

export interface ScreenshotOverlay {
	rows(): number;
	show(component: Component): () => void;
}

export class ScreenshotGallery implements ArtifactPanel {
	readonly footer = "↑/↓ select · Enter enlarge · Esc close";
	#order: number;
	#load?: { record: SavedScreenshot; data?: string; error?: boolean };
	#image?: Image;
	#imageRows = 0;
	#rows: SavedScreenshot[] = [];
	#pressed?: SavedScreenshot | "thumbnail";
	#thumbnail?: { actionRow: number; start: number; end: number; cols: number; actionCols: number };
	#closeViewer?: () => void;

	constructor(
		order: number,
		private readonly cwd: string,
		private readonly records: () => readonly SavedScreenshot[],
		private readonly showImages: () => boolean,
		private readonly requestRender: () => void,
		private readonly overlay?: ScreenshotOverlay,
	) {
		this.#order = order;
	}

	select(order: number): void {
		this.suspend();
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
		this.#clearThumbnail();
	}

	#clearThumbnail(): void {
		this.#load = undefined;
		this.#thumbnail = undefined;
		this.#image?.dispose();
		this.#image = undefined;
		this.#pressed = undefined;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "enter")) {
			this.#openViewer();
			return;
		}
		if (
			!matchesKey(data, "up") &&
			!matchesKey(data, "down") &&
			!matchesKey(data, "left") &&
			!matchesKey(data, "right")
		)
			return;
		const records = this.records();
		const index = records.findIndex(record => record.order === this.#order);
		const delta = matchesKey(data, "up") || matchesKey(data, "left") ? -1 : 1;
		const selected = records[index + delta];
		if (selected) this.select(selected.order);
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		if (event.wheel !== null) {
			this.handleInput(event.wheel < 0 ? "\x1b[A" : "\x1b[B");
			return;
		}
		const thumbnail = this.#thumbnail;
		const onThumbnail =
			thumbnail &&
			col >= 0 &&
			((row === thumbnail.actionRow && col < thumbnail.actionCols) ||
				(row >= thumbnail.start && row < thumbnail.end && col < thumbnail.cols));
		const item = onThumbnail ? "thumbnail" : this.#rows[row];
		if (event.motion && this.#pressed !== item) this.#pressed = undefined;
		if (event.leftClick) this.#pressed = item;
		if (event.release) {
			const pressed = this.#pressed;
			this.#pressed = undefined;
			if (event.button !== 0 || !pressed || item !== pressed) return;
			if (item === "thumbnail") this.#openViewer();
			else this.select(item.order);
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
			label: `Screenshot ${record.order}`,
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
				selected: index => {
					this.#order = captures[index]!.order;
					this.#clearThumbnail();
				},
				showImages: this.showImages,
			},
			resolve: async source => {
				const record = captures.find(capture => String(capture.order) === source.id);
				if (!record || !this.records().includes(record)) throw new Error("Screenshot unavailable.");
				const data = await this.#readPixels(record);
				return { ...source, data };
			},
		});
		this.#image?.dispose();
		this.#image = undefined;
		this.#closeViewer = overlay.show(inspector);
	}

	async #readPixels(record: SavedScreenshot): Promise<string> {
		const data = (await readBrowserScreenshot(this.cwd, record)).toString("base64");
		const dimensions = getImageDimensions(data, "image/png");
		if (!dimensions || dimensions.widthPx * dimensions.heightPx > 16_000_000)
			throw new Error("Unsupported screenshot dimensions.");
		return data;
	}

	#read(record: SavedScreenshot): void {
		const loading: { record: SavedScreenshot; data?: string; error?: boolean } = { record };
		this.#load = loading;
		void this.#readPixels(record)
			.then(data => {
				loading.data = data;
			})
			.catch(() => {
				loading.error = true;
			})
			.finally(() => {
				if (this.#load === loading) this.requestRender();
			});
	}

	render(width: number, height: number): string[] {
		this.#rows = [];
		this.#thumbnail = undefined;
		if (height < 1) return [];
		const records = this.records();
		const index = records.findIndex(record => record.order === this.#order);
		const selected = records[index];
		if (!selected) {
			this.suspend();
			return [truncateToWidth("Screenshot unavailable.", width)];
		}
		if (this.#load?.record.digest !== selected.digest || this.#load?.record.order !== selected.order) {
			this.#clearThumbnail();
			this.#read(selected);
		}
		const maxRows = Math.min(5, Math.max(1, Math.floor(height / 4)));
		const start = Math.max(0, Math.min(index - Math.floor(maxRows / 2), records.length - maxRows));
		this.#rows = records.slice(start, start + maxRows);
		const lines = this.#rows.map(record => {
			const active = record.order === selected.order;
			const label = `${active ? "› " : "  "}Screenshot ${record.order}`;
			return theme.fg(active ? "accent" : "text", truncateToWidth(label, width));
		});
		if (height <= lines.length) return lines;
		lines.push(
			...wrapTextWithAnsi(theme.fg("dim", selected.path), width).slice(0, Math.max(1, height - lines.length - 1)),
		);
		const action = truncateToWidth("Open full size", width);
		if (this.overlay && height > lines.length) {
			this.#thumbnail = { actionRow: lines.length, actionCols: visibleWidth(action), start: 0, end: 0, cols: 0 };
			lines.push(theme.fg("accent", theme.underline(action)));
		}
		const rows = Math.min(12, height - lines.length);
		if (!rows) return lines;
		const current = this.#load!;
		if (current.error) lines.push(theme.fg("warning", truncateToWidth("Screenshot unavailable.", width)));
		else if (!current.data) lines.push(theme.fg("dim", truncateToWidth("Loading…", width)));
		else if (rows > 0 && this.showImages()) {
			if (!this.#image || this.#imageRows !== rows) {
				this.#image?.dispose();
				this.#imageRows = rows;
				this.#image = new Image(
					current.data,
					"image/png",
					{ fallbackColor: text => theme.fg("dim", text) },
					{
						filename: selected.path,
						maxHeightCells: rows,
						maxWidthCells: 32,
						onReady: this.requestRender,
					},
				);
			}
			const preview = this.#image.render(width).slice(0, rows);
			if (this.#thumbnail) {
				this.#thumbnail.start = lines.length;
				this.#thumbnail.end = lines.length + preview.length;
				this.#thumbnail.cols = this.#image.renderedColumns;
			}
			lines.push(...preview);
		}
		return lines;
	}
}
