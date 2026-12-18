import { Container, Input } from "@f5-sales-demo/pi-tui";
import { BUILTIN_NAMESPACES } from "../../services/xcsh-namespace";
import {
	matchesSelectorKey,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
} from "./selector-frame";

export type NamespacePickerChoice = { name: string } | "manual" | "retry";

export class NamespacePicker extends Container {
	#search = new Input();

	get focused(): boolean {
		return this.#search.focused;
	}

	set focused(focused: boolean) {
		this.#search.focused = focused;
	}
	#selected = 0;

	constructor(
		private readonly names: readonly string[],
		private readonly current: string | null,
		private readonly available: boolean,
		private readonly done: (choice?: NamespacePickerChoice) => void,
		private readonly rows: () => number,
	) {
		super();
	}

	#options(): { label: string; value: NamespacePickerChoice }[] {
		const query = this.#search.getValue().trim().toLowerCase();
		const matches = this.names.filter(name => name.includes(query));
		const options: { label: string; value: NamespacePickerChoice }[] = matches.map(name => ({
			label: [
				name,
				...(BUILTIN_NAMESPACES.includes(name) ? ["Built-in"] : []),
				...(name === this.current ? ["Current"] : []),
			].join(" · "),
			value: { name },
		}));
		options.push({ label: "Enter namespace", value: "manual" }, { label: "Refresh namespaces", value: "retry" });
		return options;
	}

	override render(width: number): string[] {
		return selectorFrame(
			width,
			this.rows(),
			"Session namespace",
			this.current ? `Current: ${this.current}` : "",
			[],
			[
				...this.#search
					.render(selectorFrameContentWidth(width), "Search namespaces: ")
					.map(line => selectorCompactRow(line)),
				...this.#options().map(({ label }, index) => selectorCompactRow(label, index === this.#selected)),
			],
			this.available ? [] : ["Namespace inventory is unavailable. Retry or enter a name."],
			[
				`${selectorKeys("up")}/${selectorKeys("down")}: navigate · ${selectorKeys("confirm")}: select`,
				selectorCancelHint(this.#search.getValue() ? "clear search" : "back"),
			],
			{ stickyBodyRows: 1, selectedBodyIndex: this.#selected + 1 },
		);
	}

	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) {
			if (this.#search.getValue()) {
				this.#search.setValue("");
				this.#selected = 0;
			} else this.done();
		} else if (matchesSelectorKey(data, "confirm")) this.done(this.#options()[this.#selected]?.value);
		else if (matchesSelectorKey(data, "up")) this.#selected = Math.max(0, this.#selected - 1);
		else if (matchesSelectorKey(data, "down"))
			this.#selected = Math.min(this.#options().length - 1, this.#selected + 1);
		else {
			const previous = this.#search.getValue();
			this.#search.handleInput(data);
			if (this.#search.getValue() !== previous) this.#selected = 0;
		}
	}
}
