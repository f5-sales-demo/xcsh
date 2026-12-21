import { Container, type SgrMouseEvent } from "@f5-sales-demo/pi-tui";
import { isKeyRelease, matchesKey } from "@f5-sales-demo/pi-tui/keys";
import { DisposableContainer, GutterBlock } from "./gutter-block";
import { ToolExecutionComponent } from "./tool-execution";
import { TranscriptSelection, type TranscriptSelectionOptions } from "./transcript-selection";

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
	#sourceTop = 0;
	#height = 0;
	#length = 0;
	#headers = new Map<string, Header>();
	#painted = new Map<number, Omit<Header, "row"> & { id: string }>();
	#pressedControl?: string;
	#selection: TranscriptSelection;
	#sessionId: () => string;
	#shortcut: () => string;

	constructor(sessionId: () => string, shortcut: () => string, selection: TranscriptSelectionOptions) {
		super();
		this.#sessionId = sessionId;
		this.#shortcut = shortcut;
		this.#selection = new TranscriptSelection(selection);
	}

	#syncSession(): void {
		const id = this.#sessionId();
		if (this.#session === id) return;
		this.#session = id;
		this.#expanded = this.#sessionExpansions.get(id) ?? new Set<string>();
		this.#focused = this.#anchor = this.#top = undefined;
		this.#length = this.#height = this.#sourceTop = 0;
		this.#headers.clear();
		this.#painted.clear();
		this.cancelInteraction();
	}

	#card(child: (typeof this.children)[number]): ToolExecutionComponent | undefined {
		const component = child instanceof GutterBlock ? child.child : child;
		return component instanceof ToolExecutionComponent && component.disclosureId ? component : undefined;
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
		this.#height = height;
		this.#length = lines.length;
		const bottom = Math.max(0, lines.length - height);
		const header = this.#anchor && this.#headers.get(this.#anchor.id);
		const anchored =
			header && this.#anchor ? header.row - Math.min(this.#anchor.row, Math.max(0, height - 1)) : undefined;
		const top = Math.max(0, Math.min(anchored ?? this.#top ?? bottom, Math.max(0, lines.length - 1)));
		this.#sourceTop = top;
		for (const [id, { row, start, end }] of this.#headers) {
			if (row >= top && row < top + height) this.#painted.set(row - top, { id, start, end });
		}
		if (this.#top !== undefined || header) this.#top = top;
		const visible = lines.slice(top, top + height);
		if (this.#top !== undefined) while (visible.length < height) visible.push("");
		return visible;
	}

	paint(lines: string[], screenRow: number, width: number, height: number): string[] {
		return this.#selection.paint({ lines, screenRow, width, height, sourceTop: this.#sourceTop });
	}

	get hasMouseCapture(): boolean {
		return this.#selection.hasMouseCapture;
	}

	cancelInteraction(): void {
		this.#pressedControl = undefined;
		this.#selection.clear();
	}

	handleSelectionKey(data: string): boolean {
		this.#syncSession();
		return this.#selection.handleKey(data);
	}

	#toggle(id: string, row: number): void {
		this.cancelInteraction();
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
		const id = hit && col >= hit.start && col < hit.end ? hit.id : undefined;
		if (event.leftClick && event.button === 0) this.#pressedControl = id;
		const click = this.#selection.routeMouse(event, { row, col });
		if (click && id && id === this.#pressedControl) this.#toggle(id, row);
	}

	#scroll(delta: number): void {
		this.cancelInteraction();
		const bottom = Math.max(0, this.#length - this.#height);
		const top = this.#top ?? bottom;
		this.#anchor = undefined;
		const next = Math.min(Math.max(top, bottom), Math.max(0, top + delta));
		this.#top = next === bottom ? undefined : next;
	}

	navigate(data: string): boolean {
		this.#syncSession();
		if (isKeyRelease(data)) return false;
		if (
			(this.#focused || this.#top !== undefined || this.#length > this.#height) &&
			(matchesKey(data, "pageUp") || matchesKey(data, "pageDown"))
		) {
			this.#scroll((matchesKey(data, "pageUp") ? -1 : 1) * Math.max(1, this.#height - 1));
			return true;
		}
		if (matchesKey(data, "escape") && (this.#focused || this.#top !== undefined)) {
			this.cancelInteraction();
			this.#focused = this.#anchor = this.#top = undefined;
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
				this.cancelInteraction();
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
