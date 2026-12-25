import { type Component, Input, matchesKey, type SgrMouseEvent, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import {
	readSupportThread,
	type SupportCase,
	type SupportDetail,
	type SupportFilter,
	type SupportListOutcome,
	type SupportScope,
	type SupportService,
	type SupportThread,
	supportMatchesFilter,
	watchSupportScope,
} from "../../services/xcsh-support";
import { type SupportAnalysis, SupportCaseAnalysis, type SupportModel } from "../../services/xcsh-support-analysis";
import {
	supportAnalysisLines,
	supportCaseLines,
	supportConversationLines,
} from "../../services/xcsh-support-presentation";
import {
	matchesSelectorKey,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorRow,
} from "./selector-frame";

export type SupportListAction = { caseId: string } | "scope" | "draft" | undefined;
const filters = ["all", "active", "closed"] as const;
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
	filter: SupportFilter = "all";
	selected = 0;
	offset = 0;
}

const listColumns = [
	["caseId", "ID", 13],
	["subject", "Subject", 18],
	["workspace", "Workspace", 16],
	["namespace", "Namespace", 12],
	["type", "Type", 15],
	["createdAt", "Created", 10],
	["author", "Author", 12],
	["status", "Status", 10],
	["updatedAt", "Updated", 10],
] as const;

export class SupportListComponent implements Component {
	focused = true;
	#capacity = 1;

	constructor(
		private readonly state: SupportListState,
		private readonly scope: SupportScope,
		private readonly outcome: () => SupportListOutcome | undefined,
		private readonly rows: () => number,
		private readonly done: (value: SupportListAction) => void,
		private readonly firstRows?: () => void,
	) {}

	#filtered(): SupportCase[] {
		const search = this.state.input.getValue().toLowerCase().trim().split(/\s+/).filter(Boolean);
		const outcome = this.outcome();
		if (outcome?.status !== "loaded") return [];
		return outcome.list.cases.filter(item => {
			const text = Object.values(item).join(" ").toLowerCase();
			return supportMatchesFilter(item, this.state.filter) && search.every(term => text.includes(term));
		});
	}

	render(width: number): string[] {
		const inner = selectorFrameContentWidth(width, true);
		const columns: readonly (typeof listColumns)[number][] =
			inner >= 130
				? listColumns
				: listColumns.filter(
						([key]) =>
							key === "caseId" ||
							key === "subject" ||
							key === "status" ||
							key === "updatedAt" ||
							(inner >= 103 && (key === "workspace" || key === "namespace" || key === "createdAt")),
					);
		const widths = columns.map(([key, label, length]) =>
			key === "subject" ? 0 : inner < 48 ? Math.max(label.length, key === "caseId" ? 4 : 0) : length,
		);
		widths[1] = Math.max(5, inner - widths.reduce((total, length) => total + length, 0) - columns.length * 2);
		const items = this.#filtered();
		const { state } = this;
		state.input.focused = this.focused;
		state.selected = clamp(state.selected, items.length - 1);
		const row = (item: SupportCase, index: number) =>
			selectorRow(
				columns.map(([key]) => {
					const value = item[key]?.replaceAll("\n", " ");
					return value && (key === "createdAt" || key === "updatedAt")
						? value.slice(0, 10)
						: (value ?? "Unavailable");
				}),
				widths,
				index === state.selected,
			);
		const outcome = this.outcome();
		const list = outcome?.status === "loaded" ? outcome.list : undefined;
		const status = [
			list?.tenant,
			`${this.scope} scope`,
			list ? `${items.length} of ${list.cases.length} returned` : undefined,
			list?.partial ? "Partial results" : undefined,
		]
			.filter(Boolean)
			.join(" · ");
		const empty = !outcome
			? "Loading support requests…"
			: outcome.status === "denied" || outcome.status === "failed"
				? outcome.message
				: "No cases to show.";
		const capacity = Math.max(1, this.rows() - 11 - (width < 100 ? 1 : 0));
		state.offset = clamp(state.offset, Math.max(0, items.length - capacity));
		if (state.selected < state.offset) state.offset = state.selected;
		if (state.selected >= state.offset + capacity) state.offset = state.selected - capacity + 1;
		return selectorFrame(
			width,
			this.rows(),
			"F5 Distributed Cloud Support",
			status,
			[
				tabLine(["All", "Active", "Closed"], filters.indexOf(state.filter)),
				`Search ${state.input.render(Math.max(1, inner - 7))[0] ?? ""}`,
			],
			[
				selectorRow(
					columns.map(([, label]) => label),
					widths,
					false,
					"muted",
				),
				...(!items.length
					? [selectorCompactRow(empty)]
					: items
							.slice(state.offset, state.offset + capacity)
							.map((item, index) => row(item, index + state.offset))),
			],
			[],
			!outcome
				? [selectorCancelHint("cancel")]
				: [
						`Tab: filter · Enter: open · Ctrl+S: ${this.scope === "standard" ? "admin" : "standard"} scope · Ctrl+D: draft · ${selectorCancelHint("close")}`,
					],
			{
				fullWidth: true,
				selectedBodyIndex: state.selected - state.offset + 1,
				stickyBodyRows: 1,
				onBodyViewport: rows => {
					this.#capacity = Math.max(1, rows);
					if (rows && items.length) this.firstRows?.();
				},
			},
		);
	}

	handleInput(data: string): void {
		const { state } = this;
		if (matchesSelectorKey(data, "cancel")) return this.done(undefined);
		if (!this.outcome()) return;
		if (matchesKey(data, "ctrl+s")) return this.done("scope");
		if (matchesKey(data, "ctrl+d")) return this.done("draft");
		const items = this.#filtered();
		if (matchesSelectorKey(data, "confirm")) {
			const caseId = items[state.selected]?.caseId;
			if (caseId) this.done({ caseId });
			return;
		}
		const delta = move(data, this.#capacity);
		if (delta) {
			state.selected = clamp(state.selected + delta, items.length - 1);
			return;
		}
		const backwards = matchesKey(data, "shift+tab");
		if (backwards || matchesKey(data, "tab")) {
			state.filter =
				filters[(filters.indexOf(state.filter) + (backwards ? filters.length - 1 : 1)) % filters.length]!;
		} else {
			const prior = state.input.getValue();
			state.input.handleInput(data);
			if (prior === state.input.getValue()) return;
		}
		state.selected = state.offset = 0;
	}

	routeMouse(event: SgrMouseEvent): void {
		if (event.wheel !== null && !event.release)
			this.state.selected = clamp(this.state.selected + event.wheel, this.#filtered().length - 1);
	}

	invalidate(): void {}
}

export class SupportDetailComponent implements Component {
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
			this.#thread = await readSupportThread(this.service, this.detail.case, this.#watch.signal, prior);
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
					? supportConversationLines(this.detail, this.#thread)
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
							`${index === this.#choice ? "›" : " "} ${choice.kind} ${choice.name}`,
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
					void this.#run(`${choice.kind} ${choice.name}`);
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
