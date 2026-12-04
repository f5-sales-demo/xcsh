import { imagePreviewCache } from "../image-preview";
import {
	deleteKittyImage,
	getCellDimensions,
	getImageDimensions,
	type ImageDimensions,
	ImageProtocol,
	imageFallback,
	renderImage,
	stableKittyImageId,
	TERMINAL,
} from "../terminal-capabilities";
import type { Component } from "../tui";
import { truncateToWidth, visibleWidth } from "../utils";

export interface ImageTheme {
	fallbackColor: (str: string) => string;
}
export interface ImageOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	filename?: string;
	imageId?: number;
	onReady?: () => void;
	disabled?: boolean | (() => boolean);
	previewMaxEdge?: number;
	inspectionKey?: string;
}

export interface InspectionImage {
	id: number;
	data: string;
	mimeType: string;
	label: string;
	key?: string;
}

let counter = 0;
const images = new Map<number, WeakRef<Image>>();
let readyCallback: (() => void) | undefined;
let releaseCallback: ((sequence: string) => void) | undefined;
export const IMAGE_MARKER = /\x1b\]777;xcsh-image;(\d+);(\d+);(\d+)\x07/g;

export function inspectionImages(): InspectionImage[] {
	const result: InspectionImage[] = [];
	for (const [id, reference] of images) {
		const image = reference.deref();
		if (image) result.push(image.getSource());
		else images.delete(id);
	}
	return result;
}

export function imageForInspection(id: number): InspectionImage | undefined {
	return images.get(id)?.deref()?.getSource();
}

export function hitTestImage(lines: string[], row: number, col: number): InspectionImage | undefined {
	for (let index = 0; index <= row && index < lines.length; index++) {
		const line = lines[index] ?? "";
		for (const match of line.matchAll(IMAGE_MARKER)) {
			const left = visibleWidth(line.slice(0, match.index));
			if (row < index + Number(match[3]) && col >= left && col < left + Number(match[2])) {
				return imageForInspection(Number(match[1]));
			}
		}
	}
	return undefined;
}

export function setImageLifecycleCallbacks(ready: () => void, release: (sequence: string) => void): () => void {
	readyCallback = ready;
	releaseCallback = release;
	return () => {
		if (readyCallback !== ready) return;
		for (const reference of images.values()) reference.deref()?.dispose();
		images.clear();
		imagePreviewCache.clear();
		readyCallback = undefined;
		releaseCallback = undefined;
	};
}

export class Image implements Component {
	#dimensions: ImageDimensions;
	#id: number;
	#placed = false;
	#lastWidth?: number;
	#disposed = false;
	#revision = 0;
	#renderedColumns = 1;

	constructor(
		private base64Data: string,
		private mimeType: string,
		private theme: ImageTheme,
		private options: ImageOptions = {},
		dimensions?: ImageDimensions,
	) {
		this.#dimensions = dimensions || getImageDimensions(base64Data, mimeType) || { widthPx: 800, heightPx: 600 };
		this.#id = options.imageId ?? stableKittyImageId(`image-instance-${++counter}`);
		images.set(this.#id, new WeakRef(this));
	}

	getSource(): InspectionImage {
		return {
			id: this.#id,
			data: this.base64Data,
			mimeType: this.mimeType,
			label: this.options.filename ?? "Image",
			key: this.options.inspectionKey,
		};
	}

	#ready = (): void => {
		if (!this.#disposed) this.options.onReady?.();
		readyCallback?.();
	};

	async ready(): Promise<void> {
		await imagePreviewCache.get(this.base64Data, this.mimeType, this.#ready, this.options.previewMaxEdge).ready;
	}

	#release(): void {
		this.#revision++;
		if (this.#placed) releaseCallback?.(deleteKittyImage(this.#id));
		this.#placed = false;
	}

	invalidate(): void {
		this.#release();
		this.#lastWidth = undefined;
	}

	dispose(): void {
		this.#release();
		this.#disposed = true;
		if (images.get(this.#id)?.deref() === this) images.delete(this.#id);
	}

	unmount(): void {
		this.dispose();
	}

	get renderedColumns(): number {
		return this.#renderedColumns;
	}

	render(width: number): string[] {
		if (this.#disposed) {
			this.#disposed = false;
			images.set(this.#id, new WeakRef(this));
		}
		if (this.#lastWidth !== undefined && this.#lastWidth !== width) this.#release();
		this.#lastWidth = width;
		const cap = this.options.maxWidthCells;
		const maxWidth = Math.max(1, cap != null && cap > 0 ? Math.min(width - 2, cap) : width - 2);
		let lines: string[];
		this.#renderedColumns = maxWidth;
		const disabled = typeof this.options.disabled === "function" ? this.options.disabled() : this.options.disabled;
		if (!TERMINAL.imageProtocol || disabled) {
			if (this.#placed) this.#release();
		}
		if (TERMINAL.imageProtocol && !disabled) {
			const entry = imagePreviewCache.get(this.base64Data, this.mimeType, this.#ready, this.options.previewMaxEdge);
			if (entry.status !== "ready" || !entry.preview) {
				const state = entry.status === "pending" ? "Loading image…" : "Preview unavailable";
				lines = [
					this.theme.fallbackColor(
						truncateToWidth(`${this.options.filename ?? "Image"} · ${state}`, Math.max(1, width)),
					),
				];
			} else {
				const result = renderImage(entry.preview.data, entry.preview, {
					maxWidthCells: maxWidth,
					maxHeightCells: this.options.maxHeightCells,
					imageId: this.#id,
				});
				if (result) {
					const cells = getCellDimensions();
					this.#renderedColumns = Math.max(
						1,
						Math.min(
							maxWidth,
							Math.ceil(
								((entry.preview.widthPx / entry.preview.heightPx) * result.rows * cells.heightPx) /
									cells.widthPx,
							),
						),
					);
					lines = Array.from({ length: Math.max(0, result.rows - 1) }, () => "");
					lines.push((result.rows > 1 ? `\x1b[${result.rows - 1}A` : "") + result.sequence);
					this.#placed = TERMINAL.imageProtocol === ImageProtocol.Kitty;
				} else
					lines = [
						this.theme.fallbackColor(imageFallback(this.mimeType, this.#dimensions, this.options.filename)),
					];
			}
		} else
			lines = [
				this.theme.fallbackColor(
					truncateToWidth(
						imageFallback(this.mimeType, this.#dimensions, this.options.filename),
						Math.max(1, width),
					),
				),
			];
		lines[0] = `\x1b]777;xcsh-image;${this.#id};${this.#renderedColumns};${lines.length}\x07${lines[0] ?? ""}`;
		lines[lines.length - 1] += `\x1b]777;xcsh-image-frame;${this.#id};${this.#revision}\x07`;
		return lines;
	}
}
