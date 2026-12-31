import { padding, type SgrMouseEvent, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { theme } from "../theme/theme";

const DEFAULT_WIDTH = 36;
const MIN_WIDTH = 24;
const MOTION_MS = 180;
const TITLE = "Command Center";
const MESSAGE = "Command Center features are coming soon.";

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
	#docsPressed?: "open" | "close";
	#docsCloseCol = -1;
	#docsRow = -1;

	constructor(
		private readonly options: {
			focus: (focused: boolean) => void;
			requestRender: () => void;
			docs?: { available: () => boolean; active: () => boolean; open: () => void; close: () => void };
		},
	) {}

	openDocs(): boolean {
		if (!this.options.docs?.available()) return false;
		this.options.docs.open();
		return true;
	}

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
		if (width < this.#columns) this.#paintedWidth = width;
		this.#closeCol = width >= visibleWidth(TITLE) + 4 ? width - 2 : -1;
		const title = theme.fg(this.focused ? "accent" : "text", truncateToWidth(` ${TITLE}`, width));
		const header =
			this.#closeCol < 0 ? title : title + padding(this.#closeCol - visibleWidth(title)) + theme.fg("muted", "×");
		const message = width >= 3 ? wrapTextWithAnsi(MESSAGE, width - 2).map(line => ` ${theme.fg("muted", line)}`) : [];
		this.#docsRow = this.options.docs?.available() && height > 2 ? 2 : -1;
		const active = this.options.docs?.active();
		this.#docsCloseCol = this.#docsRow >= 0 && active && width >= 10 ? width - 2 : -1;
		if (this.#docsRow < 0) return [header, "", ...message].slice(0, height);
		const docs = this.focused ? " › Docs" : "   Docs";
		const label = theme.fg(this.focused || active ? "accent" : "text", truncateToWidth(docs, width));
		const closeDocs =
			this.#docsCloseCol >= 0 ? padding(this.#docsCloseCol - visibleWidth(label)) + theme.fg("muted", "×") : "";
		return [header, "", label + closeDocs];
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
		const docs = this.#docsRow >= 0 && row === this.#docsRow && col >= 0 && col < 8;
		const closeDocs = this.#docsCloseCol >= 0 && row === this.#docsRow && col === this.#docsCloseCol;
		if (this.#docsPressed) {
			if (event.release) {
				const action = this.#docsPressed;
				this.#docsPressed = undefined;
				if (event.button !== 0) return;
				if (action === "open" && docs) this.openDocs();
				else if (action === "close" && closeDocs) this.options.docs?.close();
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
		else if (closeDocs) this.#docsPressed = "close";
		else if (docs) this.#docsPressed = "open";
		else this.open();
	}
}
