import { Image, matchesKey, TERMINAL } from "@f5-sales-demo/pi-tui";
import type { ExtensionUIContext } from "../../extensibility/extensions/types";

export async function reviewChromeScreenshot(
	ui: ExtensionUIContext,
	image: string,
	signal: AbortSignal,
): Promise<boolean> {
	if (!TERMINAL.imageProtocol)
		throw new Error("Screenshot export requires an interactive terminal that can display its preview.");
	signal.throwIfAborted();
	return ui.custom((tui, theme, _keys, done) => {
		const screenshot = new Image(
			image,
			"image/jpeg",
			{ fallbackColor: text => theme.fg("muted", text) },
			{
				maxWidthCells: 100,
				maxHeightCells: Math.max(4, tui.terminal.rows - 5),
				onReady: () => tui.requestRender(),
			},
		);
		const cancel = () => done(false);
		signal.addEventListener("abort", cancel, { once: true });
		if (signal.aborted) queueMicrotask(cancel);
		return {
			render: width => [
				"Chrome screenshot",
				...screenshot.render(width),
				"Enter to save privately · Esc to discard",
			],
			invalidate: () => screenshot.invalidate(),
			handleInput(data) {
				if (matchesKey(data, "escape")) done(false);
				if (matchesKey(data, "enter")) done(true);
			},
			dispose() {
				signal.removeEventListener("abort", cancel);
				screenshot.dispose();
			},
		};
	});
}
