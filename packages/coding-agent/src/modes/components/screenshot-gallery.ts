import {
	getImageDimensions,
	Image,
	matchesKey,
	type SgrMouseEvent,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { type BrowserScreenshotRecord, readBrowserScreenshot } from "../../services/browser-screenshots";
import { theme } from "../theme/theme";
import type { ArtifactPanel } from "./artifact-reader";

type SavedScreenshot = Extract<BrowserScreenshotRecord, { path: string }>;

export class ScreenshotGallery implements ArtifactPanel {
	readonly footer = "↑/↓ select · Esc close";
	#order: number;
	#load?: { record: SavedScreenshot; data?: string; error?: boolean };
	#image?: Image;
	#imageRows = 0;
	#rows: SavedScreenshot[] = [];
	#pressed?: SavedScreenshot;

	constructor(
		order: number,
		private readonly cwd: string,
		private readonly records: () => readonly SavedScreenshot[],
		private readonly showImages: () => boolean,
		private readonly requestRender: () => void,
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
		this.#load = undefined;
		this.#image?.dispose();
		this.#image = undefined;
		this.#pressed = undefined;
	}

	handleInput(data: string): void {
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

	routeMouse(event: SgrMouseEvent, row: number): void {
		if (event.wheel !== null) {
			this.handleInput(event.wheel < 0 ? "\x1b[A" : "\x1b[B");
			return;
		}
		const item = this.#rows[row];
		if (event.leftClick) this.#pressed = item;
		if (event.release) {
			const pressed = this.#pressed;
			this.#pressed = undefined;
			if (pressed && item?.order === pressed.order) this.select(item.order);
		}
	}

	#read(record: SavedScreenshot): void {
		const loading: { record: SavedScreenshot; data?: string; error?: boolean } = { record };
		this.#load = loading;
		void readBrowserScreenshot(this.cwd, record)
			.then(bytes => {
				const data = bytes.toString("base64");
				const dimensions = getImageDimensions(data, "image/png");
				if (!dimensions || dimensions.widthPx * dimensions.heightPx > 16_000_000)
					throw new Error("Unsupported screenshot dimensions.");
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
		if (height < 1) return [];
		const records = this.records();
		const index = records.findIndex(record => record.order === this.#order);
		const selected = records[index];
		if (!selected) {
			this.suspend();
			return [truncateToWidth("Screenshot unavailable.", width)];
		}
		if (this.#load?.record.digest !== selected.digest || this.#load?.record.order !== selected.order) {
			this.suspend();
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
		const rows = height - lines.length;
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
						onReady: this.requestRender,
					},
				);
			}
			lines.push(...this.#image.render(width).slice(0, rows));
		}
		return lines;
	}
}
