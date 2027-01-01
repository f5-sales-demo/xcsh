import { constants, unwatchFile, watchFile } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import * as path from "node:path";
import {
	type Focusable,
	Image,
	Input,
	Markdown,
	type MarkdownLinkSpan,
	type MarkdownTranscriptRow,
	matchesKey,
	padding,
	replaceTabs,
	type SgrMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { isKeyRepeat } from "@f5-sales-demo/pi-tui/keys";
import { getImageDimensions } from "@f5-sales-demo/pi-tui/terminal-capabilities";
import { type BrowserScreenshotRecord, parseBrowserScreenshotHref } from "../../services/browser-screenshots";
import { readBoundedFile } from "../../utils/bounded-file";
import { getConsoleMarkdownTheme, getMarkdownTheme, highlightCode, theme } from "../theme/theme";
import {
	type InventoryResourceDocument,
	type InventoryResourceTarget,
	isReaderLink,
	paintLinkDestination,
	type ReaderDestination,
	resolveReaderDestination,
} from "./artifact-destination";
import { ScreenshotGallery, type ScreenshotOverlay } from "./screenshot-gallery";
import { safeToolText } from "./tool-evidence";
import {
	findTranscriptRanges,
	highlightTranscript,
	type TranscriptRange,
	TranscriptSelection,
	type TranscriptSelectionOptions,
} from "./transcript-selection";

const TEXT_LIMIT = 2 * 1024 * 1024;
const IMAGE_LIMIT = 8 * 1024 * 1024;
const MIN_SPLIT_WIDTH = 100;
const MIN_PANEL_SPLIT_WIDTH = 47;
const imageTypes: Record<string, string> = {
	".png": "image/png",
	".jpeg": "image/jpeg",
	".jpg": "image/jpeg",
	".webp": "image/webp",
};
const desktopTypes =
	/^(?:html?|svg|gif|hei[cf]|tiff?|bmp|avif|pdf|docx?|odt|rtf|xlsx?|ods|pptx?|odp|mp4|mov|webm|mkv|m4v|avi|mp3|wav|m4a|ogg|flac|aac)$/i;
const revealTypes = /(?:\.(?:zip|tar|gz|tgz|7z|rar|exe|app|dmg|pkg|msi|msix|command)|\.tar\.xz)$/i;

export interface ArtifactPanel {
	render(width: number, height: number): string[];
	handleInput(data: string): void;
	routeMouse(event: SgrMouseEvent, row: number, col: number): void;
	leaveMouse(): void;
	suspend(): void;
	readonly hasMouseCapture: boolean;
	footer(width: number): string;
	readonly preferredWidth?: number;
}

type PreviewLoader = (signal: AbortSignal, publish: (text: string) => void) => Promise<string>;

interface PreviewOptions {
	format?: "text" | "markdown";
	actions?: ReadonlyMap<string, () => void>;
}

type DocumentTarget =
	| Exclude<ReaderDestination, { kind: "web" }>
	| { kind: "markdown"; load(signal: AbortSignal): Promise<string> }
	| { kind: "panel"; panel: ArtifactPanel }
	| InventoryResourceTarget
	| {
			kind: "preview";
			load: PreviewLoader;
			controller: AbortController;
			options: PreviewOptions;
	  };

type ReaderTarget = DocumentTarget | { kind: "conversation" };

export interface ArtifactConversation {
	header?: { fields: readonly (readonly [string, string])[]; synopsis: string };
	status: string;
	messages: {
		author?: string;
		timestamp?: string;
		text: string;
		disclosure?: { key: string; label: string };
	}[];
	loadOlder?: () => void;
}

export interface ArtifactConversationHandle {
	update(content: ArtifactConversation): void;
	focus(): void;
	visible(): boolean;
	close(): void;
}
type Content =
	| { kind: "text"; text: string }
	| { kind: "image"; data: string; mime: string }
	| { kind: "desktop"; reveal: boolean }
	| { kind: "error"; message: string }
	| ({ kind: "conversation" } & ArtifactConversation);

interface Scope {
	owner: object;
	id: string;
	cwd: string;
}

interface ReaderOptions extends TranscriptSelectionOptions {
	scope(): Scope;
	screenshotOverlay?: ScreenshotOverlay;
	screenshotCaption?: (record: BrowserScreenshotRecord) => string;
	readScreenshots?: (runId: string) => readonly Extract<BrowserScreenshotRecord, { path: string }>[];
	readArtifact(id: string, session: string, limit: number): Promise<string | undefined>;
	resourceScope?(): string | undefined;
	supportsResource?(target: InventoryResourceTarget): boolean;
	readResource?(target: InventoryResourceTarget, signal: AbortSignal): Promise<InventoryResourceDocument | undefined>;
	openWeb(url: string): void;
	openConsole?(url: string): void;
	terminalConsoleLinks?(): boolean;
	openDesktop(file: string, reveal: boolean, current: () => boolean): void;
	showImages(): boolean;
	focus(reader: boolean): void;
}

interface DocumentLayout {
	width: number;
	lines: string[];
	rows: Map<number, MarkdownTranscriptRow>;
	anchors: number[];
	sourceRows: number[];
	repliesStart?: number;
	actions: ReaderAction[];
}

type ReaderAction = Omit<MarkdownLinkSpan, "href"> & { row: number } & (
		| { kind: "link"; href: string }
		| { kind: "disclosure"; key: string }
	);

interface Tab {
	key: string;
	target: ReaderTarget;
	conversation?: { onClose: () => void; restoreVisible: boolean };
	expandedMessages?: Set<string>;
	label: string;
	widthOverride?: number;
	generation: number;
	loading?: boolean;
	liveResource?: boolean;
	request?: AbortController;
	content?: Content;
	text?: Markdown;
	image?: Image;
	imageHeight?: number;
	layout?: DocumentLayout;
	selection: TranscriptSelection;
	top: number;
	jump: boolean;
	highlight: boolean;
	query: string;
	hits: TranscriptRange[];
	hit: number;
}

type HeaderTarget = { kind: "select" | "close"; tab: Tab } | { kind: "hide"; tab?: never };
type HeaderControl = HeaderTarget & { start: number; end: number };

function safeDocumentText(text: string): string {
	return Bun.stripANSI(text)
		.replace(/\r\n?/g, "\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu, "");
}

/** Re-resolve Desktop targets for the existing review and confirmation flow. */
export async function resolveArtifactDesktop(file: string, reveal: boolean) {
	try {
		const resolved = await realpath(file);
		const stat = await lstat(resolved);
		const extension = path.extname(resolved).toLowerCase();
		if (reveal) {
			if (!stat.isDirectory() && (!stat.isFile() || !revealTypes.test(resolved))) return undefined;
		} else if (
			!stat.isFile() ||
			stat.mode & 0o111 ||
			!(desktopTypes.test(extension.slice(1)) || imageTypes[extension])
		) {
			return undefined;
		}
		return {
			path: resolved,
			revision: [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(":"),
			description: reveal ? "File manager" : "Default desktop application",
		};
	} catch {
		return undefined;
	}
}

async function readLocalDocument(file: string, addressed: boolean): Promise<Content> {
	const resolved = await realpath(file);
	const ext = path.extname(resolved).toLowerCase();
	const fileHandle = await open(resolved, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const stat = await fileHandle.stat();
		if (stat.isDirectory() && !addressed) return { kind: "desktop", reveal: true };
		if (!stat.isFile()) throw new Error("Only regular files can be previewed.");
		if (!addressed && revealTypes.test(resolved)) return { kind: "desktop", reveal: true };
		if (!addressed && desktopTypes.test(ext.slice(1))) return { kind: "desktop", reveal: false };
		const mime = addressed ? undefined : imageTypes[ext];
		const bytes = await readBoundedFile(fileHandle, stat.size, mime ? IMAGE_LIMIT : TEXT_LIMIT);
		if (mime) {
			const data = bytes.toString("base64");
			if (!getImageDimensions(data, mime)) throw new Error("The file is not a supported image.");
			return { kind: "image", data, mime };
		}
		if (bytes.includes(0)) throw new Error("Binary files cannot be previewed as text.");
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {
			throw new Error("The file is not UTF-8 text.");
		}
		return { kind: "text", text: safeDocumentText(text) };
	} finally {
		await fileHandle.close();
	}
}

export class ArtifactReader implements Focusable {
	focused = false;
	#scope?: Scope;
	#tabs: Tab[] = [];
	#history: Tab[] = [];
	#active?: Tab;
	#visible = false;
	#widthRatio = 1 / 3;
	#panelWidthRatio = 0.34;
	#terminalWidth = 0;
	#height = 0;
	#watch?: () => void;
	#resizeStart?: { ratio: number; widthOverride?: number };
	#drag?: { col: number; width: number };
	#search?: Input;
	#tabFocus = false;
	#headerControls: HeaderControl[] = [];
	#headerPress?: { control: HeaderControl; col: number; moved: boolean };
	#headerHover?: number;
	#actions: ReaderAction[] = [];
	#action?: ReaderAction;
	#pressed?: ReaderAction;
	#hover?: ReaderAction;

	constructor(private readonly options: ReaderOptions) {}

	#sync(): Scope {
		const scope = this.options.scope();
		if (this.#scope?.owner !== scope.owner || this.#scope.id !== scope.id) {
			this.reset();
			this.#scope = scope;
		}
		const liveResources = this.#tabs.filter(
			tab => tab.target.kind === "resource" && (tab.liveResource || tab.request),
		);
		if (liveResources.length && this.options.resourceScope) {
			const binding = this.options.resourceScope();
			const stale = liveResources.filter(tab => tab.target.kind === "resource" && tab.target.context !== binding);
			const active = this.#active;
			for (const tab of stale) if (tab !== active) this.#close(tab);
			if (active && stale.includes(active)) this.#close(active);
		}
		return scope;
	}

	reset(): void {
		this.#watch?.();
		this.#watch = undefined;
		const tabs = this.#tabs;
		this.#tabs = [];
		for (const tab of tabs) {
			tab.image?.dispose();
			tab.request?.abort();
			if (tab.target.kind === "preview") tab.target.controller.abort();
			if (tab.target.kind === "panel") tab.target.panel.suspend();
			tab.conversation?.onClose();
		}
		this.#history = [];
		this.#active = undefined;
		this.#visible = false;
		this.#clearControls();
		if (this.focused) this.options.focus(false);
	}

	#clearControls(): void {
		this.#search = undefined;
		this.#tabFocus = false;
		this.#resizeStart = undefined;
		this.#drag = undefined;
		this.#action = this.#pressed = this.#hover = undefined;
		this.#actions = [];
		this.#headerControls = [];
		this.#headerPress = this.#headerHover = undefined;
	}

	open(href: string, from?: DocumentTarget, focus = true): boolean {
		const scope = this.#sync();
		if (from?.kind === "preview") {
			const action = from.options.actions?.get(href);
			if (!action || this.#active?.target !== from || from.controller.signal.aborted) return false;
			this.#action = this.#hover = undefined;
			this.options.focus(false);
			action();
			return true;
		}
		const screenshot = from?.kind === "resource" ? undefined : parseBrowserScreenshotHref(href);
		if (screenshot) {
			const { runId, order } = screenshot;
			const records = () => this.options.readScreenshots?.(runId) ?? [];
			if (!records().some(record => record.order === order)) return false;
			const tab = this.#tab(
				`panel:screenshot:${runId}`,
				{
					kind: "panel",
					panel: new ScreenshotGallery(
						order,
						scope.cwd,
						records,
						this.options.showImages,
						this.options.requestRender,
						this.options.screenshotOverlay,
						this.options.screenshotCaption,
					),
				},
				"Screenshots",
			);
			if (tab.target.kind === "panel" && tab.target.panel instanceof ScreenshotGallery)
				tab.target.panel.select(order);
			this.#activate(tab, focus);
			return true;
		}
		const destination = resolveReaderDestination(href, from?.kind === "file" ? path.dirname(from.path) : scope.cwd);
		if (!destination) return false;
		if (from?.kind === "resource") {
			if (
				this.#active?.target !== from ||
				destination.kind !== "web" ||
				!this.#actions.some(action => action.kind === "link" && action.href === href) ||
				!this.options.openConsole
			)
				return false;
			this.options.openConsole(destination.url);
			return true;
		}
		if (destination.kind === "web") {
			this.options.openWeb(destination.url);
			return true;
		}
		const key =
			destination.kind === "file"
				? destination.path
				: `artifact:${destination.session ?? scope.id}:${destination.id}`;
		const label =
			destination.kind === "file" ? safeDocumentText(path.basename(destination.path)) : `Output ${destination.id}`;
		this.#open(destination, key, label);
		return true;
	}

	openResource(target: InventoryResourceTarget): void {
		this.#sync();
		const { context, tenant, resourceType, namespace, name, report, row } = target;
		const identity = [context, tenant, resourceType, namespace, name, target.route, target.rowKey];
		if (target.collectionNamespace) identity.push(target.collectionNamespace);
		if (!context || !tenant || !resourceType || namespace === undefined) identity.push(report, String(row));
		this.#open(target, `resource:${JSON.stringify(identity)}`, safeDocumentText(name));
	}

	#open(destination: DocumentTarget, key: string, label: string): void {
		const existing = this.#tabs.find(tab => tab.key === key);
		const tab = existing ?? this.#newTab(key, destination, label);
		const oldRange = tab.target.kind === "file" ? tab.target.range : undefined;
		const range = destination.kind === "file" ? destination.range : undefined;
		if (range) {
			tab.jump = tab.highlight = true;
			tab.selection.reset();
		}
		if (Boolean(oldRange) !== Boolean(range)) {
			tab.loading = false;
			tab.content = undefined;
			tab.layout = undefined;
		}
		tab.target = destination;
		if (!existing) this.#tabs.push(tab);
		this.#activate(tab, true);
	}

	openPreview(id: string, label: string, load: PreviewLoader, options: PreviewOptions = {}): void {
		this.#sync();
		const key = `preview:${id}`;
		const existing = this.#tabs.find(tab => tab.key === key);
		const tab =
			existing ??
			this.#newTab(
				key,
				{ kind: "preview", load, controller: new AbortController(), options },
				safeDocumentText(label),
			);
		if (!existing) this.#tabs.push(tab);
		this.#activate(tab, true);
	}

	closePreviews(): void {
		for (const tab of this.#tabs.slice()) if (tab.target.kind === "preview") this.#close(tab);
	}

	#newTab(key: string, target: ReaderTarget, label: string): Tab {
		return {
			key,
			target,
			label,
			generation: 0,
			content:
				target.kind === "resource" && !this.options.supportsResource?.(target)
					? { kind: "text", text: "Resource details will appear here." }
					: undefined,
			selection: new TranscriptSelection(this.options),
			top: 0,
			jump: false,
			highlight: false,
			query: "",
			hits: [],
			hit: 0,
		};
	}

	openMarkdown(id: string, label: string, load: (signal: AbortSignal) => Promise<string>): void {
		this.#sync();
		const tab = this.#tab(`markdown:${id}`, { kind: "markdown", load }, safeDocumentText(label));
		this.#activate(tab, true);
	}

	activePanel(id: string): ArtifactPanel | undefined {
		const tab = this.#active;
		if (this.#visible && tab?.key === `panel:${id}` && tab.target.kind === "panel") return tab.target.panel;
	}

	panelVisible(id: string): boolean {
		return this.activePanel(id) !== undefined;
	}

	togglePanel(id: string, label: string, create: () => ArtifactPanel): void {
		this.#sync();
		const key = `panel:${id}`;
		const existing = this.#tabs.find(tab => tab.key === key);
		if (existing && this.panelVisible(id)) this.#close(existing);
		else this.#activate(existing ?? this.#tab(key, { kind: "panel", panel: create() }, label), true);
		this.options.requestRender();
	}

	closePanel(id: string): void {
		const tab = this.#tabs.find(tab => tab.key === `panel:${id}`);
		if (!tab) return;
		this.#close(tab);
		this.options.requestRender();
	}

	#tab(key: string, target: DocumentTarget, label: string): Tab {
		const existing = this.#tabs.find(tab => tab.key === key);
		if (existing) return existing;
		const tab = this.#newTab(key, target, label);
		this.#tabs.push(tab);
		return tab;
	}

	/** Show a live conversation in a session tab without saving it as an artifact. */
	openConversation(label: string, content: ArtifactConversation, onClose: () => void): ArtifactConversationHandle {
		this.#sync();
		const tab = this.#newTab(
			`conversation:${crypto.randomUUID()}`,
			{ kind: "conversation" },
			safeDocumentText(label),
		);
		tab.conversation = { onClose, restoreVisible: this.#visible };
		tab.content = { ...content, kind: "conversation" };
		this.#tabs.push(tab);
		this.#activate(tab, true);
		const present = () => this.#tabs.includes(tab);
		return {
			update: current => {
				if (!present()) return;
				tab.content = { ...current, kind: "conversation" };
				if (tab.layout) tab.layout.width = 0;
				this.options.requestRender();
			},
			focus: () => {
				if (present()) this.#activate(tab, true);
			},
			visible: () => this.#visible && this.#active === tab,
			close: () => {
				if (!present()) return;
				this.#close(tab);
				this.options.requestRender();
			},
		};
	}

	#activate(tab: Tab, focus: boolean): void {
		if (this.#active !== tab) this.#suspendActive();
		this.#active = tab;
		this.#history = this.#history.filter(entry => entry !== tab);
		this.#history.push(tab);
		this.#visible = true;
		this.#clearControls();
		this.#watch?.();
		this.#watch = undefined;
		if (tab.target.kind === "file") {
			const file = tab.target.path;
			const listener = () => void this.#load(tab);
			watchFile(file, { persistent: false, interval: 500 }, listener);
			this.#watch = () => unwatchFile(file, listener);
		}
		if (
			tab.target.kind !== "panel" &&
			!tab.loading &&
			(tab.target.kind === "file" ||
				!tab.content ||
				(tab.target.kind === "markdown" && tab.content.kind === "error"))
		)
			void this.#load(tab);
		if (focus) this.options.focus(true);
		this.options.requestRender();
	}

	async #load(tab: Tab): Promise<void> {
		const target = tab.target;
		if (target.kind === "panel") return;
		if (target.kind === "resource") {
			await this.#loadResource(tab, target);
			return;
		}
		const scope = this.#scope!;
		if (target.kind === "conversation") return;
		const generation = ++tab.generation;
		const isCurrent = () => {
			const now = this.#sync();
			return (
				scope.owner === now.owner &&
				scope.id === now.id &&
				tab.generation === generation &&
				this.#tabs.includes(tab)
			);
		};
		tab.loading = true;
		const controller = target.kind === "markdown" ? new AbortController() : undefined;
		if (controller) tab.request = controller;
		let content: Content;
		try {
			if (target.kind === "file") {
				content = await readLocalDocument(target.path, target.range !== undefined);
			} else if (target.kind === "markdown") {
				content = { kind: "text", text: safeDocumentText(await target.load(controller!.signal)) };
			} else if (target.kind === "preview") {
				const { signal } = target.controller;
				const text = await target.load(signal, text => {
					if (!signal.aborted && isCurrent())
						this.#applyContent(tab, { kind: "text", text: safeDocumentText(text) });
				});
				if (target.controller.signal.aborted) return;
				content = { kind: "text", text: safeDocumentText(text) };
			} else {
				if (target.session !== undefined && target.session !== scope.id)
					throw new Error("Output is unavailable in this session.");
				const text = await this.options.readArtifact(target.id, scope.id, TEXT_LIMIT);
				if (text === undefined) throw new Error("Output is unavailable in this session.");
				content = { kind: "text", text: safeDocumentText(safeToolText(text)) };
			}
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			content = {
				kind: "error",
				message:
					code === "ENOENT" || code === "ENOTDIR"
						? "File unavailable."
						: code
							? "Unable to read the file."
							: safeDocumentText(String((error as Error).message ?? error)),
			};
		}
		if (controller?.signal.aborted || !isCurrent()) return;
		tab.loading = false;
		if (controller) tab.request = undefined;
		this.#applyContent(tab, content);
	}

	#applyContent(tab: Tab, content: Content): void {
		if (tab.content?.kind === "text" && content.kind === "text" && tab.content.text === content.text) return;
		tab.image?.dispose();
		tab.image = undefined;
		tab.imageHeight = undefined;
		tab.text = undefined;
		tab.content = content;
		if (
			content.kind === "text" &&
			(tab.target.kind === "markdown" ||
				(tab.target.kind === "preview" && tab.target.options.format === "markdown") ||
				(tab.target.kind === "file" && !tab.target.range && /\.(?:md|markdown|mdown)$/i.test(tab.target.path)))
		) {
			const target = tab.target;
			tab.text = new Markdown(content.text, 0, 0, getMarkdownTheme(), undefined, {
				interactiveLink:
					target.kind === "preview" ? href => target.options.actions?.has(href) === true : isReaderLink,
				omitEmptyTableHeaders: true,
			});
		}
		// Keep the previous layout long enough to map the reading position to the new content.
		if (tab.layout) tab.layout.width = 0;
		this.options.requestRender();
	}

	async #loadResource(tab: Tab, target: InventoryResourceTarget) {
		tab.request?.abort();
		const controller = new AbortController();
		const scope = this.#scope;
		const isCurrent = () => {
			this.#sync();
			return (
				!controller.signal.aborted &&
				tab.request === controller &&
				this.#scope === scope &&
				this.#tabs.includes(tab)
			);
		};
		tab.request = controller;
		tab.loading = true;
		tab.liveResource = false;
		tab.content = undefined;
		tab.text = undefined;
		tab.layout = undefined;
		this.#clearControls();
		this.options.requestRender();
		let document: InventoryResourceDocument | undefined;
		try {
			document = await this.options.readResource?.(target, controller.signal);
		} catch {
			document = { markdown: "XC could not read the resource details in the active context." };
		}
		if (!isCurrent()) return;
		tab.loading = false;
		tab.liveResource = document !== undefined;
		tab.top = 0;
		tab.layout = undefined;
		const evidence = safeDocumentText(document?.markdown ?? "Resource details will appear here.");
		const analyze = document?.analyze;
		const withAnalysis = (analysis: string) => {
			const heading = /^#{1,6} [^\n]+/.exec(evidence)?.[0] ?? "";
			const details = evidence.slice(heading.length).replace(/^\n+/, "");
			return [heading, `### Summary\n\n${safeDocumentText(analysis)}`, details].filter(Boolean).join("\n\n");
		};
		const text = analyze ? withAnalysis("Generating summary…") : evidence;
		tab.content = { kind: "text", text };
		const consoleLinks = document?.consoleLinks;
		tab.text = document
			? new Markdown(text, 0, 0, getConsoleMarkdownTheme(), undefined, {
					interactiveLink: href => this.options.openConsole !== undefined && consoleLinks?.has(href) === true,
					terminalLink: href => this.options.terminalConsoleLinks?.() === true && consoleLinks?.has(href) === true,
					omitEmptyTableHeaders: true,
				})
			: undefined;
		if (this.#active === tab) this.#clearControls();
		this.options.requestRender();
		if (!analyze) {
			tab.request = undefined;
			return;
		}

		let analysis: string | undefined;
		try {
			analysis = await analyze(controller.signal);
		} catch {
			analysis = undefined;
		}
		if (!isCurrent()) return;
		tab.request = undefined;
		this.#replaceResourceReport(
			tab,
			withAnalysis(analysis ?? "Summary is unavailable. Close and reopen the resource to retry."),
		);
	}

	#replaceResourceReport(tab: Tab, markdown: string): void {
		tab.content = { kind: "text", text: markdown };
		tab.text?.setText(markdown);
		const previous = tab.layout;
		tab.layout = undefined;
		tab.selection.reset();
		if (previous?.width && tab.top > 0) {
			const { lines } = this.#layoutDocument(tab, previous.width);
			// The report below the analysis may have moved. Keep its visible rows in place.
			const shift = lines.length - previous.lines.length;
			if (
				tab.top + shift >= 0 &&
				previous.lines.slice(tab.top).every((line, row) => line === lines[tab.top + shift + row])
			)
				tab.top += shift;
		}
		if (this.#active === tab) this.#action = this.#pressed = this.#hover = undefined;
		this.options.requestRender();
	}

	available(): boolean {
		this.#sync();
		return this.#active !== undefined;
	}

	action(action: string): boolean {
		if (!this.available()) return false;
		const tab = this.#active!;
		switch (action) {
			case "app.artifacts.focus":
				if (!this.#visible) this.#activate(tab, true);
				else this.options.focus(true);
				break;
			case "app.artifacts.tabs":
				if (!this.#visible) this.#activate(tab, true);
				else this.options.focus(true);
				this.#tabFocus = true;
				break;
			case "app.artifacts.composer":
				this.options.focus(false);
				break;
			case "app.artifacts.hide":
				if (!this.#visible) this.#activate(tab, true);
				else this.#hide();
				break;
			case "app.artifacts.close":
				this.#close(tab);
				break;
			case "app.artifacts.resize":
				if (!this.#visible || !this.#canSplit(this.#terminalWidth)) return false;
				this.#resizeStart = { ratio: this.#activeWidthRatio(), widthOverride: tab.widthOverride };
				this.options.focus(true);
				break;
			default:
				return false;
		}
		this.options.requestRender();
		return true;
	}

	#suspendActive(): void {
		this.#active?.image?.invalidate();
		if (this.#active?.target.kind === "panel") this.#active.target.panel.suspend();
	}

	#hide(): void {
		this.#suspendActive();
		this.#visible = false;
		this.#watch?.();
		this.#watch = undefined;
		this.#clearControls();
		this.options.focus(false);
	}

	#close(tab: Tab): void {
		if (tab.target.kind === "preview") tab.target.controller.abort();
		tab.image?.dispose();
		tab.request?.abort();
		if (tab.target.kind === "panel" && tab !== this.#active) tab.target.panel.suspend();
		this.#tabs = this.#tabs.filter(entry => entry !== tab);
		this.#history = this.#history.filter(entry => entry !== tab);
		const conversation = tab.conversation;
		if (tab === this.#active) {
			const previous = this.#history.at(-1);
			if (previous) {
				this.#activate(previous, !conversation && this.focused);
				if (conversation) {
					if (conversation.restoreVisible) this.options.focus(false);
					else this.#hide();
				}
			} else {
				this.#hide();
				this.#active = undefined;
			}
		}
		conversation?.onClose();
	}

	width(columns: number): number {
		this.#sync();
		this.#terminalWidth = columns;
		if (!this.#visible) {
			if (!this.#active && this.focused) this.options.focus(false);
			return 0;
		}
		if (!this.#canSplit(columns)) return this.focused ? columns : 0;
		const preferred = this.#preferredPanelWidth();
		const width =
			preferred === undefined
				? Math.round(columns * this.#activeWidthRatio())
				: (this.#active?.widthOverride ?? preferred);
		return Math.max(22, Math.min(columns - 23, width));
	}

	#layoutConversation(tab: Tab, layout: DocumentLayout, content: ArtifactConversation): void {
		const gutter = layout.width >= 8 ? " " : "";
		const inset = layout.width >= 4 ? " " : "";
		const inner = Math.max(1, layout.width - 2 * (gutter.length + inset.length));
		const cardBg = (text: string) => theme.bg("toolPendingBg", text);
		const row = (text: string, styled = text, card = false, after = "\n", badge = "") => {
			layout.rows.set(layout.lines.length, { start: gutter.length + inset.length, text: badge + text, after });
			if (!card) {
				layout.lines.push(gutter + inset + styled);
				return;
			}
			const blank = padding(inner - visibleWidth(badge + text));
			const badgeSegment = badge ? theme.selected(badge) : "";
			layout.lines.push(`${gutter}${cardBg(inset)}${badgeSegment}${cardBg(styled + blank + inset)}${gutter}`);
		};
		if (content.header) {
			for (const [label, value] of content.header.fields) {
				for (const part of wrapTextWithAnsi(safeDocumentText(`${label} · ${value}`), inner)) row(part, part, true);
			}
			row("", "", true);
			row("Synopsis", theme.bold("Synopsis"), true);
			for (const part of wrapTextWithAnsi(safeDocumentText(content.header.synopsis), inner)) row(part, part, true);
			row("", "", true);
			row("");
		}
		for (const part of wrapTextWithAnsi(safeDocumentText(content.status), inner)) row(part, theme.fg("dim", part));
		if (content.header) layout.repliesStart = layout.lines.length;
		for (const message of content.messages) {
			row("");
			const author = safeDocumentText(message.author ?? "").trim() || "Unknown author";
			const initial = Array.from(author)[0]?.toUpperCase() ?? "?";
			const badge = truncateToWidth(` ${initial} `, inner);
			const name = truncateToWidth(` ${author}`, Math.max(0, inner - visibleWidth(badge)));
			row(name, theme.bold(name), true, "\n", badge);
			if (message.timestamp) {
				const indent = inner >= 16 ? padding(visibleWidth(badge) + 1) : "";
				for (const part of wrapTextWithAnsi(
					safeDocumentText(message.timestamp),
					Math.max(1, inner - indent.length),
				)) {
					const date = indent + part;
					row(date, theme.fg("dim", date), true);
				}
			}
			const disclosure = message.disclosure;
			if (disclosure) {
				const expanded = tab.expandedMessages?.has(disclosure.key) === true;
				const label = truncateToWidth(`${expanded ? "▾" : "▸"} ${safeDocumentText(disclosure.label)}`, inner);
				const start = gutter.length + inset.length;
				layout.actions.push({
					kind: "disclosure",
					key: disclosure.key,
					row: layout.lines.length,
					start,
					end: start + visibleWidth(label),
				});
				row(label, theme.fg("accent", label), true);
				if (!expanded) {
					row("", "", true);
					continue;
				}
			}
			row("", "", true);
			const text = safeDocumentText(message.text).trimEnd() || "Message text unavailable.";
			for (const line of text.split("\n")) {
				const source = replaceTabs(line);
				const parts = wrapTextWithAnsi(source, inner);
				let offset = 0;
				for (const [index, part] of parts.entries()) {
					const start = source.indexOf(part, offset);
					if (start >= 0) offset = start + part.length;
					const next = parts[index + 1];
					const nextStart = next === undefined ? -1 : source.indexOf(next, offset);
					const separator = next === undefined ? "\n" : nextStart < 0 ? " " : source.slice(offset, nextStart);
					row(part, part, true, separator);
				}
			}
			row("", "", true);
		}
	}

	#layoutDocument(tab: Tab, width: number): DocumentLayout {
		if (tab.layout?.width === width) return tab.layout;
		const old = tab.layout;
		const layout: DocumentLayout = { width, lines: [], rows: new Map(), anchors: [], sourceRows: [], actions: [] };
		const content = tab.content;
		if (content?.kind === "conversation") this.#layoutConversation(tab, layout, content);
		else if (content?.kind === "text") {
			if (tab.text) {
				const heading =
					tab.target.kind === "preview" ? [...wrapTextWithAnsi(theme.bold(tab.label), width), ""] : [];
				layout.lines = [...heading, ...tab.text.render(width)];
				tab.text.transcriptRows.forEach((entry, index) => {
					if (entry) {
						const row = heading.length + index;
						layout.rows.set(row, entry);
						for (const link of entry.links ?? []) layout.actions.push({ kind: "link", ...link, row });
					}
				});
			} else {
				const preview = tab.target.kind === "preview";
				const source =
					preview && content.text.startsWith("{") ? highlightCode(content.text, "json") : content.text.split("\n");
				if (preview) layout.lines.push(...wrapTextWithAnsi(theme.bold(tab.label), width), "");
				const numbers = tab.target.kind === "file" && tab.target.range !== undefined;
				const numberWidth = numbers && width > 12 ? String(source.length).length + 1 : 0;
				for (const [index, line] of source.entries()) {
					const parts = wrapTextWithAnsi(replaceTabs(line), Math.max(1, width - numberWidth));
					for (const [partIndex, part] of parts.entries()) {
						const prefix =
							partIndex === 0 && numberWidth
								? theme.fg("dim", String(index + 1).padStart(numberWidth - 1) + " ")
								: padding(numberWidth);
						layout.rows.set(layout.lines.length, {
							start: numberWidth,
							text: preview ? Bun.stripANSI(part) : part,
							after: partIndex === parts.length - 1 ? "\n" : "",
						});
						layout.lines.push(prefix + part);
						layout.sourceRows.push(index + 1);
					}
				}
			}
		}
		let offset = 0;
		for (const [row, line] of layout.lines.entries()) {
			layout.anchors.push(offset);
			const entry = layout.rows.get(row);
			offset += Math.max(1, entry ? entry.text.length + entry.after.length : Bun.stripANSI(line).length);
		}
		if (old && old !== layout) {
			let previous = old.anchors[tab.top] ?? 0;
			if (old.repliesStart !== undefined && layout.repliesStart !== undefined && tab.top >= old.repliesStart) {
				previous += (layout.anchors[layout.repliesStart] ?? 0) - (old.anchors[old.repliesStart] ?? 0);
			}
			tab.top = Math.max(
				0,
				layout.anchors.findLastIndex(anchor => anchor <= previous),
			);
			tab.selection.reset();
		}
		tab.layout = layout;
		this.#find(tab, false);
		return layout;
	}

	#find(tab: Tab, reveal: boolean, step = 0): void {
		if (!tab.layout) return;
		if (!step) tab.hits = findTranscriptRanges(tab.layout, tab.query);
		const count = tab.hits.length;
		tab.hit = step && count ? (tab.hit + count + step) % count : Math.min(tab.hit, Math.max(0, count - 1));
		const hit = tab.hits[tab.hit];
		if (reveal && hit) tab.top = hit.anchor.row;
	}

	#tabLabel(tab: Tab, width: number): string {
		const label = ` ${tab.label} `;
		const target = tab.target;
		if (target.kind !== "resource") return truncateToWidth(label, width);
		const peers = this.#tabs.filter(entry => entry.label === tab.label);
		if (peers.length < 2) return truncateToWidth(label, width);
		const values = [target.name, target.namespace, target.tenant, target.resourceLabel];
		const scope = values.find(
			(value, index) =>
				value &&
				peers.every(peer => {
					if (peer === tab || peer.target.kind !== "resource") return true;
					return (
						value !==
						[peer.target.name, peer.target.namespace, peer.target.tenant, peer.target.resourceLabel][index]
					);
				}),
		);
		const qualifier = scope ? safeDocumentText(scope) : "Tab " + (peers.indexOf(tab) + 1);
		const suffix = truncateToWidth(` · ${qualifier} `, Math.max(0, width - 3));
		return truncateToWidth(` ${tab.label}`, width - visibleWidth(suffix)) + suffix;
	}

	#tabsLine(width: number, active: Tab): string {
		this.#headerControls = [];
		if (width < 1) return "";
		let line = "";
		let cells = 0;
		const append = (text: string, target: HeaderTarget, accent = false) => {
			const end = cells + visibleWidth(text);
			this.#headerControls.push({ ...target, start: cells, end });
			line += theme.fg(accent ? "accent" : "dim", text);
			cells = end;
		};
		const padTo = (column: number) => {
			line += padding(column - cells);
			cells = column;
		};
		const available = width - Math.min(3, width - 1);
		const preferred = Math.max(4, Math.min(24, Math.floor(available / Math.min(3, this.#tabs.length))));
		const gutter = this.#tabs.length * preferred > available && available >= 8 ? 2 : 0;
		const space = available - 2 * gutter;
		const itemWidth = Math.min(preferred, space);
		const capacity = Math.max(1, Math.floor(space / itemWidth));
		const index = this.#tabs.indexOf(active);
		const first = Math.max(0, index - capacity + 1);
		const end = Math.min(first + capacity, this.#tabs.length);
		const previous = this.#tabs[first - 1];
		if (gutter && previous) append("‹", { kind: "select", tab: previous });
		padTo(gutter);
		for (const tab of this.#tabs.slice(first, end)) {
			const close = itemWidth > 2;
			const label = this.#tabLabel(tab, itemWidth - (close ? 2 : 0));
			append(tab === active && this.#tabFocus ? theme.bold(label) : label, { kind: "select", tab }, tab === active);
			if (close) {
				append("×", { kind: "close", tab }, tab === active);
				padTo(cells + 1);
			}
		}
		const next = this.#tabs[end];
		if (gutter && next) {
			padTo(available - 1);
			append("›", { kind: "select", tab: next });
		}
		if (available < width) {
			padTo(available);
			append(width - available === 3 ? " » " : "»", { kind: "hide" });
		}
		const hovered = this.#headerControls.find(
			({ start, end }) => this.#headerHover !== undefined && this.#headerHover >= start && this.#headerHover < end,
		);
		return hovered ? highlightTranscript(line, hovered.start, hovered.end, width) : line;
	}

	render(width: number, height = this.#height): string[] {
		this.#height = height;
		const tab = this.#active;
		if (!tab || height < 1) return [];
		const header = this.#tabsLine(width, tab);
		if (height === 1) return [header];
		const bodyHeight = Math.max(0, height - 2);
		if (tab.target.kind === "panel") {
			const lines = tab.target.panel.render(width, bodyHeight);
			const footer = this.#resizeStart !== undefined ? "Resize · ←/→ · Enter/Esc" : tab.target.panel.footer(width);
			return [
				header,
				...Array.from({ length: bodyHeight }, (_, row) => lines[row] ?? ""),
				theme.fg("dim", truncateToWidth(footer, width)),
			];
		}
		const layout = this.#layoutDocument(tab, width);
		const range = tab.target.kind === "file" ? tab.target.range : undefined;
		if (tab.jump && range && layout.sourceRows.length) {
			const index = layout.sourceRows.indexOf(range.start);
			tab.top = index < 0 ? Math.max(0, layout.lines.length - bodyHeight) : index;
			tab.jump = false;
		}
		tab.top = Math.max(0, Math.min(tab.top, Math.max(0, layout.lines.length - 1)));
		let lines: string[];
		if (tab.content?.kind === "image") {
			if (bodyHeight && tab.imageHeight !== bodyHeight) {
				tab.image?.dispose();
				tab.imageHeight = bodyHeight;
				tab.image = new Image(
					tab.content.data,
					tab.content.mime,
					{ fallbackColor: text => theme.fg("dim", text) },
					{
						filename: tab.label,
						disabled: () => !this.options.showImages(),
						onReady: this.options.requestRender,
						maxHeightCells: bodyHeight,
					},
				);
			}
			lines = tab.image?.render(width).slice(0, bodyHeight) ?? [];
		} else if (tab.content?.kind === "text" || tab.content?.kind === "conversation") {
			lines = layout.lines.slice(tab.top, tab.top + bodyHeight);
			if (range && tab.highlight) {
				lines = lines.map((line, row) => {
					const source = layout.sourceRows[tab.top + row]!;
					const start =
						range.column && source === range.start && layout.sourceRows[tab.top + row - 1] !== source
							? (layout.rows.get(tab.top + row)?.start ?? 0) + range.column - 1
							: 0;
					return source >= range.start && source <= range.end
						? highlightTranscript(
								line + padding(width - visibleWidth(line)),
								Math.min(width - 1, start),
								width,
								width,
							)
						: line;
				});
			}
			lines = tab.selection.paint(
				lines,
				{
					lines: layout.lines,
					rows: layout.rows,
					sourceTop: tab.top,
					screenRow: 1,
					width,
					height,
					visible: lines.length,
				},
				tab.hits[tab.hit],
			);
		} else {
			const message =
				tab.content?.kind === "error"
					? tab.content.message
					: tab.content?.kind === "desktop"
						? tab.content.reveal
							? "Reveal in file manager"
							: "Open in desktop application"
						: "Loading…";
			lines = wrapTextWithAnsi(theme.fg("dim", message), width).slice(0, bodyHeight);
		}
		this.#actions = layout.actions;
		const selected = this.#action;
		if (selected?.kind === "disclosure")
			this.#action = this.#actions.find(action => action.kind === "disclosure" && action.key === selected.key);
		const action = this.#action ?? this.#hover;
		if (action) {
			const row = action.row - tab.top;
			if (lines[row] !== undefined) {
				lines[row] = highlightTranscript(lines[row]!, action.start, action.end, width);
				if (action.kind === "link" && tab.target.kind !== "preview" && tab.target.kind !== "resource")
					paintLinkDestination(lines, row, width, action.href);
			}
		}
		const footer = this.#search
			? `Find ${this.#search.render(Math.max(1, width - 18))[0]} ${tab.hits.length ? `${tab.hit + 1}/${tab.hits.length}` : "No matches"}`
			: this.#resizeStart !== undefined
				? "Resize · ←/→ · Enter/Esc"
				: tab.content?.kind === "desktop" || tab.content?.kind === "image"
					? "o open · Esc close"
					: tab.content?.kind === "conversation"
						? `${layout.actions.length ? "↑/↓ · Tab/Enter" : "↑/↓ read"} · F3 find · Esc close${tab.content.loadOlder ? " · L older" : ""}`
						: `↑/↓ read · F3 find · ${layout.actions.some(action => action.kind === "link") ? "Tab link · " : ""}Esc close`;
		return [
			header,
			...Array.from({ length: bodyHeight }, (_, row) => lines[row] ?? ""),
			theme.fg("dim", truncateToWidth(footer, width)),
		];
	}

	invalidate(): void {
		for (const tab of this.#tabs) if (tab.layout) tab.layout.width = 0;
	}

	#move(tab: Tab, top: number): void {
		tab.top = Math.max(0, Math.min(top, Math.max(0, (tab.layout?.lines.length ?? 0) - 1)));
		this.#hover = this.#action = undefined;
	}

	#canSplit(columns: number): boolean {
		return columns >= (this.#active?.target.kind === "panel" ? MIN_PANEL_SPLIT_WIDTH : MIN_SPLIT_WIDTH);
	}

	#preferredPanelWidth(): number | undefined {
		const target = this.#active?.target;
		return target?.kind === "panel" ? target.panel.preferredWidth : undefined;
	}

	#activeWidthRatio(): number {
		return this.#active?.target.kind === "panel" ? this.#panelWidthRatio : this.#widthRatio;
	}

	#setWidthRatio(ratio: number): void {
		if (this.#active?.target.kind === "panel") this.#panelWidthRatio = ratio;
		else this.#widthRatio = ratio;
	}

	#resize(width: number): void {
		const clamped = Math.max(22, Math.min(this.#terminalWidth - 23, width));
		if (this.#active && this.#preferredPanelWidth() !== undefined) this.#active.widthOverride = clamped;
		else this.#setWidthRatio(clamped / this.#terminalWidth);
	}

	#cycleTab(delta: number): void {
		const index = this.#tabs.indexOf(this.#active!);
		const tabFocus = this.#tabFocus;
		this.#activate(this.#tabs[(index + this.#tabs.length + delta) % this.#tabs.length]!, true);
		this.#tabFocus = tabFocus;
	}

	#activateAction(tab: Tab, action: ReaderAction): void {
		if (action.kind === "link") {
			this.open(action.href, tab.target.kind === "conversation" ? undefined : tab.target);
			return;
		}
		tab.expandedMessages ??= new Set();
		if (!tab.expandedMessages.delete(action.key)) tab.expandedMessages.add(action.key);
		if (tab.top > action.row) tab.top = Math.max(0, action.row - 2);
		if (tab.layout) tab.layout.width = 0;
		this.#hover = undefined;
		this.options.requestRender();
	}

	handleInput(data: string): void {
		if (!this.available()) return;
		const tab = this.#active!;
		const is = (key: Parameters<typeof matchesKey>[1]) => matchesKey(data, key);
		// A held key may repeat after the viewer has returned focus to the reader.
		if (isKeyRepeat(data) && (is("escape") || is("enter"))) return;
		if (this.#resizeStart !== undefined) {
			const step =
				is("left") || is("h")
					? 1
					: is("right") || is("l")
						? -1
						: is("shift+left")
							? 10
							: is("shift+right")
								? -10
								: 0;
			if (step) this.#resize(this.width(this.#terminalWidth) + step);
			if (is("escape")) {
				tab.widthOverride = this.#resizeStart.widthOverride;
				this.#setWidthRatio(this.#resizeStart.ratio);
			}
			if (is("escape") || is("enter")) this.#resizeStart = undefined;
		} else if (this.#search) {
			if (is("escape") || is("enter")) {
				if (is("escape")) {
					tab.query = "";
					this.#find(tab, false);
				}
				this.#search = undefined;
			} else if (is("ctrl+n") || is("ctrl+p")) this.#find(tab, true, is("ctrl+p") ? -1 : 1);
			else {
				this.#search.handleInput(data);
				tab.query = this.#search.getValue();
				tab.hit = 0;
				this.#find(tab, true);
			}
		} else if (
			tab.selection.handleKey(
				data,
				row => this.#move(tab, row),
				() => {},
			)
		) {
			return;
		} else if (is("escape")) {
			if (this.#action) this.#action = undefined;
			else if (this.#tabFocus) this.#tabFocus = false;
			else if (tab.query) {
				tab.query = "";
				this.#find(tab, false);
			} else if (tab.highlight) tab.highlight = false;
			else this.#close(tab);
		} else if (tab.target.kind === "panel" && !this.#tabFocus) {
			tab.target.panel.handleInput(data);
		} else if (is("f3") && tab.target.kind !== "panel") {
			this.#search = new Input();
			this.#search.setValue(tab.query);
		} else if (is("ctrl+n") || is("ctrl+p")) {
			this.#find(tab, true, is("ctrl+p") ? -1 : 1);
		} else if (is("ctrl+space")) {
			tab.selection.start(tab.hits[tab.hit]?.anchor);
		} else if (this.#tabFocus && (is("left") || is("right") || is("tab") || is("shift+tab"))) {
			this.#cycleTab(is("left") || is("shift+tab") ? -1 : 1);
		} else if (this.#tabFocus && is("enter")) {
			this.#tabFocus = false;
		} else if (is("l") && tab.content?.kind === "conversation") {
			tab.content.loadOlder?.();
		} else if (is("tab") || is("shift+tab")) {
			const previous = this.#actions.findIndex(
				action => action.row === this.#action?.row && action.start === this.#action.start,
			);
			const reverse = is("shift+tab");
			const next =
				previous < 0
					? reverse
						? this.#actions.length - 1
						: 0
					: (previous + this.#actions.length + (reverse ? -1 : 1)) % this.#actions.length;
			const action = this.#actions[next];
			if (action) {
				if (action.row < tab.top || action.row >= tab.top + this.#height - 2)
					this.#move(tab, action.kind === "disclosure" ? action.row - 2 : action.row);
				this.#action = action;
			}
		} else if (is("enter") && this.#action) {
			this.#activateAction(tab, this.#action);
		} else if (
			is("o") &&
			tab.target.kind === "file" &&
			(tab.content?.kind === "desktop" || tab.content?.kind === "image")
		) {
			this.options.openDesktop(
				tab.target.path,
				tab.content.kind === "desktop" && tab.content.reveal,
				() => this.available() && this.#active === tab,
			);
		} else if (is("up") || is("down") || is("pageUp") || is("pageDown") || is("home") || is("end")) {
			if (is("home")) this.#move(tab, 0);
			else if (is("end")) this.#move(tab, (tab.layout?.lines.length ?? 0) - Math.max(1, this.#height - 2));
			else
				this.#move(
					tab,
					tab.top +
						(is("up") || is("pageUp") ? -1 : 1) *
							(is("pageUp") || is("pageDown") ? Math.max(1, this.#height - 3) : 1),
				);
		}
		this.options.requestRender();
	}

	get hasMouseCapture(): boolean {
		return (
			!!this.#headerPress ||
			!!this.#pressed ||
			!!this.#drag ||
			this.#active?.selection.hasMouseCapture === true ||
			(this.#active?.target.kind === "panel" && this.#active.target.panel.hasMouseCapture)
		);
	}

	leaveMouse(): void {
		this.#hover = this.#headerHover = undefined;
		if (this.#active?.target.kind === "panel") this.#active.target.panel.leaveMouse();
	}

	#routeHeaderMouse(event: SgrMouseEvent, row: number, col: number): boolean {
		const hit = row === 0 && this.#headerControls.find(control => col >= control.start && col < control.end);
		if (event.motion) this.#headerHover = hit && (event.button & 3) === 3 ? col : undefined;
		const press = this.#headerPress;
		if (press) {
			if (event.motion && (row !== 0 || press.col !== col)) press.moved = true;
			if (event.release) {
				this.#headerPress = undefined;
				if (
					!press.moved &&
					event.button === 0 &&
					press.col === col &&
					hit &&
					hit.kind === press.control.kind &&
					hit.tab === press.control.tab
				) {
					if (hit.kind === "hide") this.#hide();
					else if (hit.kind === "close") this.#close(hit.tab);
					else this.#activate(hit.tab, true);
				}
			}
			return true;
		}
		if (row !== 0 || !event.leftClick) return false;
		if (event.button === 0 && hit) {
			this.#headerPress = { control: hit, col, moved: false };
			this.#pressed = undefined;
		}
		return true;
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		if (!this.available()) return;
		const tab = this.#active!;
		if (col === -1 && event.leftClick) {
			this.#drag = { col: event.col, width: this.width(this.#terminalWidth) };
			return;
		}
		if (this.#drag) {
			if (event.motion || event.release) this.#resize(this.#drag.width + this.#drag.col - event.col);
			if (event.release) this.#drag = undefined;
			return;
		}
		if (event.wheel !== null && (row === 0 || tab.target.kind !== "panel")) {
			if (row === 0) {
				if (this.#tabs.length > 1) this.#cycleTab(event.wheel);
			} else this.#move(tab, tab.top + event.wheel * 3);
			return;
		}
		if (this.#routeHeaderMouse(event, row, col)) return;
		if (event.leftClick) this.options.focus(true);
		if (tab.target.kind === "panel") {
			tab.target.panel.routeMouse(event, row - 1, col);
			return;
		}
		const action =
			row > 0 && row < this.#height - 1
				? this.#actions.find(action => action.row === tab.top + row - 1 && col >= action.start && col < action.end)
				: undefined;
		if (event.motion) this.#hover = (event.button & 3) === 3 ? action : undefined;
		if (event.leftClick) {
			this.#action = undefined;
			this.#pressed = action;
		}
		const click = tab.selection.routeMouse(event, { row: row - 1, col }, this.#pressed !== undefined);
		if (event.release) {
			const pressed = this.#pressed;
			this.#pressed = undefined;
			if (click && action && pressed && action.row === pressed.row && action.start === pressed.start) {
				const same =
					action.kind === "link"
						? pressed.kind === "link" && action.href === pressed.href
						: pressed.kind === "disclosure" && action.key === pressed.key;
				if (same) this.#activateAction(tab, action);
			}
		}
	}
}
