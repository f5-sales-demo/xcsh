import { imageFrameMarker } from "../image-frame";
import { type ImagePreviewBounds, imagePreviewCache } from "../image-preview";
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
import { truncateToWidth } from "../utils";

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
	previewMaxPixels?: number;
	trimTransparentColumns?: boolean;
	inspectionKey?: string;
	resolveSource?: (image: InspectionImage) => Promise<InspectionImage>;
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

export function inspectionImages(): InspectionImage[] {
	const result: InspectionImage[] = [];
	for (const [id, reference] of images) {
		const image = reference.deref();
		if (image) result.push(image.getSource());
		else images.delete(id);
	}
	return result;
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
	#lastRasterBounds?: string;
	#disposed = false;
	#revision = 0;
	#renderedColumns = 1;
	#displaySource?: InspectionImage;
	#sourceResolved: boolean;
	#sourcePromise?: Promise<void>;
	#sourceGeneration = 0;

	constructor(
		private base64Data: string,
		private mimeType: string,
		private theme: ImageTheme,
		private options: ImageOptions = {},
		dimensions?: ImageDimensions,
	) {
		this.#sourceResolved = !options.resolveSource;
		this.#dimensions = dimensions || getImageDimensions(base64Data, mimeType) || { widthPx: 800, heightPx: 600 };
		this.#id = options.imageId ?? stableKittyImageId(`image-instance-${++counter}`);
		images.set(this.#id, new WeakRef(this));
	}

	getSource(): InspectionImage {
		return {
			id: this.#id,
			data: this.#displaySource?.data ?? this.base64Data,
			mimeType: this.#displaySource?.mimeType ?? this.mimeType,
			label: this.#displaySource?.label ?? this.options.filename ?? "Image",
			key: this.options.inspectionKey,
		};
	}

	#ready = (): void => {
		if (!this.#disposed) this.options.onReady?.();
		readyCallback?.();
	};

	#loadSource(): Promise<void> {
		if (this.#sourceResolved) return Promise.resolve();
		if (this.#sourcePromise) return this.#sourcePromise;
		const generation = this.#sourceGeneration;
		this.#sourcePromise = Promise.resolve()
			.then(() => this.options.resolveSource!(this.getSource()))
			.then(source => {
				if (this.#disposed || generation !== this.#sourceGeneration) return;
				this.#displaySource = source;
				this.#dimensions = getImageDimensions(source.data, source.mimeType) ?? this.#dimensions;
			})
			.catch(() => {
				/* Keep model bytes available if the original cannot be recovered. */
			})
			.finally(() => {
				if (this.#disposed || generation !== this.#sourceGeneration) return;
				this.#sourceResolved = true;
				this.#sourcePromise = undefined;
				this.#ready();
			});
		return this.#sourcePromise;
	}

	#previewBounds(width: number): ImagePreviewBounds {
		const cells = getCellDimensions();
		const cap = this.options.maxWidthCells;
		const columns = Math.max(1, cap != null && cap > 0 ? Math.min(width - 2, cap) : width - 2);
		return {
			maxWidthPx: Math.max(1, Math.floor(columns * cells.widthPx)),
			maxHeightPx:
				this.options.maxHeightCells == null || this.options.maxHeightCells <= 0
					? undefined
					: Math.max(1, Math.floor(this.options.maxHeightCells * cells.heightPx)),
			maxEdge: this.options.previewMaxEdge,
			maxPixels: this.options.previewMaxPixels,
			trimTransparentColumns: this.options.trimTransparentColumns,
		};
	}

	async ready(width = this.#lastWidth ?? 80): Promise<void> {
		await this.#loadSource();
		const source = this.getSource();
		await imagePreviewCache.get(source.data, source.mimeType, this.#ready, this.#previewBounds(width)).ready;
	}

	#release(): void {
		this.#revision++;
		if (this.#placed) releaseCallback?.(deleteKittyImage(this.#id));
		this.#placed = false;
	}

	invalidate(): void {
		this.#release();
		this.#lastWidth = undefined;
		this.#lastRasterBounds = undefined;
	}

	dispose(): void {
		this.#release();
		this.#disposed = true;
		this.#sourceGeneration++;
		this.#sourcePromise = undefined;
		this.#displaySource = undefined;
		this.#sourceResolved = !this.options.resolveSource;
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
		const bounds = this.#previewBounds(width);
		const rasterKey = `${bounds.maxWidthPx}:${bounds.maxHeightPx ?? "auto"}:${bounds.maxEdge ?? "auto"}:${bounds.maxPixels ?? "auto"}`;
		if (this.#lastRasterBounds !== undefined && this.#lastRasterBounds !== rasterKey) this.#release();
		this.#lastRasterBounds = rasterKey;
		this.#lastWidth = width;
		const cap = this.options.maxWidthCells;
		const maxWidth = Math.max(1, cap != null && cap > 0 ? Math.min(width - 2, cap) : width - 2);
		let lines: string[];
		let raster = this.#dimensions;
		let columns: number | undefined;
		this.#renderedColumns = maxWidth;
		const disabled = typeof this.options.disabled === "function" ? this.options.disabled() : this.options.disabled;
		if (!TERMINAL.imageProtocol || disabled) {
			if (this.#placed) this.#release();
		}
		if (!this.#sourceResolved) {
			void this.#loadSource();
			return [this.theme.fallbackColor("Loading image…")];
		}
		if (TERMINAL.imageProtocol && !disabled) {
			const source = this.getSource();
			const entry = imagePreviewCache.get(source.data, source.mimeType, this.#ready, bounds);
			if (entry.status !== "ready" || !entry.preview) {
				const state = entry.status === "pending" ? "Loading image…" : "Preview unavailable";
				lines = [
					this.theme.fallbackColor(
						truncateToWidth(`${this.options.filename ?? "Image"} · ${state}`, Math.max(1, width)),
					),
				];
			} else {
				raster = entry.preview;
				const result = renderImage(entry.preview.data, entry.preview, {
					maxWidthCells: maxWidth,
					maxHeightCells: this.options.maxHeightCells,
					uncroppedWidthPx: entry.preview.uncroppedWidthPx,
					imageId: this.#id,
					placementId: 1,
				});
				if (result) {
					// Kitty already carries its fitted columns in the placement command.
					columns = TERMINAL.imageProtocol === ImageProtocol.Kitty ? undefined : result.columns;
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
						this.theme.fallbackColor(
							imageFallback(this.getSource().mimeType, this.#dimensions, this.options.filename),
						),
					];
			}
		} else
			lines = [
				this.theme.fallbackColor(
					truncateToWidth(
						imageFallback(this.getSource().mimeType, this.#dimensions, this.options.filename),
						Math.max(1, width),
					),
				),
			];
		lines[lines.length - 1] += imageFrameMarker(
			this.#id,
			this.#revision,
			lines.length,
			raster.widthPx,
			raster.heightPx,
			columns,
		);
		return lines;
	}
}
