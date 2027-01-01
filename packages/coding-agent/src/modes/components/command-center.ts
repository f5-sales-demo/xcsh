import {
	getKeybindings,
	isKeyRepeat,
	padding,
	parseKey,
	type SgrMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import type { DocsNavEntry } from "../../project-docs/navigation";
import { getDocsSurface, theme } from "../theme/theme";
import { matchesSelectorKey, selectorKeys } from "./selector-frame";

const MOTION_MS = 180;
const TITLE = "Command Center";
const MIN_WIDTH = visibleWidth(TITLE) + 4;
const DOCS = "docs";
interface CommandCenterItem {
	readonly label: string;
	readonly children?: readonly CommandCenterItem[];
	readonly inventoryArgs?: string;
	readonly id?: string;
	readonly path?: string;
}

interface MenuRow {
	item: CommandCenterItem;
	parent: CommandCenterItem | undefined;
	depth: number;
}

type ItemKey = CommandCenterItem | string;
type MenuAction = "activate" | "expand" | "close-docs";
type MenuControl = { item: CommandCenterItem; action: MenuAction; scope?: string };

const SECTIONS: readonly CommandCenterItem[] = [
	{ label: "Statistics" },
	{
		label: "DNS",
		children: [
			{
				label: "GSLB",
				children: [
					{ label: "Wide IPs", inventoryArgs: "dns-management dns-load-balancer-management dns-load-balancers" },
					{ label: "Pools" },
					{ label: "Monitors" },
					{ label: "Topology" },
				],
			},
			{ label: "Zones" },
		],
	},
	{ label: "Sites" },
	{ label: "Load Balancers" },
	{ label: "Shared Objects" },
	{ label: "Security" },
	{ label: "Network" },
	{
		label: "System",
		children: [
			{ label: "File Management" },
			{ label: "Certificate Management" },
			{ label: "Platform" },
			{ label: "Quotas" },
			{ label: "Alert Receivers" },
			{ label: "Tenant Overview" },
			{ label: "Service Credentials" },
		],
	},
];

function isExpandable(item: CommandCenterItem): boolean {
	return item.id === DOCS || SECTIONS.includes(item) || !!item.children?.length;
}

function itemKey(item: CommandCenterItem): ItemKey {
	return item.id ?? item;
}

export class CommandCenter {
	focused = false;
	readonly gutterWidth = 2;
	readonly minPrimaryWidth = 48;
	#open = false;
	#widthLimit?: number;
	#columns = 0;
	#paintedWidth = 0;
	#motion?: { at: number; from: number };
	#animationTimer?: ReturnType<typeof setTimeout>;
	#drag?: { col: number; width: number };
	#closeCol = -1;
	#pressed?: MenuControl | "close";
	#expanded = new Set<ItemKey>();
	#selected?: ItemKey;
	#docsScope?: string;
	#docsCloseCol = -1;
	#followSelection = true;
	#firstLine = 0;
	#bodyStartRow = 2;
	#visibleRows: MenuRow[] = [];

	constructor(
		private readonly options: {
			focus: (focused: boolean) => void;
			requestRender: () => void;
			openInventory?: (args: string) => void;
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

	get #availableWidth(): number {
		return this.#columns - this.gutterWidth - this.minPrimaryWidth;
	}

	#contentWidth(): number {
		const markerWidth = Math.max(visibleWidth(theme.nav.expand), visibleWidth(theme.nav.collapse));
		return this.#menuRows().reduce(
			(longest, { item, depth }) => Math.max(longest, 2 + depth * 2 + markerWidth + visibleWidth(item.label)),
			MIN_WIDTH,
		);
	}

	width(columns: number): number {
		this.#columns = columns;
		if (!this.#open && !this.#motion) return 0;
		if (this.#availableWidth < MIN_WIDTH) {
			this.#motion = undefined;
			this.#paintedWidth = 0;
			return this.#open && this.focused ? columns : 0;
		}
		const target = this.#open
			? Math.min(this.#contentWidth(), this.#availableWidth, this.#widthLimit ?? Infinity)
			: 0;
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
		return Math.max(1, Math.min(this.#availableWidth, Math.round(motion.from + (target - motion.from) * progress)));
	}

	/** The dock compositor draws the resizable edge of this panel. */
	get dividerGlyph(): string {
		return theme.boxRound.vertical;
	}

	get docsSelected(): boolean {
		return typeof this.#selected === "string";
	}

	#menuRows(): MenuRow[] {
		const docs = this.options.docs;
		const scope = docs?.scope();
		if (scope !== this.#docsScope || !docs?.active()) {
			this.#docsScope = scope;
			for (const key of this.#expanded) {
				if (typeof key === "string") this.#expanded.delete(key);
			}
			if (this.docsSelected) this.#selected = DOCS;
		}
		const sections: readonly CommandCenterItem[] = docs?.available()
			? [{ id: DOCS, label: "Docs", children: docs.navigation() }, ...SECTIONS]
			: SECTIONS;
		const rows: MenuRow[] = [];
		const visit = (items: readonly CommandCenterItem[], parent?: CommandCenterItem, depth = 0) => {
			for (const item of items) {
				rows.push({ item, parent, depth });
				if (this.#expanded.has(itemKey(item)) && item.children) visit(item.children, item, depth + 1);
			}
		};
		visit(sections);
		if (!rows.some(({ item }) => itemKey(item) === this.#selected)) this.#select(sections[0]!);
		return rows;
	}

	#markerColumn(depth: number, width: number): number {
		return Math.max(0, Math.min(1 + depth * 2, width - 4));
	}

	#renderRow({ item, depth }: MenuRow, width: number): string[] {
		const key = itemKey(item);
		const arrow = this.#expanded.has(key) ? theme.nav.collapse : theme.nav.expand;
		const closeCol = item.id === DOCS ? this.#docsCloseCol : -1;
		const labelWidth = closeCol >= 0 ? closeCol : width;
		const indent = item.id ? this.#markerColumn(depth, width) : 1 + depth * 2;
		const prefix = isExpandable(item) ? padding(indent) + arrow + " " : padding(indent + visibleWidth(arrow) + 1);
		const indentation = visibleWidth(prefix);
		const labels =
			!item.id && width >= MIN_WIDTH
				? wrapTextWithAnsi(item.label, Math.max(1, labelWidth - indentation))
				: [item.label];
		const selected = !!item.id && this.focused && key === this.#selected;
		const active =
			item.id === DOCS ? this.options.docs?.active() : item.path && item.path === this.options.docs?.current();
		return labels.map((label, index) => {
			const line = truncateToWidth((index === 0 ? prefix : padding(indentation)) + label, labelWidth);
			const painted = theme.fg(active || selected ? "accent" : "text", line);
			const focus = selected ? theme.inverse(painted) : painted;
			const close = theme.getSymbolPreset() === "ascii" ? "x" : "×";
			return closeCol >= 0 ? focus + padding(closeCol - visibleWidth(line)) + theme.fg("muted", close) : focus;
		});
	}

	#footer(width: number, height: number, selected: MenuRow | undefined): string[] {
		if (!this.focused || width < MIN_WIDTH || height < 3) return [];
		const up = selectorKeys("up");
		const down = selectorKeys("down");
		const item = selected?.item;
		const action =
			item?.inventoryArgs || item?.path || item?.id === DOCS
				? "Open"
				: item && isExpandable(item)
					? "Toggle"
					: undefined;
		const confirm = action && selectorKeys("confirm");
		const cancel = selectorKeys("cancel");
		const rightCloses = getKeybindings().getKeys("tui.select.cancel").includes("right");
		const movement = [up, down].filter(Boolean).join("/");
		const leftMoves = movement.split("/").includes("Left");
		const controls = [
			movement && movement !== "Up/Down" && `${movement} Move`,
			confirm && confirm !== "Enter" && `${confirm} ${action}`,
			selected?.parent && !leftMoves && "Left Parent",
			!rightCloses && !item?.id && "Right Chat",
			item?.id && this.options.docs?.active() && "Tab Docs",
			cancel && `${cancel} Close`,
		].filter(Boolean);
		if (!controls.length) return [];
		return wrapTextWithAnsi(controls.join("  "), width - 2)
			.slice(0, height - 2)
			.map(line => ` ${theme.fg("text", line)}`);
	}

	render(width: number, height = Infinity): string[] {
		this.#paintedWidth = width < this.#columns ? width : 0;
		this.#closeCol = width >= visibleWidth(TITLE) + 4 ? width - 2 : -1;
		const title = theme.bold(theme.fg("text", truncateToWidth(` ${TITLE}`, width)));
		const close = theme.getSymbolPreset() === "ascii" ? "x" : "×";
		const header =
			this.#closeCol < 0 ? title : title + padding(this.#closeCol - visibleWidth(title)) + theme.fg("text", close);
		const rows = this.#menuRows();
		this.#docsCloseCol = this.options.docs?.active() && width >= 10 ? width - 2 : -1;
		const selectedRow = rows.find(row => itemKey(row.item) === this.#selected);
		const footer = this.#footer(width, height, selectedRow);
		const lines = rows.flatMap(row => this.#renderRow(row, width).map(text => ({ row, text })));
		this.#bodyStartRow = height - 1 - footer.length > lines.length ? 2 : 1;
		const available = Math.max(0, Math.min(lines.length, height - this.#bodyStartRow - footer.length));
		this.#firstLine = Math.max(0, Math.min(this.#firstLine, lines.length - available));
		if (available > 0 && this.#followSelection) {
			const selectedStart = lines.findIndex(line => line.row === selectedRow);
			const selectedEnd = lines.findLastIndex(line => line.row === selectedRow);
			this.#firstLine = Math.min(selectedStart, Math.max(this.#firstLine, selectedEnd - available + 1));
		}
		const shown = lines.slice(this.#firstLine, this.#firstLine + available);
		this.#visibleRows = shown.map(line => line.row);
		const body = [header, ...(this.#bodyStartRow === 2 ? [""] : []), ...shown.map(line => line.text)];
		const surface = this.options.docs?.available() ? getDocsSurface() : undefined;
		if ((footer.length || surface) && Number.isFinite(height)) {
			body.push(...Array<string>(Math.max(0, height - body.length - footer.length)).fill(""));
		}
		const frame = [...body, ...footer].slice(0, height);
		return surface ? frame.map(line => surface.paint(line, width)) : frame;
	}

	#select(item: CommandCenterItem): void {
		this.#selected = itemKey(item);
		this.#followSelection = true;
	}

	handleInput(data: string): void {
		const rows = this.#menuRows();
		const selected = rows.findIndex(row => itemKey(row.item) === this.#selected);
		const { item, parent } = rows[selected]!;
		const key = parseKey(data);
		if (matchesSelectorKey(data, "up")) this.#select(rows[Math.max(0, selected - 1)]!.item);
		else if (matchesSelectorKey(data, "down")) this.#select(rows[Math.min(rows.length - 1, selected + 1)]!.item);
		else if (key === "home") this.#select(rows[0]!.item);
		else if (key === "end") this.#select(rows.at(-1)!.item);
		else if (!isKeyRepeat(data)) {
			if (key === "left" && item.id && this.#expanded.has(item.id)) this.#toggle(item);
			else if (key === "left" && parent) this.#select(parent);
			else if (key === "right" && item.id) {
				const next = rows[selected + 1];
				if (!isExpandable(item)) this.#activate(item);
				else if (!this.#expanded.has(item.id)) this.#toggle(item);
				else if (next?.parent === item) this.#select(next.item);
			} else if (matchesSelectorKey(data, "confirm") || key === "space") this.#activate(item);
		}
	}

	#toggle(item: CommandCenterItem): void {
		const key = itemKey(item);
		if (this.#expanded.delete(key)) return;
		// The first expansion starts the snapshot that supplies the Docs tree.
		if (key === DOCS && !this.options.docs?.active()) this.options.docs?.open(undefined, false);
		this.#expanded.add(key);
	}

	#activate(item: CommandCenterItem): void {
		this.#select(item);
		if (item.inventoryArgs) this.options.openInventory?.(item.inventoryArgs);
		else if (item.id === DOCS || item.path) {
			const compact = this.#availableWidth < MIN_WIDTH;
			this.options.docs?.open(item.path, compact);
			if (isExpandable(item)) this.#expanded.add(itemKey(item));
		} else if (isExpandable(item)) this.#toggle(item);
	}

	invalidate(): void {}

	get hasMouseCapture(): boolean {
		return !!this.#drag || this.#pressed !== undefined;
	}

	cancelMouseInteraction(): void {
		this.#drag = undefined;
		this.#pressed = undefined;
	}

	leaveMouse(): void {}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		if (this.#drag) {
			if (event.motion || event.release) {
				const desired = Math.max(MIN_WIDTH, this.#drag.width + event.col - this.#drag.col);
				const automatic = Math.min(this.#contentWidth(), this.#availableWidth);
				this.#widthLimit = desired < automatic ? desired : undefined;
			}
			if (event.release) this.#drag = undefined;
			return;
		}
		const close = this.#closeCol >= 0 && row === 0 && col === this.#closeCol;
		const width = this.#paintedWidth || this.#columns;
		const target = col >= 0 && col < width ? this.#visibleRows[row - this.#bodyStartRow] : undefined;
		const hit = close ? "close" : target && this.#control(target, col, width);
		if (this.#pressed !== undefined) {
			if (event.release) {
				const pressed = this.#pressed;
				this.#pressed = undefined;
				if (event.button === 0 && this.#sameControl(pressed, hit)) {
					if (hit === "close") this.close();
					else if (hit?.action === "close-docs") this.options.docs?.close();
					else if (hit) {
						this.open();
						if (hit.action === "expand") {
							this.#select(hit.item);
							this.#toggle(hit.item);
						} else this.#activate(hit.item);
					}
					this.options.requestRender();
				}
			}
			return;
		}
		if (event.wheel !== null && row >= this.#bodyStartRow) {
			this.#followSelection = false;
			this.#firstLine += event.wheel * 3;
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
		if (!hit) this.open();
		this.#pressed = hit;
	}

	#control({ item, depth }: MenuRow, col: number, width: number): MenuControl {
		const scope = item.id ? this.#docsScope : undefined;
		if (item.id === DOCS && col === this.#docsCloseCol) return { item, action: "close-docs", scope };
		if (item.id && isExpandable(item) && col === this.#markerColumn(depth, width)) {
			return { item, action: "expand", scope };
		}
		return { item, action: "activate", scope };
	}

	#sameControl(pressed: MenuControl | "close", hit: MenuControl | "close" | undefined): boolean {
		if (pressed === "close" || hit === "close") return pressed === hit;
		return (
			!!hit &&
			pressed.action === hit.action &&
			itemKey(pressed.item) === itemKey(hit.item) &&
			(!hit.item.id || (pressed.scope === hit.scope && hit.scope === this.options.docs?.scope()))
		);
	}
}
