import { type Component, Image, matchesKey, truncateToWidth } from "@f5-sales-demo/pi-tui";
import type { SgrMouseEvent } from "@f5-sales-demo/pi-tui/mouse";
import { settings } from "../../config/settings";
import { theme } from "../theme/theme";

export interface InspectableImage {
	id: string;
	label: string;
	data: string;
	mimeType: string;
	key?: string;
	remove?: () => void;
}

interface InspectorOptions {
	rows: () => number;
	changed: () => void;
	done: () => void;
	external: (source: InspectableImage) => Promise<boolean>;
	resolve?: (source: InspectableImage) => Promise<InspectableImage>;
	direct?: boolean;
	closed?: () => void;
}

export class ImageInspector implements Component {
	#index = 0;
	#view = false;
	#image?: Image;
	#loading = false;
	#closed = false;
	#generation = 0;
	#message?: string;
	#lastRows?: number;
	#lastWidth?: number;
	#listStart = 0;

	constructor(
		private images: InspectableImage[],
		private options: InspectorOptions,
	) {
		if (options.direct && images.length) void this.#inspect();
	}

	async #source(): Promise<InspectableImage | undefined> {
		const image = this.images[this.#index];
		return image && this.options.resolve ? await this.options.resolve(image) : image;
	}

	async #inspect(): Promise<void> {
		const generation = ++this.#generation;
		this.#message = undefined;
		this.#view = true;
		this.#loading = true;
		this.#image?.dispose();
		this.#image = undefined;
		this.options.changed();
		try {
			const source = await this.#source();
			if (this.#closed || generation !== this.#generation || !source) return;
			this.#image = new Image(
				source.data,
				source.mimeType,
				{ fallbackColor: text => theme.fg("text", text) },
				{
					filename: source.label,
					maxHeightCells: Math.max(1, this.options.rows() - 3 - this.#footer(this.#lastWidth ?? 60).length),
					onReady: this.options.changed,
					disabled: () => !settings.get("terminal.showImages"),
					previewMaxEdge: 1200,
				},
			);
		} catch {
			if (!this.#closed && generation === this.#generation) this.#message = "Image unavailable";
		} finally {
			if (!this.#closed && generation === this.#generation) {
				this.#loading = false;
				this.options.changed();
			}
		}
	}

	handleInput(data: string): void {
		if (this.#closed) return;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			if (this.#view && !this.options.direct) {
				this.#view = false;
				this.#generation++;
				this.#image?.dispose();
				this.#image = undefined;
			} else this.options.done();
		} else if (matchesKey(data, "up") || matchesKey(data, "left")) {
			this.#index = Math.max(0, this.#index - 1);
			if (this.#view) void this.#inspect();
		} else if (matchesKey(data, "down") || matchesKey(data, "right")) {
			this.#index = Math.min(this.images.length - 1, this.#index + 1);
			if (this.#view) void this.#inspect();
		} else if (matchesKey(data, "enter")) void this.#inspect();
		else if (data.toLowerCase() === "o") {
			const generation = this.#generation;
			const index = this.#index;
			void this.#source()
				.then(async image => {
					if (!image || this.#closed || generation !== this.#generation || index !== this.#index) return;
					const opened = await this.options.external(image);
					if (this.#closed || generation !== this.#generation || index !== this.#index) return;
					if (!opened) this.#message = "Could not open image viewer";
					this.options.changed();
				})
				.catch(() => {
					if (this.#closed || generation !== this.#generation || index !== this.#index) return;
					this.#message = "Image unavailable";
					this.options.changed();
				});
		} else if (matchesKey(data, "backspace") || matchesKey(data, "delete")) {
			const image = this.images[this.#index];
			if (image?.remove) {
				image.remove();
				this.images.splice(this.#index, 1);
				this.#index = Math.min(this.#index, this.images.length - 1);
				this.#image?.dispose();
				this.#image = undefined;
				this.#view = false;
				this.#generation++;
				if (!this.images.length) this.options.done();
			}
		}
		this.options.changed();
	}

	invalidate(): void {
		this.#image?.invalidate();
	}

	routeMouse(event: SgrMouseEvent, line: number): void {
		if (this.#closed) return;
		if (event.wheel !== null) {
			this.handleInput(event.wheel > 0 ? "\x1b[B" : "\x1b[A");
			return;
		}
		if (this.#view || !event.leftClick) return;
		const index = this.#listStart + line - 2;
		if (line < 2 || index < 0 || index >= this.images.length || line >= this.options.rows() - 3) return;
		this.#index = index;
		void this.#inspect();
	}

	#footer(width: number): string[] {
		const removable = Boolean(this.images[this.#index]?.remove);
		if (width < 18) return ["Arrows", "Enter", "O open", "Esc", ...(removable ? ["Del remove"] : [])];
		if (width < 30)
			return [
				"Arrows select",
				"Enter inspect",
				"O open · Esc return",
				...(removable ? ["Backspace/Del remove"] : []),
			];
		if (width < 60)
			return [
				"Arrows select · Enter inspect",
				"O open · Esc return",
				...(removable ? ["Backspace/Del remove draft"] : []),
			];
		return [
			"Arrows select · Enter inspect · O open · Esc return",
			...(removable ? ["Backspace removes this draft attachment"] : []),
		];
	}

	render(width: number): string[] {
		const rows = this.options.rows();
		const resized = this.#lastRows !== rows || this.#lastWidth !== width;
		this.#lastRows = rows;
		this.#lastWidth = width;
		if (resized && this.#view && this.#image) void this.#inspect();
		const footer = this.#footer(width);
		const fit = (text: string) => truncateToWidth(text, Math.max(1, width));
		const selected = this.images[this.#index];
		const lines = [fit(theme.fg("accent", this.#view ? (selected?.label ?? "Image") : "Images")), ""];
		if (this.#view) {
			if (this.#image) lines.push(...this.#image.render(Math.max(1, width)));
			else lines.push(fit(this.#loading ? "Loading image…" : (this.#message ?? "Image unavailable")));
		} else {
			const capacity = Math.max(1, rows - footer.length - 3);
			const start = Math.max(0, this.#index - capacity + 1);
			this.#listStart = start;
			for (const [offset, image] of this.images.slice(start, start + capacity).entries()) {
				const index = start + offset;
				lines.push(
					fit(
						theme.fg(
							index === this.#index ? "accent" : "text",
							`${index === this.#index ? "›" : " "} ${image.label} · ${image.mimeType}${image.remove ? " · Draft" : ""}`,
						),
					),
				);
			}
		}
		lines.push("", ...footer.map(fit));
		if (this.#message) lines.push(fit(this.#message));
		return lines.slice(0, Math.max(1, this.options.rows()));
	}

	unmount(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#generation++;
		this.#image?.dispose();
		this.options.closed?.();
	}
}
