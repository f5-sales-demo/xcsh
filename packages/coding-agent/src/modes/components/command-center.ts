import {
	type InlineLeftRail,
	padding,
	type SgrMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { theme } from "../theme/theme";

const DEFAULT_WIDTH = 36;
const MIN_WIDTH = 24;
const MOTION_MS = 180;
const RAIL_WIDTH = 4;
const MIN_PRIMARY_WIDTH = 48;

export const ACTIVITY_PANELS = [
	{ title: "Command Center", icon: "▦", action: "app.commandCenter.toggle" },
	{ title: "Placeholder 1", icon: "◇", action: "app.commandCenter.togglePlaceholder1" },
	{ title: "Placeholder 2", icon: "▤", action: "app.commandCenter.togglePlaceholder2" },
] as const;

type ActivityPanel = (typeof ACTIVITY_PANELS)[number];

export class CommandCenter {
	focused = false;
	readonly gutterWidth = 2;
	readonly minPrimaryWidth = MIN_PRIMARY_WIDTH;
	#panel: ActivityPanel = ACTIVITY_PANELS[0];
	#open = false;
	#preferredWidth = DEFAULT_WIDTH;
	#columns = 0;
	#paintedWidth = 0;
	#motion?: { at: number; from: number };
	#animationTimer?: ReturnType<typeof setTimeout>;
	#drag?: { col: number; width: number };
	#closeCol = -1;
	#closePressed = false;

	constructor(private readonly options: { focus: (focused: boolean) => void; requestRender: () => void }) {}

	get selectedPanel(): ActivityPanel | undefined {
		return this.#open ? this.#panel : undefined;
	}

	toggle(panel: ActivityPanel): void {
		if (this.selectedPanel === panel) this.close();
		else this.open(panel);
	}

	open(panel: ActivityPanel = ACTIVITY_PANELS[0]): void {
		if (this.#panel !== panel) this.cancelMouseInteraction();
		this.#panel = panel;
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
		if (width < this.#columns) this.#paintedWidth = width;
		this.#closeCol = width >= visibleWidth(this.#panel.title) + 4 ? width - 2 : -1;
		const title = theme.fg(this.focused ? "accent" : "text", truncateToWidth(` ${this.#panel.title}`, width));
		const header =
			this.#closeCol < 0 ? title : title + padding(this.#closeCol - visibleWidth(title)) + theme.fg("muted", "×");
		const content =
			this.#panel === ACTIVITY_PANELS[0] ? "Command Center features are coming soon." : "Features are coming soon.";
		const message = width >= 3 ? wrapTextWithAnsi(content, width - 2).map(line => ` ${theme.fg("muted", line)}`) : [];
		return [header, "", ...message].slice(0, height);
	}

	invalidate(): void {}

	get hasMouseCapture(): boolean {
		return !!this.#drag || this.#closePressed;
	}

	cancelMouseInteraction(): void {
		this.#drag = undefined;
		this.#closePressed = false;
	}

	leaveMouse(): void {}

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
		if (!event.leftClick || event.button !== 0) return;
		if (col >= this.#paintedWidth && this.#paintedWidth > 0) {
			if (!this.#motion) {
				this.options.focus(true);
				this.#drag = { col: event.col, width: this.#paintedWidth };
			}
			return;
		}
		if (close) this.#closePressed = true;
		else this.open(this.#panel);
	}
}

export class ActivityRail implements InlineLeftRail {
	#pressed?: ActivityPanel;

	constructor(private readonly center: CommandCenter) {}

	width(columns: number, leftFocused: boolean): number {
		return columns >= RAIL_WIDTH + (leftFocused ? MIN_WIDTH : MIN_PRIMARY_WIDTH) ? RAIL_WIDTH : 0;
	}

	render(width: number, height: number): string[] {
		const ascii = theme.getSymbolPreset() === "ascii";
		return ACTIVITY_PANELS.slice(0, height).map((panel, index) => {
			const selected = this.center.selectedPanel === panel;
			const marker = selected ? (ascii ? ">" : "▏") : " ";
			const icon = ascii ? String(index + 1) : panel.icon;
			const row = marker + icon;
			const label = row + padding(width - visibleWidth(row));
			return selected ? theme.bg("selectedBg", theme.fg("accent", label)) : theme.fg("muted", label);
		});
	}

	get hasMouseCapture(): boolean {
		return this.#pressed !== undefined;
	}

	cancelMouseInteraction(): void {
		this.#pressed = undefined;
	}

	leaveMouse(): void {}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		const hit = col >= 0 && col < RAIL_WIDTH ? ACTIVITY_PANELS[row] : undefined;
		if (event.release) {
			const pressed = this.#pressed;
			this.#pressed = undefined;
			if (pressed && pressed === hit && event.button === 0) this.center.toggle(pressed);
		} else if (event.leftClick && event.button === 0) {
			this.#pressed = hit;
		}
	}
}
