import { type Component, Editor, isKeyRelease, isKeyRepeat, matchesKey, type TUI } from "@f5-sales-demo/pi-tui";
import { formatKeyHint, type KeybindingsManager } from "../../config/keybindings";
import { getEditorTheme } from "../theme/theme";
import {
	matchesSelectorKey,
	SelectorDetailPager,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorRow,
} from "./selector-frame";

export interface AsyncQuestionDraft {
	title: string;
	text: string;
	selected: number;
}

/** A question view inside the composer. The underlying prompt stays mounted. */
export class AsyncQuestionComponent implements Component {
	#editor = new Editor(getEditorTheme());
	#details = new SelectorDetailPager();
	#selected: number;
	#submissionFailed = false;

	constructor(
		private readonly tui: TUI,
		private readonly keybindings: KeybindingsManager,
		private readonly title: string,
		private readonly options: readonly string[],
		draft: AsyncQuestionDraft | undefined,
		private readonly saveDraft: (draft: AsyncQuestionDraft) => void,
		private readonly actions: {
			answer(answer: string): boolean;
			skip(): void;
			interrupt(): void;
			navigate(forward: boolean): void;
		},
	) {
		this.#selected = draft?.selected ?? 0;
		this.#editor.disableSubmit = true;
		this.#editor.setBorderVisible(false);
		this.#editor.setText(draft?.text ?? "");
		this.#editor.onChange = () => this.#save();
	}

	get #editing(): boolean {
		return this.#selected === this.options.length;
	}

	#save(): void {
		this.saveDraft({ title: this.title, text: this.#editor.getExpandedText(), selected: this.#selected });
	}

	#select(index: number): void {
		this.#selected = index;
		this.#save();
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (this.#editor.isHandlingPaste(data)) {
			this.#select(this.options.length);
			this.#editor.handleInput(data);
		} else if (matchesKey(data, "ctrl+5") || matchesKey(data, "ctrl+]")) {
			if (!isKeyRepeat(data)) this.actions.skip();
		} else if (this.keybindings.matches(data, "app.question.next")) {
			if (!isKeyRepeat(data)) this.actions.navigate(true);
		} else if (this.keybindings.matches(data, "app.question.previous")) {
			if (!isKeyRepeat(data)) this.actions.navigate(false);
		} else if (matchesKey(data, "escape")) {
			this.actions.interrupt();
		} else if (matchesKey(data, "ctrl+c")) {
			if (this.#editing && this.#editor.getText()) this.#editor.setText("");
			else this.actions.interrupt();
		} else if (matchesSelectorKey(data, "confirm") || matchesKey(data, "tab")) {
			if (isKeyRepeat(data)) return;
			const answer = this.#editing ? this.#editor.getExpandedText() : this.options[this.#selected];
			if (answer?.trim()) this.#submissionFailed = !this.actions.answer(answer);
		} else if (matchesSelectorKey(data, "pageUp") && this.#details.page(-1)) {
			// The detail pager handles long questions and choices.
		} else if (matchesSelectorKey(data, "pageDown") && this.#details.page(1)) {
			// The detail pager handles long questions and choices.
		} else if (this.options.length && (matchesSelectorKey(data, "up") || matchesSelectorKey(data, "down"))) {
			const count = this.options.length + 1;
			const change = matchesSelectorKey(data, "up") ? -1 : 1;
			this.#select((this.#selected + change + count) % count);
		} else if (!this.#editing && /^[1-9]$/.test(data) && Number(data) <= this.options.length) {
			this.#select(Number(data) - 1);
		} else {
			this.#select(this.options.length);
			this.#editor.handleInput(data);
		}
		this.tui.requestRender();
	}

	render(width: number, focused = false): string[] {
		const rows = this.tui.terminal.rows || 24;
		const inner = selectorFrameContentWidth(width);
		this.#editor.focused = focused;
		this.#editor.setMaxHeight(Math.max(1, Math.floor(rows / 4)));
		const choices = [...this.options.map((option, index) => `${index + 1}. ${option}`), "Other · type your answer"];
		const body = this.options.length
			? choices.map((label, index) => selectorRow([label], [inner - 2], index === this.#selected))
			: [];
		const selected = body[this.#selected];
		const details = this.#details.render(
			[this.title, ...(selected?.truncated ? [selected.fullDetail] : [])],
			inner,
			Math.max(2, Math.floor(rows / 4)),
		);
		const next = this.keybindings.getKeys("app.question.next")[0];
		const previous = this.keybindings.getKeys("app.question.previous")[0];
		const navigation = [next && `${formatKeyHint(next)}: next`, previous && `${formatKeyHint(previous)}: back`]
			.filter(Boolean)
			.join(" · ");
		return selectorFrame(
			width,
			rows,
			"Answer question",
			"Work continues while you answer",
			[],
			body,
			[...details, ...(this.#editing ? this.#editor.render(inner) : [])],
			[
				`${selectorKeys("confirm")}: submit · Tab: queue · Ctrl+5: skip · Esc: interrupt`,
				navigation,
				...this.#details.hint,
				...(this.#submissionFailed ? ["Answer was not accepted. Try again."] : []),
			],
			{ selectedBodyIndex: this.#selected, selectedDetail: "provided" },
		);
	}

	invalidate(): void {
		this.#editor.invalidate();
	}
}
