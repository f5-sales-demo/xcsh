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
const SECTIONS = [
	"Statistics",
	"DNS",
	"Sites",
	"Load Balancers",
	"Shared Objects",
	"Security",
	"Network",
	"System",
] as const;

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
	#pressed?: number | "close";
	#expanded = new Set<number>();
	#selected = 0;
	#firstSection = 0;
	#sectionStartRow = 2;
	#visibleSections = 0;

	constructor(private readonly options: { focus: (focused: boolean) => void; requestRender: () => void }) {}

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

	#footer(width: number, height: number): string[] {
		if (!this.focused || width < MIN_WIDTH || height < 3) return [];
		const up = selectorKeys("up");
		const down = selectorKeys("down");
		const toggle = selectorKeys("confirm");
		const cancel = selectorKeys("cancel");
		const rightCloses = getKeybindings().getKeys("tui.select.cancel").includes("right");
		const movement = [up, down].filter(Boolean).join("/");
		const controls = [
			movement && movement !== "Up/Down" && `${movement} Move`,
			toggle && toggle !== "Enter" && `${toggle} Toggle`,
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
		const footer = this.#footer(width, height);
		const bodyHeight = height - 1 - footer.length;
		this.#sectionStartRow = bodyHeight > SECTIONS.length ? 2 : 1;
		this.#visibleSections = Math.max(0, Math.min(SECTIONS.length, height - this.#sectionStartRow - footer.length));
		if (this.#visibleSections > 0) {
			this.#firstSection = Math.min(
				this.#selected,
				Math.max(this.#firstSection, this.#selected - this.#visibleSections + 1),
				SECTIONS.length - this.#visibleSections,
			);
		}
		const sections = SECTIONS.slice(this.#firstSection, this.#firstSection + this.#visibleSections).map(
			(label, row) => {
				const index = row + this.#firstSection;
				const arrow = this.#expanded.has(index) ? theme.nav.collapse : theme.nav.expand;
				const focused = this.focused && index === this.#selected;
				const cursor = focused ? theme.nav.cursor : padding(visibleWidth(theme.nav.cursor));
				const line = truncateToWidth(` ${cursor} ${arrow} ${label}`, width);
				if (!focused) return theme.fg("text", line);
				return theme.bg("selectedBg", theme.fg("selectedText", line + padding(width - visibleWidth(line))));
			},
		);
		const body = [header, ...(this.#sectionStartRow === 2 ? [""] : []), ...sections];
		if (footer.length && Number.isFinite(height)) {
			body.push(...Array<string>(height - body.length - footer.length).fill(""));
		}
		return [...body, ...footer].slice(0, height);
	}

	handleInput(data: string): void {
		if (matchesSelectorKey(data, "up")) this.#selected = Math.max(0, this.#selected - 1);
		else if (matchesSelectorKey(data, "down")) this.#selected = Math.min(SECTIONS.length - 1, this.#selected + 1);
		else if (!isKeyRepeat(data) && (matchesSelectorKey(data, "confirm") || parseKey(data) === "space")) {
			this.#toggleSection(this.#selected);
		}
	}

	#toggleSection(index: number): void {
		if (!this.#expanded.delete(index)) this.#expanded.add(index);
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
		const sectionRow = row - this.#sectionStartRow;
		const section =
			col >= 0 &&
			col < (this.#paintedWidth || this.#columns) &&
			sectionRow >= 0 &&
			sectionRow < this.#visibleSections
				? this.#firstSection + sectionRow
				: undefined;
		const hit = close ? "close" : section;
		if (this.#pressed !== undefined) {
			if (event.release) {
				const pressed = this.#pressed;
				this.#pressed = undefined;
				if (pressed === hit && event.button === 0) {
					if (pressed === "close") this.close();
					else {
						this.#selected = pressed;
						this.#toggleSection(pressed);
					}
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
