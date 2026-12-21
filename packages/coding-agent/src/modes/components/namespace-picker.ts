import { Container, Input } from "@f5-sales-demo/pi-tui";
import { BUILTIN_NAMESPACES } from "../../services/xcsh-namespace";
import {
	matchesSelectorKey,
	SelectorGroupSelection,
	selectorCancelHint,
	selectorFrame,
	selectorFrameContentWidth,
	selectorNavigationHint,
	selectorProse,
	selectorRow,
} from "./selector-frame";

export type NamespacePickerChoice = { name: string } | "manual";

const actionLabels = { retry: "Refresh namespaces", manual: "Enter exact name" } as const;
type NamespaceAction = keyof typeof actionLabels;

export interface NamespacePickerState {
	query: string;
	cursor: number;
	selection: SelectorGroupSelection<string, NamespaceAction>["state"];
}

export class NamespacePicker extends Container {
	#search = new Input();
	#selection: SelectorGroupSelection<string, NamespaceAction>;

	get focused(): boolean {
		return this.#search.focused;
	}

	set focused(focused: boolean) {
		this.#search.focused = focused;
	}

	get state(): NamespacePickerState {
		return {
			query: this.#search.getValue(),
			cursor: this.#search.getCursorPosition(),
			selection: this.#selection.state,
		};
	}

	constructor(
		private readonly inventory: () => readonly string[] | null | undefined,
		private readonly current: string | null,
		private readonly refresh: () => void,
		private readonly done: (choice?: NamespacePickerChoice) => void,
		private readonly rows: () => number,
		query = "",
		state?: NamespacePickerState,
	) {
		super();
		this.#search.setValue(state?.query ?? query);
		this.#search.setCursorPosition(state?.cursor ?? query.length);
		this.#selection = new SelectorGroupSelection(state?.selection);
	}

	#view() {
		const names = this.inventory();
		const query = this.#search.getValue().trim().toLowerCase();
		const matches = names?.filter(name => name.includes(query)) ?? [];
		const actions: NamespaceAction[] = names === undefined ? [] : ["retry", "manual"];
		const guidance =
			names === undefined
				? "Loading namespaces…"
				: names === null
					? "Namespace inventory is unavailable."
					: matches.length === 0
						? query
							? "No matching namespaces."
							: "No namespaces returned."
						: undefined;
		return { matches, actions, guidance };
	}

	override render(width: number): string[] {
		const { matches, actions, guidance } = this.#view();
		const inner = selectorFrameContentWidth(width);
		const { group } = this.#selection.state;
		const result = this.#selection.result(matches);
		const action = this.#selection.action(actions);
		return selectorFrame(
			width,
			this.rows(),
			"Session namespace",
			this.current ? `Current: ${this.current}` : "",
			this.#search.render(inner, "Search namespaces: "),
			[
				...(guidance ? [selectorProse(guidance, "muted")] : []),
				...matches.map(name => {
					const label = [
						name,
						...(BUILTIN_NAMESPACES.includes(name) ? ["Built-in"] : []),
						...(name === this.current ? ["Current"] : []),
					].join(" · ");
					return selectorRow([label], [inner - 2], group === "results" && name === result);
				}),
			],
			group === "actions" && result ? [result] : [],
			[
				selectorNavigationHint(),
				...(actions.length ? [matches.length ? "Tab: switch group" : "Tab: actions"] : []),
				selectorCancelHint(this.#search.getValue() ? "clear search" : "back"),
			],
			{
				bodyHeading: "Namespaces",
				detailHeading: "Details",
				selectedBodyIndex: result === undefined ? undefined : matches.indexOf(result),
				actions: actions.map(id =>
					selectorRow([actionLabels[id]], [inner - 2], group === "actions" && id === action),
				),
			},
		);
	}

	handleInput(data: string): void {
		const { matches, actions } = this.#view();
		if (matchesSelectorKey(data, "cancel")) {
			if (this.#search.getValue()) {
				this.#search.setValue("");
				this.#selection.focusResults();
			} else this.done();
		} else if (this.#selection.handleInput(data, matches, actions)) {
			return;
		} else if (matchesSelectorKey(data, "confirm")) {
			if (this.#selection.state.group === "actions") {
				const action = this.#selection.action(actions);
				if (action === "retry") this.refresh();
				else if (action === "manual") this.done("manual");
			} else {
				const name = this.#selection.result(matches);
				if (name) this.done({ name });
			}
		} else {
			const previous = this.#search.getValue();
			this.#search.handleInput(data);
			if (this.#search.getValue() !== previous) this.#selection.focusResults();
		}
	}
}
