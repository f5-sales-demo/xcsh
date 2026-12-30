import type { HorizontalImageCrop } from "@f5-sales-demo/pi-natives";

/** Display rasters are bounded independently of the original decode limit. */
export const MAX_IMAGE_PREVIEW_PIXELS = 8 * 1024 * 1024;
const MAX_IMAGE_DECODE_PIXELS = 128 * 1024 * 1024;

export interface ImagePreviewBounds {
	maxWidthPx: number;
	maxHeightPx?: number;
	maxEdge?: number;
	maxPixels?: number;
	trimTransparentColumns?: boolean;
}

export interface ImagePreview {
	data: string;
	widthPx: number;
	heightPx: number;
	bytes: number;
	uncroppedWidthPx?: number;
}

export interface PreviewEntry {
	status: "pending" | "ready" | "error";
	preview?: ImagePreview;
	ready: Promise<void>;
	retired: boolean;
}

export class ImagePreviewCache {
	#entries = new Map<string, PreviewEntry>();
	#tail: Promise<void> = Promise.resolve();
	#bytes = 0;
	constructor(private limits = { maxEntries: 24, maxBytes: 48 * 1024 * 1024, maxEdge: 512 }) {}
	get size(): number {
		return this.#entries.size;
	}
	get bytes(): number {
		return this.#bytes;
	}

	get(
		data: string,
		mimeType: string,
		changed?: () => void,
		size: number | ImagePreviewBounds = this.limits.maxEdge,
	): PreviewEntry {
		const bounds = typeof size === "number" ? { maxWidthPx: size, maxHeightPx: size } : size;
		const maxPixels = bounds.maxPixels ?? MAX_IMAGE_PREVIEW_PIXELS;
		const key = `${mimeType}:${bounds.maxWidthPx}:${bounds.maxHeightPx ?? "auto"}:${bounds.maxEdge ?? "auto"}:${maxPixels}:${Boolean(bounds.trimTransparentColumns)}:${new Bun.CryptoHasher("sha256").update(data).digest("hex")}`;
		const cached = this.#entries.get(key);
		if (cached) {
			this.#entries.delete(key);
			this.#entries.set(key, cached);
			return cached;
		}
		const entry: PreviewEntry = { status: "pending", ready: Promise.resolve(), retired: false };
		this.#entries.set(key, entry);
		this.#trim();
		entry.ready = this.#tail.then(async () => {
			if (entry.retired) return;
			try {
				const bytes = Buffer.from(data, "base64");
				if (!bytes.length || bytes.length > 25 * 1024 * 1024) throw new Error("Image input limit");
				const image = new Bun.Image(bytes, { maxPixels: MAX_IMAGE_DECODE_PIXELS, autoOrient: false });
				const metadata = await image.metadata();
				if (
					!Number.isFinite(bounds.maxWidthPx) ||
					bounds.maxWidthPx <= 0 ||
					!Number.isFinite(maxPixels) ||
					maxPixels <= 0 ||
					(bounds.maxHeightPx !== undefined &&
						(!Number.isFinite(bounds.maxHeightPx) || bounds.maxHeightPx <= 0)) ||
					(bounds.maxEdge !== undefined && (!Number.isFinite(bounds.maxEdge) || bounds.maxEdge <= 0))
				)
					throw new Error("Invalid image preview bounds");
				const scale = Math.min(
					1,
					bounds.maxWidthPx / metadata.width,
					bounds.maxHeightPx === undefined ? Infinity : bounds.maxHeightPx / metadata.height,
					bounds.maxEdge === undefined ? Infinity : bounds.maxEdge / Math.max(metadata.width, metadata.height),
					Math.sqrt(maxPixels / (metadata.width * metadata.height)),
				);
				const widthPx = Math.max(1, Math.floor(metadata.width * scale));
				const heightPx = Math.max(1, Math.floor(metadata.height * scale));
				const encoded =
					mimeType === "image/png" && widthPx === metadata.width && heightPx === metadata.height
						? bytes
						: await image.resize(widthPx, heightPx).png().bytes();
				if (entry.retired) return;
				let crop: HorizontalImageCrop | null | undefined;
				if (bounds.trimTransparentColumns) {
					try {
						const native = await import("@f5-sales-demo/pi-natives");
						if (entry.retired) return;
						crop = native.trimTransparentColumns?.(encoded);
					} catch {
						// Keep the decoded preview when trimming fails.
					}
				}
				const raster = crop?.png ?? encoded;
				entry.preview = {
					data: raster.toBase64(),
					widthPx: crop?.width ?? widthPx,
					heightPx,
					bytes: raster.byteLength,
					uncroppedWidthPx: crop ? widthPx : undefined,
				};
				entry.status = "ready";
				this.#bytes += raster.byteLength;
				this.#trim();
			} catch {
				if (!entry.retired) entry.status = "error";
			} finally {
				if (!entry.retired) changed?.();
			}
		});
		this.#tail = entry.ready;
		return entry;
	}

	#retire(key: string, entry: PreviewEntry): void {
		this.#entries.delete(key);
		this.#bytes -= entry.preview?.bytes ?? 0;
		entry.preview = undefined;
		entry.retired = true;
	}

	#trim(): void {
		while (this.#entries.size > this.limits.maxEntries || this.#bytes > this.limits.maxBytes) {
			const first = this.#entries.entries().next().value;
			if (!first) break;
			this.#retire(first[0], first[1]);
		}
	}

	clear(): void {
		for (const [key, entry] of this.#entries) this.#retire(key, entry);
	}
}

export const imagePreviewCache = new ImagePreviewCache();
