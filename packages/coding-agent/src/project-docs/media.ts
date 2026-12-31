import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { posix } from "node:path";
import type { ResolvedMarkdownMedia } from "@f5-sales-demo/pi-tui";
import { sniffMedia } from "../media/sniff";
import { readBoundedFile } from "../utils/bounded-file";
import { chooseDocsImageBackdrop } from "./image-backdrop";

export const DOCS_IMAGE = /\.(?:png|jpe?g|gif|webp|svg)$/iu;
export const MAX_DOCS_IMAGE_BYTES = 8 * 1024 * 1024;

export async function readDocsImage(
	images: ReadonlyMap<string, string>,
	page: string,
	source: string,
	alt: string,
	surface?: string,
): Promise<ResolvedMarkdownMedia> {
	source = source.trim();
	if (!source || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(source) || /[\p{Cc}\p{Cf}\\]/u.test(source))
		throw new Error("Image is outside the project docs.");
	const base = `https://xcsh-docs.invalid/${page.split("/").map(encodeURIComponent).join("/")}`;
	const resolved = decodeURIComponent(new URL(source, base).pathname);
	const path = posix.normalize(resolved).slice(1);
	const relative = path.split("/").slice(1).join("/");
	// A deployed site can prefix a root-relative URL with its base directory.
	const keys = source.startsWith("/") ? [path, `public/${path}`, relative, `public/${relative}`] : [path];
	const key = keys.find(key => images.has(key));
	const file = key && images.get(key);
	if (!key || !file) throw new Error("Image file is unavailable in the project docs.");
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	let bytes: Buffer;
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error("Image file is not a regular file.");
		bytes = await readBoundedFile(handle, stat.size, MAX_DOCS_IMAGE_BYTES);
	} finally {
		await handle.close();
	}
	const filename = alt || posix.basename(key);
	const backdrop = surface ? (pixels: Uint8Array) => chooseDocsImageBackdrop(pixels, surface) : undefined;
	if (/\.svg$/iu.test(key)) {
		const { renderSvg } = await import("../utils/svg-convert");
		const png = await renderSvg(bytes.toString("base64"), 1200, 1000, backdrop);
		return { id: key, filename, mimeType: "image/png", data: Buffer.from(png).toString("base64") };
	}
	const media = sniffMedia(bytes);
	if (!media || media.kind === "video") throw new Error("Image format is unsupported.");
	if (backdrop && media.mimeType !== "image/jpeg") {
		const image = new Bun.Image(bytes, { maxPixels: 128 * 1024 * 1024 });
		const size = await image.metadata();
		const scale = Math.min(1, 1200 / size.width, 1000 / size.height);
		const width = Math.max(1, Math.floor(size.width * scale));
		const height = Math.max(1, Math.floor(size.height * scale));
		const data = await image.resize(width, height).png().toBase64();
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><image width="${width}" height="${height}" href="data:image/png;base64,${data}"/></svg>`;
		const { renderSvg } = await import("../utils/svg-convert");
		const png = await renderSvg(Buffer.from(svg).toString("base64"), width, height, backdrop);
		return { id: key, filename, mimeType: "image/png", data: Buffer.from(png).toString("base64") };
	}
	return { id: key, filename, mimeType: media.mimeType, data: bytes.toString("base64") };
}
