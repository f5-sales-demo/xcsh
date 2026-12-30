import { promisify } from "node:util";
import { crc32, deflate } from "node:zlib";
import type { BoundaryRgb, ProjectedBoundary } from "./regional-edge-boundaries";

const compress = promisify(deflate);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function pngChunk(type: string, data: Uint8Array = Buffer.alloc(0)): Buffer {
	const chunk = Buffer.alloc(data.length + 12);
	chunk.writeUInt32BE(data.length, 0);
	chunk.write(type, 4, 4, "ascii");
	chunk.set(data, 8);
	chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
	return chunk;
}

function unit(value: number): number {
	return Math.max(0, Math.min(1, value));
}

const markerRadius = 1.5;
const markerCoreRadius = 0.82;

function markerOpacity(distance: number): number {
	const edge = unit((markerRadius - distance) / (markerRadius - markerCoreRadius));
	return edge * edge * (3 - 2 * edge);
}

/** Draw the map directly into opaque PNG scanlines. */
export class RegionalEdgeMapRaster {
	readonly #stride: number;
	readonly #pixels: Buffer;
	readonly #backgroundRow: Buffer;
	#strokeCoverage?: Uint8Array;

	constructor(
		readonly width: number,
		readonly height: number,
		[red, green, blue]: BoundaryRgb,
	) {
		this.#stride = width * 3 + 1;
		this.#pixels = Buffer.alloc(height * this.#stride);
		// The byte at the start of each PNG scanline selects filter 0.
		const row = Buffer.alloc(this.#stride);
		this.#backgroundRow = row;
		for (let x = 1; x < row.length; x += 3) {
			row[x] = red;
			row[x + 1] = green;
			row[x + 2] = blue;
		}
		this.clear();
	}

	clear(): void {
		for (let y = 0; y < this.height; y++) this.#pixels.set(this.#backgroundRow, y * this.#stride);
	}

	#blend(x: number, y: number, [red, green, blue]: BoundaryRgb, opacity: number): void {
		const index = y * this.#stride + 1 + x * 3;
		const pixels = this.#pixels;
		pixels[index] = Math.round(pixels[index]! * (1 - opacity) + red * opacity);
		pixels[index + 1] = Math.round(pixels[index + 1]! * (1 - opacity) + green * opacity);
		pixels[index + 2] = Math.round(pixels[index + 2]! * (1 - opacity) + blue * opacity);
	}

	dot(left: number, top: number, size: number, [red, green, blue]: BoundaryRgb): void {
		const right = left + size;
		const bottom = top + size;
		const endX = Math.min(this.width, Math.ceil(right));
		const endY = Math.min(this.height, Math.ceil(bottom));
		const pixels = this.#pixels;
		const startX = Math.max(0, Math.floor(left));
		for (let y = Math.max(0, Math.floor(top)); y < endY; y++) {
			const vertical = Math.min(y + 1, bottom) - Math.max(y, top);
			let index = y * this.#stride + 1 + startX * 3;
			for (let x = startX; x < endX; x++, index += 3) {
				const horizontal = Math.min(x + 1, right) - Math.max(x, left);
				const opacity = horizontal * vertical;
				if (opacity === 1) {
					pixels[index] = red;
					pixels[index + 1] = green;
					pixels[index + 2] = blue;
				} else {
					const background = 1 - opacity;
					pixels[index] = Math.round(pixels[index]! * background + red * opacity);
					pixels[index + 1] = Math.round(pixels[index + 1]! * background + green * opacity);
					pixels[index + 2] = Math.round(pixels[index + 2]! * background + blue * opacity);
				}
			}
		}
	}

	markers(
		centers: readonly (readonly [number, number])[],
		dotWidth: number,
		dotHeight: number,
		color: BoundaryRgb,
	): void {
		// Measure both axes in pixels so rectangular terminal cells cannot stretch the marker.
		const dotSize = Math.min(dotWidth, dotHeight);
		const radius = markerRadius * dotSize;
		const coverage = new Map<number, number>();
		for (const [centerX, centerY] of centers) {
			const left = Math.max(0, Math.floor(centerX - radius));
			const right = Math.min(this.width, Math.ceil(centerX + radius));
			const top = Math.max(0, Math.floor(centerY - radius));
			const bottom = Math.min(this.height, Math.ceil(centerY + radius));
			for (let y = top; y < bottom; y++) {
				const dy = y + 0.5 - centerY;
				for (let x = left; x < right; x++) {
					const distance = Math.hypot(x + 0.5 - centerX, dy);
					const opacity = markerOpacity(distance / dotSize);
					const pixel = y * this.width + x;
					// Overlapping markers use the strongest shade at each pixel.
					if (opacity > (coverage.get(pixel) ?? 0)) coverage.set(pixel, opacity);
				}
			}
		}
		for (const [pixel, opacity] of coverage) {
			this.#blend(pixel % this.width, Math.floor(pixel / this.width), color, opacity);
		}
	}

	stroke(layer: ProjectedBoundary, scaleX: number, scaleY: number, inset = 0): void {
		this.#strokeCoverage ??= new Uint8Array(this.width * this.height);
		const coverage = this.#strokeCoverage;
		const touched: number[] = [];
		const reach = layer.strokeWidth / 2 + 0.5;
		for (const [x1, y1, x2, y2] of layer.segments) {
			const left = inset + x1 * scaleX;
			const top = y1 * scaleY;
			const dx = (x2 - x1) * scaleX;
			const dy = (y2 - y1) * scaleY;
			const lengthSquared = dx * dx + dy * dy || 1;
			const firstY = Math.max(0, Math.floor(top + Math.min(0, dy) - reach));
			const lastY = Math.min(this.height, Math.ceil(top + Math.max(0, dy) + reach));
			for (let y = firstY; y < lastY; y++) {
				const offsetY = y + 0.5 - top;
				// Restrict each scanline to the part of the segment close to that row.
				const a = dy ? left + dx * unit((offsetY - reach) / dy) : left;
				const b = dy ? left + dx * unit((offsetY + reach) / dy) : left + dx;
				const firstX = Math.max(0, Math.floor(Math.min(a, b) - reach));
				const lastX = Math.min(this.width, Math.ceil(Math.max(a, b) + reach));
				for (let x = firstX; x < lastX; x++) {
					const offsetX = x + 0.5 - left;
					const along = unit((offsetX * dx + offsetY * dy) / lengthSquared);
					const distanceX = offsetX - along * dx;
					const distanceY = offsetY - along * dy;
					const distance = Math.sqrt(distanceX * distanceX + distanceY * distanceY);
					const alpha = Math.round(255 * unit(reach - distance));
					const index = y * this.width + x;
					// Blend the layer once so shared segment endpoints do not brighten.
					if (alpha > coverage[index]!) {
						if (coverage[index] === 0) touched.push(index);
						coverage[index] = alpha;
					}
				}
			}
		}
		const opacity = layer.opacity / 255;
		for (const index of touched) {
			this.#blend(index % this.width, Math.floor(index / this.width), layer.color, coverage[index]! * opacity);
			coverage[index] = 0;
		}
	}

	frameSides(inset: number, background: BoundaryRgb, border: BoundaryRgb): void {
		const middle = Math.floor(inset / 2);
		for (let y = 0; y < this.height; y++) {
			for (let x = 0; x < inset; x++) {
				const color = x === middle ? border : background;
				this.#blend(x, y, color, 1);
				this.#blend(this.width - x - 1, y, color, 1);
			}
		}
	}

	async png(cutout?: { left: number; right: number; bottom: number }): Promise<Buffer> {
		const header = Buffer.alloc(13);
		header.writeUInt32BE(this.width, 0);
		header.writeUInt32BE(this.height, 4);
		header[8] = 8;
		header[9] = cutout ? 6 : 2; // RGBA or RGB
		const pixels = cutout ? this.#withCutout(cutout.left, cutout.right, cutout.bottom) : this.#pixels;
		return Buffer.concat([
			pngSignature,
			pngChunk("IHDR", header),
			pngChunk("IDAT", await compress(pixels, { level: 1 })),
			pngChunk("IEND"),
		]);
	}
	#withCutout(left: number, right: number, bottom: number): Buffer {
		const stride = this.width * 4 + 1;
		const output = Buffer.alloc(this.height * stride);
		for (let y = 0; y < this.height; y++) {
			let rgb = y * this.#stride + 1;
			let rgba = y * stride + 1;
			for (let x = 0; x < this.width; x++) {
				output[rgba++] = this.#pixels[rgb++]!;
				output[rgba++] = this.#pixels[rgb++]!;
				output[rgba++] = this.#pixels[rgb++]!;
				output[rgba++] = y < bottom && x >= left && x < right ? 0 : 255;
			}
		}
		return output;
	}
}
