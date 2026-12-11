import * as fs from "node:fs/promises";
import * as path from "node:path";
import { matchesKey, ProcessTerminal, TUI, truncateToWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { getAgentDir, isEnoent } from "@f5-sales-demo/pi-utils";
import { SessionSelectorComponent } from "../modes/components/session-selector";
import { theme } from "../modes/theme/theme";
import { type SessionInfo, SessionManager } from "../session/session-manager";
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
		{
			startup: true,
			allSessions,
			initialScope: all ? "all" : "current",
			getTerminalRows: () => ui.terminal.rows,
			onArchive: (session, archived) => SessionManager.archiveSession(session, archived),
			loadTranscript: session => SessionManager.readResumeTranscript(session),
		},
	);
	selector.setOnRequestRender(() => ui.requestRender());
	ui.showOverlay(selector, { fullscreen: true, anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 });
	ui.setFocus(selector);
	ui.start();
	return promise;
}

/** Keep a user-wide directory choice without loading project settings before the launch directory is known. */
export async function chooseResumeDirectory(current: string, saved: string): Promise<string | undefined> {
	const preference = path.join(getAgentDir(), "resume-directory-choice");
	const remembered = await fs.readFile(preference, "utf8").catch(error => {
		if (isEnoent(error)) return "";
		throw error;
	});
	if (remembered === "saved") return saved;
	if (remembered === "current") return current;

	const { promise, resolve } = Promise.withResolvers<number | undefined>();
	const ui = new TUI(new ProcessTerminal());
	const choices = [
		`Use session directory (${displayPath(saved)})`,
		`Use current directory (${displayPath(current)})`,
		"Always use session directory",
		"Always use current directory",
	];
	let selected = 0;
	const finish = (value?: number) => {
		ui.stop();
		resolve(value);
	};
	const menu = {
		invalidate() {},
		handleInput(data: string) {
			if (matchesKey(data, "ctrl+c")) return finish();
			if (matchesKey(data, "escape")) return finish(0);
			if (matchesKey(data, "enter") || data === "\n") return finish(selected);
			if (matchesKey(data, "up")) selected = Math.max(0, selected - 1);
			if (matchesKey(data, "down")) selected = Math.min(choices.length - 1, selected + 1);
			if (/^[1-4]$/.test(data)) selected = Number(data) - 1;
		},
		render(width: number) {
			const rows = [
				"",
				theme.bold("  Working directory · resume"),
				theme.fg("muted", "  Session = latest directory recorded in the resumed session"),
				theme.fg("muted", "  Current = your current working directory"),
				"",
				...choices.flatMap((choice, index) =>
					wrapTextWithAnsi(`${index + 1}. ${choice}`, Math.max(1, width - 5)).map(
						(line, row) =>
							`${row === 0 ? (index === selected ? `${theme.nav.cursor} ` : "  ") : "     "}${index === selected ? theme.fg("accent", line) : line}`,
					),
				),
				"",
				theme.fg("muted", "  Enter: continue · Esc: use session · Ctrl+C: quit"),
			];
			return rows.map(row => truncateToWidth(row, width));
		},
	};
	ui.showOverlay(menu, { fullscreen: true, anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 });
	ui.setFocus(menu);
	ui.start();
	const choice = await promise;
	if (choice === undefined) return undefined;
	if (choice >= 2) {
		const temporary = `${preference}.${crypto.randomUUID()}.tmp`;
		await fs.mkdir(path.dirname(preference), { recursive: true, mode: 0o700 });
		try {
			await fs.writeFile(temporary, choice === 2 ? "saved" : "current", { mode: 0o600, flag: "wx" });
			await fs.rename(temporary, preference);
		} finally {
			await fs.rm(temporary, { force: true });
		}
	}
	return choice % 2 === 0 ? saved : current;
}

function displayPath(value: string): string {
	return Bun.stripANSI(value).replace(/\p{Cc}/gu, " ");
}
