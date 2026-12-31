import { randomInt } from "node:crypto";
import {
	getCellDimensions,
	type InlineTopPane,
	matchesKey,
	renderImage,
	type SgrMouseEvent,
	TERMINAL,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { DocsBrowser, type DocsFrameSize } from "../../project-docs/browser";
import { DOCS_BUILDING, DocsPreview } from "../../project-docs/preview";
import { buildDocs } from "../../project-docs/runtime";
import { getCurrentThemeName, isLightTheme, theme } from "../theme/theme";

const MIN_DOCS_ROWS = 5;
const MIN_CHAT_ROWS = 7;

export class ProjectDocsPane implements InlineTopPane {
	focused = false;
	readonly preview: DocsPreview;
	#browser?: DocsBrowser;
	#image?: { size: DocsFrameSize; sequence: string };
	#sampling = false;
	#frameTimer?: ReturnType<typeof setTimeout>;
	#input = Promise.resolve();
	#size?: DocsFrameSize;
	#id = randomInt(1, 0x7fffffff);
	#share = 2 / 3;
	#docsRows = 0;
	#totalRows = 0;
	#split = false;
	#resizing = false;
	#dragging = false;
	#pointerDown = false;
	#browserMessage = "";
	#reportedStatus = "";

	constructor(
		private readonly options: {
			cwd: () => string;
			measuredCells: () => boolean;
			requestRender: () => void;
			showStatus: (message: string) => void;
			focus: (active: boolean) => void;
			openExternal: (url: string) => void;
		},
	) {
		this.preview = new DocsPreview({
			cwd: options.cwd,
			changed: () => this.#changed(),
			build: buildDocs,
			load: async (revision, signal) => {
				const browser = await DocsBrowser.open(
					revision,
					signal,
					this.#size ?? { width: 800, height: 480, dark: this.#dark() },
					this.#browser,
				);
				try {
					const image = await this.#capture(browser, this.#size);
					return {
						activate: () => {
							this.#browser = browser;
							this.#browserMessage = "";
							this.#image = image;
						},
						close: () => browser.close(),
					};
				} catch (error) {
					await browser.close();
					throw error;
				}
			},
			removed: () => {
				this.#browser = undefined;
				this.#image = undefined;
				this.#size = undefined;
				this.#browserMessage = "";
				this.#reportedStatus = "";
				this.#resizing = false;
				this.cancelMouseInteraction();
				clearTimeout(this.#frameTimer);
				this.#frameTimer = undefined;
				if (this.focused) options.focus(false);
			},
		});
	}

	invalidate(): void {}

	open(): void {
		if (this.preview.open()) this.options.focus(true);
	}

	close(): void {
		this.preview.close();
	}

	layout(_width: number, height: number): { rows: number; divider: boolean } {
		this.#totalRows = height;
		this.#split = this.preview.active && height >= MIN_DOCS_ROWS + MIN_CHAT_ROWS + 1;
		this.#docsRows = this.#split
			? Math.max(MIN_DOCS_ROWS, Math.min(height - MIN_CHAT_ROWS - 1, Math.round((height - 1) * this.#share)))
			: this.preview.active && this.focused
				? height
				: 0;
		return { rows: this.#docsRows, divider: this.#split };
	}

	#dark(): boolean {
		return !isLightTheme(getCurrentThemeName());
	}

	#changed(): void {
		const message = this.preview.message;
		if (!message) this.#reportedStatus = "";
		else if (this.#browser && message !== DOCS_BUILDING && message !== this.#reportedStatus) {
			this.#reportedStatus = message;
			this.options.showStatus(message);
		}
		this.options.requestRender();
	}

	render(width: number, height = this.#docsRows): string[] {
		const requirement = !TERMINAL.imageProtocol
			? "Docs requires terminal graphics support."
			: !this.options.measuredCells()
				? "Docs requires a terminal that reports pixel cell dimensions."
				: "";
		if (requirement || width <= 0 || height <= 0) {
			this.#size = undefined;
			if (width <= 0 || height <= 0) return [];
			return wrapTextWithAnsi(requirement, width)
				.slice(0, height)
				.map(line => theme.fg("muted", line));
		}
		const cell = getCellDimensions();
		this.#size = { width: width * cell.widthPx, height: height * cell.heightPx, dark: this.#dark() };
		this.#scheduleFrame();
		const image = this.#image;
		if (image?.size.width === this.#size.width && image.size.height === this.#size.height) return [image.sequence];
		const message = this.#browserMessage || (!this.#browser ? this.preview.message : "");
		return message
			? wrapTextWithAnsi(message, width)
					.slice(0, height)
					.map(line => theme.fg("muted", line))
			: [];
	}

	#scheduleFrame(): void {
		if (this.#frameTimer || this.#sampling || !this.#browser || this.#browserMessage) return;
		this.#frameTimer = setTimeout(() => {
			this.#frameTimer = undefined;
			const browser = this.#browser;
			const size = this.#size;
			if (!browser || !size || !this.preview.active) return;
			this.#sampling = true;
			void this.#capture(browser, size)
				.then(image => {
					if (browser !== this.#browser || image?.sequence === this.#image?.sequence) return;
					this.#image = image;
					this.options.requestRender();
				})
				.catch(() => {
					if (browser !== this.#browser) return;
					this.#browserMessage = "Docs browser stopped responding. Close and reopen Docs to reconnect.";
					this.options.showStatus(this.#browserMessage);
					this.options.requestRender();
				})
				.finally(() => {
					this.#sampling = false;
					if (this.#size && !this.#browserMessage) this.#scheduleFrame();
				});
		}, 180).unref();
	}

	async #capture(browser: DocsBrowser, size?: DocsFrameSize) {
		if (!size) return;
		const sequence = renderImage(
			await browser.frame(size),
			{ widthPx: size.width, heightPx: size.height },
			{ imageId: this.#id },
		)?.sequence;
		if (sequence) return { size, sequence };
	}

	#send(action: (browser: DocsBrowser) => Promise<string | undefined>, external = true): void {
		const browser = this.#browser;
		if (!browser) return;
		this.#input = this.#input
			.then(async () => {
				if (browser !== this.#browser) return;
				const url = await action(browser);
				if (url && external && this.#browser === browser) this.options.openExternal(url);
			})
			.catch(() => {});
	}

	#resize(rows: number): void {
		const total = this.#totalRows - 1;
		this.#share = Math.max(MIN_DOCS_ROWS, Math.min(total - MIN_CHAT_ROWS, rows)) / total;
	}

	beginResize(): void {
		this.#resizing = this.#split;
		if (this.#resizing) this.options.showStatus("Use Up or Down to resize Docs. Press Enter when done.");
	}

	handleInput(data: string): void {
		if (this.#resizing) {
			if (matchesKey(data, "escape") || matchesKey(data, "enter")) this.#resizing = false;
			else if (matchesKey(data, "up")) this.#resize(this.#docsRows - 1);
			else if (matchesKey(data, "down")) this.#resize(this.#docsRows + 1);
			return;
		}
		this.#send(browser => browser.key(data));
	}

	get hasMouseCapture(): boolean {
		return this.#dragging || this.#pointerDown;
	}

	cancelMouseInteraction(): void {
		this.#dragging = false;
		if (this.#pointerDown) {
			this.#pointerDown = false;
			this.#send(
				browser =>
					browser.mouse(
						{ button: 0, leftClick: false, motion: false, release: true, wheel: null, row: -1, col: -1 },
						-1,
						-1,
					),
				false,
			);
		}
	}

	suspend(): void {
		this.#size = undefined;
		this.cancelMouseInteraction();
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		if (this.#dragging) {
			if (event.motion || event.release) this.#resize(row);
			if (event.release) this.#dragging = false;
			return;
		}
		if (!this.#pointerDown && event.leftClick) {
			this.options.focus(true);
			this.#dragging = this.#split && row === this.#docsRows;
		}
		const size = this.#size;
		if (!size || this.#image?.size.width !== size.width || this.#image.size.height !== size.height) return;
		const cell = getCellDimensions();
		const x = (col + 0.5) * cell.widthPx;
		const y = (row + 0.5) * cell.heightPx;
		const inside = x >= 0 && x < size.width && y >= 0 && y < size.height;
		if (!inside && !this.#pointerDown) return;
		const activated = event.release && this.#pointerDown && inside;
		if (event.leftClick) this.#pointerDown = true;
		if (event.release) this.#pointerDown = false;
		this.#send(browser => browser.mouse(event, x, y), activated);
	}
}
