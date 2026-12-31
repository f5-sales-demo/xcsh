import { padding, type SgrMouseEvent, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import type { DocsNavEntry } from "../../project-docs/navigation";
import { getDocsSurface, theme } from "../theme/theme";

const DEFAULT_WIDTH = 36;
const MIN_WIDTH = 24;
const MOTION_MS = 180;
const TITLE = "Command Center";
const MESSAGE = "Command Center features are coming soon.";
const DOCS = "docs";
const DOCS_ROW = 2;

type DocsRow = Pick<DocsNavEntry, "id" | "label" | "path"> & { parent?: string; depth: number; expandable: boolean };
type DocsControl = { row: DocsRow; action: "page" | "expand" | "close" };

export class CommandCenter {
	focused = false;
	readonly gutterWidth = 2;
	readonly minPrimaryWidth = 48;
	#open = false;
	#preferredWidth = DEFAULT_WIDTH;
	#columns = 0;
	#paintedWidth = 0;
	#motion?: { at: number; from: number };
	#animationTimer?: ReturnType<typeof setTimeout>;
	#drag?: { col: number; width: number };
	#closeCol = -1;
	#closePressed = false;
	#docsPressed?: DocsControl;
	#docsCloseCol = -1;
	#docsScope?: string;
	#expanded = new Set<string>();
	#selected = DOCS;
	#visibleDocs: DocsRow[] = [];
	#docsTop = 0;
	#docsHeight = 0;

	constructor(
		private readonly options: {
			focus: (focused: boolean) => void;
			requestRender: () => void;
			docs?: {
				available: () => boolean;
				active: () => boolean;
				scope: () => string;
				current: () => string | undefined;
				navigation: () => readonly DocsNavEntry[];
				open: (path: string | undefined, focus: boolean) => void;
				close: () => void;
			};
		},
	) {}

	open(): void {
		this.#setOpen(true);
		this.options.focus(true);
		this.options.requestRender();
	}

	close(): void {
		this.#setOpen(false);
		this.options.focus(false);
		this.options.requestRender();
	}

	#setOpen(open: boolean): void {
		if (open === this.#open) return;
		this.#open = open;
		this.#motion = { at: performance.now(), from: this.#paintedWidth };
		this.cancelMouseInteraction();
	}

	#constrain(width: number): number {
		return Math.max(MIN_WIDTH, Math.min(width, this.#columns - this.gutterWidth - this.minPrimaryWidth));
	}

	width(columns: number): number {
		this.#columns = columns;
		const canDock = columns >= DEFAULT_WIDTH + this.gutterWidth + this.minPrimaryWidth;
		const target = this.#open ? this.#constrain(this.#preferredWidth) : 0;
		if (!canDock) {
			this.#motion = undefined;
			this.#paintedWidth = 0;
			return this.#open && this.focused ? columns : 0;
		}
		const motion = this.#motion;
		if (!motion) return target;
		const elapsed = performance.now() - motion.at;
		if (elapsed >= MOTION_MS) {
			this.#motion = undefined;
			if (!this.#open) this.#paintedWidth = 0;
			return target;
		}
		this.#animationTimer ??= setTimeout(
			() => {
				this.#animationTimer = undefined;
				this.options.requestRender();
			},
			Math.min(16, MOTION_MS - elapsed),
		).unref();
		const progress = 1 - (1 - elapsed / MOTION_MS) ** 3;
		return Math.max(
			1,
			Math.min(this.#constrain(Infinity), Math.round(motion.from + (target - motion.from) * progress)),
		);
	}

	render(width: number, height = Infinity): string[] {
		this.#paintedWidth = width === this.#columns ? 0 : width;
		this.#closeCol = width >= visibleWidth(TITLE) + 4 ? width - 2 : -1;
		const title = theme.fg(this.focused ? "accent" : "text", truncateToWidth(` ${TITLE}`, width));
		const header =
			this.#closeCol < 0 ? title : title + padding(this.#closeCol - visibleWidth(title)) + theme.fg("muted", "×");
		const [root, ...children] = this.#navigationRows();
		this.#docsCloseCol = root && this.options.docs?.active() && width >= 10 ? width - 2 : -1;
		this.#visibleDocs = [];
		if (!root || height <= DOCS_ROW) {
			const message =
				width >= 3 ? wrapTextWithAnsi(MESSAGE, width - 2).map(line => ` ${theme.fg("muted", line)}`) : [];
			return [header, "", ...message].slice(0, height);
		}
		this.#docsHeight = height - DOCS_ROW - 1;
		this.#scrollDocs(this.#docsTop, children.length);
		this.#visibleDocs = [root, ...children.slice(this.#docsTop, this.#docsTop + this.#docsHeight)];
		const current = this.options.docs?.current();
		const lines = this.#visibleDocs.map((row, index) => {
			const arrow = row.expandable ? (this.#expanded.has(row.id) ? theme.nav.collapse : theme.nav.expand) : " ";
			const widthForLabel = index === 0 && this.#docsCloseCol >= 0 ? this.#docsCloseCol : width;
			const indentation = padding(this.#markerColumn(row, widthForLabel));
			const selected = this.focused && this.#selected === row.id;
			const active = row.path ? row.path === current : row.id === DOCS && this.options.docs?.active();
			const text = truncateToWidth(`${indentation + arrow} ${row.label}`, widthForLabel);
			const painted = theme.fg(active || selected ? "accent" : "text", text);
			const focus = selected ? theme.inverse(painted) : painted;
			return index === 0 && this.#docsCloseCol >= 0
				? focus + padding(this.#docsCloseCol - visibleWidth(text)) + theme.fg("muted", "×")
				: focus;
		});
		const surface = getDocsSurface();
		const frame = [header, "", ...lines];
		const rows = Number.isFinite(height) ? height : frame.length;
		return Array.from({ length: rows }, (_, row) => surface.paint(frame[row] ?? "", width));
	}

	#navigationRows(): DocsRow[] {
		const docs = this.options.docs;
		const scope = docs?.scope();
		if (scope !== this.#docsScope || !docs?.active()) {
			this.#docsScope = scope;
			this.#expanded.clear();
			this.#selected = DOCS;
			this.#docsTop = 0;
		}
		if (!docs?.available()) return [];
		const rows: DocsRow[] = [{ id: DOCS, label: "Docs", depth: 0, expandable: true }];
		const visit = (entries: readonly DocsNavEntry[], parent: string, depth: number) => {
			for (const entry of entries) {
				rows.push({
					id: entry.id,
					label: entry.label,
					path: entry.path,
					parent,
					depth,
					expandable: entry.children.length > 0,
				});
				if (this.#expanded.has(entry.id)) visit(entry.children, entry.id, depth + 1);
			}
		};
		if (this.#expanded.has(DOCS)) visit(docs.navigation(), DOCS, 1);
		if (!rows.some(row => row.id === this.#selected)) this.#selected = DOCS;
		return rows;
	}

	#scrollDocs(top: number, count: number): void {
		this.#docsTop = Math.max(0, Math.min(top, count - this.#docsHeight));
	}

	#select(row: DocsRow): void {
		this.#selected = row.id;
		const rows = this.#navigationRows();
		const index = rows.findIndex(item => item.id === row.id) - 1;
		if (index < 0) return;
		if (index < this.#docsTop) this.#scrollDocs(index, rows.length - 1);
		else if (index >= this.#docsTop + this.#docsHeight)
			this.#scrollDocs(index - this.#docsHeight + 1, rows.length - 1);
	}

	#toggle(row: DocsRow, expand = !this.#expanded.has(row.id)): void {
		if (expand) {
			// Opening the preview on first expansion supplies the snapshot for the menu.
			if (row.id === DOCS && !this.options.docs?.active()) this.options.docs?.open(undefined, false);
			this.#expanded.add(row.id);
		} else {
			this.#expanded.delete(row.id);
		}
		this.#select(row);
	}

	#openPage(row: DocsRow): void {
		this.#select(row);
		if (row.id !== DOCS && !row.path) {
			this.#toggle(row);
			return;
		}
		this.options.docs?.open(row.path, this.#columns < DEFAULT_WIDTH + this.gutterWidth + this.minPrimaryWidth);
		if (row.expandable) this.#expanded.add(row.id);
	}

	handleDocsKey(key: string | undefined, repeat = false): boolean {
		const rows = this.#navigationRows();
		if (!rows.length) return false;
		const index = Math.max(
			0,
			rows.findIndex(item => item.id === this.#selected),
		);
		const row = rows[index]!;
		switch (key) {
			case "up":
			case "down":
			case "home":
			case "end": {
				const next =
					key === "home"
						? 0
						: key === "end"
							? rows.length - 1
							: Math.max(0, Math.min(rows.length - 1, index + (key === "up" ? -1 : 1)));
				this.#select(rows[next]!);
				break;
			}
			case "left":
				if (repeat) return true;
				if (this.#expanded.has(row.id)) this.#toggle(row, false);
				else {
					const parent = rows.find(item => item.id === row.parent);
					if (parent) this.#select(parent);
				}
				break;
			case "right":
				if (repeat) return true;
				if (!row.expandable) this.#openPage(row);
				else if (!this.#expanded.has(row.id)) this.#toggle(row, true);
				else if (rows[index + 1]?.parent === row.id) this.#select(rows[index + 1]!);
				break;
			case "enter":
				if (repeat) return true;
				this.#openPage(row);
				break;
			default:
				return false;
		}
		this.options.requestRender();
		return true;
	}

	invalidate(): void {}

	get hasMouseCapture(): boolean {
		return !!this.#drag || this.#closePressed || this.#docsPressed !== undefined;
	}

	cancelMouseInteraction(): void {
		this.#drag = undefined;
		this.#closePressed = false;
		this.#docsPressed = undefined;
	}

	leaveMouse(): void {}

	#markerColumn(row: DocsRow, width: number): number {
		return Math.max(0, Math.min(1 + 2 * row.depth, width - 4));
	}

	#docsControl(row: number, col: number): DocsControl | undefined {
		const target = this.#visibleDocs[row - DOCS_ROW];
		if (!target || col < 0 || col >= (this.#paintedWidth || this.#columns)) return;
		const marker = this.#markerColumn(target, this.#paintedWidth || this.#columns);
		if (target.id === DOCS && col === this.#docsCloseCol) return { row: target, action: "close" };
		return { row: target, action: target.expandable && col === marker ? "expand" : "page" };
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		const close = this.#closeCol >= 0 && row === 0 && col === this.#closeCol;
		if (this.#drag) {
			if (event.motion || event.release) {
				this.#preferredWidth = this.#constrain(this.#drag.width + event.col - this.#drag.col);
			}
			if (event.release) this.#drag = undefined;
			return;
		}
		if (this.#closePressed) {
			if (event.release) {
				this.#closePressed = false;
				if (close && event.button === 0) this.close();
			}
			return;
		}
		const control = this.#docsControl(row, col);
		if (this.#docsPressed) {
			if (event.release) {
				const pressed = this.#docsPressed;
				this.#docsPressed = undefined;
				if (
					event.button !== 0 ||
					!control ||
					pressed.row.id !== control.row.id ||
					pressed.action !== control.action ||
					this.options.docs?.scope() !== this.#docsScope
				)
					return;
				if (control.action === "close") this.options.docs?.close();
				else if (control.action === "expand") {
					this.options.focus(true);
					this.#toggle(control.row);
				} else {
					this.options.focus(true);
					this.#openPage(control.row);
				}
				this.options.requestRender();
			}
			return;
		}
		if (row > DOCS_ROW && event.wheel !== null) {
			this.#scrollDocs(this.#docsTop + event.wheel * 3, this.#navigationRows().length - 1);
			this.options.requestRender();
			return;
		}
		if (!event.leftClick || event.button !== 0) return;
		if (col >= this.#paintedWidth && this.#paintedWidth > 0) {
			if (!this.#motion) {
				this.options.focus(true);
				this.#drag = { col: event.col, width: this.#paintedWidth };
			}
			return;
		}
		if (close) this.#closePressed = true;
		else if (control) this.#docsPressed = control;
		else this.open();
	}
}
