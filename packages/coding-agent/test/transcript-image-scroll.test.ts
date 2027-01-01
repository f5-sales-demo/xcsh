import { afterEach, beforeEach, expect, test } from "bun:test";
import { type Component, TUI } from "@f5-sales-demo/pi-tui";
import { Image, setImageLifecycleCallbacks } from "@f5-sales-demo/pi-tui/components/image";
import { imagePreviewCache } from "@f5-sales-demo/pi-tui/image-preview";
import {
	getCellDimensions,
	ImageProtocol,
	setCellDimensions,
	TERMINAL,
} from "@f5-sales-demo/pi-tui/terminal-capabilities";
import { fineLinePng, kittyPng } from "../../tui/test/image-quality-fixture";
import { useStandaloneTerminalEnvironment, VirtualTerminal } from "../../tui/test/virtual-terminal";
import { TenantOverviewComponent } from "../src/modes/components/tenant-overview";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { initTheme } from "../src/modes/theme/theme";
import { TenantOverview } from "../src/services/tenant-overview";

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

async function fixture(prefixRows = 0, width = 12) {
	const terminal = new GraphicsTerminal(width, 8);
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
	await image.ready(width);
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

test.each([1, 4])("composites a %i-row floating panel over a transcript image", async height => {
	const f = await fixture(0, 60);
	try {
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(true);
		const panel = f.ui.showOverlay(new Rows(height, "picker"), { row: 0, col: 0, width: 20 });
		await f.settle();
		expect((await f.terminal.flushAndGetViewport()).join("\n")).toContain("picker-0");
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(false);
		panel.setHidden(true);
		await f.settle();
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(true);
		panel.setHidden(false);
		await f.settle();
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(false);
		panel.hide();
		await f.settle();
		expect([...f.terminal.placements.values()].filter(id => id === IMAGE_ID)).toHaveLength(1);
	} finally {
		f.close();
	}
});

test("paints panel text beside a disjoint image on a wide terminal", async () => {
	const f = await fixture(0, 200);
	try {
		const panel = f.ui.showOverlay(new Rows(4, "picker"), { row: 0, col: 135, width: 35 });
		await f.settle();
		expect((await f.terminal.flushAndGetViewport()).join("\n")).toContain("picker-3");
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(true);
		panel.hide();
		await f.settle();
		expect([...f.terminal.placements.values()].filter(id => id === IMAGE_ID)).toHaveLength(1);
	} finally {
		f.close();
	}
});

test("restores a panel's own image when a higher panel closes", async () => {
	const f = await fixture(0, 60);
	const image = new Image(
		fineLinePng(80, 30).toString("base64"),
		"image/png",
		{ fallbackColor: text => text },
		{ imageId: 32, maxWidthCells: 8 },
	);
	try {
		await image.ready(20);
		const lower = f.ui.showOverlay(image, { row: 0, col: 0, width: 20 });
		await f.settle();
		expect(f.terminal.resident.has(32)).toBe(true);
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(false);
		const upper = f.ui.showOverlay(new Rows(4, "front"), { row: 0, col: 0, width: 20 });
		await f.settle();
		expect(f.terminal.resident.has(32)).toBe(false);
		upper.hide();
		await f.settle();
		expect(f.terminal.resident.has(32)).toBe(true);
		lower.hide();
		await f.settle();
		expect(f.terminal.resident.has(32)).toBe(false);
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(true);
	} finally {
		f.close();
	}
});

test("keeps multiple managed drawings that share a composited row", async () => {
	const f = await fixture(0, 200);
	const image = new Image(
		fineLinePng(100, 40).toString("base64"),
		"image/png",
		{ fallbackColor: text => text },
		{ imageId: 32, maxWidthCells: 10 },
	);
	try {
		await image.ready(35);
		const companion = f.ui.showOverlay(image, { row: 0, col: 135, width: 35 });
		await f.settle();
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(true);
		expect(f.terminal.resident.has(32)).toBe(true);
		const front = f.ui.showOverlay(new Rows(4, "front"), { row: 0, col: 0, width: 20 });
		await f.settle();
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(false);
		expect(f.terminal.resident.has(32)).toBe(true);
		front.hide();
		companion.hide();
		await f.settle();
		expect([...f.terminal.placements.values()]).toEqual([IMAGE_ID]);
	} finally {
		f.close();
	}
});

test("re-evaluates image coverage when a floating panel moves on resize", async () => {
	const f = await fixture(0, 60);
	try {
		const panel = f.ui.showOverlay(new Rows(4, "picker"), { row: 0, col: 30, width: 20 });
		await f.settle();
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(true);
		f.terminal.resize(24, 8);
		await f.settle();
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(false);
		f.terminal.resize(60, 8);
		await f.settle();
		expect(f.terminal.resident.has(IMAGE_ID)).toBe(true);
		panel.hide();
	} finally {
		f.close();
	}
});

test.each([ImageProtocol.Iterm2, ImageProtocol.Sixel])(
	"clears a covered %s raster in the visible viewport once",
	async protocol => {
		terminalInfo.imageProtocol = protocol;
		const hasRaster = (output: string) =>
			protocol === ImageProtocol.Iterm2 ? output.includes("\x1b]1337;File=") : /\x1bP[\d;]*q/u.test(output);
		const f = await fixture(0, 60);
		try {
			expect(hasRaster(f.terminal.writes.join(""))).toBe(true);
			f.terminal.writes = [];
			const panel = f.ui.showOverlay(new Rows(1, "picker"), { row: 0, col: 0, width: 20 });
			await f.settle();
			expect(f.terminal.writes.join("")).toContain("\x1b[2J");
			expect(f.terminal.writes.join("")).not.toContain("\x1b[3J");
			expect(hasRaster(f.terminal.writes.join(""))).toBe(false);
			f.terminal.writes = [];
			f.ui.requestRender();
			await f.settle();
			expect(f.terminal.writes.join("")).not.toContain("\x1b[2J");
			panel.hide();
			await f.settle();
			expect(hasRaster(f.terminal.writes.join(""))).toBe(true);
		} finally {
			f.close();
		}
	},
);

test.each([
	[100, 8, 3],
	[16, 3, 1],
])("left-aligns the tenant logo above the overview fields at %i columns", async (width, columns, rows) => {
	setCellDimensions({ widthPx: 9, heightPx: 18 });
	const tenantId = "example-corp";
	const overview = new TenantOverview(
		{
			authority: "context",
			environment: {
				XCSH_API_URL: "https://example-corp.console.ves.volterra.io/managed_tenant/demo-app",
				XCSH_API_TOKEN: "fixture-token",
			},
			sensitiveKeys: [],
			delegatedTenant: { routeName: "demo-app", tenantId },
		},
		new AbortController().signal,
	);
	const card = new TenantOverviewComponent(overview, () => true);
	card.tenantId = tenantId;
	card.update({
		section: "logo",
		result: { value: { mime: "image/png", data: fineLinePng(552, 96, 220).toString("base64") } },
	});

	const ready = Promise.withResolvers<void>();
	const clear = setImageLifecycleCallbacks(ready.resolve, () => {});
	try {
		card.render(width);
		await ready.promise;
		const rendered = card.render(width);
		const imageRow = rendered.findIndex(line => line.includes("\x1b_Ga=T"));
		const identityRow = rendered.findIndex(line => line.includes("Tenant ID"));
		expect(imageRow).toBeGreaterThan(0);
		expect(identityRow).toBe(imageRow + 1);
		expect(rendered[imageRow]).toMatch(/^\x1b(?:\[\d+A\x1b)?_Ga=T/);
		const rasterWidth = kittyPng(rendered).readUInt32BE(16);
		expect(Math.round(rasterWidth / 9)).toBe(columns);
		expect(rendered[imageRow]).toContain(`,c=${columns},r=${rows},`);
	} finally {
		card.dispose();
		clear();
	}
});
