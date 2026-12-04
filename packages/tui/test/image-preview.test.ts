import { describe, expect, it } from "bun:test";
import { deflateSync, inflateSync } from "node:zlib";
import { ImagePreviewCache } from "../src/image-preview";

const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
describe("bounded asynchronous image previews", () => {
	it("decodes asynchronously and preserves aspect ratio", async () => {
		const cache = new ImagePreviewCache({ maxEntries: 2, maxBytes: 200000, maxEdge: 128 });
		const wide = await new Bun.Image(Buffer.from(data, "base64")).resize(400, 100).png().toBase64();
		const entry = cache.get(wide, "image/png");
		expect(entry.status).toBe("pending");
		await entry.ready;
		expect(entry.preview?.widthPx).toBe(128);
		expect(entry.preview?.heightPx).toBe(32);
		expect(entry.status).toBe("ready");
		cache.clear();
	});
	it("preserves the alpha value of transparent pixels", async () => {
		const chunk = (name: string, bytes: Buffer) => {
			const body = Buffer.concat([Buffer.from(name), bytes]);
			const size = Buffer.alloc(4),
				crc = Buffer.alloc(4);
			size.writeUInt32BE(bytes.length);
			crc.writeUInt32BE(Bun.hash.crc32(body) >>> 0);
			return Buffer.concat([size, body, crc]);
		};
		const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
		const png = Buffer.concat([
			Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
			chunk("IHDR", header),
			chunk("IDAT", deflateSync(Buffer.from([0, 255, 0, 0, 64]))),
			chunk("IEND", Buffer.alloc(0)),
		]);
		const cache = new ImagePreviewCache();
		try {
			const entry = cache.get(png.toString("base64"), "image/png");
			await entry.ready;
			expect(entry.status).toBe("ready");
			const output = Buffer.from(entry.preview!.data, "base64");
			const compressed: Buffer[] = [];
			for (let offset = 8; offset < output.length; ) {
				const size = output.readUInt32BE(offset);
				if (output.toString("ascii", offset + 4, offset + 8) === "IDAT")
					compressed.push(output.subarray(offset + 8, offset + 8 + size));
				offset += size + 12;
			}
			expect(output[25]).toBe(6);
			expect(inflateSync(Buffer.concat(compressed))[4]).toBe(64);
		} finally {
			cache.clear();
		}
	});
	it("deduplicates source bytes, bounds entries and drops failed decodes", async () => {
		const cache = new ImagePreviewCache({ maxEntries: 1, maxBytes: 200000, maxEdge: 128 });
		const first = cache.get(data, "image/png");
		expect(cache.get(data, "image/png")).toBe(first);
		await first.ready;
		const broken = cache.get("AA==", "image/png");
		await broken.ready;
		expect(broken.status).toBe("error");
		expect(first.preview).toBeUndefined();
		expect(cache.size).toBeLessThanOrEqual(1);
		cache.clear();
		expect(cache.bytes).toBe(0);
	});
	it("ignores completions and callbacks after the cache is cleared", async () => {
		const cache = new ImagePreviewCache();
		let callbacks = 0;
		const entry = cache.get(data, "image/png", () => {
			callbacks++;
		});
		cache.clear();
		await entry.ready;
		expect(callbacks).toBe(0);
		expect(entry.preview).toBeUndefined();
	});
});
