export interface ImagePreview {
	data: string;
	widthPx: number;
	heightPx: number;
	bytes: number;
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
	constructor(private limits = { maxEntries: 24, maxBytes: 16 * 1024 * 1024, maxEdge: 512 }) {}
	get size(): number {
		return this.#entries.size;
	}
	get bytes(): number {
		return this.#bytes;
	}

	get(data: string, mimeType: string, changed?: () => void, maxEdge = this.limits.maxEdge): PreviewEntry {
		const key = `${mimeType}:${maxEdge}:${new Bun.CryptoHasher("sha256").update(data).digest("hex")}`;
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
				const image = new Bun.Image(bytes, { maxPixels: 128 * 1024 * 1024, autoOrient: false });
				const metadata = await image.metadata();
				const scale = Math.min(1, maxEdge / Math.max(metadata.width, metadata.height));
				const widthPx = Math.max(1, Math.round(metadata.width * scale));
				const heightPx = Math.max(1, Math.round(metadata.height * scale));
				const encoded = await image.resize(widthPx, heightPx).png().bytes();
				if (entry.retired) return;
				entry.preview = { data: encoded.toBase64(), widthPx, heightPx, bytes: encoded.byteLength };
				entry.status = "ready";
				this.#bytes += encoded.byteLength;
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
