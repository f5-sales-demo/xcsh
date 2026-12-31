import { join } from "node:path";
import {
	type InlineTopPane,
	Markdown,
	type MarkdownLinkSpan,
	matchesKey,
	type SgrMouseEvent,
	TERMINAL,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { projectImageFrames } from "@f5-sales-demo/pi-tui/image-frame";
import { DocsDocuments, docsHeadingSlug } from "../../project-docs/documents";
import type { DocsNavEntry } from "../../project-docs/navigation";
import { DocsPreview } from "../../project-docs/preview";
import { buildDocs } from "../../project-docs/runtime";
import { type DocsSurface, getDocsSurface, getMarkdownTheme } from "../theme/theme";
import { highlightTranscript } from "./transcript-selection";

const MIN_DOCS_ROWS = 5;
const MIN_CHAT_ROWS = 7;

type Link = MarkdownLinkSpan & { row: number };
type ReadingPosition = { path: string; top: number };

export class ProjectDocsPane implements InlineTopPane {
	focused = false;
	readonly preview: DocsPreview;
	#documents?: DocsDocuments;
	#document?: Markdown;
	#surface?: DocsSurface;
	#path?: string;
	#history: ReadingPosition[] = [];
	#lines: string[] = [];
	#links: Link[] = [];
	#pressed?: Link;
	#selected?: Link;
	#top = 0;
	#anchor?: string;
	#share = 2 / 3;
	#docsRows = 0;
	#totalRows = 0;
	#width = 0;
	#split = false;
	#resizing = false;
	#dragging = false;
	#reportedStatus = "";

	constructor(
		private readonly options: {
			cwd: () => string;
			requestRender: () => void;
			showStatus: (message: string) => void;
			showImages?: () => boolean;
			focus: (active: boolean) => void;
			openExternal: (url: string) => void;
		},
	) {
		const publishSite = !!process.env.XCSH_DOCS_RUNTIME;
		this.preview = new DocsPreview({
			cwd: options.cwd,
			changed: () => this.#changed(),
			build: publishSite ? buildDocs : undefined,
			load: async (revision, signal) => {
				const documents = new DocsDocuments(
					revision.homepage,
					revision.input,
					publishSite ? join(revision.root, "site") : undefined,
				);
				const path = revision.page ?? (this.#path && documents.has(this.#path) ? this.#path : documents.homepage);
				const surface = getDocsSurface();
				const text = documents.read(path, surface.appearance);
				signal.throwIfAborted();
				return {
					activate: () => {
						const top = this.#path === path ? this.#top : 0;
						this.#documents = documents;
						this.#setPage(path, text, top, undefined, surface);
					},
					close: async () => {},
				};
			},
			removed: () => {
				this.#documents = undefined;
				this.#document?.unmount();
				this.#document = undefined;
				this.#surface = undefined;
				this.#path = undefined;
				this.#history = [];
				this.#lines = [];
				this.#links = [];
				this.#selected = undefined;
				this.#reportedStatus = "";
				this.#resizing = false;
				this.cancelMouseInteraction();
				if (this.focused) options.focus(false);
			},
		});
	}

	invalidate(): void {
		this.#document?.invalidate();
	}

	open(): void {
		if (this.preview.open()) this.options.focus(true);
	}

	get currentPage(): string | undefined {
		return this.#path;
	}

	get navigation(): readonly DocsNavEntry[] {
		return this.#documents?.navigation(this.#path) ?? [];
	}

	openNavigationPage(path: string | undefined, focus: boolean): void {
		if (!this.preview.open()) return;
		if (this.#documents) this.#navigate(path ?? this.#documents.homepage);
		else if (path) void this.preview.present(path);
		if (focus) this.options.focus(true);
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

	#changed(): void {
		const message = this.preview.message;
		if (!message) this.#reportedStatus = "";
		else if (this.#document && !this.preview.loading && message !== this.#reportedStatus) {
			this.#reportedStatus = message;
			this.options.showStatus(message);
		}
		this.options.requestRender();
	}

	#setPage(path: string, text: string, top: number, anchor?: string, surface = getDocsSurface()): void {
		this.#surface = surface;
		this.#path = path;
		this.#top = top;
		this.#anchor = anchor;
		this.#links = [];
		this.#lines = [];
		this.#selected = undefined;
		this.#pressed = undefined;
		this.#document?.unmount();
		const documents = this.#documents!;
		this.#document = new Markdown(text, 0, 0, getMarkdownTheme(), undefined, {
			interactiveLink: href => !!this.#documents?.resolve(href, path),
			omitEmptyTableHeaders: true,
			mediaOptions: {
				resolve: ({ source, alt }) => documents.image(path, source, alt, surface.background),
				onInvalidate: this.options.requestRender,
				disabled: () => this.options.showImages?.() === false,
				altFallback: true,
				maxHeightCells: 16,
			},
		});
	}

	#move(top: number): void {
		this.#top = Math.max(0, Math.min(top, this.#lines.length - this.#docsRows));
	}

	#jumpToAnchor(anchor: string): void {
		const used = new Set<string>();
		for (const heading of this.#document?.transcriptHeadings ?? []) {
			const base = docsHeadingSlug(heading.text);
			let slug = base;
			for (let duplicate = 1; used.has(slug); duplicate++) slug = `${base}-${duplicate}`;
			if (slug === anchor) {
				this.#move(heading.row);
				return;
			}
			used.add(slug);
		}
	}

	render(width: number, height = this.#docsRows): string[] {
		if (width <= 0 || height <= 0) return [];
		const surface = getDocsSurface();
		if (this.#surface !== surface && this.#documents && this.#path) {
			const path = this.#path;
			this.#setPage(path, this.#documents.read(path, surface.appearance), this.#top, this.#anchor, surface);
		}
		const document = this.#document;
		if (!document) {
			const lines = wrapTextWithAnsi(this.preview.message, width);
			return Array.from({ length: height }, (_, row) => surface.paint(lines[row] ?? "", width));
		}
		const lines = document.render(width);
		if (lines !== this.#lines) {
			const selected = this.#selected;
			this.#lines = lines;
			this.#links = document.transcriptRows.flatMap((item, row) =>
				(item?.links ?? []).map(link => ({ ...link, row })),
			);
			this.#selected = this.#links.find(link => link.href === selected?.href && link.row === selected.row);
		}
		this.#width = width;
		this.#move(this.#top);
		if (this.#anchor) {
			this.#jumpToAnchor(this.#anchor);
			this.#anchor = undefined;
		}
		const visible = projectImageFrames(lines, this.#top, height).slice();
		const selection = this.focused ? this.#selected : undefined;
		if (selection) {
			const row = selection.row - this.#top;
			const line = visible[row];
			if (line !== undefined) visible[row] = highlightTranscript(line, selection.start, selection.end, width);
		}
		return Array.from({ length: height }, (_, row) => {
			const line = visible[row] ?? "";
			return TERMINAL.isImageLine(line) ? line : surface.paint(line, width);
		});
	}

	#activate(link: Link): void {
		const documents = this.#documents;
		const path = this.#path;
		if (!documents || !path) return;
		const target = documents.resolve(link.href, path);
		if (!target) return;
		if ("url" in target) {
			this.options.openExternal(target.url);
		} else if (target.path === path && target.anchor) {
			this.#jumpToAnchor(target.anchor);
		} else {
			this.#navigate(target.path, target.anchor);
		}
	}

	#navigate(target: string, anchor?: string): void {
		const documents = this.#documents;
		if (!documents) return;
		try {
			const surface = getDocsSurface();
			const text = documents.read(target, surface.appearance);
			if (this.#path && target !== this.#path) {
				this.#history.push({ path: this.#path, top: this.#top });
				if (this.#history.length > 32) this.#history.shift();
			}
			this.#setPage(target, text, 0, anchor, surface);
			this.options.requestRender();
		} catch (error) {
			this.options.showStatus(error instanceof Error ? error.message : "Could not open the Docs page.");
		}
	}

	#back(): void {
		const documents = this.#documents;
		while (documents && this.#history.length) {
			const previous = this.#history.pop()!;
			if (!documents.has(previous.path)) continue;
			try {
				const surface = getDocsSurface();
				this.#setPage(
					previous.path,
					documents.read(previous.path, surface.appearance),
					previous.top,
					undefined,
					surface,
				);
			} catch (error) {
				this.options.showStatus(error instanceof Error ? error.message : "Could not open the Docs page.");
			}
			break;
		}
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
		const is = (key: Parameters<typeof matchesKey>[1]) => matchesKey(data, key);
		if (this.#resizing) {
			if (is("escape") || is("enter")) this.#resizing = false;
			else if (is("up")) this.#resize(this.#docsRows - 1);
			else if (is("down")) this.#resize(this.#docsRows + 1);
			return;
		}
		if (is("tab") || is("shift+tab")) {
			const count = this.#links.length;
			if (!count) return;
			const index = this.#selected ? this.#links.indexOf(this.#selected) : -1;
			const next = is("shift+tab") ? (index <= 0 ? count - 1 : index - 1) : (index + 1) % count;
			this.#selected = this.#links[next];
			const row = this.#selected!.row;
			if (row < this.#top || row >= this.#top + this.#docsRows) this.#move(row);
		} else if (is("enter") && this.#selected) this.#activate(this.#selected);
		else if (is("backspace")) this.#back();
		else if (is("home")) this.#move(0);
		else if (is("end")) this.#move(this.#lines.length);
		else if (is("up")) this.#move(this.#top - 1);
		else if (is("down")) this.#move(this.#top + 1);
		else if (is("pageUp")) this.#move(this.#top - Math.max(1, this.#docsRows - 1));
		else if (is("pageDown")) this.#move(this.#top + Math.max(1, this.#docsRows - 1));
	}

	get hasMouseCapture(): boolean {
		return this.#dragging || !!this.#pressed;
	}

	cancelMouseInteraction(): void {
		this.#dragging = false;
		this.#pressed = undefined;
	}

	suspend(): void {
		this.cancelMouseInteraction();
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		if (this.#dragging) {
			if (event.motion || event.release) this.#resize(row);
			if (event.release) this.#dragging = false;
			return;
		}
		const inside = row >= 0 && row < this.#docsRows && col >= 0 && col < this.#width;
		const link = inside
			? this.#links.find(link => link.row === row + this.#top && col >= link.start && col < link.end)
			: undefined;
		if (event.release && this.#pressed) {
			if (link === this.#pressed) this.#activate(link);
			this.#pressed = undefined;
		} else if (inside && event.wheel !== null) {
			this.#move(this.#top + event.wheel * 3);
		} else if (event.leftClick) {
			this.options.focus(true);
			this.#dragging = this.#split && row === this.#docsRows;
			this.#pressed = link;
		}
	}
}
