import { ProcessTerminal, TUI } from "@f5-sales-demo/pi-tui";
import { SessionSelectorComponent } from "../modes/components/session-selector";
import type { SessionInfo } from "../session/session-manager";
import { FileSessionStorage } from "../session/session-storage";

export type SessionPickerResult = SessionInfo | "fresh" | "quit";

export async function selectSession(
	sessions: SessionInfo[],
	allSessions: SessionInfo[],
	all: boolean,
): Promise<SessionPickerResult> {
	const { promise, resolve } = Promise.withResolvers<SessionPickerResult>();
	const ui = new TUI(new ProcessTerminal());
	const storage = new FileSessionStorage();
	let finished = false;
	const finish = (result: SessionPickerResult) => {
		if (finished) return;
		finished = true;
		ui.stop();
		resolve(result);
	};
	const selector = new SessionSelectorComponent(
		sessions,
		path => {
			const target = allSessions.find(session => session.path === path);
			if (target) finish(target);
		},
		() => finish("fresh"),
		() => finish("quit"),
		async session => {
			const stat = storage.statSync(session.path);
			if (stat.fileIdentity !== session.fileIdentity || stat.mtime.getTime() !== session.modified.getTime()) {
				throw new Error("Session changed since review. Reopen the picker to review the current file.");
			}
			await storage.deleteSessionWithArtifacts(session.path);
			return true;
		},
		{ startup: true, allSessions, initialScope: all ? "all" : "current", getTerminalRows: () => ui.terminal.rows },
	);
	selector.setOnRequestRender(() => ui.requestRender());
	ui.showOverlay(selector, { fullscreen: true, anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 });
	ui.setFocus(selector);
	ui.start();
	return promise;
}
