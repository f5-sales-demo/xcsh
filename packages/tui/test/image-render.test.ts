import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Image } from "@f5-sales-demo/pi-tui/components/image";
import {
	type CellDimensions,
	getCellDimensions,
	ImageProtocol,
	isWindowsTerminalPreviewSixelSupported,
	renderImage,
	resolveTerminalInfo,
	setCellDimensions,
	TERMINAL,
} from "@f5-sales-demo/pi-tui/terminal-capabilities";
import { type InspectionImage, inspectionImages } from "../src/components/image";
import { imageFrameMarker, losesRasterDrawing, maskOverlayImages, projectImageFrames } from "../src/image-frame";
import { imagePreviewCache } from "../src/image-preview";
import { fineLinePng, kittyPng } from "./image-quality-fixture";

type MutableTerminalInfo = {
	imageProtocol: ImageProtocol | null;
};

const terminal = TERMINAL as unknown as MutableTerminalInfo;
const BASE64_DUMMY = "AA==";
const SQUARE_DIMENSIONS = { widthPx: 100, heightPx: 100 };
const BASE64_ONE_PIXEL_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";

function parseKittyParam(sequence: string, key: "c" | "r"): number | null {
	const match = sequence.match(new RegExp(`${key}=(\\d+)`));
	if (!match) return null;
	return Number.parseInt(match[1], 10);
}

function parseITermWidth(sequence: string): string | null {
	const match = sequence.match(/width=([^;:]+)/);
	return match?.[1] ?? null;
}

describe("terminal image rendering", () => {
	const originalProtocol = TERMINAL.imageProtocol;
	let originalCellDims: CellDimensions;

	beforeEach(() => {
		originalCellDims = { ...getCellDimensions() };
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		terminal.imageProtocol = null;
	});

	afterEach(() => {
		setCellDimensions(originalCellDims);
		terminal.imageProtocol = originalProtocol;
	});

	it("fits Kitty images within max width and max height while preserving aspect ratio", () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		const result = renderImage(BASE64_DUMMY, SQUARE_DIMENSIONS, {
			maxWidthCells: 10,
			maxHeightCells: 2,
		});

		expect(result).not.toBeNull();
		expect(result?.rows).toBe(2);
		expect(parseKittyParam(result?.sequence ?? "", "c")).toBe(2);
		expect(parseKittyParam(result?.sequence ?? "", "r")).toBe(2);
	});

	it("uses intrinsic image size when no bounds are provided", () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		const result = renderImage(BASE64_DUMMY, SQUARE_DIMENSIONS);

		expect(result).not.toBeNull();
		expect(result?.rows).toBe(10);
		expect(parseKittyParam(result?.sequence ?? "", "c")).toBe(10);
		expect(parseKittyParam(result?.sequence ?? "", "r")).toBe(10);
	});

	it("reduces iTerm2 width when max height is the limiting bound", () => {
		terminal.imageProtocol = ImageProtocol.Iterm2;
		const result = renderImage(BASE64_DUMMY, SQUARE_DIMENSIONS, {
			maxWidthCells: 10,
			maxHeightCells: 2,
		});

		expect(result).not.toBeNull();
		expect(result?.rows).toBe(2);
		expect(parseITermWidth(result?.sequence ?? "")).toBe("2");
		expect(result?.sequence).toContain("height=2");
	});

	it("encodes SIXEL output when protocol is SIXEL", () => {
		terminal.imageProtocol = ImageProtocol.Sixel;
		const result = renderImage(BASE64_ONE_PIXEL_PNG, SQUARE_DIMENSIONS, {
			maxWidthCells: 10,
			maxHeightCells: 2,
		});

		expect(result).not.toBeNull();
		expect(result?.rows).toBe(2);
		expect(result?.sequence.startsWith("\x1bP")).toBe(true);
	});

	it("Image component forwards maxHeightCells to terminal rendering", async () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		const image = new Image(
			BASE64_ONE_PIXEL_PNG,
			"image/png",
			{ fallbackColor: text => text },
			{ maxWidthCells: 10, maxHeightCells: 2 },
			SQUARE_DIMENSIONS,
		);

		await image.ready();
		const lines = image.render(20);

		expect(lines).toHaveLength(2);
		expect(lines[1]).toContain("\x1b[1A");
		expect(lines[1]).toContain("c=2");
		expect(lines[1]).toContain("r=2");
	});

	it("preserves fine-line source pixels in a native-size large display raster", async () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		setCellDimensions({ widthPx: 10, heightPx: 20 });
		const source = fineLinePng(3840, 2160);
		const image = new Image(
			source.toString("base64"),
			"image/png",
			{ fallbackColor: text => text },
			{ maxHeightCells: 108 },
		);
		try {
			await image.ready(386);
			const output = kittyPng(image.render(386));
			expect(output.readUInt32BE(16)).toBe(3840);
			expect(output.readUInt32BE(20)).toBe(2160);
			expect(output.equals(source)).toBe(true);
		} finally {
			image.dispose();
			imagePreviewCache.clear();
		}
	});

	it("rebuilds display resolution when viewport or terminal pixel density grows", async () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		setCellDimensions({ widthPx: 10, heightPx: 20 });
		const image = new Image(
			fineLinePng(2400, 1200).toString("base64"),
			"image/png",
			{ fallbackColor: text => text },
			{ maxHeightCells: 60 },
		);
		try {
			await image.ready(82);
			expect(kittyPng(image.render(82)).readUInt32BE(16)).toBe(800);
			await image.ready(162);
			expect(kittyPng(image.render(162)).readUInt32BE(16)).toBe(1600);
			setCellDimensions({ widthPx: 20, heightPx: 40 });
			await image.ready(122);
			expect(kittyPng(image.render(122)).readUInt32BE(16)).toBe(2400);
		} finally {
			image.dispose();
			imagePreviewCache.clear();
		}
	});

	it("ignores original-source completion after the image is disposed", async () => {
		let finish!: (source: InspectionImage) => void;
		const source = new Promise<InspectionImage>(resolve => {
			finish = resolve;
		});
		let callbacks = 0;
		const image = new Image(
			BASE64_ONE_PIXEL_PNG,
			"image/png",
			{ fallbackColor: text => text },
			{
				resolveSource: () => source,
				onReady: () => {
					callbacks++;
				},
			},
		);
		image.render(80);
		await Promise.resolve();
		image.dispose();
		finish({ id: 1, data: BASE64_ONE_PIXEL_PNG, mimeType: "image/png", label: "original" });
		await source;
		await new Promise(resolve => setTimeout(resolve, 10));
		expect(callbacks).toBe(0);
		expect(inspectionImages().some(candidate => candidate.id === image.getSource().id)).toBe(false);
	});
});

describe("Herdr Kitty graphics capability", () => {
	it("selects Kitty and emits graphics for an explicitly capable Herdr pane", () => {
		const resolved = resolveTerminalInfo({ TERM: "xterm-256color", HERDR_ENV: "1", HERDR_KITTY_GRAPHICS: "1" }, true);
		expect(resolved.imageProtocol).toBe(ImageProtocol.Kitty);

		const originalProtocol = terminal.imageProtocol;
		terminal.imageProtocol = resolved.imageProtocol;
		try {
			const result = renderImage(BASE64_DUMMY, SQUARE_DIMENSIONS);
			expect(result?.sequence.startsWith(ImageProtocol.Kitty)).toBe(true);
		} finally {
			terminal.imageProtocol = originalProtocol;
		}
	});

	it("requires exact enabled Herdr markers and TTY output", () => {
		for (const env of [
			{ TERM: "xterm-256color" },
			{ TERM: "xterm-256color", HERDR_ENV: "1" },
			{ TERM: "xterm-256color", HERDR_KITTY_GRAPHICS: "1" },
			{ TERM: "xterm-256color", HERDR_ENV: "yes", HERDR_KITTY_GRAPHICS: "1" },
			{ TERM: "xterm-256color", HERDR_ENV: "1", HERDR_KITTY_GRAPHICS: "0" },
			{ TERM: "xterm-256color", HERDR_ENV: "1", HERDR_KITTY_GRAPHICS: "true" },
		]) {
			expect(resolveTerminalInfo(env, true).imageProtocol).toBeNull();
		}
		expect(
			resolveTerminalInfo({ TERM: "xterm-256color", HERDR_ENV: "1", HERDR_KITTY_GRAPHICS: "1" }, false)
				.imageProtocol,
		).toBeNull();
	});

	it("respects Herdr graphics opt-out despite inherited terminal hints and explicit overrides", () => {
		for (const env of [
			{ HERDR_ENV: "1", TERM_PROGRAM: "ghostty", GHOSTTY_RESOURCES_DIR: "/fixture" },
			{ HERDR_ENV: "1", TERM: "screen-256color" },
			{ HERDR_PANE_ID: "pane_1", TERM_PROGRAM: "iterm.app" },
			{ HERDR_ENV: "1", TERM_PROGRAM: "ghostty", PI_FORCE_IMAGE_PROTOCOL: "kitty" },
		]) {
			const resolved = resolveTerminalInfo(env, true);
			expect(resolved.imageProtocol).toBeNull();
			const originalProtocol = terminal.imageProtocol;
			terminal.imageProtocol = resolved.imageProtocol;
			try {
				expect(renderImage(BASE64_DUMMY, SQUARE_DIMENSIONS)).toBeNull();
			} finally {
				terminal.imageProtocol = originalProtocol;
			}
		}
	});

	it("uses the Herdr Kitty capability instead of inherited host image protocols", () => {
		const env = { HERDR_ENV: "1", HERDR_KITTY_GRAPHICS: "1", TERM_PROGRAM: "iterm.app" };
		expect(resolveTerminalInfo(env, true).imageProtocol).toBe(ImageProtocol.Kitty);
		expect(resolveTerminalInfo({ ...env, PI_FORCE_IMAGE_PROTOCOL: "off" }, true).imageProtocol).toBeNull();
		expect(resolveTerminalInfo(env, false).imageProtocol).toBeNull();
	});

	it("preserves explicit image-protocol override precedence", () => {
		const env = { TERM: "xterm-256color", HERDR_ENV: "1", HERDR_KITTY_GRAPHICS: "1" };
		expect(resolveTerminalInfo({ ...env, PI_FORCE_IMAGE_PROTOCOL: "off" }, true).imageProtocol).toBeNull();
		expect(resolveTerminalInfo({ ...env, PI_FORCE_IMAGE_PROTOCOL: "kitty" }, true).imageProtocol).toBe(
			ImageProtocol.Kitty,
		);
		expect(resolveTerminalInfo({ ...env, PI_FORCE_IMAGE_PROTOCOL: "iterm2" }, true).imageProtocol).toBe(
			ImageProtocol.Iterm2,
		);
		expect(resolveTerminalInfo({ ...env, PI_FORCE_IMAGE_PROTOCOL: "sixel" }, true).imageProtocol).toBe(
			ImageProtocol.Sixel,
		);
	});
});

describe("Windows Terminal Preview SIXEL detection", () => {
	it("requires Windows platform, WT session, and known version 1.22+", () => {
		expect(
			isWindowsTerminalPreviewSixelSupported(
				{ WT_SESSION: "1", TERM_PROGRAM: "Windows_Terminal", TERM_PROGRAM_VERSION: "1.22.2362.0" },
				"win32",
			),
		).toBe(true);
		expect(
			isWindowsTerminalPreviewSixelSupported(
				{ WT_SESSION: "1", TERM_PROGRAM: "Windows_Terminal", TERM_PROGRAM_VERSION: "1.21.0.0" },
				"win32",
			),
		).toBe(false);
		expect(
			isWindowsTerminalPreviewSixelSupported({ WT_SESSION: "1", TERM_PROGRAM: "Windows_Terminal" }, "win32"),
		).toBe(false);
		expect(
			isWindowsTerminalPreviewSixelSupported(
				{ WT_SESSION: "1", TERM_PROGRAM: "Windows_Terminal", TERM_PROGRAM_VERSION: "1.22.2362.0" },
				"linux",
			),
		).toBe(false);
	});
});

it("keeps noncroppable terminal images inside a scrolled viewport", () => {
	for (const packet of ["\x1b]1337;File=inline=1;:encoded\x07", "\x1bPqencoded\x1b\\"]) {
		const image = `\x1b[2A${packet}${imageFrameMarker(7, 0, 3, 480, 240)}`;
		const lines = ["before", "", "", image, "after"];
		expect(projectImageFrames(lines, 1, 4)).toEqual(["", "", image, "after"]);
		expect(projectImageFrames(lines, 2, 3)).toEqual(["", "", "after"]);
	}
});

it("removes unknown multipart graphics without leaving their payload or discarding surrounding text", () => {
	const original = [
		"prefix \x1bPqAAAA",
		"BBBB",
		"CCCC\x1b\\ suffix",
		"\x1b]1337;MultipartFile=inline=1\x07\x1b]1337;FilePart=AAAA\x07\x1b]1337;FileEnd\x07 outside",
	];
	const composited = original.slice();
	const positioned = new Map<number, string[]>();
	maskOverlayImages(composited, { row: 0, col: 0 }, [{ row: 0, col: 0, width: 20, height: 1 }], positioned);
	expect(composited).toEqual(["prefix ", "", " suffix", " outside"]);
	expect(positioned.size).toBe(0);
	expect(losesRasterDrawing(original, composited, 4)).toBe(true);
	expect(losesRasterDrawing(composited, composited, 4)).toBe(false);
});
