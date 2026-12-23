import {
	Container,
	Input,
	type MouseRoutable,
	matchesKey,
	type SgrMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { theme } from "../../modes/theme/theme";
import type { ResumeTranscriptMessage, SessionInfo } from "../../session/session-manager";
import { ReviewedActionDialog } from "./reviewed-action-dialog";
import { matchesSelectorKey, selectorKeys } from "./selector-frame";
import { SessionTranscript } from "./session-transcript";

function formatDate(date: Date): string {
	const diffMinutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60_000));
	if (diffMinutes < 1) return "now";
	if (diffMinutes < 60) return `${diffMinutes}m`;
	const hours = Math.floor(diffMinutes / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.floor(hours / 24);
	return `${days}d`;
}

function sessionPickerText(text: string): string {
	return Bun.stripANSI(text)
		.replace(/[\p{Cc}\s]+/gu, " ")
		.trim();
}

class SessionList {
	#sessions: SessionInfo[];
	#filteredSessions: SessionInfo[];
	#selectedIndex = 0;
	#searchInput = new Input();
	#hitRows: (number | undefined)[] = [];
	#capacity = 4;
	#scrollTop = 0;
	#scrollPercent = 100;
	onSelect?: (session: SessionInfo) => void;
	onCancel?: () => void;
	onDeleteRequest?: (session: SessionInfo) => void;

	constructor(sessions: SessionInfo[]) {
		this.#sessions = sessions;
		this.#filteredSessions = sessions;
		this.#searchInput.onEscape = () => {};
	}

	setSessions(sessions: SessionInfo[], query: string): void {
		const identity = this.selected()?.path;
		this.#sessions = sessions;
		this.#searchInput.setValue(query);
		this.#filterSessions(query);
		if (identity) {
			const index = this.#filteredSessions.findIndex(session => session.path === identity);
			if (index >= 0) this.#selectedIndex = index;
		}
	}

	getQuery(): string {
		return this.#searchInput.getValue();
	}

	selected(): SessionInfo | undefined {
		return this.#filteredSessions[this.#selectedIndex];
	}

	#filterSessions(query: string): void {
		const needle = query.trim().toLowerCase();
		this.#filteredSessions = needle
			? this.#sessions.filter(session =>
					[
						session.id,
						session.title,
						session.cwd,
						session.firstMessage,
						session.allMessagesText,
						session.path,
					].some(text => text?.toLowerCase().includes(needle)),
				)
			: this.#sessions;
		this.#selectedIndex = Math.min(this.#selectedIndex, Math.max(0, this.#filteredSessions.length - 1));
	}

	removeSession(sessionPath: string): void {
		this.#sessions = this.#sessions.filter(session => session.path !== sessionPath);
		this.#filterSessions(this.getQuery());
	}

	hitTest(line: number): number | undefined {
		return this.#hitRows[line];
	}

	handleWheel(delta: -1 | 1): void {
		this.#selectedIndex = Math.max(0, Math.min(this.#filteredSessions.length - 1, this.#selectedIndex + delta));
	}

	selectAndConfirm(index: number): void {
		const session = this.#filteredSessions[index];
		if (!session) return;
		this.#selectedIndex = index;
		this.onSelect?.(session);
	}

	renderViewport(width: number, rows: number, showCwd: boolean, roomy: boolean, expanded?: string): string[] {
		this.#capacity = Math.max(1, rows);
		this.#hitRows = [];
		const total = this.#filteredSessions.length;
		if (total === 0 || rows === 0) {
			this.#scrollTop = 0;
			this.#scrollPercent = 100;
			return rows > 0
				? [theme.fg("muted", this.getQuery() ? "  No matching sessions" : "  No sessions in this scope")]
				: [];
		}

		const rowHeight = roomy ? 3 : 1;
		const separator = roomy ? 1 : 0;
		const selected = this.selected();
		const details =
			selected && expanded === selected.path
				? [selected.cwd, selected.allMessagesText || selected.firstMessage]
						.map(sessionPickerText)
						.filter(Boolean)
						.flatMap(value => wrapTextWithAnsi(value, Math.max(1, width - 6)))
						.slice(0, Math.min(4, Math.floor(rows / 3)))
				: [];
		const rowsFor = (count: number) => count * rowHeight - separator + details.length;
		const available = (above: boolean) => Math.max(1, rows - Number(above) - Number(this.#selectedIndex + 1 < total));
		this.#scrollTop = Math.min(this.#scrollTop, this.#selectedIndex);
		if (rowsFor(this.#selectedIndex - this.#scrollTop + 1) > available(this.#scrollTop > 0)) {
			const capacity = Math.max(1, Math.floor((available(true) + separator - details.length) / rowHeight));
			this.#scrollTop = Math.max(this.#scrollTop, this.#selectedIndex - capacity + 1);
		}
		const above = this.#scrollTop > 0;
		const remaining = rowsFor(total - this.#scrollTop);
		const maxScroll = Math.max(0, rowsFor(total) - available(above));
		this.#scrollPercent =
			remaining <= available(above) || !maxScroll
				? 100
				: Math.round((100 * Math.min(maxScroll, this.#scrollTop * rowHeight)) / maxScroll);

		const below = remaining > rows - Number(above);
		const lines = above ? [theme.fg("muted", "  ↑ more")] : [];
		const limit = Math.max(0, rows - Number(below));
		for (let index = this.#scrollTop; index < total && lines.length < limit; index++) {
			const session = this.#filteredSessions[index];
			const selected = index === this.#selectedIndex;
			const title = sessionPickerText(session.title || session.firstMessage || "Untitled session");
			const age = formatDate(session.modified);
			const ageLabel = age === "now" ? age : `${age} ago`;
			const directory = sessionPickerText(session.cwd);
			const directoryWidth = showCwd && width >= 56 ? Math.min(34, Math.floor(width / 3)) : 0;
			const directoryColumn = directoryWidth > 0 ? `  ${truncateToWidth(directory, directoryWidth)}` : "";
			const prefix = `  ${selected ? theme.nav.cursor : " "} ${ageLabel.padEnd(11)}  `;
			const titleWidth = Math.max(0, width - visibleWidth(prefix) - visibleWidth(directoryColumn) - 2);
			const label = truncateToWidth(title, titleWidth, undefined, directoryWidth > 0);
			const line = `${theme.fg("muted", prefix)}${selected ? theme.bold(theme.fg("accent", label)) : label}${theme.fg("muted", directoryColumn)}`;
			this.#hitRows[lines.length] = index;
			if (roomy) {
				const roomyTitle = selected ? theme.bold(theme.fg("accent", title)) : title;
				lines.push(`  ${selected ? theme.nav.cursor : " "} ${roomyTitle}`);
				lines.push(theme.fg("muted", `    ${ageLabel}${showCwd ? `        ${directory}` : ""}`), "");
			} else {
				lines.push(line);
			}
			if (selected) {
				lines.push(...details.map(value => theme.fg("muted", `    ${value}`)));
			}
		}
		lines.length = Math.min(lines.length, limit);
		if (below) {
			while (lines.length < limit) lines.push("");
			lines.push(theme.fg("muted", "  ↓ more"));
		}
		return lines;
	}

	viewportPosition(): string {
		const total = this.#filteredSessions.length;
		return ` ${total ? this.#selectedIndex + 1 : 0} / ${total} · ${this.#scrollPercent}% `;
	}

	jump(end: boolean): void {
		this.#selectedIndex = end ? Math.max(0, this.#filteredSessions.length - 1) : 0;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "delete")) {
			const session = this.selected();
			if (session) this.onDeleteRequest?.(session);
			return;
		}
		if (matchesSelectorKey(data, "up") || matchesSelectorKey(data, "down")) {
			const delta = matchesSelectorKey(data, "up") ? -1 : 1;
			this.#selectedIndex = Math.max(0, Math.min(this.#filteredSessions.length - 1, this.#selectedIndex + delta));
			return;
		}
		if (matchesSelectorKey(data, "pageUp") || matchesSelectorKey(data, "pageDown")) {
			const delta = matchesSelectorKey(data, "pageUp") ? -this.#capacity : this.#capacity;
			this.#selectedIndex = Math.max(0, Math.min(this.#filteredSessions.length - 1, this.#selectedIndex + delta));
			return;
		}
		if (matchesSelectorKey(data, "confirm")) {
			const session = this.selected();
			if (session) this.onSelect?.(session);
			return;
		}
		if (matchesSelectorKey(data, "cancel")) {
			if (this.getQuery()) {
				this.setSessions(this.#sessions, "");
			} else this.onCancel?.();
			return;
		}
		if (matchesKey(data, "ctrl+c")) return;
		this.#searchInput.handleInput(data);
		this.#filterSessions(this.getQuery());
	}
}

type PickerControl = "filter" | "status" | "sort";

export interface SessionSelectorOptions {
	startup?: boolean;
	initialScope?: "current" | "all";
	getTerminalRows?: () => number;
	allSessions?: SessionInfo[];
	onArchive?: (session: SessionInfo, archived: boolean) => Promise<void>;
	loadTranscript?: (session: SessionInfo) => Promise<ResumeTranscriptMessage[]>;
}

export class SessionSelectorComponent extends Container implements MouseRoutable {
	#sessionList: SessionList;
	#confirmationDialog: ReviewedActionDialog<SessionInfo> | null = null;
	#onRequestRender?: () => void;
	#listLineOffset = 0;
	#scope: "current" | "all" = "current";
	readonly #getTerminalRows: () => number;
	#currentSessions: SessionInfo[];
	#allSessions: SessionInfo[];
	readonly #startup: boolean;
	#toolbarFocus: PickerControl = "filter";
	#archived = false;
	#archivePending = false;
	#archiveError?: string;
	readonly #onArchive?: (session: SessionInfo, archived: boolean) => Promise<void>;
	#sort: "modified" | "created" = "modified";
	#roomy = false;
	#expandedPath?: string;
	#preview?: SessionTranscript;
	readonly #loadTranscript?: (session: SessionInfo) => Promise<ResumeTranscriptMessage[]>;

	constructor(
		sessions: SessionInfo[],
		private readonly onResume: (sessionPath: string) => void,
		private readonly onCancel: () => void,
		private readonly onExit: () => void,
		private readonly onDelete?: (session: SessionInfo) => Promise<boolean>,
		options: SessionSelectorOptions = {},
	) {
		super();
		this.#getTerminalRows = options.getTerminalRows ?? (() => 24);
		this.#currentSessions = sessions;
		this.#allSessions = options.allSessions ?? sessions;
		this.#startup = options.startup ?? false;
		this.#scope = options.initialScope ?? "current";
		this.#onArchive = options.onArchive;
		this.#loadTranscript = options.loadTranscript;
		this.#sessionList = new SessionList(this.#visibleSessions());
		this.#sessionList.onSelect = session => {
			if (this.#archived) void this.#archive(session, false);
			else this.onResume(session.path);
		};
		this.#sessionList.onCancel = this.onCancel;
		this.#sessionList.onDeleteRequest = session => this.#showDeleteConfirmation(session);
	}

	setOnRequestRender(callback: () => void): void {
		this.#onRequestRender = callback;
	}

	#visibleSessions(): SessionInfo[] {
		const items = this.#scope === "current" ? this.#currentSessions : this.#allSessions;
		return items
			.filter(session => Boolean(session.archived) === this.#archived)
			.toSorted((a, b) => b[this.#sort].getTime() - a[this.#sort].getTime());
	}

	async #archive(session: SessionInfo, archived: boolean): Promise<void> {
		if (!this.#onArchive || this.#archivePending) return;
		this.#archivePending = true;
		this.#archiveError = undefined;
		try {
			await this.#onArchive(session, archived);
			const update = (item: SessionInfo) => (item.path === session.path ? { ...item, archived } : item);
			this.#currentSessions = this.#currentSessions.map(update);
			this.#allSessions = this.#allSessions.map(update);
			this.#sessionList.setSessions(this.#visibleSessions(), this.#sessionList.getQuery());
			this.#preview = undefined;
		} catch (error) {
			this.#archiveError = error instanceof Error ? error.message : String(error);
		} finally {
			this.#archivePending = false;
			this.#onRequestRender?.();
		}
	}

	override render(width: number): string[] {
		const height = this.#getTerminalRows();
		if (this.#confirmationDialog) return this.#confirmationDialog.render(width);
		if (this.#preview) return this.#preview.render(width, height);
		const fit = (line: string) => truncateToWidth(line, width);
		const footer = (parts: string[]) => ` ${parts.join("   ")}`;
		const fitHints = (parts: string[]) => {
			while (parts.length > 1 && visibleWidth(footer(parts)) > width) parts.pop();
			return theme.fg("muted", footer(parts));
		};
		const highlight = (control: PickerControl, value: string) =>
			this.#toolbarFocus === control ? theme.inverse(theme.fg("accent", value)) : theme.fg("text", value);
		const status = this.#onArchive ? `   ${highlight("status", this.#archived ? "Archived" : "Active")}` : "";
		const toolbar = ` ${theme.fg("muted", "Filter:")} ${highlight("filter", this.#scope === "current" ? "Cwd" : "All")}${status}   ${theme.fg("muted", "Sort:")} ${highlight("sort", this.#sort === "modified" ? "Updated" : "Created")}`;
		const query = this.#sessionList.getQuery();
		const gaps = Math.min(3, Math.max(0, height - 13));
		const chrome = [
			theme.bold(" Resume a previous session"),
			...(gaps >= 3 ? [""] : []),
			toolbar,
			...(gaps >= 2 ? [""] : []),
			this.#archiveError
				? theme.fg("error", ` ${sessionPickerText(this.#archiveError)}`)
				: query
					? ` Search: ${sessionPickerText(query)}`
					: theme.fg("muted", " Type to search"),
			...(gaps >= 1 ? [""] : []),
		];
		const listRows = Math.max(0, height - chrome.length - 4);
		const rows = this.#sessionList.renderViewport(
			width,
			listRows,
			this.#scope === "all",
			this.#roomy,
			this.#expandedPath,
		);
		this.#listLineOffset = chrome.length;
		const position = this.#sessionList.viewportPosition();
		const divider =
			visibleWidth(position) < width
				? `${"─".repeat(width - visibleWidth(position) - 1)}${position}─`
				: "─".repeat(width);
		const resume = `${selectorKeys("confirm").toLowerCase()} ${this.#archived ? "restore" : "resume"}`;
		const cancel = `${selectorKeys("cancel").toLowerCase()} ${query ? "clear" : this.#startup ? "new session" : "exit"}`;
		const interrupt = this.#startup ? "⌃c quit" : "⌃c exit";
		const archive = this.#onArchive && !this.#archived && this.#sessionList.selected() ? ["⌃a archive"] : [];
		const primary = [resume, ...archive, cancel, interrupt, "tab focus", "←/→ option"];
		if (visibleWidth(footer([resume, ...archive, cancel])) > width) primary.splice(1, archive.length);
		const secondary = [`⌃o ${this.#roomy ? "dense" : "comfy"}`, "⌃t preview", "⌃e exp", "↑/↓ browse"];
		if (this.onDelete) secondary.push("del review deletion");
		return [
			...chrome,
			...rows.slice(0, listRows),
			...Array(Math.max(0, listRows - rows.length)).fill(""),
			theme.fg("border", divider),
			fitHints(primary),
			fitHints(secondary),
			"",
		]
			.slice(0, height)
			.map(fit);
	}

	#handleNavigation(data: string): boolean {
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			const controls: PickerControl[] = this.#onArchive ? ["filter", "status", "sort"] : ["filter", "sort"];
			const index = controls.indexOf(this.#toolbarFocus);
			const move = matchesKey(data, "shift+tab") ? -1 : 1;
			this.#toolbarFocus = controls[(index + move + controls.length) % controls.length];
		} else if (matchesKey(data, "left") || matchesKey(data, "right")) {
			if (this.#toolbarFocus === "filter") {
				this.#scope = this.#scope === "current" ? "all" : "current";
			} else if (this.#toolbarFocus === "status") {
				this.#archived = !this.#archived;
			} else {
				this.#sort = this.#sort === "modified" ? "created" : "modified";
			}
			this.#archiveError = undefined;
			this.#sessionList.setSessions(this.#visibleSessions(), this.#sessionList.getQuery());
		} else if (matchesKey(data, "ctrl+a") && this.#onArchive) {
			const selected = this.#sessionList.selected();
			if (selected && !this.#archived) void this.#archive(selected, true);
		} else if (matchesKey(data, "home") || matchesKey(data, "end")) {
			this.#sessionList.jump(matchesKey(data, "end"));
		} else if (matchesKey(data, "ctrl+o")) {
			this.#roomy = !this.#roomy;
		} else if (matchesKey(data, "ctrl+t")) {
			const session = this.#sessionList.selected();
			if (session) this.#openTranscript(session);
		} else if (matchesKey(data, "ctrl+e")) {
			const path = this.#sessionList.selected()?.path;
			this.#expandedPath = this.#expandedPath === path ? undefined : path;
		} else {
			return false;
		}
		return true;
	}

	#openTranscript(session: SessionInfo): void {
		const preview = new SessionTranscript(
			this.#loadTranscript ? "Loading transcript…" : session.firstMessage,
			() => {
				this.#preview = undefined;
			},
			() => this.#onRequestRender?.(),
		);
		this.#preview = preview;
		if (!this.#loadTranscript) return;
		void this.#loadTranscript(session).then(
			messages => {
				if (this.#preview !== preview) return;
				preview.setMessages(messages);
				this.#onRequestRender?.();
			},
			error => {
				if (this.#preview !== preview) return;
				preview.setStatus(error instanceof Error ? error.message : String(error));
				this.#onRequestRender?.();
			},
		);
	}

	#showDeleteConfirmation(session: SessionInfo): void {
		if (!this.onDelete) return;
		const displayName = session.title || session.firstMessage.slice(0, 40) || session.id;
		const review = {
			identity: `session:${session.id}`,
			scope: `Saved session · ${session.cwd}`,
			revision: JSON.stringify([session.id, session.path, session.modified.getTime(), session.messageCount]),
			changes: [
				{ field: "Session", before: displayName, after: "Permanently deleted" },
				{ field: "File", before: session.path, after: "Removed" },
				{ field: "Artifacts", before: session.path.slice(0, -6), after: "Removed if present" },
			],
			consequence:
				"Permanently removes this saved conversation and its artifacts. An active session is replaced first.",
			presentation: {
				purpose: displayName,
				details: [
					"Permanently removes this saved conversation and its artifacts. An active session is replaced first.",
					`Session ${session.id}`,
					session.path,
					`Artifacts ${session.path.slice(0, -6)}`,
				],
			},
		};
		this.#confirmationDialog = new ReviewedActionDialog(
			"session deletion",
			{
				review,
				confirmLabel: "Delete session",
				resolve: async () => ({ review, target: session }),
				execute: async target => {
					if (!this.onDelete || !(await this.onDelete(target)))
						throw new Error("Session deletion was not completed.");
				},
			},
			outcome => {
				if (outcome === "succeeded") {
					this.#currentSessions = this.#currentSessions.filter(item => item.path !== session.path);
					this.#allSessions = this.#allSessions.filter(item => item.path !== session.path);
					this.#sessionList.removeSession(session.path);
				}
				this.#confirmationDialog = null;
				this.#onRequestRender?.();
			},
			() => this.#onRequestRender?.(),
			this.#getTerminalRows,
		);
	}

	handleInput(data: string): void {
		if (this.#confirmationDialog) {
			this.#confirmationDialog.handleInput(data);
			return;
		}
		if (this.#preview) {
			this.#preview.handleInput(data);
			return;
		}
		if (matchesKey(data, "ctrl+c")) {
			this.onExit();
			return;
		}
		if (this.#archivePending || this.#handleNavigation(data)) return;
		this.#sessionList.handleInput(data);
	}

	routeMouse(event: SgrMouseEvent, _line: number, _col: number): void {
		if (this.#confirmationDialog) return;
		if (this.#preview) {
			this.#preview.routeMouse(event, _line, _col);
			return;
		}
		if (event.wheel !== null) {
			this.#sessionList.handleWheel(event.wheel);
			return;
		}
		if (!event.leftClick || this.#listLineOffset < 0) return;
		const index = this.#sessionList.hitTest(event.row - this.#listLineOffset);
		if (index !== undefined) this.#sessionList.selectAndConfirm(index);
	}
}
