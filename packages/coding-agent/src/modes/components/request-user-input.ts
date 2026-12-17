import {
	type Component,
	Editor,
	getKeybindings,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { formatKeyHints } from "../../config/keybindings";
import { INPUT_COPY, type InputQuestion, type InputResponse } from "../../shared-interactions/contract";
import { QuestionForm } from "../../shared-interactions/question-form";
import { getEditorTheme, theme } from "../theme/theme";
import { matchesAppInterrupt } from "../utils/keybinding-matchers";
import { keyHint, rawKeyHint } from "./keybinding-hints";
import {
	matchesSelectorKey,
	type SelectorFrameLine,
	selectorCancelHint,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorProse,
	selectorRow,
} from "./selector-frame";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function maskedEditorLines(text: string, width: number): string[] {
	const masked = text
		.split("\n")
		.map(line => [...graphemes.segment(line)].map(() => "*").join(""))
		.join("\n");
	return masked.split("\n").flatMap(line => wrapTextWithAnsi(line, Math.max(1, width)));
}

function readOnlyTextLines(text: string, width: number): string[] {
	return text.split("\n").flatMap(line => wrapTextWithAnsi(line, Math.max(1, width)));
}

/** Uses the ordinary multiline composer; form state stays local until explicit submission. */
export class RequestUserInputComponent implements Component {
	readonly form: QuestionForm;
	#editor = new Editor(getEditorTheme());
	#confirmation = 0;
	#promptOffset = 0;
	#promptPageSize = 0;
	#closed = false;
	#abort: () => void;
	#timer?: ReturnType<typeof setInterval>;
	constructor(
		private readonly tui: TUI,
		questions: readonly InputQuestion[],
		private readonly done: (value: InputResponse | undefined) => void,
		private readonly signal: AbortSignal,
		blocking = true,
	) {
		this.form = new QuestionForm(questions, blocking);
		if (!blocking) {
			this.#timer = setInterval(() => {
				const response = this.form.tick(Date.now());
				if (response) this.#finish(response);
				else this.tui.requestRender();
			}, 1000);
			this.#timer.unref?.();
		}
		this.#editor.disableSubmit = true;
		this.#editor.setBorderVisible(false);
		this.#editor.onChange = text => this.form.editNotes(text);
		this.#abort = () => this.#finish(undefined);
		signal.addEventListener("abort", this.#abort, { once: true });
		if (signal.aborted) queueMicrotask(this.#abort);
	}
	#finish(value: InputResponse | undefined): void {
		if (this.#closed) return;
		this.#closed = true;
		if (this.#timer) clearInterval(this.#timer);
		this.done(value);
	}
	dispose(): void {
		if (this.#timer) clearInterval(this.#timer);
		this.signal.removeEventListener("abort", this.#abort);
		this.#closed = true;
	}
	invalidate(): void {
		this.#editor.invalidate();
	}
	render(width: number): string[] {
		const height = this.tui.terminal.rows || 24;
		const inner = selectorFrameContentWidth(width);
		if (this.form.confirming) {
			const body: SelectorFrameLine[] = [
				selectorRow([`1. ${INPUT_COPY.proceed}`], [inner - 2], this.#confirmation === 0),
				selectorRow([`2. ${INPUT_COPY.back}`], [inner - 2], this.#confirmation === 1),
				selectorProse(theme.fg("muted", `   ${INPUT_COPY.backDescription}`)),
			];
			return selectorFrame(
				width,
				height,
				"Submit answers?",
				`${this.form.unanswered} unanswered ${this.form.unanswered === 1 ? "question" : "questions"}`,
				[],
				body,
				[],
				[
					`${selectorKeys("up")}/${selectorKeys("down")} move · ${keyHint("tui.select.confirm", "choose")} · ${selectorCancelHint("return")}`,
				],
			);
		}
		const { header, question, options } = this.form.question;
		const formOptions = this.form.options;
		const body: SelectorFrameLine[] = [];
		let selectedBodyIndex: number | undefined;
		let selectedBodyEndIndex: number | undefined;
		for (const [index, option] of formOptions.entries()) {
			const highlighted = index === this.form.draft.highlighted;
			if (highlighted) selectedBodyIndex = body.length;
			const committed = highlighted && this.form.draft.committed;
			body.push(
				selectorRow(
					[`${theme.symbol(committed ? "checkbox.checked" : "checkbox.unchecked")} ${index + 1}. ${option.label}`],
					[inner - 2],
					highlighted,
				),
			);
			if (index < (options?.length ?? 0) && option.description.trim())
				body.push(
					...readOnlyTextLines(option.description, inner - 3).map(content =>
						selectorProse(theme.fg("muted", `   ${content}`)),
					),
				);
			if (highlighted) selectedBodyEndIndex = body.length - 1;
		}
		const notesVisible = this.form.notesVisible;
		const hasOptions = formOptions.length > 0;
		const keybindings = getKeybindings();
		const submitLabel =
			this.form.index === this.form.questions.length - 1 && this.form.questions.length > 1 ? "submit all" : "submit";
		const footer = [
			[
				...(hasOptions && !notesVisible
					? [rawKeyHint(`1–${Math.min(9, formOptions.length)}`, "answer"), rawKeyHint("Space", "commit")]
					: []),
				...(hasOptions
					? [
							rawKeyHint(
								formatKeyHints(keybindings.getKeys("tui.input.tab")),
								notesVisible ? "clear notes" : "notes",
							),
						]
					: []),
				keyHint("tui.select.confirm", submitLabel),
				...(this.form.questions.length > 1 && !notesVisible ? [rawKeyHint("←/→", "question")] : []),
				notesVisible
					? rawKeyHint(formatKeyHints(keybindings.getKeys("app.interrupt")), "interrupt")
					: selectorCancelHint("interrupt"),
			].join(" · "),
		];
		const countdown = this.form.countdown(Date.now());
		if (countdown !== undefined) footer.push(`Continuing automatically in ${countdown}s`);

		const position = this.form.questions.length > 1 ? `${this.form.index + 1} of ${this.form.questions.length}` : "";
		const shortHeading = header.trim().replace(/\s+/g, " ");
		const distinct =
			shortHeading && shortHeading.toLowerCase() !== question.trim().replace(/\s+/g, " ").toLowerCase();
		let title = distinct ? shortHeading : "Question";
		if (position) {
			title = distinct
				? `${truncateToWidth(title, Math.max(1, inner - visibleWidth(position) - 3))} · ${position}`
				: `Question ${position}`;
		}
		const prompt = readOnlyTextLines(question, inner);
		// Leave space for the frame, the highlighted choice and the controls at small heights.
		const promptCapacity = Math.max(1, Math.floor(height / 2) - (notesVisible ? 4 : 2));
		const pagedPrompt = prompt.length > promptCapacity;
		this.#promptPageSize = pagedPrompt ? promptCapacity : 0;
		this.#promptOffset = Math.min(this.#promptOffset, Math.max(0, prompt.length - promptCapacity));
		if (pagedPrompt) footer.push("Alt+PageUp/Alt+PageDown read prompt");

		const details: string[] = [];
		if (notesVisible) {
			details.push(theme.bold(hasOptions ? INPUT_COPY.notes : INPUT_COPY.answer));
			const footerHeight = footer.reduce((count, line) => count + wrapTextWithAnsi(line, inner).length, 0);
			const editorHeight = Math.max(
				1,
				Math.min(height - 12, height - Math.min(prompt.length, promptCapacity) - footerHeight - 8),
			);
			this.#editor.setMaxHeight(editorHeight);
			details.push(
				...(this.form.question.isSecret
					? maskedEditorLines(this.#editor.getText(), inner).slice(0, editorHeight)
					: this.#editor.render(inner)),
			);
		}
		return selectorFrame(
			width,
			height,
			title,
			"",
			prompt.slice(this.#promptOffset, this.#promptOffset + promptCapacity),
			body,
			details,
			footer,
			{
				selectedBodyIndex,
				selectedBodyEndIndex,
				overflowHint: `${selectorKeys("up")}/${selectorKeys("down")}: scroll choices`,
			},
		);
	}
	#restore(): void {
		const callback = this.#editor.onChange;
		this.#editor.onChange = undefined;
		this.#editor.setText(this.form.draft.notes);
		this.#editor.onChange = callback;
	}
	handleInput(data: string): void {
		if (this.#closed) return;
		this.form.interact();
		const keys = getKeybindings();
		const enter = matchesSelectorKey(data, "confirm");
		if (this.form.confirming) {
			if (matchesSelectorKey(data, "cancel") || matchesKey(data, "backspace")) this.form.goBack();
			else if (enter) {
				if (this.#confirmation === 0) this.#finish(this.form.finish());
				else this.form.goBack();
			} else if (matchesSelectorKey(data, "up") || matchesSelectorKey(data, "down") || data === "j" || data === "k")
				this.#confirmation = 1 - this.#confirmation;
			else if (data === "1" || data === "2") this.#confirmation = Number(data) - 1;
		} else if (matchesSelectorKey(data, "cancel")) {
			if (this.form.escape() === "interrupted") this.#finish(undefined);
			this.#restore();
		} else if (matchesAppInterrupt(data)) {
			if (this.form.notesVisible && this.form.draft.notes) {
				this.form.editNotes("");
				this.#restore();
			} else this.#finish(undefined);
		} else if (this.#promptPageSize && (matchesKey(data, "alt+pageUp") || matchesKey(data, "alt+pageDown"))) {
			const direction = matchesKey(data, "alt+pageUp") ? -1 : 1;
			this.#promptOffset = Math.max(0, this.#promptOffset + direction * this.#promptPageSize);
		} else if (keys.matches(data, "tui.input.tab")) {
			this.form.toggleNotes();
			this.#restore();
		} else if (!this.form.notesVisible && data === " ") this.form.commitSelection();
		else if (!this.form.notesVisible && (matchesKey(data, "backspace") || matchesKey(data, "delete"))) {
			this.form.clearSelection();
			this.#restore();
		} else if (enter) this.#submit();
		else if (
			matchesKey(data, "ctrl+p") ||
			matchesKey(data, "pageUp") ||
			(!this.form.notesVisible && (matchesKey(data, "left") || data === "h"))
		) {
			this.form.moveQuestion(-1);
			this.#promptOffset = 0;
			this.#restore();
		} else if (
			matchesKey(data, "ctrl+n") ||
			matchesKey(data, "pageDown") ||
			(!this.form.notesVisible && (matchesKey(data, "right") || data === "l"))
		) {
			this.form.moveQuestion(1);
			this.#promptOffset = 0;
			this.#restore();
		} else if (this.form.notesVisible) this.#editor.handleInput(data);
		else if (matchesSelectorKey(data, "up")) this.form.moveOption(-1);
		else if (matchesSelectorKey(data, "down")) this.form.moveOption(1);
		else if (/^[1-9]$/.test(data) && Number(data) <= this.form.options.length) {
			this.form.selectOption(Number(data) - 1);
			this.#submit();
		}
		this.tui.requestRender();
	}
	#submit(): void {
		const result = this.form.submit();
		if (result.kind === "submitted") this.#finish(result.response);
		if (result.kind === "next") this.#promptOffset = 0;
		this.#restore();
	}
}
