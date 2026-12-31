import { type Component, Image, matchesKey, padding, truncateToWidth, visibleWidth } from "@f5-sales-demo/pi-tui";
import { isKeyRepeat } from "@f5-sales-demo/pi-tui/keys";
import type { SgrMouseEvent } from "@f5-sales-demo/pi-tui/mouse";
import { TERMINAL } from "@f5-sales-demo/pi-tui/terminal-capabilities";
import { settings } from "../../config/settings";
import { theme } from "../theme/theme";

export interface InspectableImage {
	id: string;
	label: string;
	data: string;
	mimeType: string;
	key?: string;
	path?: string;
	remove?: () => void;
}

interface InspectorOptions {
	rows: () => number;
	changed: () => void;
	done: () => void;
	external?: (source: InspectableImage) => Promise<boolean>;
	lightbox?: { initialIndex: number; selected: (index: number) => void; showImages: () => boolean };
	resolve?: (source: InspectableImage) => Promise<InspectableImage>;
	closed?: () => void;
}

type ViewerAction = "previous" | "next" | "close";
type ViewerHit = ViewerAction | "backdrop";

export function centerViewerText(text: string, width: number): string {
	const line = truncateToWidth(text, width);
	return padding(Math.floor((width - visibleWidth(line)) / 2)) + line;
}

export function centerViewerImage(image: Image, width: number, renderWidth = width) {
	const rows = image.render(renderWidth);
	const cols = image.renderedColumns;
	const left = Math.max(0, Math.floor((width - cols) / 2));
	const graphic = rows.some(line => TERMINAL.isImageLine(line));
	const lines = rows.map(line => {
		if (TERMINAL.isImageLine(line)) return (left ? `\x1b[${left}C` : "") + line;
		return line ? centerViewerText(line, width) : "";
	});
	return { lines, area: graphic ? { left, cols } : undefined };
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
	#viewerSource?: InspectableImage;
	#viewerControls: { action: ViewerAction; start: number; end: number }[] = [];
	#viewerFocus?: ViewerAction;
	#viewerHover?: ViewerAction;
	#viewerPress?: ViewerHit;
	#viewerImageArea?: { row: number; col: number; rows: number; cols: number };

	constructor(
		private images: InspectableImage[],
		private options: InspectorOptions,
	) {
		if (options.lightbox) {
			this.#index = options.lightbox.initialIndex;
			void this.#inspect();
		}
	}

	async #source(): Promise<InspectableImage | undefined> {
		const image = this.images[this.#index];
		return image && this.options.resolve ? await this.options.resolve(image) : image;
	}

	async #inspect(): Promise<void> {
		const generation = ++this.#generation;
		this.#message = undefined;
		this.#view = true;
		this.#viewerSource = undefined;
		this.#loading = true;
		this.#image?.dispose();
		this.#image = undefined;
		this.options.changed();
		try {
			const source = await this.#source();
			if (this.#closed || generation !== this.#generation || !source) return;
			if (this.options.lightbox) this.#viewerSource = source;
			this.#image = this.#createImage(source);
		} catch {
			if (!this.#closed && generation === this.#generation) this.#message = "Image unavailable";
		} finally {
			if (!this.#closed && generation === this.#generation) {
				this.#loading = false;
				this.options.changed();
			}
		}
	}

	#createImage(source: InspectableImage): Image {
		const height = this.options.lightbox ? 4 : 3 + this.#footer(this.#lastWidth ?? 60).length;
		const showImages = this.options.lightbox?.showImages ?? (() => settings.get("terminal.showImages"));
		return new Image(
			source.data,
			source.mimeType,
			{ fallbackColor: text => theme.fg("text", text) },
			{
				filename: source.label,
				maxHeightCells: Math.max(1, this.options.rows() - height),
				onReady: this.options.changed,
				disabled: () => !showImages(),
			},
		);
	}

	handleInput(data: string): void {
		if (this.#closed) return;
		if (this.options.lightbox) {
			this.#viewerInput(data);
			this.options.changed();
			return;
		}
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			if (this.#view) {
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
		else if (data.toLowerCase() === "o" && this.options.external) {
			const external = this.options.external;
			const generation = this.#generation;
			const index = this.#index;
			void this.#source()
				.then(async image => {
					if (!image || this.#closed || generation !== this.#generation || index !== this.#index) return;
					const opened = await external(image);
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

	routeMouse(event: SgrMouseEvent, line: number, col = event.col): void {
		if (this.#closed) return;
		if (this.options.lightbox) {
			this.#viewerMouse(event, line, col);
			return;
		}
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

	#viewerInput(data: string): void {
		const repeat = isKeyRepeat(data);
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			if (!repeat) this.#viewerAction("close");
		} else if (matchesKey(data, "left") || matchesKey(data, "up")) this.#viewerAction("previous");
		else if (matchesKey(data, "right") || matchesKey(data, "down")) this.#viewerAction("next");
		else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			const controls = this.#viewerControls;
			if (!controls.length) return;
			const current = controls.findIndex(control => control.action === this.#viewerFocus);
			const backwards = matchesKey(data, "shift+tab");
			const next =
				current < 0
					? backwards
						? controls.length - 1
						: 0
					: (current + (backwards ? -1 : 1) + controls.length) % controls.length;
			this.#viewerFocus = controls[next]!.action;
		} else if (!repeat && this.#viewerFocus && (matchesKey(data, "enter") || matchesKey(data, "space"))) {
			this.#viewerAction(this.#viewerFocus);
		}
	}

	#viewerAction(action: ViewerHit): void {
		if (action === "close" || action === "backdrop") {
			this.options.done();
			return;
		}
		const index = this.#index + (action === "next" ? 1 : -1);
		if (index < 0 || index >= this.images.length) return;
		this.#index = index;
		this.options.lightbox?.selected(index);
		void this.#inspect();
	}

	#viewerMouse(event: SgrMouseEvent, row: number, col: number): void {
		if (event.wheel !== null) {
			this.#viewerAction(event.wheel > 0 ? "next" : "previous");
			return;
		}
		const control =
			row === 1 ? this.#viewerControls.find(target => col >= target.start && col < target.end)?.action : undefined;
		const area = this.#viewerImageArea;
		const onImage =
			area && row >= area.row && row < area.row + area.rows && col >= area.col && col < area.col + area.cols;
		const hit = control ?? (row >= 2 && row < (this.#lastRows ?? 0) - 2 && !onImage ? "backdrop" : undefined);
		if (event.motion) {
			this.#viewerHover = control;
			if (hit !== this.#viewerPress) this.#viewerPress = undefined;
		}
		if (event.leftClick) {
			this.#viewerPress = hit;
			this.#viewerFocus = undefined;
		}
		if (event.release) {
			const pressed = this.#viewerPress;
			this.#viewerPress = undefined;
			if (event.button === 0 && hit && hit === pressed) this.#viewerAction(hit);
		}
	}

	#renderViewer(width: number, height: number): string[] {
		const rows = Array.from({ length: Math.max(1, height) }, () => "");
		const fit = (text: string) => truncateToWidth(text, width);
		const source = this.images[this.#index];
		const count = `${this.#index + 1} of ${this.images.length}`;
		const title =
			width < 36
				? `${source?.label ?? "Image"} · ${count}`
				: `Image viewer · ${source?.label ?? "Image"} · ${count}`;
		rows[0] = centerViewerText(theme.fg("accent", theme.bold(title)), width);
		this.#viewerControls = [];
		this.#viewerImageArea = undefined;
		if (height < 2) return rows;
		const compact = width < 32;
		const controls: { action: ViewerAction; label: string; enabled: boolean }[] = [
			{ action: "previous", label: compact ? "[←]" : "[← Previous]", enabled: this.#index > 0 },
			{ action: "next", label: compact ? "[→]" : "[Next →]", enabled: this.#index + 1 < this.images.length },
			{ action: "close", label: compact ? "[×]" : "[× Close]", enabled: true },
		];
		const visible = width < 11 ? controls.slice(-1) : controls;
		const gap = compact ? 1 : 2;
		const total = visible.reduce((len, control) => len + visibleWidth(control.label), (visible.length - 1) * gap);
		let col = Math.max(0, Math.floor((width - total) / 2));
		rows[1] = padding(col);
		for (const { action, label, enabled } of visible) {
			const text = fit(label);
			const end = col + visibleWidth(text);
			if (enabled) this.#viewerControls.push({ action, start: col, end });
			const emphasized = this.#viewerFocus === action || this.#viewerHover === action;
			rows[1] +=
				(enabled && emphasized ? theme.selected(text) : theme.fg(enabled ? "accent" : "dim", text)) + padding(gap);
			col = end + gap;
		}
		rows[1] = fit(rows[1]);
		if (this.#viewerFocus && !this.#viewerControls.some(control => control.action === this.#viewerFocus))
			this.#viewerFocus = undefined;
		if (height < 5) return rows;
		const path = source?.path ?? "";
		const caption = visibleWidth(path) > width ? (path.split("/").at(-1) ?? path) : path;
		rows[height - 2] = centerViewerText(theme.fg("dim", caption), width);
		const help = width < 40 ? "←/→ · Tab · Esc close" : "←/→ browse · Tab controls · Esc close";
		rows[height - 1] = centerViewerText(theme.fg("dim", help), width);
		const preview = this.#image && centerViewerImage(this.#image, width, Math.max(1, width - 4));
		const imageLines = preview?.lines.slice(0, height - 4) ?? [
			centerViewerText(this.#loading ? "Loading image…" : (this.#message ?? "Image unavailable"), width),
		];
		const top = 2 + Math.floor((height - 4 - imageLines.length) / 2);
		if (preview?.area)
			this.#viewerImageArea = { row: top, col: preview.area.left, rows: imageLines.length, cols: preview.area.cols };
		for (const [index, line] of imageLines.entries()) rows[top + index] = line;
		return rows;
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
		if (this.options.lightbox) {
			if (resized && this.#viewerSource) {
				this.#image?.dispose();
				this.#image = this.#createImage(this.#viewerSource);
			}
			return this.#renderViewer(width, rows);
		}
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
		this.#viewerSource = undefined;
		this.options.closed?.();
	}
}
