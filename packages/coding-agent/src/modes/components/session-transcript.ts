import {
	forwardsTerminalCopyShortcut,
	Input,
	matchesKey,
	type SgrMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import type { ResumeTranscriptMessage } from "../../session/session-manager";
import { copyToClipboardWithDelivery } from "../../utils/clipboard";
import { theme } from "../theme/theme";
import { matchesSelectorKey } from "./selector-frame";
import { safeToolText } from "./tool-evidence";
import { findTranscriptRanges, type TranscriptRange, TranscriptSelection } from "./transcript-selection";

interface TranscriptRow {
	text: string;
	prefix?: string;
	after?: string;
	prompt?: number;
}

function safeText(text: string): string {
	return safeToolText(text);
}

/** Read-only navigation over the selected session. Offsets refer to rendered terminal rows. */
export class SessionTranscript {
	#messages: ResumeTranscriptMessage[] = [];
	#rows: TranscriptRow[] = [];
	#lines: string[] = [];
	#metadata = new Map<number, { start: number; text: string; after: string }>();
	#width = 0;
	#page = 1;
	#offset = 0;
	#prompt?: number;
	#selection: TranscriptSelection;
	#find = new Input();
	#search: "editing" | "reading" | undefined;
	#match?: TranscriptRange;
	#beforeFind = 0;

	constructor(
		private status: string,
		private readonly close: () => void,
		requestRender: () => void,
	) {
		this.#selection = new TranscriptSelection({
			copyOnRelease: !forwardsTerminalCopyShortcut(),
			copy: copyToClipboardWithDelivery,
			requestRender,
		});
	}

	setMessages(messages: ResumeTranscriptMessage[]): void {
		this.#messages = messages;
		this.#width = 0;
		this.status = messages.length ? "" : "No transcript messages";
	}

	setStatus(status: string): void {
		this.status = status;
	}

	#layout(width: number): void {
		if (this.#width === width) return;
		this.#width = width;
		this.#rows = this.#messages.flatMap((message, index) => {
			const prefix = message.role === "user" ? theme.nav.cursor : "•";
			const rows = safeText(message.text)
				.split("\n")
				.flatMap(line => {
					let end = 0;
					const wrapped = wrapTextWithAnsi(line, Math.max(1, width - 4));
					return wrapped.map((text, row): TranscriptRow => {
						const at = line.indexOf(text, end);
						const endOfPiece = at < 0 ? end : at + text.length;
						const next = wrapped[row + 1];
						const atNext = next === undefined ? -1 : line.indexOf(next, endOfPiece);
						end = endOfPiece;
						return { text, after: next === undefined ? "\n" : atNext < 0 ? " " : line.slice(end, atNext) };
					});
				});
			if (rows[0]) {
				rows[0].prefix = `${prefix} `;
				if (message.role === "user") rows[0].prompt = index;
			}
			return [...rows, { text: "" }];
		});
		this.#lines = this.#rows.map(row => ` ${row.prefix ?? "  "}${row.text}`);
		this.#metadata = new Map(
			this.#rows.map((row, index) => [
				index,
				{ start: 1 + visibleWidth(row.prefix ?? "  "), text: row.text, after: row.after ?? "\n" },
			]),
		);
		this.#match = undefined;
		this.#selection.reset();
	}

	render(width: number, height: number): string[] {
		this.#layout(width);
		const heading = " TRANSCRIPT ";
		const footer = [...this.#footer(), ""];
		this.#page = Math.max(0, height - footer.length - 2);
		if (this.#prompt !== undefined) this.#reveal(this.#rows.findIndex(row => row.prompt === this.#prompt));
		this.#offset = Math.max(0, Math.min(this.#offset, this.#rows.length - Math.max(1, this.#page)));
		const visible = this.#lines.slice(this.#offset, this.#offset + this.#page);
		const rows = this.#selection.paint(
			visible,
			{
				lines: this.#lines,
				rows: this.#metadata,
				sourceTop: this.#offset,
				screenRow: 2,
				visible: visible.length,
				width,
				height,
			},
			this.#match,
		);
		if (this.#prompt !== undefined) {
			const row = this.#rows.findIndex(row => row.prompt === this.#prompt) - this.#offset;
			if (row >= 0 && row < rows.length) rows[row] = theme.inverse(theme.fg("accent", rows[row]!));
		}
		if (!rows.length && this.status && this.#page) rows.push(` ${safeText(this.status)}`);
		// Refresh the readability evidence when changing this transcript truncation.
		return [
			theme.bold(theme.fg("border", heading + "─".repeat(Math.max(0, width - heading.length)))),
			"",
			...rows,
			...Array(Math.max(0, this.#page - rows.length)).fill(""),
			...footer.map(line => theme.fg("muted", ` ${line}`)),
		]
			.slice(0, height)
			.map(line => truncateToWidth(line, width));
	}

	#footer(): string[] {
		if (this.#search === "editing") {
			const query = this.#find.getValue();
			return [
				`Find: ${safeText(query)}`,
				query && this.#match === undefined ? "No matches" : "ctrl+p older · ctrl+n newer",
				"enter accept · esc cancel",
			];
		}
		if (this.#search === "reading")
			return ["Find · ctrl+p older · ctrl+n newer", "f3 edit · esc return · q close", ""];
		if (this.#prompt !== undefined) return ["Browse prompts", "↑/↓ choose · enter jump", "esc back · q close"];
		if (this.#selection.active)
			return ["Select transcript", "↑/↓ move · v mark · y copy · esc clear", "q close · / find"];
		return ["⌃space select", "↑/↓ scroll · pgup/pgdn page · home/end", "q close · f3 find · esc browse prompts"];
	}

	#reveal(row: number): void {
		if (row < 0) return;
		this.#offset = Math.min(Math.max(this.#offset, row - Math.max(1, this.#page) + 1), row);
	}

	#findMatch(direction: -1 | 1, start: number): void {
		const ranges = findTranscriptRanges({ lines: this.#lines, rows: this.#metadata }, this.#find.getValue());
		this.#match =
			direction === 1
				? ranges.find(range => range.anchor.row >= start)
				: ranges.findLast(range => range.anchor.row <= start);
		if (this.#match) this.#reveal(this.#match.anchor.row);
	}

	#startFind(): void {
		if (this.#search === undefined) this.#beforeFind = this.#offset;
		this.#find.setValue(this.#find.getValue());
		this.#search = "editing";
	}

	#exitFind(): void {
		this.#search = undefined;
		this.#match = undefined;
		this.#offset = this.#beforeFind;
	}

	handleInput(data: string): void {
		const enter = matchesSelectorKey(data, "confirm");
		const escaped = matchesKey(data, "escape");
		const up = matchesKey(data, "up");
		const down = matchesKey(data, "down");
		if (this.#search === "editing") {
			if (escaped || matchesKey(data, "ctrl+c")) this.#exitFind();
			else if (enter) this.#search = "reading";
			else if (matchesKey(data, "ctrl+p")) this.#findMatch(-1, (this.#match?.anchor.row ?? this.#offset) - 1);
			else if (matchesKey(data, "ctrl+n")) this.#findMatch(1, (this.#match?.anchor.row ?? this.#offset) + 1);
			else {
				this.#find.handleInput(data);
				this.#findMatch(1, 0);
			}
			return;
		}
		if (matchesKey(data, "q") || matchesKey(data, "ctrl+c") || matchesKey(data, "ctrl+t")) {
			this.close();
			return;
		}
		if (matchesKey(data, "f3") || matchesKey(data, "/")) {
			this.#startFind();
			return;
		}
		if (this.#search === "reading" && escaped) {
			this.#exitFind();
			return;
		}
		if (this.#search === "reading" && matchesKey(data, "ctrl+p")) {
			this.#findMatch(-1, (this.#match?.anchor.row ?? this.#offset) - 1);
			return;
		}
		if (this.#search === "reading" && matchesKey(data, "ctrl+n")) {
			this.#findMatch(1, (this.#match?.anchor.row ?? this.#offset) + 1);
			return;
		}
		if (this.#prompt !== undefined) {
			if (enter) this.#reveal(this.#rows.findIndex(row => row.prompt === this.#prompt));
			if (escaped || enter) this.#prompt = undefined;
			else if (up || down) {
				const prompts = this.#rows.flatMap(row => (row.prompt === undefined ? [] : [row.prompt]));
				const index = prompts.indexOf(this.#prompt);
				this.#prompt = prompts[Math.max(0, Math.min(prompts.length - 1, index + (up ? -1 : 1)))];
			}
			return;
		}
		if (matchesKey(data, "ctrl+space") || data === "\x00") {
			this.#selection.start(this.#match?.anchor);
			return;
		}
		if (
			this.#selection.handleKey(
				data,
				row => this.#reveal(row),
				() => {
					this.#offset = Math.max(0, this.#rows.length - this.#page);
				},
			)
		)
			return;
		if (escaped) {
			this.#prompt =
				this.#rows.slice(this.#offset).find(row => row.prompt !== undefined)?.prompt ??
				this.#rows.findLast(row => row.prompt !== undefined)?.prompt;
			return;
		}

		const row = this.#offset;
		let next = row;
		if (up || matchesKey(data, "k")) next--;
		else if (down || matchesKey(data, "j")) next++;
		else if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+b") || matchesKey(data, "shift+space"))
			next -= this.#page;
		else if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+f") || matchesKey(data, "space"))
			next += this.#page;
		else if (matchesKey(data, "ctrl+u")) next -= Math.ceil(this.#page / 2);
		else if (matchesKey(data, "ctrl+d")) next += Math.ceil(this.#page / 2);
		else if (matchesKey(data, "home")) next = 0;
		else if (matchesKey(data, "end")) next = this.#rows.length - 1;
		next = Math.max(0, Math.min(next, this.#rows.length - 1));
		this.#offset = next;
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		if (event.wheel !== null) {
			this.#selection.clear();
			this.#offset = Math.max(0, this.#offset + event.wheel * 3);
		} else this.#selection.routeMouse(event, { row: row - 2, col });
	}
}
