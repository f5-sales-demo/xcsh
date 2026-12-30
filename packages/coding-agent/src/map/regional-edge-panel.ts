import type { InteractiveModeContext } from "../modes/types";
import { captureNextContextExecution, consoleContextChangeSignal } from "../services/context-execution";
import { collectRegionalEdgeMap, type RegionalEdgeMapData, type RegionalEdgeMapRequest } from "./regional-edge-data";
import { RegionalEdgeExplorer } from "./regional-edge-explorer";

const loading: RegionalEdgeMapData = { groups: [], message: "Loading Regional Edge map…" };

export function createRegionalEdgeExplorer(
	ctx: Pick<InteractiveModeContext, "session" | "settings" | "ui">,
	request: RegionalEdgeMapRequest,
): RegionalEdgeExplorer {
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
		const removeDisposeHook = session.addBeforeDisposeHook(stop);
		signal.addEventListener("abort", removeDisposeHook, { once: true });
		changed.addEventListener(
			"abort",
			() => {
				stop();
				explorer.reset();
				requestRender();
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
		maxRows: () => Math.max(1, ctx.ui.terminal.rows - 6),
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
	return explorer;
}
