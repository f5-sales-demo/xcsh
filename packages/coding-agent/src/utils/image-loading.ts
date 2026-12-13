import * as fs from "node:fs/promises";
import type { ImageContent } from "@f5-sales-demo/pi-ai";
import { formatBytes, readImageMetadata, SUPPORTED_IMAGE_MIME_TYPES } from "@f5-sales-demo/pi-utils";
import { resolveReadPath } from "../tools/path-utils";
import { convertToPng } from "./image-convert";
import { imagePipeline } from "./image-pipeline";
import { formatDimensionNote, resizeImage } from "./image-resize";

export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_SOURCE_BYTES = 25 * 1024 * 1024;
export const SUPPORTED_INPUT_IMAGE_MIME_TYPES = SUPPORTED_IMAGE_MIME_TYPES;

export interface LoadImageInputOptions {
	path: string;
	cwd: string;
	autoResize: boolean;
	maxBytes?: number;
	resolvedPath?: string;
	detectedMimeType?: string;
}

export interface LoadedImageInput {
	resolvedPath: string;
	mimeType: string;
	data: string;
	textNote: string;
	dimensionNote?: string;
	bytes: number;
}

export class ImageInputTooLargeError extends Error {
	readonly bytes: number;
	readonly maxBytes: number;

	constructor(bytes: number, maxBytes: number) {
		super(`Image file too large: ${formatBytes(bytes)} exceeds ${formatBytes(maxBytes)} limit.`);
		this.name = "ImageInputTooLargeError";
		this.bytes = bytes;
		this.maxBytes = maxBytes;
	}
}

export async function ensureSupportedImageInput(image: ImageContent): Promise<ImageContent | null> {
	if (SUPPORTED_INPUT_IMAGE_MIME_TYPES.has(image.mimeType)) {
		return image;
	}
	const converted = await convertToPng(image.data, image.mimeType);
	return converted ? { type: "image", data: converted.data, mimeType: converted.mimeType } : null;
}

export async function normalizeImageAttachment(
	image: ImageContent,
	maxBytes = MAX_IMAGE_INPUT_BYTES,
): Promise<ImageContent> {
	const bytes = Buffer.from(image.data, "base64");
	if (!bytes.length || bytes.length > maxBytes) throw new ImageInputTooLargeError(bytes.length, maxBytes);
	let metadata: Awaited<ReturnType<Bun.Image["metadata"]>>;
	try {
		metadata = await imagePipeline(bytes).metadata();
		await imagePipeline(bytes).png().bytes();
	} catch (error) {
		if (image.mimeType !== "image/svg+xml") throw error;
		const supported = await ensureSupportedImageInput(image);
		if (!supported) throw error;
		return normalizeImageAttachment(supported, maxBytes);
	}
	const format = String(metadata.format).replace(/^jpg$/, "jpeg");
	return { type: "image", data: bytes.toBase64(), mimeType: `image/${format}` };
}

export async function loadImageInput(options: LoadImageInputOptions): Promise<LoadedImageInput | null> {
	const maxBytes = options.maxBytes ?? MAX_IMAGE_INPUT_BYTES;
	const resolvedPath = options.resolvedPath ?? resolveReadPath(options.path, options.cwd);
	const metadata = options.detectedMimeType
		? { mimeType: options.detectedMimeType }
		: await readImageMetadata(resolvedPath);
	const mimeType = metadata?.mimeType;
	if (!mimeType) return null;

	const stat = await Bun.file(resolvedPath).stat();
	if (stat.size > maxBytes) {
		throw new ImageInputTooLargeError(stat.size, maxBytes);
	}

	const inputBuffer = await fs.readFile(resolvedPath);
	if (inputBuffer.byteLength > maxBytes) {
		throw new ImageInputTooLargeError(inputBuffer.byteLength, maxBytes);
	}

	const source = await normalizeImageAttachment(
		{ type: "image", data: Buffer.from(inputBuffer).toBase64(), mimeType },
		maxBytes,
	);
	let outputData = source.data;
	let outputMimeType = source.mimeType;
	let outputBytes = inputBuffer.byteLength;
	let dimensionNote: string | undefined;

	if (options.autoResize) {
		try {
			const resized = await resizeImage({ type: "image", data: outputData, mimeType: outputMimeType });
			outputData = resized.data;
			outputMimeType = resized.mimeType;
			outputBytes = resized.buffer.byteLength;
			dimensionNote = formatDimensionNote(resized);
		} catch {
			// keep original image when resize fails
		}
	}

	let textNote = `Read image file [${outputMimeType}]`;
	if (dimensionNote) {
		textNote += `\n${dimensionNote}`;
	}

	return {
		resolvedPath,
		mimeType: outputMimeType,
		data: outputData,
		textNote,
		dimensionNote,
		bytes: outputBytes,
	};
}
