import { type Component, Input, matchesKey, truncateToWidth } from "@f5-sales-demo/pi-tui";
import { DEFAULT_INVENTORY_COLUMNS, type InventoryField } from "../../services/http-load-balancer-fields";
import {
	matchesSelectorKey,
	selectorFrame,
	selectorFrameContentWidth,
	selectorProse,
	selectorRow,
} from "./selector-frame";

export function inventoryFieldTree(fields: readonly InventoryField[], search: string, selected?: ReadonlySet<string>) {
	const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const branches = new Set<string>();
	return [...fields]
		.sort((a, b) => a.id.localeCompare(b.id))
		.flatMap(field => {
			if (selected && !selected.has(field.id)) return [];
			const subject = `${field.label} ${field.id}`.toLowerCase();
			if (!terms.every(term => subject.includes(term))) return [];
			const path = field.id.split(".");
			const rows: { path: string; depth: number; label: string; id?: string }[] = [];
			for (const [depth, label] of path.slice(0, -1).entries()) {
				const parent = path.slice(0, depth + 1).join(".");
				if (branches.has(parent)) continue;
				branches.add(parent);
				rows.push({ path: parent, label, depth });
			}
			rows.push({ path: field.id, label: field.label, depth: path.length - 1, id: field.id });
			return rows;
		});
}

export class InventoryColumnsComponent implements Component {
	#search = new Input();
	#selected: Set<string>;
	#selectedOnly = false;
	#index = 0;
	#visible = 1;

	constructor(
		private readonly fields: readonly InventoryField[],
		defaults: readonly string[],
		private readonly close: (ids?: string[]) => void,
		private readonly rows: () => number,
		private readonly resetColumns: readonly string[] = DEFAULT_INVENTORY_COLUMNS,
		private readonly title = "HTTP Load Balancer Columns",
	) {
		this.#selected = new Set(defaults);
	}

	invalidate(): void {}

	#entries() {
		return inventoryFieldTree(this.fields, this.#search.getValue(), this.#selectedOnly ? this.#selected : undefined);
	}

	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) return this.close();
		if (matchesKey(data, "ctrl+s")) {
			if (this.#selected.size) this.close([...this.#selected]);
			return;
		}
		if (matchesKey(data, "ctrl+r")) {
			this.#selected = new Set(this.resetColumns);
			this.#index = 0;
			return;
		}
		if (matchesKey(data, "tab")) {
			this.#selectedOnly = !this.#selectedOnly;
			this.#index = 0;
			return;
		}
		const fields = this.#entries().filter(row => row.id);
		if (matchesSelectorKey(data, "confirm")) {
			const id = fields[this.#index]?.id;
			if (!id) return;
			if (this.#selected.has(id)) this.#selected.delete(id);
			else this.#selected.add(id);
			if (this.#selectedOnly) this.#index = Math.max(0, Math.min(this.#index, fields.length - 2));
			return;
		}
		const step = matchesSelectorKey(data, "up")
			? -1
			: matchesSelectorKey(data, "down")
				? 1
				: matchesSelectorKey(data, "pageUp")
					? -this.#visible
					: matchesSelectorKey(data, "pageDown")
						? this.#visible
						: 0;
		if (step) {
			this.#index = Math.max(0, Math.min(fields.length - 1, this.#index + step));
			return;
		}
		const previous = this.#search.getValue();
		this.#search.handleInput(data);
		if (previous !== this.#search.getValue()) this.#index = 0;
	}

	render(width: number): string[] {
		const entries = this.#entries();
		const rows = this.rows();
		const inner = selectorFrameContentWidth(width);
		this.#visible = Math.max(1, rows - 13);
		const selected = entries.filter(row => row.id)[this.#index];
		const selectedRow = selected ? entries.indexOf(selected) : 0;
		const top = Math.max(0, Math.min(selectedRow - Math.floor(this.#visible / 2), entries.length - this.#visible));
		const body = entries.slice(top, top + this.#visible).map(entry => {
			const indent = "  ".repeat(Math.min(entry.depth, 6));
			const checkbox = entry.id ? `[${this.#selected.has(entry.id) ? "x" : " "}] ` : "▾ ";
			const label = truncateToWidth(indent + checkbox + entry.label, Math.max(1, inner - 2));
			return entry.id ? selectorRow([label], [inner - 2], entry === selected) : selectorProse(label);
		});
		return selectorFrame(
			width,
			rows,
			this.title,
			"",
			[
				`${this.#selectedOnly ? "Selected" : "All"} · ${this.#selected.size} selected · Tab All / Selected`,
				...this.#search.render(inner),
			],
			body.length ? body : [selectorProse("No matching fields.")],
			selected ? [selected.path] : [],
			["↑/↓ Navigate · Enter Toggle · Ctrl+R Restore Defaults", "Ctrl+S Apply · Esc Cancel"],
			{ selectedDetail: "provided" },
		);
	}
}
