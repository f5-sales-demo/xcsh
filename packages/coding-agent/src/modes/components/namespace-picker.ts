import { Container, Input } from "@f5-sales-demo/pi-tui";
import { BUILTIN_NAMESPACES } from "../../services/xcsh-namespace";
import {
	matchesSelectorKey,
	SelectorDetailPager,
	SelectorGroupSelection,
	selectorFrame,
	selectorFrameContentWidth,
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
	#details = new SelectorDetailPager();
	#closed = false;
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
		private readonly tenant?: string,
		private readonly message?: string,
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
		if (!matches.length && actions.length) this.#selection.focusActions();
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
		const details = [
			this.message,
			result &&
				`${result} · ${[result === this.current && "Current", BUILTIN_NAMESPACES.includes(result) && "Built-in"].filter(Boolean).join(" · ") || "Namespace"}`,
			this.tenant,
			this.current && this.current !== result ? `Current: ${this.current}` : "",
		].filter((value): value is string => !!value);
		return selectorFrame(
			width,
			this.rows(),
			"Session namespace",
			"",
			this.#search.render(inner, "Search namespaces: "),
			guidance
				? [selectorProse(guidance, "muted")]
				: matches.map(name => selectorRow([name], [inner - 2], group === "results" && name === result)),
			details,
			[],
			{
				detailPager: this.#details,
				pickerLayout: {
					actionRows: Object.keys(actionLabels).length,
					selectedActionIndex: action === undefined ? undefined : actions.indexOf(action),
					confirm: group === "results" ? (result ? "use namespace" : undefined) : action && "select",
					confirmLabels: ["use namespace", "select"],
					cancel: this.#search.getValue() ? "clear search" : "back",
				},
				selectedBodyIndex: result === undefined ? undefined : matches.indexOf(result),
				actions: actions.map(id =>
					selectorRow([actionLabels[id]], [inner - 2], group === "actions" && id === action),
				),
			},
		);
	}

	#finish(choice?: NamespacePickerChoice): void {
		this.#closed = true;
		this.done(choice);
	}

	handleInput(data: string): void {
		if (this.#closed) return;
		const { matches, actions } = this.#view();
		if (matchesSelectorKey(data, "cancel")) {
			if (this.#search.getValue()) {
				this.#search.setValue("");
				this.#selection.focusResults();
			} else this.#finish();
		} else if (this.#details.handleInput(data) || this.#selection.handleInput(data, matches, actions)) {
			return;
		} else if (matchesSelectorKey(data, "confirm")) {
			if (this.#selection.state.group === "actions") {
				const action = this.#selection.action(actions);
				if (action === "retry") this.refresh();
				else if (action === "manual") this.#finish("manual");
			} else {
				const name = this.#selection.result(matches);
				if (name) this.#finish({ name });
			}
		} else {
			const previous = this.#search.getValue();
			this.#search.handleInput(data);
			if (this.#search.getValue() !== previous) this.#selection.focusResults();
		}
	}
}
