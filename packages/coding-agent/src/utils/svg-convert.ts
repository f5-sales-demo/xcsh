import { initWasm, Resvg, type ResvgRenderOptions } from "@resvg/resvg-wasm";
import resvgWasmPath from "@resvg/resvg-wasm/index_bg.wasm" with { type: "file" };

let resvgReady: Promise<void> | undefined;

export async function renderSvg(
	base64Data: string,
	width = 1600,
	maxHeight?: number,
	chooseBackground?: (pixels: Uint8Array) => string | undefined,
): Promise<Uint8Array> {
	resvgReady ??= Bun.file(resvgWasmPath)
		.arrayBuffer()
		.then(bytes => initWasm(bytes));
	await resvgReady;
	const svg = Buffer.from(base64Data, "base64");
	const font = { loadSystemFonts: false };
	let fitTo: ResvgRenderOptions["fitTo"] = { mode: "width", value: width };
	if (maxHeight !== undefined) {
		const original = new Resvg(svg, { font });
		try {
			if (!original.width || !original.height) throw new Error("SVG has invalid dimensions.");
			if ((width * original.height) / original.width > maxHeight) fitTo = { mode: "height", value: maxHeight };
		} finally {
			original.free();
		}
	}
	const render = (background?: string): Uint8Array => {
		const renderer = new Resvg(svg, { fitTo, font, background });
		try {
			const rendered = renderer.render();
			try {
				const backdrop = background ? undefined : chooseBackground?.(rendered.pixels);
				return backdrop ? render(backdrop) : rendered.asPng();
			} finally {
				rendered.free();
			}
		} finally {
			renderer.free();
		}
	};
	return render();
}
