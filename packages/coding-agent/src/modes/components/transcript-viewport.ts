import { stripVTControlCharacters } from "node:util";
import { type SgrMouseEvent, visibleWidth } from "@f5-sales-demo/pi-tui";
import { isKeyRelease, matchesKey } from "@f5-sales-demo/pi-tui/keys";
import { DisposableContainer, GutterBlock } from "./gutter-block";
import { ToolExecutionComponent } from "./tool-execution";

type Header = { row: number; col: number };
type Anchor = { id: string; row: number };

export class TranscriptViewport extends DisposableContainer {
	#session?: string;
	#expanded = new Set<string>();
	#focused?: string;
	#anchor?: Anchor;
	#top?: number;
	#height = 0;
	#length = 0;
	#headers = new Map<string, Header>();
	#painted = new Map<number, { id: string; col: number }>();
	#sessionId: () => string;
	#shortcut: () => string;

	constructor(sessionId: () => string, shortcut: () => string) {
		super();
		this.#sessionId = sessionId;
		this.#shortcut = shortcut;
	}

	#syncSession(): void {
		const id = this.#sessionId();
		if (this.#session === id) return;
		this.#session = id;
		this.#expanded.clear();
		this.#focused = this.#anchor = this.#top = undefined;
		this.#headers.clear();
		this.#painted.clear();
	}

	#card(child: (typeof this.children)[number]): ToolExecutionComponent | undefined {
		const component = child instanceof GutterBlock ? child.child : child;
		return component instanceof ToolExecutionComponent && component.disclosureId ? component : undefined;
	}

	get hasCards(): boolean {
		return this.children.some(child => !!this.#card(child));
	}

	override render(width: number): string[] {
		this.#syncSession();
		const shortcut = this.#shortcut();
		const lines: string[] = [];
		this.#headers.clear();
		for (const child of this.children) {
			const card = this.#card(child);
			try {
				const id = card?.disclosureId;
				if (card && id) card.setDisclosure(this.#expanded.has(id), this.#focused === id, shortcut);
				const rows = child.render(width);
				if (id && rows.length) {
					const plain = stripVTControlCharacters(rows[0]!);
					const index = plain.search(/[▸▾]/u);
					if (index >= 0) this.#headers.set(id, { row: lines.length, col: visibleWidth(plain.slice(0, index)) });
				}
				for (const row of rows) lines.push(row);
			} catch {
				// A transcript component may fail without affecting its neighbors.
			}
		}
		return lines;
	}

	project(lines: string[], height: number): string[] {
		this.#painted.clear();
		if (!this.hasCards) return lines;
		this.#height = height;
		this.#length = lines.length;
		const bottom = Math.max(0, lines.length - height);
		const header = this.#anchor && this.#headers.get(this.#anchor.id);
		const anchored =
			header && this.#anchor ? header.row - Math.min(this.#anchor.row, Math.max(0, height - 1)) : undefined;
		const top = Math.max(0, Math.min(anchored ?? this.#top ?? bottom, Math.max(0, lines.length - 1)));
		for (const [id, { row, col }] of this.#headers) {
			if (row >= top && row < top + height) this.#painted.set(row - top, { id, col });
		}
		if (this.#top !== undefined || header) this.#top = top;
		if (!top && lines.length <= height && this.#top === undefined) return lines;
		const visible = lines.slice(top, top + height);
		if (this.#top !== undefined) while (visible.length < height) visible.push("");
		return visible;
	}

	#toggle(id: string, row: number): void {
		this.#focused = id;
		this.#anchor = { id, row };
		if (this.#expanded.has(id)) this.#expanded.delete(id);
		else this.#expanded.add(id);
	}

	toggleFocused(): boolean {
		this.#syncSession();
		const ids = this.children.flatMap(child => this.#card(child)?.disclosureId ?? []);
		const id = this.#focused && ids.includes(this.#focused) ? this.#focused : ids.at(-1);
		if (!id) return false;
		const row = [...this.#painted].find(([, hit]) => hit.id === id)?.[0] ?? 0;
		this.#toggle(id, row);
		return true;
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		this.#syncSession();
		if (event.wheel !== null) {
			this.#scroll(event.wheel * 3);
			return;
		}
		const hit = this.#painted.get(row);
		if (hit && hit.col === col && event.leftClick && event.button === 0) this.#toggle(hit.id, row);
	}

	#scroll(delta: number): void {
		const bottom = Math.max(0, this.#length - this.#height);
		const top = this.#top ?? bottom;
		this.#anchor = undefined;
		this.#top = Math.min(Math.max(top, bottom), Math.max(0, top + delta));
	}

	navigate(data: string): boolean {
		this.#syncSession();
		if (!this.#focused || isKeyRelease(data)) return false;
		if (matchesKey(data, "escape")) {
			this.#focused = this.#anchor = this.#top = undefined;
		} else if (matchesKey(data, "enter")) {
			return this.toggleFocused();
		} else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			const ids = [...this.#headers.keys()];
			const direction = matchesKey(data, "shift+tab") ? -1 : 1;
			const next = ids[ids.indexOf(this.#focused) + direction];
			if (next) {
				this.#focused = next;
				this.#anchor = { id: next, row: 0 };
			}
		} else if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
			this.#scroll((matchesKey(data, "pageUp") ? -1 : 1) * Math.max(1, this.#height - 1));
		} else {
			return false;
		}
		return true;
	}
}
