import { Container, type SgrMouseEvent } from "@f5-sales-demo/pi-tui";
import { isKeyRelease, matchesKey } from "@f5-sales-demo/pi-tui/keys";
import { DisposableContainer, GutterBlock } from "./gutter-block";
import { ToolExecutionComponent } from "./tool-execution";

type Header = { row: number; start: number; end: number };
type Anchor = { id: string; row: number };

export class TranscriptViewport extends DisposableContainer {
	/** Startup output belongs to the viewport and survives clearing conversation rows. */
	readonly startup = new Container();
	#session?: string;
	#sessionExpansions = new Map<string, Set<string>>();
	#expanded = new Set<string>();
	#focused?: string;
	#anchor?: Anchor;
	#top?: number;
	#height = 0;
	#length = 0;
	#headers = new Map<string, Header>();
	#painted = new Map<number, Omit<Header, "row"> & { id: string }>();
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
		this.#expanded = this.#sessionExpansions.get(id) ?? new Set<string>();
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

	override invalidate(): void {
		this.startup.invalidate();
		super.invalidate();
	}

	override render(width: number): string[] {
		this.#syncSession();
		const shortcut = this.#shortcut();
		const lines = this.startup.render(width);
		this.#headers.clear();
		for (const child of this.children) {
			const card = this.#card(child);
			try {
				const id = card?.disclosureId;
				if (card && id) card.setDisclosure(this.#expanded.has(id), this.#focused === id, shortcut);
				const rows = child.render(width);
				const control = card?.disclosureControl;
				if (id && control && control.row < rows.length) {
					const offset = child instanceof GutterBlock ? child.childColumnOffset : 0;
					this.#headers.set(id, {
						row: lines.length + control.row,
						start: offset + control.start,
						end: offset + control.end,
					});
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
		for (const [id, { row, start, end }] of this.#headers) {
			if (row >= top && row < top + height) this.#painted.set(row - top, { id, start, end });
		}
		if (this.#top !== undefined || header) this.#top = top;
		const visible = lines.slice(top, top + height);
		if (this.#top !== undefined) while (visible.length < height) visible.push("");
		return visible;
	}

	#toggle(id: string, row: number): void {
		this.#focused = id;
		this.#anchor = { id, row };
		if (this.#expanded.has(id)) this.#expanded.delete(id);
		else this.#expanded.add(id);
		if (this.#session !== undefined) {
			if (this.#expanded.size) this.#sessionExpansions.set(this.#session, this.#expanded);
			else this.#sessionExpansions.delete(this.#session);
		}
	}

	toggleFocused(): boolean {
		this.#syncSession();
		const ids = this.children.flatMap(child => this.#card(child)?.disclosureId ?? []);
		const id = this.#focused && ids.includes(this.#focused) ? this.#focused : ids.at(-1);
		if (!id) return false;
		const row = [...this.#painted].find(([, hit]) => hit.id === id)?.[0] ?? 1;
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
		if (hit && col >= hit.start && col < hit.end && event.leftClick && event.button === 0) this.#toggle(hit.id, row);
	}

	#scroll(delta: number): void {
		const bottom = Math.max(0, this.#length - this.#height);
		const top = this.#top ?? bottom;
		this.#anchor = undefined;
		const next = Math.min(Math.max(top, bottom), Math.max(0, top + delta));
		this.#top = delta > 0 && next >= bottom ? undefined : next;
	}

	navigate(data: string): boolean {
		this.#syncSession();
		if (isKeyRelease(data)) return false;
		if (matchesKey(data, "escape") && (this.#top !== undefined || this.#focused)) {
			this.#focused = this.#anchor = this.#top = undefined;
			return true;
		}
		if (
			this.hasCards &&
			this.#length > this.#height &&
			(matchesKey(data, "pageUp") || matchesKey(data, "pageDown"))
		) {
			this.#scroll((matchesKey(data, "pageUp") ? -1 : 1) * Math.max(1, this.#height - 1));
			return true;
		}
		if (!this.#focused || !this.#headers.has(this.#focused)) return false;
		if (matchesKey(data, "enter")) {
			return this.toggleFocused();
		} else if (matchesKey(data, "up") || matchesKey(data, "down")) {
			const ids = [...this.#headers.keys()];
			const direction = matchesKey(data, "up") ? -1 : 1;
			const next = ids[ids.indexOf(this.#focused) + direction];
			if (next) {
				const row = [...this.#painted].find(([, hit]) => hit.id === next)?.[0] ?? 1;
				this.#focused = next;
				this.#anchor = { id: next, row };
			}
		} else {
			return false;
		}
		return true;
	}
}
