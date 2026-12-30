import { type Component, matchesKey, type SgrMouseEvent } from "@f5-sales-demo/pi-tui";
import { highlightTranscript } from "../modes/components/transcript-selection";
import { paintTranscriptOverlay } from "../modes/components/transcript-tooltip";
import type { InteractiveModeContext } from "../modes/types";
import { captureNextContextExecution, consoleContextChangeSignal } from "../services/context-execution";
import { collectRegionalEdgeMap, type RegionalEdgeMapData, type RegionalEdgeMapRequest } from "./regional-edge-data";
import { RegionalEdgeExplorer } from "./regional-edge-explorer";

const loading: RegionalEdgeMapData = { groups: [], message: "Loading Regional Edge map…" };

export class RegionalEdgePanel implements Component {
	#width = 0;
	#closeFocused = false;
	#pressed?: "select" | "close";
	#menu?: { top: number; left: number; width: number; lines: string[] };
	#disposed = false;

	constructor(
		private readonly explorer: RegionalEdgeExplorer,
		private readonly rows: () => number,
		private readonly close: () => void,
	) {}

	invalidate(): void {
		this.#pressed = undefined;
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.explorer.unmount();
	}

	unmount(): void {
		this.dispose();
	}

	render(width: number): string[] {
		if (this.#width !== width) this.invalidate();
		this.#width = width;
		const lines = this.explorer.render(width).slice(1);
		const { toggleStart, toggleEnd, closeStart, closeEnd } = this.explorer.bar;
		if (lines[0]) {
			const [start, end] = this.#closeFocused ? [closeStart, closeEnd] : [toggleStart, toggleEnd];
			lines[0] = highlightTranscript(lines[0], start, end, width);
		}
		this.#menu = undefined;
		if (!this.explorer.dropdownOpen) return lines;
		const menuWidth = Math.min(46, width - toggleStart);
		const height = this.#menuHeight();
		if (menuWidth < 6 || height < 1) {
			this.explorer.dismissDropdown();
			return lines;
		}
		const menu = this.explorer.renderDropdown(menuWidth, height);
		while (lines.length <= menu.length) lines.push("");
		this.#menu = { top: 1, left: toggleStart, width: menuWidth, lines: menu };
		return paintTranscriptOverlay(lines, this.#menu, width);
	}

	#menuHeight(): number {
		return Math.min(16, this.rows() - 1);
	}

	#openDropdown(): void {
		const height = this.#menuHeight();
		if (height < 1 || this.#width - this.explorer.bar.toggleStart < 6) return;
		this.#closeFocused = false;
		this.explorer.openDropdown(height);
	}

	handleInput(data: string): void {
		if (this.explorer.dropdownOpen) {
			this.explorer.handleInput(data);
			return;
		}
		if (matchesKey(data, "escape")) this.close();
		else if ((["left", "right", "tab", "shift+tab"] as const).some(key => matchesKey(data, key)))
			this.#closeFocused = !this.#closeFocused;
		else if (matchesKey(data, "enter")) {
			if (this.#closeFocused) this.close();
			else this.#openDropdown();
		}
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		const { toggleStart, toggleEnd, closeStart, closeEnd } = this.explorer.bar;
		const hit =
			row !== 0
				? undefined
				: col >= toggleStart && col < toggleEnd
					? "select"
					: col >= closeStart && col < closeEnd
						? "close"
						: undefined;
		const menu = this.#menu;
		if (this.explorer.dropdownOpen) {
			if (
				menu &&
				row >= menu.top &&
				row < menu.top + menu.lines.length &&
				col >= menu.left &&
				col < menu.left + menu.width
			) {
				this.explorer.routeMouse(event, row - menu.top);
				return;
			}
			this.explorer.leaveDropdown();
			if (!event.leftClick) return;
			this.explorer.dismissDropdown();
			if (hit !== "close") return;
		}
		if (event.leftClick) this.#pressed = hit;
		if (event.motion && this.#pressed !== hit) this.#pressed = undefined;
		if (!event.release) return;
		const pressed = this.#pressed;
		this.#pressed = undefined;
		if (event.button !== 0 || !hit || hit !== pressed) return;
		if (hit === "close") this.close();
		else this.#openDropdown();
	}
}

export function createRegionalEdgePanel(
	ctx: Pick<InteractiveModeContext, "session" | "settings" | "ui">,
	request: RegionalEdgeMapRequest,
	close: () => void,
): RegionalEdgePanel {
	const session = ctx.session;
	const sessionId = session.sessionId;
	const requestRender = () => ctx.ui.requestRender();
	let data = loading;
	let active: AbortController | undefined;
	const stop = () => {
		const controller = active;
		active = undefined;
		data = loading;
		controller?.abort();
	};
	const start = () => {
		const controller = new AbortController();
		active = controller;
		const { signal } = controller;
		const snapshot = captureNextContextExecution(ctx.settings);
		const changed = consoleContextChangeSignal(ctx.settings);
		const removeDisposeHook = session.addBeforeDisposeHook(() => {
			stop();
			close();
		});
		signal.addEventListener("abort", removeDisposeHook, { once: true });
		changed.addEventListener(
			"abort",
			() => {
				stop();
				close();
			},
			{ signal },
		);
		const publish = (value: RegionalEdgeMapData) => {
			if (signal.aborted || ctx.session !== session || session.sessionId !== sessionId) return;
			data = value;
			requestRender();
		};
		void collectRegionalEdgeMap(request, { settings: ctx.settings, snapshot, signal, onPublic: publish }).then(
			publish,
			() => publish({ groups: [], message: "Regional Edge map data unavailable." }),
		);
	};
	const explorer = new RegionalEdgeExplorer({
		maxRows: () => Math.max(1, ctx.ui.terminal.rows - 3),
		data: () => {
			if (!active && ctx.session === session && session.sessionId === sessionId) start();
			return data;
		},
		suspend: stop,
		mapStyle: () => ctx.settings.get("tui.regionalEdgeMapStyle"),
		reducedMotion: () => ctx.settings.get("media.reducedMotion"),
		showImages: () => ctx.settings.get("terminal.showImages"),
		requestRender,
	});
	return new RegionalEdgePanel(explorer, () => ctx.ui.terminal.rows, close);
}
