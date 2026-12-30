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
import { type BrowserScreenshotRecord, readBrowserScreenshot } from "../../services/browser-screenshots";
import { theme } from "../theme/theme";
import type { ArtifactPanel } from "./artifact-reader";
import { centerViewerImage, centerViewerText, ImageInspector } from "./image-inspector";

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
	#thumbnail?: {
		actionRow: number;
		actionLeft: number;
		actionRight: number;
		image?: { start: number; end: number; left: number; right: number };
	};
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
			((row === thumbnail.actionRow && col >= thumbnail.actionLeft && col < thumbnail.actionRight) ||
				(thumbnail.image &&
					row >= thumbnail.image.start &&
					row < thumbnail.image.end &&
					col >= thumbnail.image.left &&
					col < thumbnail.image.right));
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
		const listWidth = Math.max(...this.#rows.map(record => visibleWidth(`› Screenshot ${record.order}`)));
		const listLeft = Math.max(0, Math.floor((width - listWidth) / 2));
		const lines = this.#rows.map(record => {
			const active = record.order === selected.order;
			const label = `${active ? "› " : "  "}Screenshot ${record.order}`;
			const text = truncateToWidth(label, Math.max(1, width - listLeft));
			return padding(listLeft) + (active ? theme.selected(text) : theme.fg("text", text));
		});
		if (height <= lines.length) return lines;
		if (height - lines.length >= 6) lines.push("");
		const action = truncateToWidth("Open full size", width);
		if (this.overlay && height - lines.length > 1) {
			const actionWidth = visibleWidth(action);
			const left = Math.floor((width - actionWidth) / 2);
			this.#thumbnail = { actionRow: lines.length, actionLeft: left, actionRight: left + actionWidth };
			lines.push(centerViewerText(theme.fg("accent", theme.underline(action)), width));
		}
		const path = wrapTextWithAnsi(theme.fg("dim", selected.path), width)
			.slice(0, Math.max(1, height - lines.length - 1))
			.map(line => centerViewerText(line, width));
		const rows = Math.max(0, Math.min(12, height - lines.length - path.length));
		const current = this.#load!;
		if (rows && current.error) lines.push(centerViewerText(theme.fg("warning", "Screenshot unavailable."), width));
		else if (rows && !current.data) lines.push(centerViewerText(theme.fg("dim", "Loading…"), width));
		else if (rows && current.data && this.showImages()) {
			if (!this.#image || this.#imageRows !== rows) {
				this.#image?.dispose();
				this.#imageRows = rows;
				this.#image = new Image(
					current.data,
					"image/png",
					{ fallbackColor: text => theme.fg("dim", text) },
					{
						filename: `Screenshot ${selected.order}`,
						maxHeightCells: rows,
						maxWidthCells: 42,
						onReady: this.requestRender,
					},
				);
			}
			const preview = centerViewerImage(this.#image, width, Math.max(1, width - 2));
			const visible = preview.lines.slice(0, rows);
			if (this.#thumbnail && preview.area) {
				const { left, cols } = preview.area;
				this.#thumbnail.image = {
					start: lines.length,
					end: lines.length + visible.length,
					left,
					right: left + cols,
				};
			}
			lines.push(...visible);
		}
		if (height - lines.length > path.length) lines.push("");
		return [...lines, ...path].slice(0, height);
	}
}
