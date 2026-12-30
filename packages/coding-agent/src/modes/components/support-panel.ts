import {
	type Component,
	extractSegments,
	Input,
	matchesKey,
	padding,
	type SgrMouseEvent,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import {
	readSupportThread,
	type SupportCase,
	type SupportDetail,
	type SupportFilter,
	type SupportListOutcome,
	type SupportReplyText,
	type SupportScope,
	type SupportService,
	type SupportThread,
	supportMatchesFilter,
	supportMatchesSearch,
	watchSupportScope,
} from "../../services/xcsh-support";
import {
	type SupportAnalysis,
	SupportCaseAnalysis,
	type SupportModel,
	supportTargetLabel,
} from "../../services/xcsh-support-analysis";
import {
	supportAnalysisLines,
	supportCaseLines,
	supportConversationLines,
} from "../../services/xcsh-support-presentation";
import { theme } from "../theme/theme";
import {
	matchesSelectorKey,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorFramePadding,
} from "./selector-frame";

import {
	type SortHeaderCell,
	type SupportListSortField,
	supportCaseComparators,
	supportTicketTable,
} from "./support-table";

export type SupportListAction = { caseId: string } | "scope" | "draft" | undefined;
const filters = ["all", "active", "closed"] as const;
const filterLabels = { all: "All", active: "Active", closed: "Closed" } satisfies Record<SupportFilter, string>;
const toolbarControls = ["myTickets", "status", "search"] as const;
type ToolbarControl = (typeof toolbarControls)[number];
const tabs = ["Case", "Conversation", "Analysis"] as const;

function move(data: string, step: number): number {
	if (matchesSelectorKey(data, "up")) return -1;
	if (matchesSelectorKey(data, "down")) return 1;
	if (matchesSelectorKey(data, "pageUp")) return -step;
	if (matchesSelectorKey(data, "pageDown")) return step;
	return 0;
}

function clamp(value: number, max: number): number {
	return Math.max(0, Math.min(value, max));
}

function tabLine(labels: readonly string[], selected: number): string {
	return labels.map((label, index) => (index === selected ? `[${label}]` : label)).join("  ");
}

export class SupportListState {
	readonly input = new Input();
	control: ToolbarControl = "search";
	filter: SupportFilter = "all";
	sort?: SupportListSortField;
	selected = 0;
	offset = 0;
}

interface SupportListCallbacks {
	showReplies: (item: SupportCase) => void;
	closeReplies: () => void;
	firstRows?: () => void;
}

export class SupportListComponent implements Component {
	focused = true;
	#capacity = 1;
	readonly #visibleCases = new Map<number, { item: SupportCase; index: number }>();
	#width = 0;
	#toolbar?: { row: number; cells: { control: ToolbarControl; start: number; end: number }[] };
	#filterOption?: number;
	#filterMenu?: { top: number; bottom: number; firstOption: number; start: number; end: number };
	#sortHeader?: { row: number; cells: SortHeaderCell[] };

	constructor(
		private readonly state: SupportListState,
		private readonly scope: SupportScope,
		private readonly outcome: () => SupportListOutcome | undefined,
		private readonly rows: () => number,
		private readonly done: (value: SupportListAction) => void,
		private readonly callbacks: SupportListCallbacks,
	) {}

	#filtered(): SupportCase[] {
		const search = this.state.input.getValue();
		const outcome = this.outcome();
		if (outcome?.status !== "loaded") return [];
		const items = outcome.list.cases.filter(
			item => supportMatchesFilter(item, this.state.filter) && supportMatchesSearch(item, search),
		);
		return this.state.sort ? items.sort(supportCaseComparators[this.state.sort]) : items;
	}

	render(width: number): string[] {
		const { state } = this;
		const inner = selectorFrameContentWidth(width, true);
		const items = this.#filtered();
		const { header, row, sortableCells } = supportTicketTable(items, state.filter, inner, state.sort);
		state.input.focused = this.focused && state.control === "search";
		state.selected = clamp(state.selected, items.length - 1);
		const outcome = this.outcome();
		const partial = outcome?.status === "loaded" && outcome.list.partial;
		const empty = !outcome
			? "Loading support requests…"
			: outcome.status === "denied" || outcome.status === "failed"
				? outcome.message
				: "No cases to show.";
		const footer = !outcome
			? [selectorCancelHint("cancel")]
			: [
					"←/→ or Tab: controls · Space: use control · Click header: sort",
					`Click row or Enter: show replies · Ctrl+O: open case · Ctrl+D: draft · ${selectorCancelHint("close")}`,
				];
		const height = this.rows();
		const inset = 1 + selectorFramePadding(width);
		const gap = inner >= 38 ? "  " : " ";
		const activeControl = (control: ToolbarControl, label: string) =>
			this.focused && state.control === control ? theme.selected(label) : label;
		const checkbox = this.scope === "standard" ? theme.checkbox.checked : theme.checkbox.unchecked;
		const myTickets = activeControl("myTickets", `${checkbox} My Tickets`);
		const arrow = this.#filterOption === undefined ? "▾" : "▴";
		const status = activeControl("status", `${filterLabels[state.filter]}${inner >= 36 ? " " : ""}${arrow}`);
		const myTicketsEnd = inset + visibleWidth(myTickets);
		const statusStart = myTicketsEnd + gap.length;
		const statusEnd = statusStart + visibleWidth(status);
		const searchStart = statusEnd + gap.length;
		const searchWidth = Math.max(1, inset + inner - searchStart);
		const searchPrompt = searchWidth > 8 ? "Search> " : searchWidth === 8 ? "Search>" : ">";
		const search = state.input.render(searchWidth, searchPrompt)[0] ?? "";
		const toolbar = [myTickets, status, state.input.focused ? search : Bun.stripANSI(search)].join(gap);
		const capacity = Math.max(1, height - 9 - Number(partial) - (width < 100 ? 1 : 0));
		state.offset = clamp(state.offset, Math.max(0, items.length - capacity));
		if (state.selected < state.offset) state.offset = state.selected;
		if (state.selected >= state.offset + capacity) state.offset = state.selected - capacity + 1;
		const body = [
			header,
			...(!items.length
				? [selectorCompactRow(empty)]
				: items
						.slice(state.offset, state.offset + capacity)
						.map((item, index) => row(item, index + state.offset === state.selected))),
		];
		const selected = state.selected - state.offset + 1;

		this.#width = width;
		this.#visibleCases.clear();
		this.#toolbar = undefined;
		this.#filterMenu = undefined;
		this.#sortHeader = undefined;
		const frame = selectorFrame(
			width,
			height,
			"Support Tickets",
			partial ? "Partial results" : "",
			[toolbar],
			body,
			[],
			footer,
			{
				fullWidth: true,
				selectedDetail: "none",
				selectedBodyIndex: selected,
				stickyBodyRows: 1,
				footerGap: true,
				onNavigationLine: frameRow => {
					this.#toolbar = {
						row: frameRow,
						cells: [
							{ control: "myTickets", start: inset, end: myTicketsEnd },
							{ control: "status", start: statusStart, end: statusEnd },
							{ control: "search", start: searchStart, end: inset + inner },
						],
					};
				},
				onBodyLine: (frameRow, sourceIndex) => {
					if (sourceIndex === 0) {
						this.#sortHeader = {
							row: frameRow,
							cells: sortableCells.map(cell => ({ ...cell, start: inset + cell.start, end: inset + cell.end })),
						};
						return;
					}
					const index = state.offset + sourceIndex - 1;
					const item = items[index];
					if (item) this.#visibleCases.set(frameRow, { item, index });
				},
				onBodyViewport: rows => {
					this.#capacity = Math.max(1, rows);
					if (rows && items.length) this.callbacks.firstRows?.();
				},
			},
		);
		this.#renderFilterMenu(frame, statusStart, inset + inner);
		return frame;
	}

	#renderFilterMenu(frame: string[], statusStart: number, contentEnd: number): void {
		if (this.#filterOption === undefined || !this.#toolbar) return;
		const top = this.#toolbar.row + 1;
		const width = 10;
		const availableRows = frame.length - 1 - top;
		if (availableRows < filters.length || contentEnd <= width) return;
		const framed = availableRows >= filters.length + 2;
		const start = Math.max(1, Math.min(statusStart, contentEnd - width));
		const end = start + width;
		const box = theme.boxRound;
		const border = (text: string) => theme.fg("border", text);
		const options = filters.map((filter, index) => {
			const label = filterLabels[filter].padEnd(width - 4);
			const text =
				index === this.#filterOption ? theme.selected(` ${label} `) : theme.bg("toolPendingBg", ` ${label} `);
			return border(box.vertical) + text + border(box.vertical);
		});
		const rule = box.horizontal.repeat(width - 2);
		const menu = framed
			? [border(box.topLeft + rule + box.topRight), ...options, border(box.bottomLeft + rule + box.bottomRight)]
			: options;
		this.#filterMenu = { top, bottom: top + menu.length, firstOption: top + Number(framed), start, end };
		for (const [index, line] of menu.entries()) {
			const row = top + index;
			const old = frame[row]!;
			const { before, beforeWidth, after, afterWidth } = extractSegments(old, start, end, this.#width - end, true);
			frame[row] =
				before +
				padding(start - beforeWidth) +
				"\x1b[0m" +
				line +
				"\x1b[0m" +
				after +
				padding(this.#width - end - afterWidth);
		}
	}

	handleInput(data: string): void {
		const { state } = this;
		if (matchesSelectorKey(data, "cancel")) {
			if (this.#filterOption !== undefined) this.#filterOption = undefined;
			else this.done(undefined);
			return;
		}
		if (!this.outcome()) return;
		if (matchesKey(data, "ctrl+s")) return this.done("scope");
		if (matchesKey(data, "ctrl+d")) return this.done("draft");
		const backwards = matchesKey(data, "shift+tab") || matchesKey(data, "left");
		if (backwards || matchesKey(data, "tab") || matchesKey(data, "right")) {
			const step = backwards ? toolbarControls.length - 1 : 1;
			state.control = toolbarControls[(toolbarControls.indexOf(state.control) + step) % toolbarControls.length]!;
			this.#filterOption = undefined;
			return;
		}
		const confirm = matchesSelectorKey(data, "confirm");
		const activate = confirm || matchesKey(data, "space");
		if (this.#filterOption !== undefined) {
			if (activate) return this.#applyFilter(filters[this.#filterOption]!);
			const step = move(data, 1);
			this.#filterOption = (this.#filterOption + step + filters.length) % filters.length;
			return;
		}
		if (activate && state.control === "myTickets") return this.done("scope");
		if (activate && state.control === "status") {
			this.#filterOption = filters.indexOf(state.filter);
			return;
		}
		const items = this.#filtered();
		const item = items[state.selected];
		if (matchesKey(data, "ctrl+o")) {
			if (item?.caseId) this.done({ caseId: item.caseId });
			return;
		}
		if (confirm) {
			if (item) this.callbacks.showReplies(item);
			return;
		}
		const delta = move(data, this.#capacity);
		if (delta) {
			state.control = "search";
			return this.#select(state.selected + delta, items.length);
		}
		const prior = state.input.getValue();
		state.input.handleInput(data);
		if (prior !== state.input.getValue()) {
			state.control = "search";
			this.#resetSelection();
		}
	}

	#applyFilter(filter: SupportFilter): void {
		this.#filterOption = undefined;
		if (filter === this.state.filter) return;
		this.state.filter = filter;
		this.#resetSelection();
	}

	#resetSelection(): void {
		this.callbacks.closeReplies();
		this.state.selected = this.state.offset = 0;
	}

	#select(index: number, count: number): void {
		const selection = clamp(index, count - 1);
		if (selection !== this.state.selected) this.callbacks.closeReplies();
		this.state.selected = selection;
	}

	#sortBy(field: SupportListSortField): void {
		const { state } = this;
		if (state.sort === field) return;
		const selected = this.#filtered()[state.selected];
		state.sort = field;
		state.selected = selected ? Math.max(0, this.#filtered().indexOf(selected)) : 0;
		state.offset = 0;
	}

	routeMouse(event: SgrMouseEvent): void {
		if (event.leftClick) {
			const { row, col } = event;
			const menu = this.#filterMenu;
			if (menu && row >= menu.top && row < menu.bottom && col >= menu.start && col < menu.end) {
				const filter = filters[row - menu.firstOption];
				if (filter) this.#applyFilter(filter);
				return;
			}
			const wasOpen = this.#filterOption !== undefined;
			this.#filterOption = undefined;
			const toolbar = this.#toolbar;
			if (toolbar?.row === row) {
				const cell = toolbar.cells.find(({ start, end }) => col >= start && col < end);
				if (!cell || !this.outcome()) return;
				this.state.control = cell.control;
				if (cell.control === "myTickets") return this.done("scope");
				if (cell.control === "status" && !wasOpen) this.#filterOption = filters.indexOf(this.state.filter);
				return;
			}
		}
		const header = this.#sortHeader;
		if (event.leftClick && header?.row === event.row) {
			const cell = header.cells.find(({ start, end }) => event.col >= start && event.col < end);
			if (cell) this.#sortBy(cell.field);
			return;
		}
		const row = this.#visibleCases.get(event.row);
		if (event.leftClick && row && event.col > 0 && event.col < this.#width - 1) {
			const items = this.#filtered();
			if (items[row.index] !== row.item) return;
			this.#select(row.index, items.length);
			this.callbacks.showReplies(row.item);
			return;
		}
		if (event.wheel !== null && !event.release)
			this.#select(this.state.selected + event.wheel, this.#filtered().length);
	}

	dispose(): void {
		this.callbacks.closeReplies();
	}

	invalidate(): void {}
}

export class SupportDetailComponent implements Component {
	readonly #replyText: SupportReplyText = new WeakMap();
	#thread: SupportThread = { comments: [], coverage: "loading" };
	#analysis?: SupportAnalysis;
	#job?: SupportCaseAnalysis;
	#tab = 0;
	#offsets = [0, 0, 0];
	#capacity = 1;
	#length = 0;
	#choice = 0;
	#commentsReading = false;
	#analysisReading = false;
	#watch: ReturnType<typeof watchSupportScope>;

	constructor(
		private readonly detail: SupportDetail,
		private readonly service: SupportService,
		private readonly model: SupportModel,
		isCurrent: () => boolean,
		private readonly rows: () => number,
		private readonly redraw: () => void,
		private readonly close: () => void,
	) {
		this.#watch = watchSupportScope(service, isCurrent);
		if (this.#watch.signal.aborted) queueMicrotask(close);
		else this.#watch.signal.addEventListener("abort", this.close, { once: true });
		void this.#loadComments();
	}

	async #loadComments(prior?: SupportThread) {
		this.#commentsReading = true;
		try {
			this.#thread = await readSupportThread(
				this.service,
				this.detail.case,
				this.#watch.signal,
				prior,
				this.#replyText,
			);
			this.#watch.check();
			this.redraw();
			if (!this.#job) await this.#run();
			else if (this.#analysis && this.#thread.comments.length > (prior?.comments.length ?? 0)) {
				const note = "Newly loaded comments are available in Conversation. Retry analysis to include them.";
				if (!this.#analysis.gaps.includes(note))
					this.#analysis = { ...this.#analysis, gaps: [...this.#analysis.gaps, note] };
			}
		} catch {
			if (!this.#watch.signal.aborted) {
				this.#thread = { comments: prior?.comments ?? [], coverage: "unavailable", problem: "Retry comments." };
				this.redraw();
			}
		} finally {
			this.#commentsReading = false;
			if (!this.#watch.signal.aborted) this.redraw();
		}
	}

	async #run(selection?: string, retry = false) {
		this.#analysisReading = true;
		try {
			if (!this.#job || retry)
				this.#job = new SupportCaseAnalysis(this.service, this.detail, this.#thread, this.model);
			await this.#job.run(
				this.#watch.signal,
				result => {
					this.#watch.check();
					this.#analysis = result;
					this.#choice = 0;
					this.redraw();
				},
				selection,
			);
		} catch {
			if (!this.#watch.signal.aborted) this.close();
		} finally {
			this.#analysisReading = false;
			if (!this.#watch.signal.aborted) this.redraw();
		}
	}

	render(width: number): string[] {
		const choices = this.#analysis?.choices;
		const choosing = this.#tab === 2 && !!choices?.length;
		const source =
			this.#tab === 0
				? supportCaseLines(this.detail)
				: this.#tab === 1
					? supportConversationLines(this.detail, this.#thread, this.#replyText)
					: supportAnalysisLines(this.#analysis);
		const inner = selectorFrameContentWidth(width, true);
		const content = source.flatMap(line => (line ? wrapTextWithAnsi(line, inner) : [""]));
		const status = [
			this.detail.tenant,
			`Case ${this.detail.case.caseId}`,
			this.#analysis?.stage ?? "Loading conversation",
		].join(" · ");
		const canComment =
			this.#tab === 1 &&
			!this.#commentsReading &&
			(this.#thread.next || this.#thread.coverage === "unavailable") &&
			this.detail.case.objectName;
		const canRetry = this.#tab === 2 && !this.#analysisReading && this.#analysis && !choosing;
		const footer = [
			"Tab: view · ↑/↓: scroll",
			...(canComment
				? [
						`L: ${this.#thread.problem?.startsWith("Comments request failed") || !this.#thread.next ? "retry comments" : "load older comments"}`,
					]
				: []),
			...(choosing ? ["Enter: inspect"] : []),
			...(canRetry ? ["R: retry analysis"] : []),
			selectorCancelHint("back"),
		].join(" · ");
		this.#capacity = Math.max(1, this.rows() - 10 - (width < 95 ? 1 : 0));
		this.#length = content.length;
		const offset = clamp(this.#offsets[this.#tab]!, this.#length - this.#capacity);
		this.#offsets[this.#tab] = offset;
		const display = choosing
			? [
					selectorCompactRow(source[0] ?? ""),
					...choices.map((choice, index) =>
						selectorCompactRow(
							`${index === this.#choice ? "›" : " "} ${supportTargetLabel(choice)}`,
							index === this.#choice,
						),
					),
				]
			: content.slice(offset, offset + this.#capacity).map(line => selectorCompactRow(line));
		return selectorFrame(
			width,
			this.rows(),
			"F5 Distributed Cloud Support",
			status,
			[tabLine(tabs, this.#tab)],
			display,
			[],
			[footer],
			{ fullWidth: true, selectedBodyIndex: choosing ? this.#choice + 1 : undefined },
		);
	}

	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) return this.close();
		const backwards = matchesKey(data, "shift+tab");
		if (backwards || matchesKey(data, "tab")) {
			this.#tab = (this.#tab + (backwards ? tabs.length - 1 : 1)) % tabs.length;
			return;
		}
		if (
			this.#tab === 1 &&
			!this.#commentsReading &&
			matchesKey(data, "l") &&
			this.detail.case.objectName &&
			(this.#thread.next || this.#thread.coverage === "unavailable")
		) {
			void this.#loadComments(this.#thread.next ? this.#thread : undefined);
			return;
		}
		if (this.#tab === 2 && !this.#analysisReading) {
			const choices = this.#analysis?.choices;
			if (choices?.length) {
				if (matchesSelectorKey(data, "confirm")) {
					const choice = choices[this.#choice]!;
					void this.#run(supportTargetLabel(choice));
				} else this.#choice = clamp(this.#choice + move(data, this.#capacity), choices.length - 1);
				return;
			}
			if (this.#job && matchesKey(data, "r")) {
				void this.#run(undefined, true);
				return;
			}
		}
		this.#scroll(move(data, this.#capacity));
	}

	#scroll(delta: number) {
		this.#offsets[this.#tab] = clamp(this.#offsets[this.#tab]! + delta, this.#length - this.#capacity);
	}

	routeMouse(event: SgrMouseEvent): void {
		if (event.wheel !== null && !event.release) this.#scroll(event.wheel);
	}

	dispose(): void {
		this.#watch.signal.removeEventListener("abort", this.close);
		this.#watch.dispose();
	}

	invalidate(): void {}
}
