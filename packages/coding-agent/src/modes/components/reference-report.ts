import { Container, Input } from "@f5-sales-demo/pi-tui";
import {
	matchesSelectorKey,
	ReportDetailsComponent,
	selectorCancelHint,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorNavigationHint,
	selectorProse,
	selectorRow,
} from "./selector-frame";

interface ReferenceEntry {
	name: string;
	description: string;
}

export class ReferenceReportComponent extends Container {
	#search = new Input();
	#selected = 0;
	#pageSize = 1;
	#detail?: ReportDetailsComponent;

	constructor(
		private readonly title: string,
		private readonly purpose: string,
		private readonly entries: readonly ReferenceEntry[],
		private readonly done: () => void,
		private readonly rows: () => number,
	) {
		super();
	}

	set focused(value: boolean) {
		this.#search.focused = value;
	}
	get focused(): boolean {
		return this.#search.focused;
	}

	#filtered(): readonly ReferenceEntry[] {
		const query = this.#search.getValue().trim().toLowerCase().split(/\s+/);
		return this.entries.filter(entry => {
			const searchable = `${entry.name} ${entry.description}`.toLowerCase();
			return query.every(word => searchable.includes(word));
		});
	}

	override render(width: number): string[] {
		if (this.#detail) return this.#detail.render(width);
		const inner = selectorFrameContentWidth(width);
		const matches = this.#filtered();
		return selectorFrame(
			width,
			this.rows(),
			this.title,
			this.purpose,
			[`Search ${this.#search.render(Math.max(1, inner - 7))[0] ?? ""}`],
			matches.length
				? matches.map((entry, index) =>
						selectorRow([entry.name], [Math.max(1, inner - 2)], index === this.#selected),
					)
				: [selectorProse(this.entries.length ? "No matching entries" : "No entries available")],
			[],
			[selectorNavigationHint("inspect"), selectorCancelHint(this.#search.getValue() ? "clear search" : "close")],
			{
				selectedBodyIndex: this.#selected,
				onBodyViewport: rows => {
					this.#pageSize = Math.max(1, rows);
				},
				overflowHint: `${selectorKeys("pageUp")}/${selectorKeys("pageDown")} · ${this.#selected + 1} of ${matches.length}`,
			},
		);
	}

	handleInput(data: string): void {
		if (this.#detail) {
			this.#detail.handleInput(data);
			return;
		}
		const filtered = this.#filtered();
		if (matchesSelectorKey(data, "cancel")) {
			if (this.#search.getValue()) {
				this.#search.setValue("");
				this.#selected = 0;
			} else this.done();
			return;
		}
		if (matchesSelectorKey(data, "confirm")) {
			const entry = filtered[this.#selected];
			if (entry)
				this.#detail = new ReportDetailsComponent(
					entry.name,
					this.purpose,
					entry.description,
					() => {
						this.#detail = undefined;
					},
					this.rows,
				);
			return;
		}
		const previous = this.#search.getValue();
		const step = matchesSelectorKey(data, "pageDown")
			? this.#pageSize
			: matchesSelectorKey(data, "pageUp")
				? -this.#pageSize
				: matchesSelectorKey(data, "down")
					? 1
					: matchesSelectorKey(data, "up")
						? -1
						: 0;
		if (step) this.#selected = Math.max(0, Math.min(filtered.length - 1, this.#selected + step));
		else {
			this.#search.handleInput(data);
			if (this.#search.getValue() !== previous) this.#selected = 0;
		}
	}
}
