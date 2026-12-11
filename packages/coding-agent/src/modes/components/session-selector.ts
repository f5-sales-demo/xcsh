import {
	type Component,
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
import type { SessionInfo } from "../../session/session-manager";
import { fuzzyFilter } from "../../utils/fuzzy";
import { ReviewedActionDialog } from "./reviewed-action-dialog";
import {
	matchesSelectorKey,
	type SelectorFrameLine,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorProse,
	selectorRow,
} from "./selector-frame";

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

class SessionList implements Component {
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
		this.#filteredSessions = fuzzyFilter(this.#sessions, query, session =>
			[session.id, session.title ?? "", session.cwd, session.firstMessage, session.allMessagesText, session.path]
				.filter(Boolean)
				.join(" "),
		);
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

	invalidate(): void {}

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

	renderFrameLines(width: number, showCwd = false): SelectorFrameLine[] {
		const lines: SelectorFrameLine[] = [];
		this.#hitRows = [];
		lines.push(
			selectorCompactRow(
				`Search: ${theme.nav.cursor} ${this.#searchInput.render(Math.max(1, width - 10))[0] ?? ""}`,
			),
		);
		if (this.#filteredSessions.length === 0) {
			lines.push(selectorProse(this.getQuery() ? "No matching sessions" : "No sessions in this scope", "muted"));
			return lines;
		}
		const start = Math.max(
			0,
			Math.min(this.#selectedIndex - Math.floor(this.#capacity / 2), this.#filteredSessions.length - this.#capacity),
		);
		const end = Math.min(this.#filteredSessions.length, start + this.#capacity);
		const metaWidth = Math.min(16, Math.max(9, Math.floor(width * 0.22)));
		const countWidth = Math.min(12, Math.max(7, Math.floor(width * 0.14)));
		const titleWidth = Math.max(8, width - metaWidth - countWidth - 4);
		for (let index = start; index < end; index++) {
			const session = this.#filteredSessions[index];
			const title = session.title || session.firstMessage.replace(/\s+/g, " ").trim() || "Untitled session";
			this.#hitRows[lines.length] = index;
			if (showCwd) {
				const text = Bun.stripANSI(title).replace(/\s+/g, " ").trim();
				const directory = Bun.stripANSI(session.cwd || "Unknown directory").replace(/\s+/g, " ");
				const age = formatDate(session.modified);
				const available = Math.max(0, width - age.length - 4);
				const cwdWidth = showCwd ? Math.floor(available * 0.48) : 0;
				const shortDirectory =
					visibleWidth(directory) > cwdWidth
						? `…/${directory.split(/[/\\]/).filter(Boolean).at(-1) ?? ""}`
						: directory;
				const row = selectorRow(
					showCwd ? [text, shortDirectory, age] : [text, age],
					showCwd ? [Math.max(0, available - cwdWidth - 2), cwdWidth, age.length] : [available, age.length],
					index === this.#selectedIndex,
				);
				lines.push(
					showCwd && shortDirectory !== directory
						? selectorCompactRow(row.content, row.selected, `${text} · ${directory}`, true)
						: row,
				);
				continue;
			}
			lines.push(
				selectorRow(
					[`${title} · ${session.id.slice(-8)}`, `${session.messageCount} msg`, formatDate(session.modified)],
					[titleWidth, countWidth, metaWidth],
					index === this.#selectedIndex,
				),
			);
		}
		if (start > 0 || end < this.#filteredSessions.length)
			lines.push(
				selectorCompactRow(theme.fg("muted", `${this.#selectedIndex + 1}/${this.#filteredSessions.length}`)),
			);
		return lines;
	}

	render(width: number): string[] {
		return this.renderFrameLines(width).map(line => line.content);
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
	currentCwd?: string;
	onArchive?: (session: SessionInfo, archived: boolean) => Promise<void>;
	loadTranscript?: (session: SessionInfo) => Promise<string[]>;
}

export class SessionSelectorComponent extends Container implements MouseRoutable {
	#sessionList: SessionList;
	#confirmationDialog: ReviewedActionDialog<SessionInfo> | null = null;
	#detail: SessionInfo | undefined;
	#detailAction = 0;
	#onRequestRender?: () => void;
	#listLineOffset = 0;
	#detailActionRows: number[] = [];
	#detailOffset = 0;
	#detailCapacity = 1;
	#detailLength = 0;
	#detailWidth = 0;
	#scope: "current" | "all" = "current";
	#queries = { current: "", all: "" };
	readonly #getTerminalRows: () => number;
	readonly #currentCwd: string;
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
	#preview?: { session: SessionInfo; lines: string[] };
	readonly #loadTranscript?: (session: SessionInfo) => Promise<string[]>;
	#previewOffset = 0;
	#previewPage = 1;
	#previewRows = 0;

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
		this.#currentCwd = options.currentCwd ?? sessions[0]?.cwd ?? "";
		this.#currentSessions = sessions;
		this.#allSessions = options.allSessions ?? sessions;
		this.#startup = options.startup ?? false;
		this.#scope = options.initialScope ?? "current";
		this.#onArchive = options.onArchive;
		this.#loadTranscript = options.loadTranscript;
		this.#sessionList = new SessionList(this.#visibleSessions());
		this.#sessionList.onSelect = session => {
			if (this.#startup) {
				if (this.#archived) void this.#archive(session, false);
				else this.onResume(session.path);
				return;
			}
			this.#detail = session;
			this.#detailAction = 0;
			this.#resetDetailPage();
			this.#onRequestRender?.();
		};
		this.#sessionList.onCancel = this.onCancel;
		this.#sessionList.onDeleteRequest = session => this.#showDeleteConfirmation(session);
	}

	setOnRequestRender(callback: () => void): void {
		this.#onRequestRender = callback;
	}

	#switchScope(next: "current" | "all"): void {
		if (next === this.#scope) return;
		this.#queries[this.#scope] = this.#sessionList.getQuery();
		this.#scope = next;
		this.#resetDetailPage();
		this.#sessionList.setSessions(this.#visibleSessions(), this.#queries[next]);
	}

	#resetDetailPage(): void {
		this.#detailOffset = 0;
		this.#detailLength = 0;
	}

	#pagedDetails(
		values: string[],
		width: number,
		height: number,
		reservedRows: number,
	): {
		details: string[];
		minimumRows: number;
		hint?: string;
	} {
		const wrapped = values.flatMap(value => wrapTextWithAnsi(value, width));
		if (this.#detailWidth !== width) this.#resetDetailPage();
		this.#detailWidth = width;
		this.#detailCapacity = Math.max(1, height - reservedRows);
		this.#detailLength = wrapped.length;
		const lastPageOffset =
			Math.max(0, Math.ceil(this.#detailLength / this.#detailCapacity) - 1) * this.#detailCapacity;
		this.#detailOffset = Math.min(this.#detailOffset, lastPageOffset);
		const details = wrapped.slice(this.#detailOffset, this.#detailOffset + this.#detailCapacity);
		if (this.#detailLength <= this.#detailCapacity) return { details, minimumRows: details.length };
		const first = this.#detailOffset + 1;
		const last = Math.min(this.#detailLength, this.#detailOffset + this.#detailCapacity);
		return {
			details,
			minimumRows: this.#detailCapacity,
			hint: `${selectorKeys("pageUp")}/${selectorKeys("pageDown")}: details ${first}–${last} of ${this.#detailLength}`,
		};
	}

	#pageDetails(direction: -1 | 1): boolean {
		if (this.#detailLength <= this.#detailCapacity) return false;
		const lastPageOffset =
			Math.max(0, Math.ceil(this.#detailLength / this.#detailCapacity) - 1) * this.#detailCapacity;
		this.#detailOffset = Math.max(0, Math.min(lastPageOffset, this.#detailOffset + direction * this.#detailCapacity));
		this.#onRequestRender?.();
		return true;
	}

	override render(width: number): string[] {
		if (this.#confirmationDialog) return this.#confirmationDialog.render(width);
		const inner = selectorFrameContentWidth(width);
		const height = this.#getTerminalRows();
		if (this.#startup) return this.#renderStartup(width, height);
		if (this.#detail) {
			const session = this.#detail;
			const actions = ["Resume this session", "Delete this session"];
			const page = this.#pagedDetails(
				[
					`Title: ${session.title || "Untitled session"}`,
					`Identity: ${session.id}`,
					`Working directory: ${session.cwd || "Unknown"}`,
					`Session file: ${session.path}`,
					`Parent: ${session.parentSessionPath ?? "None"}`,
					`Modified: ${session.modified.toISOString()}`,
					`Messages: ${session.messageCount}`,
					`First message: ${session.firstMessage || "No message text"}`,
				],
				inner,
				height,
				12,
			);
			const lines = selectorFrame(
				width,
				height,
				"Session details",
				"Review the complete saved-session details before choosing an action.",
				[],
				actions.map((label, index) => selectorRow([label], [inner - 2], index === this.#detailAction)),
				page.details,
				[...(page.hint ? [page.hint] : []), selectorCancelHint("back")],
				{ minimumDetailRows: page.minimumRows, selectedBodyIndex: this.#detailAction },
			);
			this.#detailActionRows = actions.map(label => lines.findIndex(line => Bun.stripANSI(line).includes(label)));
			return lines;
		}
		const list = this.#sessionList.renderFrameLines(inner, this.#scope === "all");
		const selected = this.#sessionList.selected();
		const page = this.#pagedDetails(
			selected
				? [
						`Title: ${selected.title || "Untitled session"}`,
						`Identity: ${selected.id}`,
						`Working directory: ${selected.cwd || "Unknown"}`,
						`Session file: ${selected.path}`,
						`First message: ${selected.firstMessage || "No message text"}`,
					]
				: [],
			inner,
			height,
			15,
		);
		const tabs = `[${this.#scope === "current" ? "Current" : "current"} (${this.#currentSessions.length})]  [${this.#scope === "all" ? "All" : "all"} (${this.#allSessions.length})]`;
		const lines = selectorFrame(
			width,
			height,
			"Sessions",
			this.#scope === "current"
				? `Current directory · ${this.#currentCwd || "unknown"}`
				: "All saved session directories",
			[theme.fg("muted", tabs)],
			list,
			page.details,
			[
				"Tab/Shift+Tab: scope",
				"Del: review deletion",
				selectorCancelHint(this.#sessionList.getQuery() ? "clear search" : "back"),
				...(page.hint
					? [page.hint]
					: list.length >= Math.max(1, height - 10)
						? [`${selectorKeys("pageUp")}/${selectorKeys("pageDown")}: page`]
						: []),
			],
			{
				minimumDetailRows: page.minimumRows,
				selectedDetail: "provided",
			},
		);
		this.#listLineOffset = lines.findIndex(line => Bun.stripANSI(line).includes("Search:"));
		return lines;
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

	#renderStartup(width: number, height: number): string[] {
		const fit = (line: string) => truncateToWidth(line, width);
		const footer = (parts: string[]) => ` ${parts.join("   ")}`;
		if (this.#preview) {
			const { session, lines: transcript } = this.#preview;
			const title = sessionPickerText(session.title || session.firstMessage);
			const wrapped = transcript.flatMap(line => wrapTextWithAnsi(sessionPickerText(line), Math.max(1, width - 4)));
			this.#previewPage = Math.max(1, height - 5);
			this.#previewRows = wrapped.length;
			this.#previewOffset = Math.min(this.#previewOffset, Math.max(0, wrapped.length - this.#previewPage));
			const lines = wrapped.slice(this.#previewOffset, this.#previewOffset + this.#previewPage);
			return [
				theme.bold(` ${title}`),
				"",
				...lines.map(line => `  ${line}`),
				...Array(Math.max(0, this.#previewPage - lines.length)).fill(""),
				theme.fg("border", "─".repeat(width)),
				theme.fg("muted", footer(["Enter: resume", "Esc: back", "↑/↓: scroll"])),
				"",
			]
				.slice(0, height)
				.map(fit);
		}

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
		const resume = `${selectorKeys("confirm")}: ${this.#archived ? "restore" : "resume"}`;
		const cancel = selectorCancelHint(query ? "clear search" : "start fresh");
		const archive = this.#onArchive && !this.#archived ? ["⌃A: archive"] : [];
		const primary = [resume, ...archive, cancel, "⌃C: quit", "Tab: focus"];
		const secondary = [`⌃O: ${this.#roomy ? "dense" : "comfy"}`, "⌃T: preview", "⌃E: expand", "↑/↓: browse"];
		const option = "←/→: change option";
		const hints =
			visibleWidth(footer(primary)) <= width
				? [primary, secondary, [option, ...(this.onDelete ? ["Del: review deletion"] : [])]]
				: [
						[resume, cancel],
						["⌃C: quit", "Tab: focus", ...archive],
						[`⌃O ${this.#roomy ? "dense" : "comfy"}`, "⌃T preview", "⌃E expand"],
					];
		return [
			...chrome,
			...rows.slice(0, listRows),
			...Array(Math.max(0, listRows - rows.length)).fill(""),
			theme.fg("border", divider),
			...hints.map(parts => theme.fg("muted", footer(parts))),
		]
			.slice(0, height)
			.map(fit);
	}

	#handleStartupNavigation(data: string): boolean {
		if (this.#preview) {
			if (matchesSelectorKey(data, "cancel") || matchesKey(data, "ctrl+t")) this.#preview = undefined;
			else if (matchesSelectorKey(data, "confirm")) {
				if (this.#archived) void this.#archive(this.#preview.session, false);
				else this.onResume(this.#preview.session.path);
			} else if (matchesSelectorKey(data, "up")) this.#previewOffset = Math.max(0, this.#previewOffset - 1);
			else if (matchesSelectorKey(data, "down")) this.#previewOffset++;
			else if (matchesSelectorKey(data, "pageUp"))
				this.#previewOffset = Math.max(0, this.#previewOffset - this.#previewPage);
			else if (matchesSelectorKey(data, "pageDown")) this.#previewOffset += this.#previewPage;
			else if (matchesKey(data, "home")) this.#previewOffset = 0;
			else if (matchesKey(data, "end")) this.#previewOffset = this.#previewRows;
			return true;
		}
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
		const preview = {
			session,
			lines: [this.#loadTranscript ? "Loading transcript…" : session.allMessagesText || session.firstMessage],
		};
		this.#preview = preview;
		this.#previewOffset = 0;
		if (!this.#loadTranscript) return;
		void this.#loadTranscript(session).then(
			lines => {
				if (this.#preview !== preview) return;
				preview.lines = lines.length ? lines : ["No transcript messages"];
				this.#onRequestRender?.();
			},
			error => {
				if (this.#preview !== preview) return;
				preview.lines = [error instanceof Error ? error.message : String(error)];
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
				"Permanently removes this saved conversation and its artifacts. If it is active, a new saved session is created before deletion. This cannot be undone.",
		};
		this.#confirmationDialog = new ReviewedActionDialog(
			"session deletion",
			{
				review,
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
					if (this.#detail?.path === session.path) this.#detail = undefined;
				}
				this.#confirmationDialog = null;
				this.#onRequestRender?.();
			},
			() => this.#onRequestRender?.(),
			this.#getTerminalRows,
		);
	}

	handleInput(data: string): void {
		if (this.#startup && matchesKey(data, "ctrl+c")) {
			this.onExit();
			return;
		}
		if (this.#confirmationDialog) {
			this.#confirmationDialog.handleInput(data);
			return;
		}
		if (this.#startup && this.#archivePending) return;
		if (this.#startup && this.#handleStartupNavigation(data)) return;
		if (this.#detail) {
			if (matchesSelectorKey(data, "pageUp") && this.#pageDetails(-1)) return;
			if (matchesSelectorKey(data, "pageDown") && this.#pageDetails(1)) return;
			if (matchesSelectorKey(data, "cancel")) {
				this.#detail = undefined;
				this.#resetDetailPage();
			} else if (matchesSelectorKey(data, "up") || matchesSelectorKey(data, "down"))
				this.#detailAction = 1 - this.#detailAction;
			else if (matchesSelectorKey(data, "confirm")) {
				if (this.#detailAction === 0) this.onResume(this.#detail.path);
				else this.#showDeleteConfirmation(this.#detail);
			}
			return;
		}
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			this.#switchScope(this.#scope === "current" ? "all" : "current");
			return;
		}
		if (matchesSelectorKey(data, "pageUp") && this.#pageDetails(-1)) return;
		if (matchesSelectorKey(data, "pageDown") && this.#pageDetails(1)) return;
		const selectedPath = this.#sessionList.selected()?.path;
		this.#sessionList.handleInput(data);
		if (this.#sessionList.selected()?.path !== selectedPath) this.#resetDetailPage();
	}

	routeMouse(event: SgrMouseEvent, _line: number, _col: number): void {
		if (this.#confirmationDialog || this.#preview) return;
		if (this.#detail) {
			const index = this.#detailActionRows.indexOf(event.row);
			if (event.leftClick && index >= 0) {
				this.#detailAction = index;
				this.handleInput("\n");
			}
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

	getSessionList(): SessionList {
		return this.#sessionList;
	}
}
