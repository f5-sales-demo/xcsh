import { Input, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import type { ResumeTranscriptMessage } from "../../session/session-manager";
import { theme } from "../theme/theme";
import { matchesSelectorKey } from "./selector-frame";

interface TranscriptRow {
	text: string;
	prompt?: number;
}

function safeText(text: string): string {
	return Bun.stripANSI(text).replace(/[^\S\n\t]|\p{Cc}/gu, char => (char === "\n" || char === "\t" ? char : " "));
}

/** Read-only navigation over the selected session. Offsets refer to rendered terminal rows. */
export class SessionTranscript {
	#messages: ResumeTranscriptMessage[] = [];
	#rows: TranscriptRow[] = [];
	#width = 0;
	#page = 1;
	#offset = 0;
	#prompt?: number;
	#cursor?: number;
	#anchor?: number;
	#find = new Input();
	#search: "editing" | "reading" | undefined;
	#match?: number;
	#beforeFind = 0;

	constructor(
		private status: string,
		private readonly close: () => void,
	) {}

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
			const lines = safeText(message.text)
				.split("\n")
				.flatMap(line => wrapTextWithAnsi(line, Math.max(1, width - 4)));
			return [
				...lines.map(
					(text, line): TranscriptRow => ({
						text: line === 0 ? `${message.role === "user" ? theme.nav.cursor : "•"} ${text}` : `  ${text}`,
						prompt: message.role === "user" && line === 0 ? index : undefined,
					}),
				),
				{ text: "" },
			];
		});
		this.#match = undefined;
		this.#anchor = undefined;
	}

	render(width: number, height: number): string[] {
		this.#layout(width);
		const heading = " TRANSCRIPT ";
		const footer = [...this.#footer(), ""];
		this.#page = Math.max(0, height - footer.length - 2);
		if (this.#prompt !== undefined) this.#reveal(this.#rows.findIndex(row => row.prompt === this.#prompt));
		if (this.#cursor !== undefined) this.#reveal(this.#cursor);
		this.#offset = Math.max(0, Math.min(this.#offset, this.#rows.length - Math.max(1, this.#page)));
		const rows = this.#rows.slice(this.#offset, this.#offset + this.#page).map((row, index) => {
			const position = this.#offset + index;
			const marked =
				this.#cursor !== undefined &&
				this.#anchor !== undefined &&
				position >= Math.min(this.#cursor, this.#anchor) &&
				position <= Math.max(this.#cursor, this.#anchor);
			const text = ` ${row.text}`;
			return marked ||
				this.#cursor === position ||
				this.#match === position ||
				(this.#prompt !== undefined && row.prompt === this.#prompt)
				? theme.inverse(theme.fg("accent", text))
				: text;
		});
		if (!rows.length && this.status && this.#page) rows.push(` ${safeText(this.status)}`);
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
		if (this.#cursor !== undefined) return ["Select transcript", "↑/↓ move · v mark · esc clear", "q close · / find"];
		return ["⌃space select", "↑/↓ scroll · pgup/pgdn page · home/end", "q close · f3 find · esc browse prompts"];
	}

	#reveal(row: number): void {
		if (row < 0) return;
		this.#offset = Math.min(Math.max(this.#offset, row - Math.max(1, this.#page) + 1), row);
	}

	#findMatch(direction: -1 | 1, start: number): void {
		const query = this.#find.getValue().trim().toLowerCase();
		this.#match = undefined;
		if (!query) return;
		for (let row = start; row >= 0 && row < this.#rows.length; row += direction) {
			if (this.#rows[row].text.toLowerCase().includes(query)) {
				this.#match = row;
				this.#reveal(row);
				return;
			}
		}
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
			else if (matchesKey(data, "ctrl+p")) this.#findMatch(-1, (this.#match ?? this.#offset) - 1);
			else if (matchesKey(data, "ctrl+n")) this.#findMatch(1, (this.#match ?? this.#offset) + 1);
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
			this.#findMatch(-1, (this.#match ?? this.#offset) - 1);
			return;
		}
		if (this.#search === "reading" && matchesKey(data, "ctrl+n")) {
			this.#findMatch(1, (this.#match ?? this.#offset) + 1);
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
		if (escaped) {
			if (this.#cursor !== undefined) {
				if (this.#anchor !== undefined) this.#anchor = undefined;
				else this.#cursor = undefined;
			} else {
				this.#prompt =
					this.#rows.slice(this.#offset).find(row => row.prompt !== undefined)?.prompt ??
					this.#rows.findLast(row => row.prompt !== undefined)?.prompt;
			}
			return;
		}
		if (matchesKey(data, "ctrl+space") || data === "\x00") {
			this.#cursor = this.#offset;
			this.#anchor = this.#cursor;
			return;
		}
		if (this.#cursor !== undefined && (matchesKey(data, "v") || matchesKey(data, "space"))) {
			this.#anchor = this.#anchor === undefined ? this.#cursor : undefined;
			return;
		}
		if (this.#cursor !== undefined && enter) {
			this.#cursor = undefined;
			this.#anchor = undefined;
			return;
		}

		const row = this.#cursor ?? this.#offset;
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
		if (this.#cursor !== undefined) this.#cursor = next;
		else this.#offset = next;
	}
}
