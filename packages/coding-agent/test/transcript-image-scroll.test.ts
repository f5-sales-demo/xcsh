import { afterEach, beforeEach, expect, test } from "bun:test";
import { type Component, TUI } from "@f5-sales-demo/pi-tui";
import { Image } from "@f5-sales-demo/pi-tui/components/image";
import { imagePreviewCache } from "@f5-sales-demo/pi-tui/image-preview";
import {
	getCellDimensions,
	ImageProtocol,
	setCellDimensions,
	TERMINAL,
} from "@f5-sales-demo/pi-tui/terminal-capabilities";
import { fineLinePng } from "../../tui/test/image-quality-fixture";
import { useStandaloneTerminalEnvironment, VirtualTerminal } from "../../tui/test/virtual-terminal";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { initTheme } from "../src/modes/theme/theme";

useStandaloneTerminalEnvironment();
const originalProtocol = TERMINAL.imageProtocol;
const originalCells = { ...getCellDimensions() };
const terminalInfo = TERMINAL as unknown as { imageProtocol: ImageProtocol | null };
const IMAGE_ID = 31;

class GraphicsTerminal extends VirtualTerminal {
	writes: string[] = [];
	resident = new Set<number>();
	placements = new Map<string, number>();
	#nextPlacement = 0;

	override write(data: string): void {
		this.writes.push(data);
		for (const match of data.matchAll(/\x1b_G([^;]*);[^\x1b]*\x1b\\|\x1b\[2J/gu)) {
			if (!match[1]) {
				this.placements.clear();
				continue;
			}
			const params = Object.fromEntries(match[1].split(",").map(value => value.split("=")));
			const id = Number(params.i);
			if (!id) continue;
			if (params.a === "d") {
				for (const [key, image] of this.placements) if (image === id) this.placements.delete(key);
				if (params.d === "I") this.resident.delete(id);
			} else if (params.a === "T") {
				this.resident.add(id);
				this.placements.set(`${id}:${params.p ?? ++this.#nextPlacement}`, id);
			}
		}
		super.write(data);
	}

	transmissions(): Record<string, string>[] {
		return this.writes
			.flatMap(data =>
				[...data.matchAll(/\x1b_G([^;]*);/gu)].map(match =>
					Object.fromEntries(match[1]!.split(",").map(value => value.split("="))),
				),
			)
			.filter(params => params.a === "T" && Number(params.i) === IMAGE_ID);
	}
}

class Rows implements Component {
	constructor(
		public count: number,
		readonly prefix = "row",
	) {}
	render(): string[] {
		return Array.from({ length: this.count }, (_, index) => `${this.prefix}-${index}`);
	}
	invalidate(): void {
		/* Render directly from the current row count. */
	}
}

beforeEach(async () => {
	terminalInfo.imageProtocol = ImageProtocol.Kitty;
	setCellDimensions({ widthPx: 10, heightPx: 10 });
	await initTheme(false, "ascii");
});
afterEach(() => {
	terminalInfo.imageProtocol = originalProtocol;
	setCellDimensions(originalCells);
	imagePreviewCache.clear();
});

async function fixture(prefixRows = 0) {
	const terminal = new GraphicsTerminal(12, 8);
	const ui = new TUI(terminal);
	const viewport = new TranscriptViewport(
		() => "image-scroll",
		() => "alt+o",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender: () => ui.requestRender(),
		},
	);
	const image = new Image(
		fineLinePng(100, 40).toString("base64"),
		"image/png",
		{ fallbackColor: text => text },
		{ imageId: IMAGE_ID, maxWidthCells: 10 },
	);
	const tail = new Rows(0);
	if (prefixRows) viewport.addChild(new Rows(prefixRows, "prefix"));
	viewport.addChild(image);
	viewport.addChild(tail);
	ui.addChild(viewport);
	ui.addChild(new Rows(2, "composer"));
	ui.setInlineViewport(viewport, () => true);
	const settle = async () => {
		await new Promise<void>(resolve => setImmediate(resolve));
		await terminal.flush();
	};
	await image.ready(12);
	ui.start();
	await settle();
	return { terminal, ui, viewport, tail, settle, close: () => ui.stop() };
}

test("clips the source rectangle when a transcript image crosses the top edge", async () => {
	const f = await fixture();
	try {
		f.tail.count = 3;
		f.ui.requestRender();
		await f.settle();
		const image = f.terminal.transmissions().at(-1)!;
		expect(image.r).toBe("3");
		expect(image.y).toBe("10");
		expect(image.h).toBe("30");
		expect(image.c).toBe("10");
	} finally {
		f.close();
	}
});

test("renders the visible top of an image whose control row is below the viewport", async () => {
	const f = await fixture(3);
	try {
		f.tail.count = 12;
		f.ui.requestRender();
		await f.settle();
		for (let step = 0; step < 4; step++) {
			f.viewport.navigate("\x1b[5~");
			f.ui.requestRender();
			await f.settle();
		}
		const image = f.terminal.transmissions().at(-1)!;
		expect(image.r).toBe("2");
		expect(image.y ?? "0").toBe("0");
		expect(image.h).toBe("20");
	} finally {
		f.close();
	}
});

test("retires image data on viewport exit and restores it on scroll-back", async () => {
	const f = await fixture();
	try {
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(true);
		f.terminal.writes = [];
		f.tail.count = 10;
		f.ui.requestRender();
		await f.settle();
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(false);
		expect(f.terminal.writes.join("")).toContain(`\x1b_Ga=d,d=I,i=${IMAGE_ID},q=2;`);
		f.terminal.writes = [];
		f.ui.requestRender();
		await f.settle();
		expect(f.terminal.writes.join("")).not.toContain("a=d");
		f.viewport.navigate("\x1b[5~");
		f.ui.requestRender();
		await f.settle();
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(true);
		const restored = f.terminal.transmissions().at(-1)!;
		expect(restored.r).toBe("1");
		expect(restored.y).toBe("30");
		expect(restored.h).toBe("10");
	} finally {
		f.close();
	}
});

test("updates one placement instead of accumulating graphics while output advances", async () => {
	const f = await fixture();
	try {
		for (const count of [3, 4, 5]) {
			f.tail.count = count;
			f.ui.requestRender();
			await f.settle();
		}
		expect([...f.terminal.placements.values()].filter(id => id === IMAGE_ID)).toHaveLength(1);
	} finally {
		f.close();
	}
});

test("retires hidden transcript graphics in a fullscreen overlay and restores them afterward", async () => {
	const f = await fixture();
	try {
		const overlay = f.ui.showOverlay(new Rows(1, "overlay"), { fullscreen: true });
		await f.settle();
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(false);
		overlay.hide();
		await f.settle();
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(true);
	} finally {
		f.close();
	}
});
