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

export type NamespacePickerChoice = { name: string } | "manual";

export class NamespacePicker extends Container {
	#search = new Input();

	get focused(): boolean {
		return this.#search.focused;
	}

	set focused(focused: boolean) {
		this.#search.focused = focused;
	}
	#selected?: number;

	constructor(
		private readonly inventory: () => readonly string[] | null | undefined,
		private readonly current: string | null,
		private readonly refresh: () => void,
		private readonly done: (choice?: NamespacePickerChoice) => void,
		private readonly rows: () => number,
		query = "",
	) {
		super();
		this.#search.setValue(query);
		this.#search.setCursorToEnd();
	}

	#view() {
		const names = this.inventory();
		const query = this.#search.getValue().trim().toLowerCase();
		const matches = names?.filter(name => name.includes(query)) ?? [];
		const options: { label: string; value: NamespacePickerChoice | "retry" }[] = matches.map(name => ({
			label: [
				name,
				...(BUILTIN_NAMESPACES.includes(name) ? ["Built-in"] : []),
				...(name === this.current ? ["Current"] : []),
			].join(" · "),
			value: { name },
		}));
		if (names !== undefined) {
			options.push({ label: "Refresh namespaces", value: "retry" }, { label: "Enter exact name", value: "manual" });
		}
		const selected = this.#selected ?? (matches.length ? 0 : undefined);
		const guidance =
			names === undefined
				? "Loading namespaces…"
				: names === null
					? "Namespace inventory is unavailable. Choose refresh or enter an exact name."
					: matches.length === 0
						? "No matching namespaces. Edit the search or choose an action."
						: undefined;
		return { options, selected, guidance };
	}

	override render(width: number): string[] {
		const { options, selected, guidance } = this.#view();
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
				...options.map(({ label }, index) => selectorCompactRow(label, index === selected)),
			],
			guidance ? [guidance] : [],
			[
				`${selectorKeys("up")}/${selectorKeys("down")}: navigate · ${selectorKeys("confirm")}: select`,
				selectorCancelHint(this.#search.getValue() ? "clear search" : "back"),
			],
			{ stickyBodyRows: 1, selectedBodyIndex: selected === undefined ? undefined : selected + 1 },
		);
	}

	handleInput(data: string): void {
		const { options, selected } = this.#view();
		if (matchesSelectorKey(data, "cancel")) {
			if (this.#search.getValue()) {
				this.#search.setValue("");
				this.#selected = undefined;
			} else this.done();
		} else if (matchesSelectorKey(data, "confirm")) {
			const choice = selected === undefined ? undefined : options[selected]?.value;
			if (choice === "retry") {
				this.#selected = undefined;
				this.refresh();
			} else if (choice) this.done(choice);
		} else if (matchesSelectorKey(data, "up")) {
			if (options.length) this.#selected = Math.max(0, (selected ?? 0) - 1);
		} else if (matchesSelectorKey(data, "down")) {
			if (options.length) this.#selected = Math.min(options.length - 1, (selected ?? -1) + 1);
		} else {
			const previous = this.#search.getValue();
			this.#search.handleInput(data);
			if (this.#search.getValue() !== previous) this.#selected = undefined;
		}
	}
}
