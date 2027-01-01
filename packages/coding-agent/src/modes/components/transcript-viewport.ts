import {
	type Component,
	Container,
	Input,
	parseSgrMouse,
	SelectList,
	type SgrMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "@f5-sales-demo/pi-tui";
import type { MarkdownLinkSpan, MarkdownTranscriptRow } from "@f5-sales-demo/pi-tui/components/markdown";
import { projectImageFrames } from "@f5-sales-demo/pi-tui/image-frame";
import { isKeyRelease, matchesKey } from "@f5-sales-demo/pi-tui/keys";
import { parseBrowserScreenshotHref } from "../../services/browser-screenshots";
import type { SupportTicketSelection } from "../../services/xcsh-support";
import { consoleLinkForeground, getSelectListTheme, theme } from "../theme/theme";
import { type InventoryResourceTarget, isReaderLink, paintLinkDestination } from "./artifact-destination";
import { AssistantMessageComponent } from "./assistant-message";
import { CloudstatusCardComponent, type TranscriptRowDisclosure } from "./cloudstatus-card";
import { DisposableContainer, GutterBlock } from "./gutter-block";
import {
	InventoryCardComponent,
	InventoryDocumentComponent,
	type InventoryResourceLink,
	inventoryNameLinkStyle,
} from "./inventory-card";
import { TenantOverviewComponent } from "./tenant-overview";
import { safeToolText } from "./tool-evidence";
import { ToolExecutionComponent, type TranscriptScreenshot } from "./tool-execution";
import {
	findTranscriptRanges,
	highlightTranscript,
	type TranscriptPoint,
	type TranscriptRange,
	TranscriptSelection,
	type TranscriptSelectionOptions,
	transcriptText,
} from "./transcript-selection";
import {
	type PaintedTooltip,
	paintTranscriptOverlay,
	placeTranscriptTooltip,
	type RelatedStatusNotice,
	type TranscriptTooltip,
} from "./transcript-tooltip";
import { UserMessageComponent } from "./user-message";

type Header = {
	row: number;
	headingRow: number;
	start: number;
	end: number;
	detailEnd?: number;
	selectionGroup?: string;
	keyboardOnly?: boolean;
	highlightOnHover?: false;
	tooltip?: TranscriptTooltip;
	activate?: TranscriptRowDisclosure["activate"];
	selector?: TranscriptRowDisclosure["selector"];
};
type Span = { component: Component; start: number; end: number };
type ReadingPosition = { component: Component; row: number; logical?: number } | number | undefined;
type CopyTarget = { component: Component; part: number; start: number; end: number; label: string; text: string };
type FindHit = { component: Component; range: TranscriptRange; folded: boolean };
type Control = Pick<Header, "start" | "end"> & {
	id: string;
	action: () => void;
	separate?: boolean;
	destination?: string;
	resource?: InventoryResourceTarget;
	hoverStyle?: "inline";
	keyboard?: boolean;
	thumbnail?: boolean;
	component?: Component;
};
type Layout = {
	lines: string[];
	rows: Map<number, MarkdownTranscriptRow>;
	headers: Map<string, Header>;
	resources: Map<number, (InventoryResourceLink & { owner: Span })[]>;
	actions: Map<string, Control & { row: number }>;
	spans: Span[];
	targets: CopyTarget[];
	supportControls: { row: number; control: Control }[];
	thumbnails: TranscriptScreenshot[];
	prompts: Span[];
	streaming?: AssistantMessageComponent;
};

function layout(lines: string[] = []): Layout {
	return {
		lines,
		rows: new Map(),
		headers: new Map(),
		resources: new Map(),
		actions: new Map(),
		spans: [],
		targets: [],
		supportControls: [],
		thumbnails: [],
		prompts: [],
	};
}

const RETURN = "return";
const PROMPT = "prompt";
const LINK = "link:";
const OSC8_WEB_LINK =
	/(?<open>\x1b\]8;[^;]*;(?<href>https?:\/\/[^\p{Cc}]+)(?:\x07|\x1b\\))(?<label>.*?)(?<close>\x1b\]8;;(?:\x07|\x1b\\))/gu;

export class TranscriptViewport extends DisposableContainer {
	/** Startup output belongs to the viewport and survives clearing conversation rows. */
	readonly startup = new Container();
	#session?: string;
	#sessionExpansions = new Map<string, Set<string>>();
	#expanded = new Set<string>();
	#focused?: string;
	#anchor?: { id: string; row: number };
	#position?: ReadingPosition;
	#sourceTop = 0;
	#height = 0;
	#available = 0;
	#terminalHeight = 0;
	#width = 0;
	#layout = layout();
	#pinned?: Layout;
	#projected = this.#layout;
	#painted = new Map<number, Control[]>();
	#pressed?: { control: Control; row: number; col: number };
	#hover?: string;
	#hoverPoint?: TranscriptPoint;
	#pinnedTooltip?: string;
	#tooltipPanel?: PaintedTooltip & { id: string };
	#selector?: {
		id: string;
		list?: SelectList;
		pageSize?: number;
		panel?: { top: number; left: number; width: number; height: number };
	};
	#linkPointer = false;
	#keyboardLink?: string;
	#selection: TranscriptSelection;
	#tail?: { component?: Component; text?: string; length: number };
	#newActivity = false;
	#browser?: { before: ReadingPosition; compact: boolean; prompt: Component };
	#find?: { before: ReadingPosition; editing: boolean; hits: FindHit[]; index: number };
	#findInput = new Input();
	#searchCard?: string;
	#revealFind = false;
	#copy?: { before: ReadingPosition; target: CopyTarget };
	#selectionSeed?: TranscriptPoint;
	#revealRow?: number;
	#dragScroll?: ReturnType<typeof setInterval>;
	#dragEdge?: { event: SgrMouseEvent; row: number; col: number };

	constructor(
		private readonly sessionId: () => string,
		private readonly shortcut: () => string,
		private readonly options: TranscriptSelectionOptions & {
			openLink?(url: string): void;
			openStatusNotice?(notice: RelatedStatusNotice): void;
			openResource?(target: InventoryResourceTarget): void;
			openSupportTicket?(selection: SupportTicketSelection): boolean;
		},
	) {
		super();
		this.#selection = new TranscriptSelection(options);
	}

	#syncSession(): void {
		const id = this.sessionId();
		if (this.#session === id) return;
		this.#session = id;
		this.#expanded = this.#sessionExpansions.get(id) ?? new Set<string>();
		this.cancelInteraction();
		this.#focused = this.#anchor = this.#position = undefined;
		this.#height = this.#sourceTop = 0;
		this.#layout = this.#projected = layout();
		this.#tail = undefined;
		this.#newActivity = false;
		this.#findInput.setValue("");
	}

	override clear(): void {
		super.clear();
		this.cancelInteraction();
	}

	#card(component: Component): ToolExecutionComponent | undefined {
		return component instanceof ToolExecutionComponent && component.disclosureId ? component : undefined;
	}

	override invalidate(): void {
		this.startup.invalidate();
		super.invalidate();
	}

	override render(width: number): string[] {
		this.#syncSession();
		const reflow = this.#width !== width;
		if (reflow) {
			this.leaveMouse();
			this.#pressed = undefined;
			this.#selection.reset();
			this.#pinned = undefined;
			this.#width = width;
		}
		const rendered = layout(this.startup.render(width));
		const shortcut = this.shortcut();
		let afterCloudstatusCard = false;
		let cloudstatusFooter = false;
		for (const child of this.children) {
			const component = child instanceof GutterBlock ? child.child : child;
			const card = this.#card(component);
			const inventory = component instanceof InventoryCardComponent ? component : undefined;
			const rowCard =
				inventory ?? (component instanceof CloudstatusCardComponent ? component : card?.cloudstatusCard);
			try {
				rowCard?.setExpandedRows(this.#expanded);
				const id = card?.disclosureId;
				if (card && id)
					card.setDisclosure(this.#expanded.has(id) || id === this.#searchCard, this.#focused === id, shortcut);
				const rows = child.render(width);
				if (!rows.length) continue;
				if (afterCloudstatusCard && transcriptText(rows[0]!)) rendered.lines.push("");
				const isCloudstatusCard = rowCard instanceof CloudstatusCardComponent;
				cloudstatusFooter =
					isCloudstatusCard ||
					(afterCloudstatusCard &&
						component instanceof AssistantMessageComponent &&
						component.preparedAnswerFor === "xcsh_cloudstatus");
				afterCloudstatusCard = isCloudstatusCard;
				const start = rendered.lines.length;
				for (const row of rows) rendered.lines.push(row);
				const span = { component, start, end: rendered.lines.length };
				rendered.spans.push(span);
				const offset = child instanceof GutterBlock ? child.childColumnOffset : 0;
				for (const disclosure of rowCard?.rowDisclosures ?? []) {
					const row = start + disclosure.row;
					rendered.headers.set(disclosure.id, {
						row,
						headingRow: row,
						start: offset + disclosure.start,
						end: offset + disclosure.end,
						detailEnd: disclosure.detailEnd === undefined ? undefined : start + disclosure.detailEnd,
						keyboardOnly: "keyboardOnly" in disclosure && disclosure.keyboardOnly === true,
						highlightOnHover:
							"highlightOnHover" in disclosure && disclosure.highlightOnHover === false ? false : undefined,
						tooltip: "tooltip" in disclosure ? (disclosure.tooltip as TranscriptTooltip | undefined) : undefined,
						activate: "activate" in disclosure ? (disclosure.activate as Header["activate"]) : undefined,
						selector: "selector" in disclosure ? (disclosure.selector as Header["selector"]) : undefined,
						selectionGroup:
							"selectionGroup" in disclosure && typeof disclosure.selectionGroup === "string"
								? disclosure.selectionGroup
								: undefined,
					});
				}
				for (const link of inventory?.resourceLinks ?? []) {
					const row = start + link.row;
					const links = rendered.resources.get(row) ?? [];
					links.push({ ...link, start: offset + link.start, end: offset + link.end, owner: span });
					rendered.resources.set(row, links);
				}
				for (const action of inventory?.rowActions ?? []) {
					rendered.actions.set(`${action.id}:${action.row}`, {
						id: action.id,
						row: start + action.row,
						start: offset + action.start,
						end: offset + action.end,
						destination: action.label,
						hoverStyle: "inline",
						action: action.open,
					});
				}
				const control = card?.disclosureControl;
				if (id && control && control.row < rows.length) {
					rendered.rows.set(start + control.row, {
						start: offset + control.start,
						text: transcriptText(rows[control.row]!).slice(offset + control.start),
						after: "\n",
						copy: false,
					});
					rendered.headers.set(id, {
						row: start + control.row,
						headingRow: start,
						start: offset + control.start,
						end: offset + control.end,
					});
				}
				if (component instanceof AssistantMessageComponent || component instanceof UserMessageComponent) {
					for (const [row, entry] of component.transcriptRows) rendered.rows.set(start + row, entry);
					const text = component.transcriptCopyText;
					const isPrompt = component instanceof UserMessageComponent && component.isPrompt;
					if (isPrompt) rendered.prompts.push(span);
					if (text) {
						rendered.targets.push({
							component,
							part: 0,
							start,
							end: span.end,
							label: isPrompt ? "Prompt" : "Response",
							text,
						});
						if (component instanceof AssistantMessageComponent) {
							for (const [part, block] of component.transcriptBlocks.entries()) {
								rendered.targets.push({
									component,
									part: part + 1,
									start: start + block.start,
									end: start + block.end,
									label: block.kind[0]!.toUpperCase() + block.kind.slice(1),
									text: block.text,
								});
							}
						}
					}
					if (component instanceof AssistantMessageComponent && component.streaming)
						rendered.streaming = component;
				} else if (offset) {
					for (const [index, row] of rows.entries()) {
						if (control?.row === index) continue;
						const content = transcriptText(row);
						rendered.rows.set(start + index, { start: offset, text: content.slice(offset), after: "\n" });
					}
				}
				const openSupportTicket = this.options.openSupportTicket;
				if (card && openSupportTicket) {
					for (const action of card.supportTableActions) {
						if (action.row >= rows.length) continue;
						rendered.supportControls.push({
							row: start + action.row,
							control: {
								id: `support:${card.disclosureId}:${action.kind === "ticket" ? action.selection.item.caseId : action.field}`,
								start: offset + action.start,
								end: Math.min(width, offset + action.end),
								component: card,
								keyboard: true,
								action: () => card.activateSupportTableAction(action, openSupportTicket),
							},
						});
					}
				}
				for (const shot of card?.screenshotThumbnails ?? [])
					rendered.thumbnails.push({ ...shot, row: start + shot.row, col: offset + shot.col });
				const links = card?.artifactLink ? [card.artifactLink, ...card.screenshotLinks] : card?.screenshotLinks;
				for (const link of links ?? []) {
					if (link.row >= rows.length) continue;
					const row = start + link.row;
					rendered.rows.set(row, {
						start: offset + link.start,
						text: transcriptText(rows[link.row]!).slice(offset + link.start),
						after: "\n",
						links: [{ ...link, start: offset + link.start, end: offset + link.end }],
					});
				}
			} catch {
				// A transcript component may fail without affecting its neighbors.
			}
		}
		if (cloudstatusFooter) rendered.lines.push("");
		const latest = rendered.spans.at(-1);
		const tail = {
			component: latest?.component,
			length: latest ? latest.end - latest.start : 0,
			text: latest && rendered.lines.slice(latest.start, latest.end).map(transcriptText).findLast(Boolean),
		};
		if (
			this.#position !== undefined &&
			this.#tail &&
			(tail.component !== this.#tail.component ||
				tail.length > this.#tail.length ||
				(tail.component === rendered.streaming && tail.text !== this.#tail.text))
		) {
			this.#newActivity = true;
		}
		this.#tail = tail;
		if (
			this.#selection.active &&
			(rendered.streaming || this.#layout.streaming || rendered.lines.length > this.#layout.lines.length) &&
			this.#layout.lines.length
		) {
			this.#pinned ??= this.#layout;
		}
		this.#layout = rendered;
		this.#projected = this.#pinned ?? rendered;
		if (reflow && this.#find) this.#findMatches(this.#find.index);
		if (this.#browser?.compact) this.#projected = this.#compact(rendered);
		return this.#projected.lines;
	}

	#compact(source: Layout): Layout {
		const result = layout();
		for (const prompt of source.prompts) {
			const row = this.#textRow(source, prompt);
			const start = result.lines.length;
			const entry = source.rows.get(row);
			if (entry) result.rows.set(start, entry);
			result.lines.push(source.lines[row]!);
			const span = { component: prompt.component, start, end: start + 1 };
			result.spans.push(span);
			result.prompts.push(span);
		}
		return result;
	}

	#textRow(source: Layout, span: Span): number {
		for (let row = span.start; row < span.end; row++) {
			if (source.rows.get(row)?.text || transcriptText(source.lines[row]!)) return row;
		}
		return span.start;
	}

	#positionAt(row: number): ReadingPosition {
		const source = this.#projected;
		const span = source.spans.find(span => span.start <= row && row < span.end);
		if (!span) return row;
		let logical: number | undefined;
		if (source.rows.has(row)) {
			logical = 0;
			for (let index = span.start; index < row; index++) {
				const entry = source.rows.get(index);
				logical += entry ? entry.text.length + entry.after.length : 1;
			}
		}
		return { component: span.component, row: row - span.start, logical };
	}

	#resolve(position: ReadingPosition, bottom: number): number {
		if (position === undefined) return bottom;
		if (typeof position === "number") return position;
		const source = this.#projected;
		const span = source.spans.find(span => span.component === position.component);
		if (!span) return this.#sourceTop;
		if (position.logical !== undefined) {
			let remaining = position.logical;
			for (let row = span.start; row < span.end; row++) {
				const entry = source.rows.get(row);
				const size = entry ? entry.text.length + entry.after.length : 1;
				if (remaining < size) return row;
				remaining -= size;
			}
		}
		return Math.min(span.start + position.row, span.end - 1);
	}

	#focusRow(top: number, row: number, height: number): number {
		return Math.min(Math.max(top, row - Math.max(1, height) + 1), row);
	}

	#anchorTop(header: Header | undefined, height: number): number | undefined {
		if (!header || !this.#anchor) return undefined;
		// Make room for the details while keeping the row's disclosure visible.
		const room = header.detailEnd === undefined ? 1 : header.detailEnd - header.row + 2;
		const anchor = Math.min(Math.max(this.#anchor.row, header.row - header.headingRow), Math.max(0, height - room));
		return header.row - anchor;
	}

	project(lines: string[], height: number, width = this.#width): string[] {
		this.#painted.clear();
		this.#available = height;
		const source = this.#projected;
		const bottom = Math.max(0, lines.length - height);
		const anchorHeader = this.#anchor && source.headers.get(this.#anchor.id);
		let top = this.#anchorTop(anchorHeader, height) ?? this.#resolve(this.#position, bottom);
		const target =
			this.#copy &&
			source.targets.find(
				target => target.component === this.#copy?.target.component && target.part === this.#copy.target.part,
			);
		const hit = this.#activeFindRange();
		const browserPrompt = this.#browser && source.prompts.find(prompt => prompt.component === this.#browser?.prompt);
		const jump =
			(this.#revealFind ? hit?.anchor.row : undefined) ??
			this.#revealRow ??
			(browserPrompt ? this.#textRow(source, browserPrompt) : undefined) ??
			(target ? this.#textRow(source, targetToSpan(target)) : undefined);
		this.#revealFind = false;
		this.#revealRow = undefined;
		const hasMode = !!(this.#find?.editing || this.#browser || this.#copy);
		const roomForBar = height >= 2;
		const showReturn = roomForBar && (top < bottom || (jump !== undefined && jump < bottom));
		const bar = roomForBar && (hasMode || showReturn);
		this.#height = Math.max(0, height - Number(bar));
		if (anchorHeader) top = Math.max(top, anchorHeader.row - Math.max(0, this.#height - 1));
		if (jump !== undefined) top = this.#focusRow(top, jump, this.#height);
		top = Math.max(0, Math.min(top, Math.max(0, lines.length - 1)));
		this.#sourceTop = top;
		if (this.#position !== undefined || anchorHeader || jump !== undefined) this.#position = this.#positionAt(top);
		const paintedThumbnails = this.#renderThumbnails(source.thumbnails, lines, top, width);
		let visible = projectImageFrames(paintedThumbnails, top, this.#height);
		for (const [id, header] of source.headers) {
			if (!header.keyboardOnly && header.row >= top && header.row < top + visible.length) {
				const row = header.row - top;
				this.#addControl(row, { id, start: header.start, end: header.end, action: () => this.#toggle(id, row) });
			}
		}
		if (!this.#copy && !this.#browser && !this.#find?.editing) {
			for (const { row, control } of source.supportControls) {
				if (row >= top && row < top + visible.length) this.#addControl(row - top, control);
			}
		}
		let earlierPrompt: Component | undefined;
		if (this.#position !== undefined && !this.#browser && !this.#copy && !this.#find?.editing) {
			const prompt = source.prompts.findLast(prompt => prompt.start <= top + this.#height - 1);
			if (prompt) {
				const row = this.#textRow(source, prompt) - top;
				if (row >= 0 && row < visible.length && !this.#painted.has(row)) {
					const end = source.rows.get(top + row)?.start ?? 0;
					this.#addControl(row, {
						id: PROMPT,
						start: 0,
						end,
						component: prompt.component,
						action: () => this.openBrowser(prompt.component),
					});
				} else if (row < 0) earlierPrompt = prompt.component;
			}
		}
		if (visible !== lines && this.#position !== undefined) while (visible.length < this.#height) visible.push("");
		if (!bar && visible.length < this.#height) {
			const popup = this.#placeTooltip(width, this.#height, visible.length);
			const end = popup ? Math.max(popup.top + popup.lines.length, (popup.pointer?.row ?? -1) + 1) : 0;
			if (end > visible.length) visible = visible.concat(Array<string>(end - visible.length).fill(""));
		}
		// The TUI only applies the projection when it differs from the source array.
		if (bar) return visible.concat(this.#bar(visible.length, width, showReturn, target, earlierPrompt));
		return visible;
	}

	#renderThumbnails(thumbnails: TranscriptScreenshot[], lines: string[], top: number, width: number): string[] {
		const bottom = top + this.#height;
		const open = this.options.openLink;
		let painted = lines;
		for (const shot of thumbnails) {
			if (shot.row >= bottom || shot.row + shot.rows <= top) continue;
			const preview = shot.render();
			const box = preview.area;
			if (!box) continue;
			if (painted === lines) painted = lines.slice();
			for (const [offset, line] of preview.lines.slice(0, shot.rows).entries()) {
				const row = shot.row + offset;
				// Kitty can advance the cursor when it places a graphic. The next transcript row
				// still starts from this line's original position.
				if (line) painted[row] = "\x1b7" + " ".repeat(shot.col) + line + "\x1b8";
				if (!open || row < top || row >= bottom || this.#copy || this.#find?.editing) continue;
				this.#addControl(row - top, {
					id: `thumbnail:${shot.row}:${shot.href}`,
					start: shot.col + box.left,
					end: Math.min(width, shot.col + box.left + box.cols),
					separate: true,
					thumbnail: true,
					action: () => open(shot.href),
				});
			}
		}
		return painted;
	}

	#placeTooltip(width: number, height: number, visible: number) {
		if (this.#selector || this.#selection.active || this.#copy || this.#find?.editing || this.#browser) return;
		const headers = this.#projected.headers;
		const id = this.#hover && headers.get(this.#hover)?.tooltip ? this.#hover : this.#pinnedTooltip;
		const header = id ? headers.get(id) : undefined;
		if (!id || !header?.tooltip) return;
		const row = header.row - this.#sourceTop;
		if (row < 0 || row >= visible) return;
		const popup = placeTranscriptTooltip(
			header.tooltip,
			{ row, start: header.start, end: header.end },
			width,
			height,
			this.#hoverPoint,
		);
		return popup && { ...popup, id };
	}

	#paintSelector(lines: string[], width: number): string[] {
		const open = this.#selector;
		if (!open) return lines;
		const header = this.#projected.headers.get(open.id);
		const selector = header?.selector;
		const row = header ? header.row - this.#sourceTop : -1;
		const below = Math.min(this.#height, lines.length) - row - 1;
		const above = below < Math.min(7, (selector?.items.length ?? 0) + 2) && row > below;
		const room = above ? row : below;
		if (!header || !selector || row < 0 || below < 0 || room < 3 || width < 8) {
			this.#selector = undefined;
			return lines;
		}

		const panelWidth = Math.min(width, 56, Math.max(24, ...selector.items.map(item => visibleWidth(item.label) + 6)));
		const pageSize = Math.max(1, Math.min(8, room - 3));
		if (!open.list || open.panel?.width !== panelWidth || open.pageSize !== pageSize) {
			const listTheme = getSelectListTheme();
			listTheme.hovered = line => theme.fg("accent", line);
			const activeValue = open.list?.getSelectedItem()?.value ?? selector.selected;
			const itemWidth = panelWidth - visibleWidth(listTheme.symbols.cursor) - 4;
			const items = selector.items.map(item => ({ ...item, label: truncateToWidth(item.label, itemWidth) }));
			open.list = new SelectList(items, pageSize, listTheme, { presentation: "wrapped-prose" });
			open.list.setSelectedIndex(items.findIndex(item => item.value === activeValue));
			open.list.onSelect = item => {
				selector.select(item.value);
				this.#selector = undefined;
			};
			open.list.onCancel = () => {
				this.#selector = undefined;
			};
			open.pageSize = pageSize;
		}
		const bodyWidth = panelWidth - 2;
		const body = open.list.render(bodyWidth).slice(0, room - 2);
		const border = "─".repeat(bodyWidth);
		const frame = [
			`╭${border}╮`,
			...body.map(line => `│${line}${" ".repeat(bodyWidth - visibleWidth(line))}│`),
			`╰${border}╯`,
		].map(line => theme.bg("toolPendingBg", line));
		const panel = {
			top: above ? row - frame.length : row + 1,
			left: Math.min(header.start, width - panelWidth),
			width: panelWidth,
			height: frame.length,
		};
		const painted = paintTranscriptOverlay(lines, { ...panel, lines: frame }, width);
		if (painted === lines) this.#selector = undefined;
		else open.panel = panel;
		return painted;
	}

	#bar(row: number, width: number, showReturn: boolean, target?: CopyTarget, prompt?: Component): string {
		if (this.#find?.editing) {
			const count = this.#find.hits.length;
			const suffix = count ? ` ${this.#find.index + 1}/${count}` : this.#findInput.getValue() ? " · No matches" : "";
			const prefix = "Find ";
			return (
				theme.fg("accent", prefix) +
				this.#findInput.render(Math.max(1, width - prefix.length - suffix.length))[0] +
				suffix
			);
		}
		let text = "";
		if (target) text = `${target.label} · ↑/↓ choose · enter copy · esc`;
		else if (this.#browser)
			text = `Transcript · ${this.#browser.compact ? "compact" : "detailed"} · ↑/↓ prompts · tab view · esc`;
		else if (showReturn) {
			const activity = this.#newActivity ? " · New activity" : "";
			const full = `↓ Back to bottom · esc${activity}`;
			const short = `↓ Bottom${activity}`;
			text = visibleWidth(full) <= width ? full : visibleWidth(short) <= width ? short : "↓";
		}
		const label = truncateToWidth(text, width);
		const start = Math.max(0, Math.floor((width - visibleWidth(label)) / 2));
		if (!target && !this.#browser && showReturn) {
			this.#addControl(row, {
				id: RETURN,
				start,
				end: start + visibleWidth(label),
				action: () => this.follow(),
				separate: true,
			});
		}
		const promptLabel = "↑ Prompt";
		const promptWidth = visibleWidth(promptLabel);
		const showPrompt = prompt && showReturn && !target && !this.#browser && start > promptWidth + 1;
		if (showPrompt) {
			this.#addControl(row, {
				id: PROMPT,
				component: prompt,
				start: 0,
				end: promptWidth,
				separate: true,
				action: () => this.openBrowser(prompt),
			});
		}
		const prefix = showPrompt ? theme.fg("muted", promptLabel) + " ".repeat(start - promptWidth) : " ".repeat(start);
		return prefix + theme.fg(this.#hover === RETURN ? "accent" : "muted", label);
	}

	paint(lines: string[], screenRow: number, width: number, height: number): string[] {
		if (height !== this.#terminalHeight) this.#pressed = undefined;
		this.#terminalHeight = height;
		const source = this.#projected;
		let visible = Math.min(this.#height, Math.max(0, source.lines.length - this.#sourceTop));
		if (visible === 0) visible = Math.min(lines.length, this.#height);
		if (!this.#copy && !this.#find?.editing) {
			if (this.options.openLink || this.options.openResource) this.#paintLinks(lines, visible);
			for (const action of source.actions.values()) {
				const row = action.row - this.#sourceTop;
				if (row >= 0 && row < visible) this.#addControl(row, action);
			}
		}
		const target =
			this.#copy &&
			source.targets.find(
				target => target.component === this.#copy?.target.component && target.part === this.#copy.target.part,
			);
		const emphasis = target
			? { anchor: { row: target.start, col: 0 }, end: { row: target.end - 1, col: width - 1 } }
			: this.#activeFindRange();
		let painted = this.#selection.paint(
			lines,
			{ lines: source.lines, rows: source.rows, sourceTop: this.#sourceTop, visible, screenRow, width, height },
			emphasis,
		);
		if (!this.#selection.active) {
			this.#pinned = undefined;
			this.#stopDragScroll();
		}
		const hovered = [...this.#painted]
			.flatMap(([row, controls]) => controls.map(control => ({ row, control })))
			.find(({ row, control }) => {
				const focused = this.#focused && source.headers.get(this.#focused)?.tooltip ? this.#focused : undefined;
				return (
					control.id === (this.#keyboardLink ?? this.#hover ?? focused) &&
					(this.#keyboardLink !== undefined ||
						(this.#hover === undefined && control.id === focused) ||
						(!control.resource &&
							this.#hoverPoint?.row === row &&
							source.headers.get(control.id)?.highlightOnHover !== false))
				);
			});
		if (hovered && !hovered.control.thumbnail && hovered.control.id !== RETURN && !this.#selection.hasMouseCapture) {
			const { row, control } = hovered;
			painted = painted.slice();
			painted[row] = highlightTranscript(painted[row]!, control.start, control.end, width);
			if (control.destination && !control.hoverStyle) paintLinkDestination(painted, row, width, control.destination);
		}
		const point = this.#hoverPoint;
		this.#linkPointer = false;
		if (point && point.row < visible && !this.#selection.hasMouseCapture && !this.#copy && !this.#find?.editing) {
			const line = lines[point.row];
			const resource = this.#hit(point.row, point.col);
			this.#linkPointer = !!(resource?.resource || resource?.thumbnail);
			// Selection and find highlights have precedence over link hover.
			if (line && painted[point.row] === line) {
				const hoveredLink = resource?.resource
					? line.replaceAll(inventoryNameLinkStyle(), (style, offset) =>
							visibleWidth(line.slice(0, offset)) === resource.start ? inventoryNameLinkStyle(true) : style,
						)
					: line.includes("\x1b]8;") && this.#hasTerminalConsoleLinks(this.#sourceTop + point.row)
						? this.#paintConsoleLink(line, point.col)
						: line;
				if (hoveredLink !== line) {
					if (painted === lines) painted = painted.slice();
					painted[point.row] = hoveredLink;
				}
			}
		}
		this.#tooltipPanel = undefined;
		const popup = this.#placeTooltip(width, Math.min(this.#height, lines.length), visible);
		if (popup) {
			const overlay = paintTranscriptOverlay(painted, popup, width);
			if (overlay !== painted) {
				this.#tooltipPanel = popup;
				painted = overlay;
			}
		}
		painted = this.#paintSelector(painted, width);
		if (this.#pressed && !this.#sameControl(this.#hit(this.#pressed.row, this.#pressed.col), this.#pressed.control))
			this.#pressed = undefined;
		return painted;
	}

	#hasTerminalConsoleLinks(row: number): boolean {
		return this.#projected.spans.some(
			({ component, start, end }) =>
				row >= start &&
				row < end &&
				(component instanceof InventoryCardComponent ||
					component instanceof InventoryDocumentComponent ||
					component instanceof TenantOverviewComponent),
		);
	}

	#componentAt(row: number): Component | undefined {
		return this.#projected.spans.find(({ start, end }) => row >= start && row < end)?.component;
	}

	#paintConsoleLink(line: string, col: number): string {
		for (const match of line.matchAll(OSC8_WEB_LINK)) {
			const start = visibleWidth(line.slice(0, match.index));
			const { open, label, close } = match.groups!;
			if (col < start || col >= start + visibleWidth(label!)) continue;
			return (
				line.slice(0, match.index) +
				open +
				(label!.includes(consoleLinkForeground())
					? label!.replace(consoleLinkForeground(), consoleLinkForeground(true))
					: label!.replace(theme.getFgAnsi("mdLink"), theme.getFgAnsi("mdLinkHover"))) +
				close +
				line.slice(match.index + match[0].length)
			);
		}
		return line;
	}

	#paintLinks(lines: string[], visible: number): void {
		for (let row = 0; row < visible; row++) {
			const line = lines[row]!;
			const sourceRow = this.#sourceTop + row;
			const resources = this.#projected.resources
				.get(sourceRow)
				?.toSorted((left, right) => left.start - right.start);
			for (const { column, owner, target, start, end } of resources ?? []) {
				if (!this.options.openResource) break;
				this.#addControl(row, {
					id: `${LINK}resource:${owner.start}:${target.row}:${column ?? "name"}`,
					start,
					end: Math.min(end, this.#width),
					component: owner.component,
					resource: target,
					action: () => this.options.openResource?.(target),
				});
			}
			const links = this.#projected.rows.get(sourceRow)?.links;
			const hasTerminalLinks = line.includes("\x1b]8;");
			if (!links?.length && !hasTerminalLinks) continue;
			const component = this.#componentAt(sourceRow);
			const add = ({ href, start, end }: MarkdownLinkSpan) => {
				if (
					!this.options.openLink ||
					(component instanceof AssistantMessageComponent && component.isCloudstatusSourceLink(href)) ||
					!isReaderLink(href)
				)
					return;
				this.#addControl(row, {
					id: `${LINK}${sourceRow}:${start}:${href}`,
					start,
					end: Math.min(end, this.#width),
					destination: parseBrowserScreenshotHref(href) ? "Open Screenshots" : href,
					action: () => this.options.openLink?.(href),
				});
			};
			for (const link of links ?? []) add(link);
			if (!hasTerminalLinks) continue;
			// The terminal on the user's side of the SSH connection opens these links.
			if (
				this.#hasTerminalConsoleLinks(sourceRow) ||
				component instanceof CloudstatusCardComponent ||
				(component && this.#card(component)?.cloudstatusCard)
			)
				continue;
			for (const match of line.matchAll(OSC8_WEB_LINK)) {
				const { href, label } = match.groups!;
				if (!href || safeToolText(href) !== href) continue;
				const start = visibleWidth(line.slice(0, match.index));
				add({ href, start, end: start + visibleWidth(label!) });
			}
		}
	}

	focusLink(backward = false): boolean {
		const links = new Set<string>();
		for (const [, controls] of [...this.#painted.entries()].sort(([a], [b]) => a - b)) {
			for (const control of controls) {
				if (control.destination || control.resource || control.keyboard) links.add(control.id);
			}
		}
		const ids = [...links];
		if (!ids.length) return false;
		const current = this.#keyboardLink ? ids.indexOf(this.#keyboardLink) : -1;
		const next =
			current < 0 ? (backward ? ids.length - 1 : 0) : (current + ids.length + (backward ? -1 : 1)) % ids.length;
		this.#keyboardLink = ids[next];
		return true;
	}

	handleLinkKey(data: string): boolean {
		if (!this.#keyboardLink) return false;
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab"))
			return this.focusLink(matchesKey(data, "shift+tab"));
		const link = [...this.#painted.values()].flat().find(control => control.id === this.#keyboardLink);
		this.#keyboardLink = undefined;
		if (!link || !matchesKey(data, "enter")) return matchesKey(data, "escape");
		link.action();
		return true;
	}

	get hasMouseCapture(): boolean {
		return this.#pressed?.control.separate === true || this.#selection.hasMouseCapture;
	}

	get linkPointer(): boolean {
		return this.#linkPointer;
	}

	leaveMouse(): void {
		this.#hover = this.#hoverPoint = undefined;
		this.#linkPointer = false;
	}

	cancelInteraction(): void {
		if (this.#browser) this.#position = this.#browser.before;
		else if (this.#copy) this.#position = this.#copy.before;
		else if (this.#find?.editing) this.#position = this.#find.before;
		this.#browser = this.#find = this.#copy = undefined;
		this.leaveMouse();
		this.#pinnedTooltip = this.#tooltipPanel = this.#selector = undefined;
		this.#searchCard = this.#keyboardLink = undefined;
		this.#pressed = this.#pinned = this.#selectionSeed = this.#revealRow = undefined;
		this.#revealFind = false;
		this.#painted.clear();
		this.#selection.reset();
		this.#stopDragScroll();
	}

	override unmount(): void {
		this.cancelInteraction();
		super.unmount();
	}

	#stopDragScroll(): void {
		if (this.#dragScroll) clearInterval(this.#dragScroll);
		this.#dragScroll = undefined;
		this.#dragEdge = undefined;
	}

	#stopSelection(): void {
		this.#stopDragScroll();
		this.#selection.clear();
		this.#pressed = this.#pinned = undefined;
	}

	follow(): void {
		this.cancelInteraction();
		this.#focused = this.#anchor = this.#position = undefined;
		this.#newActivity = false;
	}

	/** Open at a component row and keep it in place as the transcript grows. */
	showFrom(component: Component, row = 0): void {
		this.#syncSession();
		this.follow();
		this.#position = { component, row };
	}

	leaveTenantOverviewPosition(): void {
		if (typeof this.#position === "object" && this.#position.component instanceof TenantOverviewComponent) {
			this.follow();
		}
	}

	handleSelectionKey(data: string): boolean {
		this.#syncSession();
		const handled = this.#selection.handleKey(
			data,
			row => {
				this.#anchor = undefined;
				this.#revealRow = row;
			},
			() => this.follow(),
		);
		if (handled && !this.#selection.active) this.#pinned = undefined;
		return handled;
	}

	startSelection(): boolean {
		const seed = this.#activeFindRange()?.anchor ?? this.#selectionSeed;
		if (!this.#selection.start(seed)) return false;
		this.#holdStreamingFrame();
		return true;
	}

	#holdStreamingFrame(): void {
		if (this.#layout.streaming && !this.#browser && this.#selection.active) this.#pinned ??= this.#layout;
	}

	#keyboardDisclosureIds(): string[] {
		return [...this.#layout.headers].flatMap(([id, header]) => (header.selectionGroup ? [] : [id]));
	}

	#toggle(id: string, row: number): void {
		this.#stopSelection();
		this.leaveMouse();
		const header = this.#layout.headers.get(id);
		const group = header?.selectionGroup;
		const wasPinned = this.#pinnedTooltip === id;
		this.#pinnedTooltip = undefined;
		this.#focused = group ?? id;
		if (header?.selector) {
			this.#selector = this.#selector?.id === id ? undefined : { id };
			return;
		}
		this.#selector = undefined;
		this.#anchor = { id: this.#focused, row: group ? (this.#visibleHeader(group) ?? row) : row };
		if (id === this.#searchCard) this.#searchCard = undefined;
		if (header?.activate) {
			const action = header.activate();
			if (action) {
				this.#focused = action.focus;
				this.#anchor = { id: action.focus, row: this.#visibleHeader(action.focus) ?? row };
			}
			return;
		}
		if (header?.tooltip && !group) {
			if (!wasPinned) this.#pinnedTooltip = id;
			return;
		}
		if (group) {
			this.#pinnedTooltip = id;
			for (const selected of this.#expanded) {
				if (selected.startsWith(`${group}:`)) this.#expanded.delete(selected);
			}
			this.#expanded.add(group);
			this.#expanded.add(id);
		} else if (this.#expanded.has(id)) this.#expanded.delete(id);
		else {
			this.#expanded.add(id);
			if (header?.keyboardOnly) {
				const dates = [...this.#layout.headers].filter(([, day]) => day.selectionGroup === id);
				this.#pinnedTooltip = (dates.find(([date]) => this.#expanded.has(date)) ?? dates.at(-1))?.[0];
			}
		}
		if (this.#session !== undefined) {
			if (this.#expanded.size) this.#sessionExpansions.set(this.#session, this.#expanded);
			else this.#sessionExpansions.delete(this.#session);
		}
	}
	toggleFocused(): boolean {
		this.#syncSession();
		const ids = this.#keyboardDisclosureIds();
		const id = this.#focused && ids.includes(this.#focused) ? this.#focused : ids.at(-1);
		if (!id) return false;
		this.#toggle(id, this.#visibleHeader(id) ?? 1);
		return true;
	}

	#visibleHeader(id: string): number | undefined {
		const header = this.#projected.headers.get(id);
		const row = header ? header.row - this.#sourceTop : -1;
		return row >= 0 && row < this.#height ? row : undefined;
	}

	focusActivity(): boolean {
		this.#syncSession();
		const id = this.#keyboardDisclosureIds().at(-1);
		if (!id) return false;
		this.#stopSelection();
		this.#pinnedTooltip = this.#selector = undefined;
		this.#focused = id;
		this.#anchor = { id, row: this.#visibleHeader(id) ?? 1 };
		return true;
	}

	#addControl(row: number, control: Control): void {
		const controls = this.#painted.get(row);
		if (controls) controls.push(control);
		else this.#painted.set(row, [control]);
	}

	#tipAt(row: number, col: number) {
		const panel = this.#tooltipPanel;
		if (!panel || col < panel.left || col >= panel.left + panel.width) return;
		// Allow the pointer to cross the gap from the chart into the open card.
		if (panel.pointer?.row === row || (row >= panel.top && row < panel.top + panel.lines.length)) return panel;
	}

	#hit(row: number, col: number): Control | undefined {
		const panel = this.#tipAt(row, col);
		if (panel) {
			const related = panel.notices.find(item => item.row === row && col >= item.start && col < item.end);
			return {
				id: `${panel.id}:panel:${related?.notice.id ?? ""}`,
				start: panel.left,
				end: panel.left + panel.width,
				separate: true,
				action: () => {
					if (!related) return;
					this.leaveMouse();
					this.#pinnedTooltip = undefined;
					this.options.openStatusNotice?.(related.notice);
				},
			};
		}
		return this.#painted.get(row)?.find(hit => col >= hit.start && col < hit.end);
	}

	#sameControl(a?: Control, b?: Control): boolean {
		return !!a && !!b && a.id === b.id && a.component === b.component;
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		this.#syncSession();
		const selector = this.#selector;
		if (selector?.panel && selector.list) {
			const { top, left, width, height } = selector.panel;
			if (row >= top && row < top + height && col >= left && col < left + width)
				selector.list.routeMouse(event, row - top - 1, col - left);
			else if (event.leftClick) this.#selector = undefined;
			else if (event.motion) selector.list.setHoverIndex(null);
			return;
		}
		if (event.wheel !== null) {
			this.leaveMouse();
			this.#scroll(event.wheel * 3);
			return;
		}
		const hit = this.#hit(row, col);
		if (event.motion) {
			this.#hoverPoint = (event.button & 3) === 3 ? { row, col } : undefined;
			const hovered = this.#tipAt(row, col)?.id ?? hit?.id;
			this.#hover =
				this.#hoverPoint && hovered && this.#layout.headers.get(hovered)?.tooltip?.showOnHover !== false
					? hovered
					: undefined;
		}
		if (event.leftClick && event.button === 16 && hit?.resource) {
			this.#stopSelection();
			this.#keyboardLink = undefined;
			hit.action();
			return;
		}
		if (event.leftClick && event.button === 0) {
			if (!this.#tipAt(row, col) && (!hit || !this.#layout.headers.get(hit.id)?.tooltip))
				this.#pinnedTooltip = undefined;
			this.#keyboardLink = undefined;
			this.#pressed = hit ? { control: hit, row, col } : undefined;
		}
		const press = this.#pressed;
		if (press?.control.separate || (hit?.separate && !this.#selection.hasMouseCapture)) {
			if (event.release) {
				this.#pressed = undefined;
				if (event.button === 0 && this.#sameControl(press?.control, hit)) hit?.action();
			}
			return;
		}
		if (
			event.motion &&
			this.#selection.hasMouseCapture &&
			(event.button & 3) === 0 &&
			(row <= 0 || row >= this.#height - 1)
		) {
			this.#dragEdge = { event, row, col };
			this.#dragScroll ??= setInterval(() => {
				const edge = this.#dragEdge;
				if (!edge) return;
				this.#scroll(edge.row <= 0 ? -1 : 1, true);
				this.#selection.routeMouse(edge.event, edge);
				this.options.requestRender();
			}, 75);
		} else this.#stopDragScroll();
		const click = this.#selection.routeMouse(event, { row, col }, !!press);
		this.#holdStreamingFrame();
		if (event.release) {
			this.#pressed = undefined;
			if (click && this.#sameControl(press?.control, hit)) hit?.action();
		}
	}

	#scroll(delta: number, selecting = false): void {
		this.leaveMouse();
		this.#pinnedTooltip = undefined;
		if (!selecting) this.#stopSelection();
		const bottom = Math.max(0, this.#projected.lines.length - this.#available);
		const top = this.#sourceTop;
		this.#anchor = undefined;
		const next = Math.min(Math.max(top, bottom), Math.max(0, top + delta));
		if (next >= bottom && !selecting && !this.#find && !this.#browser && !this.#copy) {
			this.#position = undefined;
			this.#newActivity = false;
		} else this.#position = this.#positionAt(next);
	}

	openBrowser(prompt?: Component): boolean {
		const prompts = this.#layout.prompts;
		const initial =
			prompt ?? prompts.findLast(prompt => prompt.start <= this.#sourceTop)?.component ?? prompts.at(-1)?.component;
		if (!initial) return false;
		const before = this.#position;
		this.cancelInteraction();
		this.#anchor = this.#focused = undefined;
		this.#browser = { before, compact: true, prompt: initial };
		return true;
	}

	openCopy(): boolean {
		const target = this.#layout.targets.findLast(target => target.part === 0 && target.label === "Response");
		if (!target) return false;
		this.cancelInteraction();
		this.#copy = { before: this.#position, target };
		this.#anchor = this.#focused = undefined;
		return true;
	}

	openFind(): void {
		const before = this.#find ? this.#find.before : this.#position;
		this.cancelInteraction();
		this.#anchor = this.#focused = undefined;
		this.#find = { before, editing: true, hits: [], index: 0 };
		this.#findMatches();
	}

	#findMatches(previous?: number): void {
		const search = this.#find;
		if (!search) return;
		const query = this.#findInput.getValue();
		const hits: FindHit[] = [];
		if (query.trim())
			for (const span of this.#layout.spans) {
				const rows = new Map<number, MarkdownTranscriptRow>();
				const card = this.#card(span.component);
				const id = card?.disclosureId;
				const header = id ? this.#layout.headers.get(id) : undefined;
				const temporary = id !== undefined && id === this.#searchCard;
				const end =
					temporary && card?.disclosureDetailsStart !== undefined
						? span.start + card.disclosureDetailsStart
						: span.end;
				const lines = this.#layout.lines.slice(span.start, end);
				for (let row = span.start; row < end; row++) {
					const entry = this.#layout.rows.get(row);
					if (entry) rows.set(row - span.start, entry);
				}
				if (header) rows.set(header.row - span.start, { start: 0, text: "", after: "\n" });
				for (const range of findTranscriptRanges({ lines, rows }, query)) {
					hits.push({ component: span.component, folded: false, range });
				}
				if (card && id && !this.#expanded.has(id) && header) {
					const details = card.renderFoldedDetails(Math.max(1, this.#width - header.start));
					for (const range of findTranscriptRanges({ lines: details }, query)) {
						const map = (point: TranscriptPoint) => ({ row: point.row, col: point.col + header.start });
						hits.push({
							component: span.component,
							folded: true,
							range: { anchor: map(range.anchor), end: map(range.end) },
						});
					}
				}
			}
		search.hits = hits;
		search.index = Math.max(0, Math.min(hits.length - 1, previous ?? Infinity));
		this.#applyFind();
	}

	#applyFind(): void {
		const hit = this.#find?.hits[this.#find.index];
		this.#searchCard = hit?.folded ? this.#card(hit.component)?.disclosureId : undefined;
		this.#revealFind = !!hit;
		if (!hit && this.#find) this.#position = this.#find.before;
	}

	#activeFindRange(): TranscriptRange | undefined {
		const hit = this.#find?.hits[this.#find.index];
		const span = hit && this.#projected.spans.find(span => span.component === hit.component);
		if (!hit || !span) return;
		const card = hit.folded ? this.#card(hit.component) : undefined;
		const start = card?.disclosureDetailsStart === undefined ? span.start : span.start + card.disclosureDetailsStart;
		const map = (point: TranscriptPoint) => ({ row: Math.min(span.end - 1, start + point.row), col: point.col });
		return { anchor: map(hit.range.anchor), end: map(hit.range.end) };
	}

	handleModeKey(data: string): boolean {
		if (this.#find && (matchesKey(data, "ctrl+p") || matchesKey(data, "ctrl+n"))) {
			const count = this.#find.hits.length;
			if (count) this.#find.index = (this.#find.index + count + (matchesKey(data, "ctrl+p") ? -1 : 1)) % count;
			this.#applyFind();
			return true;
		}
		if (this.#find?.editing) {
			if (matchesKey(data, "escape")) this.cancelInteraction();
			else if (matchesKey(data, "enter")) {
				this.#find.editing = false;
				this.#selectionSeed = this.#activeFindRange()?.anchor;
			} else {
				this.#findInput.handleInput(data);
				this.#findMatches();
			}
			return true;
		}
		if (this.#browser) {
			const browser = this.#browser;
			if (matchesKey(data, "escape")) this.cancelInteraction();
			else if (matchesKey(data, "tab")) browser.compact = !browser.compact;
			else if (matchesKey(data, "enter")) {
				const span = this.#layout.prompts.find(span => span.component === browser.prompt);
				this.#browser = undefined;
				if (span) this.#position = { component: span.component, row: 0 };
			} else {
				const direction = this.#step(data);
				const prompts = this.#layout.prompts;
				const index = prompts.findIndex(prompt => prompt.component === browser.prompt);
				browser.prompt = prompts[index + direction]?.component ?? browser.prompt;
			}
			return true;
		}
		if (this.#copy) {
			const active = this.#copy;
			if (matchesKey(data, "escape")) this.cancelInteraction();
			else if (matchesKey(data, "enter") || matchesKey(data, "y")) {
				const follow = matchesKey(data, "enter");
				this.#selection.copyText(
					active.target.text,
					() => this.#copy === active,
					() => {
						if (follow) this.follow();
						this.options.requestRender();
					},
				);
			} else {
				const targets = this.#layout.targets;
				const index = targets.findIndex(
					target => target.component === active.target.component && target.part === active.target.part,
				);
				const target = targets[index + this.#step(data)];
				if (target && target !== targets[index]) this.#copy = { ...active, target };
			}
			return true;
		}
		if (matchesKey(data, "escape") && this.#find) {
			this.#find = undefined;
			this.#searchCard = undefined;
			this.#selectionSeed = undefined;
			return true;
		}
		return false;
	}

	#step(data: string): number {
		if (matchesKey(data, "up") || matchesKey(data, "left") || matchesKey(data, "k") || matchesKey(data, "h"))
			return -1;
		if (matchesKey(data, "down") || matchesKey(data, "right") || matchesKey(data, "j") || matchesKey(data, "l"))
			return 1;
		return 0;
	}

	navigate(data: string, composerEmpty = false): boolean {
		this.#syncSession();
		if (isKeyRelease(data)) return false;
		if (this.#selector) {
			if (parseSgrMouse(data)) return false;
			if (matchesKey(data, "escape")) this.#selector = undefined;
			else this.#selector.list?.handleInput(data);
			return true;
		}
		if (matchesKey(data, "escape") && (this.#tooltipPanel || this.#pinnedTooltip)) {
			this.leaveMouse();
			this.#pinnedTooltip = this.#tooltipPanel = undefined;
			return true;
		}
		if (
			(this.#focused || this.#position !== undefined || this.#projected.lines.length > this.#height) &&
			(matchesKey(data, "pageUp") || matchesKey(data, "pageDown"))
		) {
			this.#scroll((matchesKey(data, "pageUp") ? -1 : 1) * Math.max(1, this.#height - 1));
			return true;
		}
		if (
			(this.#position !== undefined || this.#focused) &&
			(matchesKey(data, "escape") ||
				matchesKey(data, "ctrl+end") ||
				(!this.#focused && composerEmpty && matchesKey(data, "enter")))
		) {
			this.follow();
			return true;
		}
		if (!this.#focused || !this.#layout.headers.has(this.#focused)) return false;
		if (matchesKey(data, "enter")) return composerEmpty && this.toggleFocused();
		if (
			composerEmpty &&
			this.#expanded.has(this.#focused) &&
			(matchesKey(data, "left") || matchesKey(data, "right"))
		) {
			const options = [...this.#layout.headers].flatMap(([id, header]) =>
				header.selectionGroup === this.#focused ? [id] : [],
			);
			if (options.length) {
				const current = options.findIndex(id => this.#expanded.has(id));
				const next = options[(current < 0 ? options.length - 1 : current) + this.#step(data)];
				if (next) this.#toggle(next, this.#visibleHeader(this.#focused) ?? 1);
				return true;
			}
		}
		if (!matchesKey(data, "up") && !matchesKey(data, "down")) return false;
		const ids = this.#keyboardDisclosureIds();
		const next = ids[ids.indexOf(this.#focused) + this.#step(data)];
		if (next) {
			this.#stopSelection();
			this.#pinnedTooltip = undefined;
			this.#focused = next;
			this.#anchor = { id: next, row: this.#visibleHeader(next) ?? 1 };
		}
		return true;
	}
}

function targetToSpan(target: CopyTarget): Span {
	return { component: target.component, start: target.start, end: target.end };
}
