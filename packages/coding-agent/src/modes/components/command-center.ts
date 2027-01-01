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
import { theme } from "../theme/theme";
import { matchesSelectorKey, selectorKeys } from "./selector-frame";

const DEFAULT_WIDTH = 36;
const MIN_WIDTH = 24;
const MOTION_MS = 180;
const TITLE = "Command Center";
interface CommandCenterItem {
	readonly label: string;
	readonly children?: readonly CommandCenterItem[];
	readonly inventoryArgs?: string;
}

interface MenuRow {
	item: CommandCenterItem;
	parent: CommandCenterItem | undefined;
	depth: number;
}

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
	return SECTIONS.includes(item) || !!item.children?.length;
}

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
	#pressed?: CommandCenterItem | "close";
	#expanded = new Set<CommandCenterItem>();
	#selected = SECTIONS[0]!;
	#firstLine = 0;
	#bodyStartRow = 2;
	#visibleItems: CommandCenterItem[] = [];

	constructor(
		private readonly options: {
			focus: (focused: boolean) => void;
			requestRender: () => void;
			openInventory?: (args: string) => void;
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

	/** The dock compositor draws the resizable edge of this panel. */
	get dividerGlyph(): string {
		return theme.boxRound.vertical;
	}

	#menuRows(items = SECTIONS, parent?: CommandCenterItem, depth = 0): MenuRow[] {
		const rows: MenuRow[] = [];
		for (const item of items) {
			rows.push({ item, parent, depth });
			if (this.#expanded.has(item) && item.children) {
				rows.push(...this.#menuRows(item.children, item, depth + 1));
			}
		}
		return rows;
	}

	#renderRow({ item, depth }: MenuRow, width: number): string[] {
		const arrow = this.#expanded.has(item) ? theme.nav.collapse : theme.nav.expand;
		const indent = 1 + depth * 2;
		const prefix = isExpandable(item) ? `${padding(indent)}${arrow} ` : padding(indent + visibleWidth(arrow) + 1);
		const indentation = visibleWidth(prefix);
		const labels = width >= MIN_WIDTH ? wrapTextWithAnsi(item.label, Math.max(1, width - indentation)) : [item.label];
		return labels.map((label, index) => {
			const line = truncateToWidth((index === 0 ? prefix : padding(indentation)) + label, width);
			return theme.fg("text", line);
		});
	}

	#footer(width: number, height: number, hasParent: boolean): string[] {
		if (!this.focused || width < MIN_WIDTH || height < 3) return [];
		const up = selectorKeys("up");
		const down = selectorKeys("down");
		const action = this.#selected.inventoryArgs ? "Open" : isExpandable(this.#selected) ? "Toggle" : undefined;
		const confirm = action && selectorKeys("confirm");
		const cancel = selectorKeys("cancel");
		const rightCloses = getKeybindings().getKeys("tui.select.cancel").includes("right");
		const movement = [up, down].filter(Boolean).join("/");
		const leftMoves = movement.split("/").includes("Left");
		const controls = [
			movement && movement !== "Up/Down" && `${movement} Move`,
			confirm && confirm !== "Enter" && `${confirm} ${action}`,
			hasParent && !leftMoves && "Left Parent",
			!rightCloses && "Right Chat",
			cancel && `${cancel} Close`,
		].filter(Boolean);
		if (!controls.length) return [];
		return wrapTextWithAnsi(controls.join("  "), width - 2)
			.slice(0, height - 2)
			.map(line => ` ${theme.fg("text", line)}`);
	}

	render(width: number, height = Infinity): string[] {
		if (width < this.#columns) this.#paintedWidth = width;
		this.#closeCol = width >= visibleWidth(TITLE) + 4 ? width - 2 : -1;
		const title = theme.bold(theme.fg("text", truncateToWidth(` ${TITLE}`, width)));
		const close = theme.getSymbolPreset() === "ascii" ? "x" : "×";
		const header =
			this.#closeCol < 0 ? title : title + padding(this.#closeCol - visibleWidth(title)) + theme.fg("text", close);
		const rows = this.#menuRows();
		const selectedRow = rows.find(row => row.item === this.#selected);
		const footer = this.#footer(width, height, selectedRow?.parent !== undefined);
		const lines = rows.flatMap(row => this.#renderRow(row, width).map(text => ({ item: row.item, text })));
		this.#bodyStartRow = height - 1 - footer.length > lines.length ? 2 : 1;
		const available = Math.max(0, Math.min(lines.length, height - this.#bodyStartRow - footer.length));
		if (available > 0) {
			const selectedStart = lines.findIndex(line => line.item === this.#selected);
			const selectedEnd = lines.findLastIndex(line => line.item === this.#selected);
			this.#firstLine = Math.min(
				selectedStart,
				Math.max(this.#firstLine, selectedEnd - available + 1),
				lines.length - available,
			);
		}
		const shown = lines.slice(this.#firstLine, this.#firstLine + available);
		this.#visibleItems = shown.map(line => line.item);
		const body = [header, ...(this.#bodyStartRow === 2 ? [""] : []), ...shown.map(line => line.text)];
		if (footer.length && Number.isFinite(height)) {
			body.push(...Array<string>(height - body.length - footer.length).fill(""));
		}
		return [...body, ...footer].slice(0, height);
	}

	handleInput(data: string): void {
		const rows = this.#menuRows();
		const selected = rows.findIndex(row => row.item === this.#selected);
		const parent = rows[selected]?.parent;
		const key = parseKey(data);
		if (matchesSelectorKey(data, "up")) this.#selected = rows[Math.max(0, selected - 1)]!.item;
		else if (matchesSelectorKey(data, "down")) this.#selected = rows[Math.min(rows.length - 1, selected + 1)]!.item;
		else if (key === "left" && parent) this.#selected = parent;
		else if (!isKeyRepeat(data) && (matchesSelectorKey(data, "confirm") || key === "space")) {
			this.#activate(this.#selected);
		}
	}

	#activate(item: CommandCenterItem): void {
		this.#selected = item;
		if (item.inventoryArgs) this.options.openInventory?.(item.inventoryArgs);
		else if (isExpandable(item) && !this.#expanded.delete(item)) this.#expanded.add(item);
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
				this.#preferredWidth = this.#constrain(this.#drag.width + event.col - this.#drag.col);
			}
			if (event.release) this.#drag = undefined;
			return;
		}
		const close = this.#closeCol >= 0 && row === 0 && col === this.#closeCol;
		const item =
			col >= 0 && col < (this.#paintedWidth || this.#columns)
				? this.#visibleItems[row - this.#bodyStartRow]
				: undefined;
		const hit = close ? "close" : item;
		if (this.#pressed !== undefined) {
			if (event.release) {
				const pressed = this.#pressed;
				this.#pressed = undefined;
				if (pressed === hit && event.button === 0) {
					if (pressed === "close") this.close();
					else this.#activate(pressed);
				}
			}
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
		if (!close) this.open();
		this.#pressed = hit;
	}
}
