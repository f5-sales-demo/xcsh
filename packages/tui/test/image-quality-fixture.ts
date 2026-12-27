import { deflateSync } from "node:zlib";

export function fineLinePng(width: number, height: number, horizontalPadding = 0): Buffer {
	const chunk = (name: string, bytes: Buffer) => {
		const body = Buffer.concat([Buffer.from(name), bytes]);
		const size = Buffer.alloc(4),
			crc = Buffer.alloc(4);
		size.writeUInt32BE(bytes.length);
		crc.writeUInt32BE(Bun.hash.crc32(body) >>> 0);
		return Buffer.concat([size, body, crc]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 6;
	const row = Buffer.alloc(1 + width * 4);
	for (let x = 0; x < width; x++) {
		const value = x % 2 ? 0 : 255;
		row.set([value, value, value, x >= horizontalPadding && x < width - horizontalPadding ? 255 : 0], 1 + x * 4);
	}
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

export function kittyPng(lines: string[]): Buffer {
	const chunks = [...lines.join("").matchAll(/\x1b_G[^;]*;([A-Za-z0-9+/=]*)\x1b\\/g)];
	return Buffer.from(chunks.map(match => match[1]).join(""), "base64");
}
