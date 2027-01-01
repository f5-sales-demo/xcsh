import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { isCodeBlockComplete, presentCode, wrapCodeLine } from "@f5-sales-demo/pi-utils/code-presentation";
import { Marked, type Token, type TokenizerExtension, type Tokens } from "marked";
import { renderLatex } from "../latex";
import type { SymbolTheme } from "../symbols";
import { TERMINAL } from "../terminal-capabilities";
import type { Component } from "../tui";
import {
	applyBackgroundToLine,
	Ellipsis,
	padding,
	replaceTabs,
	sliceWithWidth,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../utils";
import { Image } from "./image";
import { type PaintedTableCell, type PaintedTableRows, renderTable } from "./table";

interface LatexToken extends Tokens.Generic {
	type: "latex" | "latexBlock";
	text: string;
	pending?: boolean;
}

function isEscaped(source: string, index: number): boolean {
	let backslashes = 0;
	for (let position = index - 1; position >= 0 && source[position] === "\\"; position--) {
		backslashes++;
	}
	return backslashes % 2 === 1;
}

function findClosingDelimiter(source: string, closing: string, start: number): number {
	let index = source.indexOf(closing, start);
	while (index >= 0 && isEscaped(source, index)) {
		index = source.indexOf(closing, index + closing.length);
	}
	return index;
}

function looksLikePendingDollarMath(source: string): boolean {
	return /\\[A-Za-z]+|[_^=+*/<>()[\]|±≤≥≠≈∈→⇒∞∫∑√-]/.test(source);
}

function startsWithLiteralDollarToken(source: string): boolean {
	const match = /^\$(?:\d+(?:[.,]\d+)?|[A-Z_][A-Z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})/.exec(source);
	if (match === null) return false;
	const remainder = source.slice(match[0].length);
	return !remainder.startsWith("$") && !/^\s*[=+*<>[\]|^]/.test(remainder);
}

function tokenizeInlineLatex(source: string): LatexToken | undefined {
	let opening = "";
	let closing = "";
	if (source.startsWith("$$")) {
		opening = "$$";
		closing = "$$";
	} else if (source.startsWith("\\(")) {
		opening = "\\(";
		closing = "\\)";
	} else if (source.startsWith("\\[")) {
		opening = "\\[";
		closing = "\\]";
	} else if (source.startsWith("$") && !/^\$\s/.test(source) && !startsWithLiteralDollarToken(source)) {
		opening = "$";
		closing = "$";
	} else {
		return undefined;
	}

	const closingIndex = findClosingDelimiter(source, closing, opening.length);
	if (
		closingIndex >= 0 &&
		opening === "$" &&
		(/\s$/.test(source.slice(opening.length, closingIndex)) ||
			/^\d/.test(source.slice(closingIndex + 1)) ||
			(/^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$/.test(source.slice(opening.length, closingIndex)) &&
				/^[A-Za-z_][A-Za-z0-9_]*/.test(source.slice(closingIndex + 1))) ||
			source.slice(opening.length, closingIndex).includes(String.fromCharCode(96)))
	) {
		return undefined;
	}

	if (closingIndex < 0) {
		const pendingSource = source.slice(opening.length);
		if (opening.startsWith("\\") || looksLikePendingDollarMath(pendingSource)) {
			return { type: "latex", raw: source, text: pendingSource, pending: true };
		}
		return undefined;
	}

	const text = source.slice(opening.length, closingIndex);
	if (!text || text.includes("\n")) {
		return undefined;
	}

	return {
		type: "latex",
		raw: source.slice(0, closingIndex + closing.length),
		text,
	};
}

function tokenizeBlockLatex(source: string): LatexToken | undefined {
	const dollarMatch = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*?)\$\$[ \t]*(?:\n|$)/.exec(source);
	if (dollarMatch?.[1]) {
		return { type: "latexBlock", raw: dollarMatch[0], text: dollarMatch[1].trim() };
	}

	const bracketMatch = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*?)\\\][ \t]*(?:\n|$)/.exec(source);
	if (bracketMatch?.[1]) {
		return { type: "latexBlock", raw: bracketMatch[0], text: bracketMatch[1].trim() };
	}

	const pendingBracket = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
	if (pendingBracket) {
		return { type: "latexBlock", raw: pendingBracket[0], text: pendingBracket[1], pending: true };
	}
	const pendingDollar = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
	if (pendingDollar?.[1] && looksLikePendingDollarMath(pendingDollar[1])) {
		return { type: "latexBlock", raw: pendingDollar[0], text: pendingDollar[1], pending: true };
	}
	return undefined;
}

const LATEX_MARKDOWN_EXTENSIONS: readonly TokenizerExtension[] = [
	{
		name: "latexBlock",
		level: "block",
		start(source) {
			const match = /(?:^|\n) {0,3}(?:\$\$|\\\[)/.exec(source);
			return match ? match.index + (match[0].startsWith("\n") ? 1 : 0) : undefined;
		},
		tokenizer: tokenizeBlockLatex,
	},
	{
		name: "latex",
		level: "inline",
		start(source) {
			const indices = [source.indexOf("$"), source.indexOf("\\("), source.indexOf("\\[")].filter(
				index => index >= 0,
			);
			return indices.length > 0 ? Math.min(...indices) : undefined;
		},
		tokenizer: tokenizeInlineLatex,
	},
];

const markdownParser = new Marked({ gfm: true, async: false }).use({
	extensions: [...LATEX_MARKDOWN_EXTENSIONS],
});

const OSC8_SEQUENCE_RE = /\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const OSC8_ST_PREFIX_RE = /(\x1b\]8;[^\x07\x1b]*)\x1b\\/gu;
const UNSAFE_URI_BYTES_RE = /[\x00-\x1f\x7f-\x9f]/u;

function normalizeOsc8Terminators(text: string): string {
	return text.replace(OSC8_ST_PREFIX_RE, "$1\x07");
}

function plainInlineTokens(tokens: readonly Token[] | undefined): string {
	if (!tokens) return "";
	let result = "";
	for (const token of tokens) {
		const nestedTokens = (token as Token & { tokens?: Token[] }).tokens;
		if (token.type === "image") continue;
		if (token.type === "codespan") {
			result += token.text;
			continue;
		}
		if (token.type === "br") {
			result += " ";
			continue;
		}
		if (token.type === "text" || token.type === "escape") {
			result += nestedTokens?.length ? plainInlineTokens(nestedTokens) : token.text;
			continue;
		}
		result += plainInlineTokens(nestedTokens);
	}
	return result;
}

/** A hyperlink exactly as the configured Markdown lexer resolves it. */
export interface MarkdownLink {
	text: string;
	href: string;
}

/** Extract rendered links in document order, retaining duplicates and excluding code and images. */
export function extractMarkdownLinks(text: string): MarkdownLink[] {
	const links: MarkdownLink[] = [];
	const walk = (tokens: readonly Token[] | undefined): void => {
		if (!tokens) return;
		for (const token of tokens) {
			if (token.type === "code" || token.type === "codespan" || token.type === "image") continue;
			if (token.type === "link") {
				const link = token as Tokens.Link;
				if (typeof link.href === "string" && link.href.length > 0) {
					const label = plainInlineTokens(link.tokens).replace(/\s+/gu, " ").trim();
					links.push({ text: label || link.href, href: link.href });
				}
				continue;
			}
			const nested = token as unknown as {
				tokens?: Token[];
				items?: Array<{ tokens?: Token[] }>;
				header?: Array<{ tokens?: Token[] }>;
				rows?: Array<Array<{ tokens?: Token[] }>>;
			};
			walk(nested.tokens);
			if (nested.items) for (const item of nested.items) walk(item.tokens);
			if (nested.header) for (const cell of nested.header) walk(cell.tokens);
			if (nested.rows) for (const row of nested.rows) for (const cell of row) walk(cell.tokens);
		}
	};
	walk(markdownParser.lexer(normalizeOsc8Terminators(text)));
	return links;
}

/**
 * Default text styling for markdown content.
 * Applied to all text unless overridden by markdown formatting.
 */
export interface ResolvedMarkdownMedia {
	id: string;
	data: string;
	mimeType: string;
	filename?: string;
}

export type MarkdownMediaResolver = (request: { source: string; alt: string }) => Promise<ResolvedMarkdownMedia>;

export interface MarkdownMediaOptions {
	resolve: MarkdownMediaResolver;
	onInvalidate?: () => void;
	disabled?: () => boolean;
	/** Use the image description when inline graphics or the asset is unavailable. */
	altFallback?: boolean;
	maxHeightCells?: number;
}

export interface MarkdownOptions {
	/** Use visible heading markers and unframed code and tables for transcript cells. */
	blockStyle?: "compact";
	/** Complete data-row preview; omitted means show every row. */
	tablePreviewRows?: number;
	/** Render tables whose header cells are all empty without a header row. */
	omitEmptyTableHeaders?: boolean;
	trackTranscript?: boolean;
	/** Record accepted link spans after layout and render only their labels. */
	interactiveLink?: (href: string) => boolean;
	/** Override a parsed link’s display text without changing its destination. */
	linkLabel?: (href: string) => string | undefined;
	/** Emit an OSC 8 link for explicitly approved destinations, including over SSH. */
	terminalLink?: (href: string) => boolean;
	/** Render supported LaTeX expressions as Unicode text (default: true). */
	renderLatex?: boolean;
	/** Number of spaces used to indent fenced code content (default: 2). */
	codeBlockIndent?: number;
	/** Resolve and render Markdown image tokens. */
	mediaOptions?: MarkdownMediaOptions;
	/** Session cwd used to turn relative Markdown paths into lexical file:// targets. */
	linkBasePath?: string;
}

/** Default text styling for markdown content. */
export interface DefaultTextStyle {
	/** Foreground color function */
	color?: (text: string) => string;
	/** Background color function */
	bgColor?: (text: string) => string;
	/** Bold text */
	bold?: boolean;
	/** Italic text */
	italic?: boolean;
	/** Strikethrough text */
	strikethrough?: boolean;
	/** Underline text */
	underline?: boolean;
}

/**
 * Theme functions for markdown elements.
 * Each function takes text and returns styled text with ANSI codes.
 */
export interface MarkdownTheme {
	heading: (text: string) => string;
	link: (text: string) => string;
	linkUrl: (text: string) => string;
	code: (text: string) => string;
	codeBlock: (text: string) => string;
	codeBlockBorder: (text: string) => string;
	codeBlockBackground?: (text: string) => string;
	quote: (text: string) => string;
	quoteBorder: (text: string) => string;
	hr: (text: string) => string;
	listBullet: (text: string) => string;
	bold: (text: string) => string;
	italic: (text: string) => string;
	strikethrough: (text: string) => string;
	underline: (text: string) => string;
	highlightCode?: (code: string, lang?: string) => string[];
	/**
	 * Lookup a pre-rendered mermaid ASCII rendering by source hash.
	 * Return null to fall back to fenced code rendering.
	 */
	getMermaidAscii?: (sourceHash: bigint | number) => string | null;
	/**
	 * Render a mermaid block (by source) inside the host's framed chrome, clipped to
	 * `width`. Returns the framed lines, or null to fall back to `getMermaidAscii` /
	 * fenced code rendering. Lets inline ```mermaid blocks match the render_mermaid tool.
	 */
	renderMermaidBlock?: (source: string, width: number) => string[] | null;
	symbols: SymbolTheme;
}

interface InlineStyleContext {
	applyText: (text: string) => string;
	stylePrefix: string;
}

type ListToken = Token & {
	items: Array<{ tokens?: Token[]; task?: boolean; checked?: boolean }>;
	ordered: boolean;
	start?: number;
};
type TableCellToken = { tokens?: Token[] };
type TableToken = Token & {
	header: TableCellToken[];
	rows: TableCellToken[][];
	raw?: string;
	align?: ("left" | "right" | "center" | null)[];
};

function isImageToken(token: Token): token is Tokens.Image {
	return (
		token.type === "image" &&
		"href" in token &&
		typeof token.href === "string" &&
		"text" in token &&
		typeof token.text === "string"
	);
}

function safeHyperlinkTarget(target: string, linkBasePath?: string): string | undefined {
	if (!target || UNSAFE_URI_BYTES_RE.test(target)) return undefined;
	try {
		if (UNSAFE_URI_BYTES_RE.test(decodeURIComponent(target))) return undefined;
	} catch {
		return undefined;
	}
	try {
		const absolute = new URL(target);
		return absolute.protocol === "http:" || absolute.protocol === "https:" || absolute.protocol === "file:"
			? absolute.href
			: undefined;
	} catch {
		if (!linkBasePath || /^(?:#|\?|\/\/)/u.test(target)) return undefined;
		const suffixIndex = target.search(/[?#]/u);
		const rawPath = suffixIndex < 0 ? target : target.slice(0, suffixIndex);
		const suffix = suffixIndex < 0 ? "" : target.slice(suffixIndex);
		if (!rawPath) return undefined;
		try {
			return `${pathToFileURL(path.resolve(linkBasePath, decodeURIComponent(rawPath))).href}${suffix}`;
		} catch {
			return undefined;
		}
	}
}

function formatHyperlink(text: string, target: string, linkBasePath?: string, approved = false): string {
	if ((!approved && !TERMINAL.hyperlinks) || !target) {
		return text;
	}

	const safeTarget = safeHyperlinkTarget(target, linkBasePath);
	if (!safeTarget) {
		return text;
	}

	const safeLabel = text.replace(OSC8_SEQUENCE_RE, "");
	return `\x1b]8;;${safeTarget}\x07${safeLabel}\x1b]8;;\x07`;
}

export interface MarkdownLinkSpan {
	href: string;
	start: number;
	end: number;
}

// Private OSC 8 markers survive the same wrapping and table clipping as ordinary hyperlinks.
// They are removed before rendering to the terminal, regardless of its hyperlink capability.
const INTERACTIVE_MARKER = /\x1b\]8;;xcsh-link:\d+\x07/gu;
const INTERACTIVE_SPAN = /\x1b\]8;;xcsh-link:(\d+)\x07(.*?)\x1b\]8;;\x07/gu;

export interface MarkdownTranscriptRow {
	start: number;
	text: string;
	after: string;
	copy?: boolean;
	links?: MarkdownLinkSpan[];
	table?: { id: object; cells: PaintedTableCell[] };
}

export interface MarkdownTranscriptBlock {
	kind: "code" | "quote" | "table";
	start: number;
	end: number;
	text: string;
}

export class Markdown implements Component {
	transcriptRows: Array<MarkdownTranscriptRow | undefined> = [];
	transcriptBlocks: MarkdownTranscriptBlock[] = [];
	transcriptHeadings: Array<{ row: number; text: string }> = [];

	get sourceText(): string {
		return this.#text;
	}
	#text: string;
	#compactBlocks: boolean;
	#paddingX: number; // Left/right padding
	#paddingY: number; // Top/bottom padding
	#defaultTextStyle?: DefaultTextStyle;
	#theme: MarkdownTheme;
	#defaultStylePrefix?: string;
	/** Number of spaces used to indent code block content. */
	#codeBlockIndent: number;
	#mediaOptions?: MarkdownMediaOptions;
	#renderLatex: boolean;
	#tablePreviewRows?: number;
	#omitEmptyTableHeaders: boolean;
	#trackTranscript = false;
	#interactiveLink?: MarkdownOptions["interactiveLink"];
	#linkLabel?: MarkdownOptions["linkLabel"];
	#terminalLink?: MarkdownOptions["terminalLink"];
	#linkTargets: string[] = [];
	#linkBasePath?: string;
	#mediaCache = new Map<
		string,
		{ status: "pending" } | { status: "loaded"; media: ResolvedMarkdownMedia } | { status: "error"; message: string }
	>();

	#mediaImages = new Map<string, Image>();
	#mediaGeneration = 0;
	#mediaSeen = new Set<string>();

	#pruneMedia(): void {
		for (const [source, image] of this.#mediaImages)
			if (!this.#mediaSeen.has(source)) {
				image.dispose();
				this.#mediaImages.delete(source);
			}
		for (const source of this.#mediaCache.keys()) if (!this.#mediaSeen.has(source)) this.#mediaCache.delete(source);
	}

	unmount(): void {
		this.#mediaGeneration++;
		for (const image of this.#mediaImages.values()) image.unmount();
		this.#mediaImages.clear();
		this.#mediaCache.clear();
		this.#cachedLines = undefined;
	}

	// Cache for rendered output
	#cachedText?: string;
	#cachedWidth?: number;
	#cachedLines?: string[];

	constructor(
		text: string,
		paddingX: number,
		paddingY: number,
		theme: MarkdownTheme,
		defaultTextStyle?: DefaultTextStyle,
		options?: MarkdownOptions,
	);
	constructor(
		text: string,
		paddingX: number,
		paddingY: number,
		theme: MarkdownTheme,
		defaultTextStyle?: DefaultTextStyle,
		codeBlockIndent?: number,
		mediaOptions?: MarkdownMediaOptions,
	);
	constructor(
		text: string,
		paddingX: number,
		paddingY: number,
		theme: MarkdownTheme,
		defaultTextStyle?: DefaultTextStyle,
		optionsOrCodeBlockIndent: MarkdownOptions | number = 2,
		mediaOptions?: MarkdownMediaOptions,
	) {
		const options =
			typeof optionsOrCodeBlockIndent === "number"
				? {
						codeBlockIndent: optionsOrCodeBlockIndent,
						mediaOptions,
					}
				: optionsOrCodeBlockIndent;
		this.#text = text;
		this.#compactBlocks = options.blockStyle === "compact";
		this.#paddingX = paddingX;
		this.#paddingY = paddingY;
		this.#theme = theme;
		this.#defaultTextStyle = defaultTextStyle;
		this.#codeBlockIndent = Math.max(0, Math.floor(options.codeBlockIndent ?? 2));
		this.#mediaOptions = options.mediaOptions;
		this.#renderLatex = options.renderLatex !== false;
		this.#linkBasePath = options.linkBasePath;
		this.#tablePreviewRows = options.tablePreviewRows;
		this.#omitEmptyTableHeaders = options.omitEmptyTableHeaders === true;
		this.#interactiveLink = options.interactiveLink;
		this.#linkLabel = options.linkLabel;
		this.#terminalLink = options.terminalLink;
		this.#trackTranscript = options.trackTranscript === true || this.#interactiveLink !== undefined;
	}

	setText(text: string): void {
		this.#text = text;
		this.invalidate();
	}

	invalidate(): void {
		this.#cachedText = undefined;
		this.#cachedWidth = undefined;
		this.#cachedLines = undefined;
	}

	render(width: number): string[] {
		// Check cache
		if (this.#cachedLines && this.#cachedText === this.#text && this.#cachedWidth === width) {
			return this.#cachedLines;
		}

		// Calculate available width for content (subtract horizontal padding)
		const contentWidth = Math.max(1, width - this.#paddingX * 2);
		this.transcriptRows = Array(this.#paddingY).fill(undefined);
		this.transcriptBlocks = [];
		this.transcriptHeadings = [];
		this.#linkTargets = [];

		// Don't render anything if there's no actual text
		if (!this.#text || this.#text.trim() === "") {
			this.#mediaSeen.clear();
			this.#pruneMedia();
			const result: string[] = [];
			// Update cache
			this.#cachedText = this.#text;
			this.#cachedWidth = width;
			this.#cachedLines = result;
			return result;
		}

		// Parse source whitespace unchanged; expand tabs only for display.
		const normalizedText = normalizeOsc8Terminators(this.#text);

		// Parse markdown to HTML-like tokens
		const tokens = markdownParser.lexer(
			this.#interactiveLink || this.#terminalLink ? normalizedText.replace(OSC8_SEQUENCE_RE, "") : normalizedText,
		);

		const wrappedLines: string[] = [];
		this.#mediaSeen.clear();
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i]!;
			const table: PaintedTableRows | undefined =
				this.#trackTranscript && token.type === "table" ? new Map() : undefined;
			const mapped = this.#trackTranscript ? new Map<number, MarkdownTranscriptRow>() : undefined;
			const tokenLines = this.#renderToken(token, contentWidth, tokens[i + 1]?.type, undefined, mapped, table);
			const start = this.#paddingY + wrappedLines.length;
			if (this.#trackTranscript && token.type === "heading")
				this.transcriptHeadings.push({ row: start, text: plainInlineTokens(token.tokens) });
			let end = start;
			for (const [tokenRow, line] of tokenLines.entries()) {
				if (TERMINAL.isImageLine(line)) {
					wrappedLines.push(line);
					this.transcriptRows.push(undefined);
					continue;
				}
				const wrapped = wrapTextWithAnsi(line, contentWidth);
				if (!this.#trackTranscript) {
					for (const piece of wrapped) wrappedLines.push(piece);
					continue;
				}
				const source = Bun.stripANSI(line);
				let offset = 0;
				const previous = this.transcriptRows.length;
				for (const piece of wrapped) {
					const plain = Bun.stripANSI(piece);
					const at = source.indexOf(plain, offset);
					const preceding = this.transcriptRows.at(-1);
					if (preceding && this.transcriptRows.length > previous) {
						preceding.after = at >= offset ? source.slice(offset, at) : " ";
					}
					offset = at < 0 ? offset : at + plain.length;
					const skip = token.type === "blockquote" ? Math.min(plain.length, 2) : 0;
					const copyStart =
						token.type === "code" && !this.#compactBlocks
							? Math.min(
									plain.length,
									Math.min(this.#codeBlockIndent, Math.max(0, contentWidth - 5)) + 4,
									contentWidth - 1,
								)
							: skip;
					const content = token.type === "code" ? plain.slice(copyStart) : plain.slice(copyStart).trimEnd();
					const annotation = wrapped.length === 1 ? mapped?.get(tokenRow) : undefined;
					const cells = table?.get(tokenRow);
					const row: MarkdownTranscriptRow = annotation ?? {
						start: visibleWidth(plain.slice(0, copyStart)),
						text: token.type === "hr" || table ? "" : content,
						after: "\n",
					};
					this.transcriptRows.push({
						...row,
						start: this.#paddingX + row.start,
						table: cells
							? { id: table!, cells: cells.map(cell => ({ ...cell, start: cell.start + this.#paddingX })) }
							: undefined,
					});
					wrappedLines.push(piece);
				}
				if (source.trim()) end = this.#paddingY + wrappedLines.length;
			}
			const kind = token.type === "blockquote" ? "quote" : token.type;
			if (end > start && (kind === "code" || kind === "quote" || kind === "table")) {
				this.transcriptBlocks.push({
					kind,
					start,
					end,
					text: kind === "code" && "text" in token ? String(token.text) : token.raw.trimEnd(),
				});
			}
		}
		this.#pruneMedia();

		// Add margins and background to each wrapped line
		const leftMargin = padding(this.#paddingX);
		const rightMargin = padding(this.#paddingX);
		const bgFn = this.#defaultTextStyle?.bgColor;
		const contentLines: string[] = [];

		for (const line of wrappedLines) {
			// Image lines must be output raw - no margins or background
			if (TERMINAL.isImageLine(line)) {
				contentLines.push(line);
				continue;
			}

			const lineWithMargins = leftMargin + line + rightMargin;

			if (bgFn) {
				contentLines.push(applyBackgroundToLine(lineWithMargins, width, bgFn));
			} else {
				// No background - just pad to width
				const visibleLen = visibleWidth(lineWithMargins);
				const paddingNeeded = Math.max(0, width - visibleLen);
				contentLines.push(lineWithMargins + padding(paddingNeeded));
			}
		}

		// Add top/bottom padding (empty lines)
		const emptyLine = padding(width);
		const emptyLines: string[] = [];
		for (let i = 0; i < this.#paddingY; i++) {
			const line = bgFn ? applyBackgroundToLine(emptyLine, width, bgFn) : emptyLine;
			emptyLines.push(line);
		}

		// Combine top padding, content, and bottom padding
		const result = [...emptyLines, ...contentLines, ...emptyLines];
		if (this.#linkTargets.length) {
			for (const [row, line] of result.entries()) {
				const entry = this.transcriptRows[row];
				if (entry) {
					for (const match of line.matchAll(INTERACTIVE_SPAN)) {
						const href = this.#linkTargets[Number(match[1])];
						const start = visibleWidth(line.slice(0, match.index));
						const end = start + visibleWidth(match[2]!);
						if (href && end > start) {
							entry.links ??= [];
							entry.links.push({ href, start, end });
						}
					}
				}
				result[row] = line.replace(INTERACTIVE_SPAN, "$2").replace(INTERACTIVE_MARKER, "");
			}
		}

		// Update cache
		this.#cachedText = this.#text;
		this.#cachedWidth = width;
		this.#cachedLines = result;

		return result.length > 0 ? result : [""];
	}

	/**
	 * Apply default text style to a string.
	 * This is the base styling applied to all text content.
	 * NOTE: Background color is NOT applied here - it's applied at the padding stage
	 * to ensure it extends to the full line width.
	 */
	#applyDefaultStyle(text: string): string {
		if (!this.#defaultTextStyle) {
			return text;
		}

		let styled = text;

		// Apply foreground color (NOT background - that's applied at padding stage)
		if (this.#defaultTextStyle.color) {
			styled = this.#defaultTextStyle.color(styled);
		}

		// Apply text decorations using this.#theme
		if (this.#defaultTextStyle.bold) {
			styled = this.#theme.bold(styled);
		}
		if (this.#defaultTextStyle.italic) {
			styled = this.#theme.italic(styled);
		}
		if (this.#defaultTextStyle.strikethrough) {
			styled = this.#theme.strikethrough(styled);
		}
		if (this.#defaultTextStyle.underline) {
			styled = this.#theme.underline(styled);
		}

		return styled;
	}

	#getDefaultStylePrefix(): string {
		if (!this.#defaultTextStyle) {
			return "";
		}

		if (this.#defaultStylePrefix !== undefined) {
			return this.#defaultStylePrefix;
		}

		const sentinel = "\u0000";
		let styled = sentinel;

		if (this.#defaultTextStyle.color) {
			styled = this.#defaultTextStyle.color(styled);
		}

		if (this.#defaultTextStyle.bold) {
			styled = this.#theme.bold(styled);
		}
		if (this.#defaultTextStyle.italic) {
			styled = this.#theme.italic(styled);
		}
		if (this.#defaultTextStyle.strikethrough) {
			styled = this.#theme.strikethrough(styled);
		}
		if (this.#defaultTextStyle.underline) {
			styled = this.#theme.underline(styled);
		}

		const sentinelIndex = styled.indexOf(sentinel);
		this.#defaultStylePrefix = sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
		return this.#defaultStylePrefix;
	}

	#getStylePrefix(styleFn: (text: string) => string): string {
		const sentinel = "\u0000";
		const styled = styleFn(sentinel);
		const sentinelIndex = styled.indexOf(sentinel);
		return sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
	}

	#getDefaultInlineStyleContext(): InlineStyleContext {
		return {
			applyText: (text: string) => this.#applyDefaultStyle(text),
			stylePrefix: this.#getDefaultStylePrefix(),
		};
	}

	#renderToken(
		token: Token,
		width: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
		transcript?: Map<number, MarkdownTranscriptRow>,
		paintedTable?: PaintedTableRows,
	): string[] {
		const lines: string[] = [];

		switch (token.type) {
			case "heading": {
				const headingLevel = token.depth;
				const headingText = this.#renderInlineTokens(token.tokens || [], styleContext);
				let styledHeading: string;
				if (this.#compactBlocks) {
					styledHeading = this.#theme.heading(this.#theme.bold(`${"#".repeat(headingLevel)} ${headingText}`));
				} else if (headingLevel === 1) {
					styledHeading = this.#theme.heading(this.#theme.bold(this.#theme.underline(headingText)));
				} else {
					styledHeading = this.#theme.heading(this.#theme.bold(headingText));
				}
				lines.push(styledHeading);
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after headings (unless space token follows)
				}
				break;
			}

			case "text":
			case "paragraph": {
				const paragraphTokens = token.tokens || [];
				if (this.#mediaOptions && paragraphTokens.some(child => child.type === "image")) {
					lines.push(...this.#renderParagraphWithMedia(paragraphTokens, width, styleContext));
				} else {
					lines.push(this.#renderInlineTokens(paragraphTokens, styleContext));
				}
				// Don't add spacing if next token is space or list
				if (nextTokenType && nextTokenType !== "list" && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "latexBlock": {
				const latexToken = token as LatexToken;
				const rendered =
					!latexToken.pending && this.#renderLatex
						? (renderLatex(latexToken.text, { display: true }) ?? latexToken.raw.trimEnd())
						: latexToken.raw.trimEnd();
				for (const line of rendered.split("\n")) {
					lines.push(this.#applyDefaultStyle(line));
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "code": {
				if (token.lang === "mermaid") {
					// Preferred: render in the host's single F5 frame (themed + clipped),
					// consistent with the render_mermaid tool. The frame clips to width.
					const framed = this.#theme.renderMermaidBlock?.(token.text, width);
					if (framed && framed.length > 0) {
						for (const framedLine of framed) lines.push(framedLine);
						if (nextTokenType && nextTokenType !== "space") {
							lines.push("");
						}
						break;
					}

					// Fallback: prerendered ASCII. CLIP (not wrap) each row to width so a
					// wide diagram keeps its grid instead of reflowing across lines.
					if (this.#theme.getMermaidAscii) {
						const hash = Bun.hash(token.text.trim());
						const ascii = this.#theme.getMermaidAscii(hash);
						if (ascii) {
							for (const asciiLine of ascii.split("\n")) {
								lines.push(truncateToWidth(asciiLine, width, Ellipsis.Omit));
							}
							if (nextTokenType && nextTokenType !== "space") {
								lines.push("");
							}
							break;
						}
					}
				}

				const view = presentCode(
					token.text,
					token.lang,
					isCodeBlockComplete(token.raw, token.codeBlockStyle === "indented"),
				);
				const indentWidth = Math.min(this.#codeBlockIndent, Math.max(0, width - 5));
				const prefixWidth = this.#compactBlocks ? 0 : Math.min(width - 1, indentWidth + 4);
				const available = Math.max(1, width - prefixWidth);
				const codeLines = this.#theme.highlightCode
					? this.#theme.highlightCode(view.display, view.language)
					: view.display.split("\n").map(line => this.#theme.codeBlock(line));
				for (const codeLine of codeLines) {
					const displayed = replaceTabs(codeLine);
					const plain = Bun.stripANSI(displayed);
					const leading = /^ */.exec(plain)?.[0].length ?? 0;
					const sourceIndent = leading < available / 2 ? leading : 0;
					const body = plain.slice(sourceIndent);
					const parts = wrapCodeLine(body, available - sourceIndent, visibleWidth);
					for (const [index, part] of parts.entries()) {
						const a = visibleWidth(plain.slice(0, sourceIndent + part.start));
						const b = visibleWidth(plain.slice(0, sourceIndent + part.end));
						const code = padding(sourceIndent) + sliceWithWidth(displayed, a, b - a, true).text;
						const syntheticIndent = index > 0 ? sourceIndent : 0;
						transcript?.set(lines.length, {
							start: prefixWidth + syntheticIndent,
							text: (index === 0 ? plain.slice(0, sourceIndent) : "") + body.slice(part.start, part.end),
							after: index === parts.length - 1 ? "\n" : body.slice(part.end, parts[index + 1]!.start),
						});
						if (this.#compactBlocks) {
							lines.push(code);
							continue;
						}
						const gutter =
							this.#theme.symbols.boxSharp.vertical +
							" " +
							(part.continuation ? this.#theme.symbols.boxSharp.teeRight : " ") +
							" ";
						const prefix = padding(indentWidth) + this.#theme.codeBlockBorder(gutter);
						const visual = sliceWithWidth(prefix, 0, prefixWidth, true).text + code;
						lines.push(
							this.#theme.codeBlockBackground
								? applyBackgroundToLine(visual, width, this.#theme.codeBlockBackground)
								: visual,
						);
					}
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after code blocks (unless space token follows)
				}
				break;
			}

			case "list": {
				const listLines = this.#renderList(token as ListToken, width, styleContext);
				lines.push(...listLines);
				// Don't add spacing after lists if a space token follows
				// (the space token will handle it)
				break;
			}

			case "table": {
				const tableLines = this.#renderTable(token as TableToken, width, nextTokenType, styleContext, paintedTable);
				lines.push(...tableLines);
				break;
			}

			case "blockquote": {
				const quoteStyle = (text: string) => this.#theme.quote(this.#theme.italic(text));
				const quoteStylePrefix = this.#getStylePrefix(quoteStyle);
				const applyQuoteStyle = (line: string): string => {
					if (!quoteStylePrefix) {
						return quoteStyle(line);
					}

					const lineWithReappliedStyle = line.replace(/\x1b\[0m/g, `\x1b[0m${quoteStylePrefix}`);
					return quoteStyle(lineWithReappliedStyle);
				};

				// Blockquotes contain block-level tokens (paragraph, list, code, etc.), so render
				// children recursively and keep default message styling out of nested content.
				const quoteInlineStyleContext: InlineStyleContext = {
					applyText: (text: string) => text,
					stylePrefix: "",
				};
				const quoteContentWidth = Math.max(1, width - 2);
				const quoteTokens = token.tokens || [];
				const renderedQuoteLines: string[] = [];

				for (let i = 0; i < quoteTokens.length; i++) {
					const quoteToken = quoteTokens[i];
					const nextQuoteToken = quoteTokens[i + 1];
					renderedQuoteLines.push(
						...this.#renderToken(quoteToken, quoteContentWidth, nextQuoteToken?.type, quoteInlineStyleContext),
					);
				}

				while (renderedQuoteLines.length > 0 && renderedQuoteLines[renderedQuoteLines.length - 1] === "") {
					renderedQuoteLines.pop();
				}

				for (const quoteLine of renderedQuoteLines) {
					const styledLine = applyQuoteStyle(quoteLine);
					const wrappedLines = wrapTextWithAnsi(styledLine, quoteContentWidth);
					for (const wrappedLine of wrappedLines) {
						lines.push(this.#theme.quoteBorder(`${this.#theme.symbols.quoteBorder} `) + wrappedLine);
					}
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after blockquotes (unless space token follows)
				}
				break;
			}

			case "hr":
				lines.push(this.#theme.hr(this.#theme.symbols.hrChar.repeat(Math.min(width, 80))));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after horizontal rules (unless space token follows)
				}
				break;

			case "html":
				// Render HTML as plain text (escaped for terminal)
				if ("raw" in token && typeof token.raw === "string") {
					lines.push(this.#applyDefaultStyle(token.raw.trim()));
				}
				break;

			case "space":
				// Space tokens represent blank lines in markdown
				lines.push("");
				break;

			default:
				// Handle any other token types as plain text
				if ("text" in token && typeof token.text === "string") {
					lines.push(token.text);
				}
		}

		return lines.flatMap(line => (TERMINAL.isImageLine(line) ? [line] : wrapTextWithAnsi(replaceTabs(line), width)));
	}

	#renderParagraphWithMedia(tokens: Token[], width: number, styleContext?: InlineStyleContext): string[] {
		const lines: string[] = [];
		let inline: Token[] = [];
		const flushInline = (): void => {
			if (inline.length === 0) return;
			const rendered = this.#renderInlineTokens(inline, styleContext);
			lines.push(...rendered.split("\n"));
			inline = [];
		};
		for (const token of tokens) {
			if (!isImageToken(token)) {
				inline.push(token);
				continue;
			}
			flushInline();
			lines.push(...this.#renderMarkdownMedia(token, width));
		}
		flushInline();
		return lines;
	}

	#renderMarkdownMedia(token: Tokens.Image, width: number): string[] {
		const source = token.href;
		const alt = () => this.#theme.linkUrl(`[Image: ${token.text || source}]`);
		if (this.#mediaOptions?.altFallback && (!TERMINAL.imageProtocol || this.#mediaOptions.disabled?.()))
			return [alt()];
		this.#mediaSeen.add(source);
		let state = this.#mediaCache.get(source);
		if (!state) {
			const generation = this.#mediaGeneration;
			state = { status: "pending" };
			const pending = state;
			let accepted = false;
			this.#mediaCache.set(source, state);
			void this.#mediaOptions
				?.resolve({ source, alt: token.text })
				.then(media => {
					if (generation !== this.#mediaGeneration || this.#mediaCache.get(source) !== pending) return;
					accepted = true;
					this.#mediaCache.set(source, { status: "loaded", media });
				})
				.catch(error => {
					if (generation !== this.#mediaGeneration || this.#mediaCache.get(source) !== pending) return;
					accepted = true;
					this.#mediaCache.set(source, {
						status: "error",
						message: error instanceof Error ? error.message : String(error),
					});
				})
				.finally(() => {
					if (!accepted || generation !== this.#mediaGeneration) return;
					this.invalidate();
					this.#mediaOptions?.onInvalidate?.();
				});
		}
		if (state.status === "pending") {
			return [this.#theme.link(`[Loading media: ${token.text || source}]`)];
		}
		if (state.status === "error") {
			return [
				this.#mediaOptions?.altFallback ? alt() : this.#theme.linkUrl(`[Media unavailable: ${state.message}]`),
			];
		}
		let image = this.#mediaImages.get(source);
		if (!image) {
			image = new Image(
				state.media.data,
				state.media.mimeType,
				{ fallbackColor: text => this.#theme.linkUrl(text) },
				{
					filename: state.media.filename ?? token.text ?? "Image",
					maxHeightCells: this.#mediaOptions?.maxHeightCells,
					inspectionKey: `markdown:${state.media.id}`,
					disabled: this.#mediaOptions?.disabled,
					onReady: () => {
						this.invalidate();
						this.#mediaOptions?.onInvalidate?.();
					},
				},
			);
			this.#mediaImages.set(source, image);
		}
		return image.render(width + 2);
	}

	#renderInlineTokens(tokens: Token[], styleContext?: InlineStyleContext): string {
		let result = "";
		const resolvedStyleContext = styleContext ?? this.#getDefaultInlineStyleContext();
		const { applyText, stylePrefix } = resolvedStyleContext;
		const applyTextWithNewlines = (text: string): string => {
			const segments: string[] = text.split("\n");
			return segments.map((segment: string) => applyText(segment)).join("\n");
		};

		for (const token of tokens) {
			switch (token.type) {
				case "latex": {
					const latexToken = token as LatexToken;
					const rendered =
						!latexToken.pending && this.#renderLatex
							? (renderLatex(latexToken.text) ?? latexToken.raw)
							: latexToken.raw;
					result += applyTextWithNewlines(rendered);
					break;
				}

				case "text":
					// Text tokens in list items can have nested tokens for inline formatting
					if (token.tokens && token.tokens.length > 0) {
						result += this.#renderInlineTokens(token.tokens, resolvedStyleContext);
					} else {
						result += applyTextWithNewlines(token.text);
					}
					break;

				case "paragraph":
					// Paragraph tokens contain nested inline tokens
					result += this.#renderInlineTokens(token.tokens || [], resolvedStyleContext);
					break;

				case "strong": {
					const boldContent = this.#renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.#theme.bold(boldContent) + stylePrefix;
					break;
				}

				case "em": {
					const italicContent = this.#renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.#theme.italic(italicContent) + stylePrefix;
					break;
				}

				case "codespan":
					result += this.#theme.code(token.text) + stylePrefix;
					break;

				case "link": {
					const displayLabel = this.#linkLabel?.(token.href);
					const linkText =
						displayLabel === undefined
							? this.#renderInlineTokens(token.tokens || [], resolvedStyleContext)
							: applyTextWithNewlines(displayLabel);
					const styledLinkText = this.#theme.link(this.#theme.underline(linkText));
					if (this.#terminalLink?.(token.href)) {
						result += formatHyperlink(styledLinkText, token.href, this.#linkBasePath, true) + stylePrefix;
						break;
					}
					if (this.#interactiveLink?.(token.href)) {
						const index = this.#linkTargets.push(token.href) - 1;
						const label = styledLinkText.replace(OSC8_SEQUENCE_RE, "");
						result += `\x1b]8;;xcsh-link:${index}\x07${label}\x1b]8;;\x07${stylePrefix}`;
						break;
					}
					const managedLinks = this.#interactiveLink || this.#terminalLink;
					const clickableLinkText = managedLinks
						? styledLinkText
						: formatHyperlink(styledLinkText, token.href, this.#linkBasePath);
					// If link text matches href, only show the link once
					// Compare raw text (token.text) not styled text (linkText) since linkText has ANSI codes
					// For mailto: links, strip the prefix before comparing (autolinked emails have
					// text="dana@example.com" but href="mailto:dana@example.com")
					const hrefForComparison = token.href.startsWith("mailto:") ? token.href.slice(7) : token.href;
					if (token.text === token.href || token.text === hrefForComparison)
						result += clickableLinkText + stylePrefix;
					else {
						const styledLinkUrl = this.#theme.linkUrl(` (${token.href})`);
						result +=
							clickableLinkText +
							(managedLinks ? styledLinkUrl : formatHyperlink(styledLinkUrl, token.href, this.#linkBasePath)) +
							stylePrefix;
					}
					break;
				}

				case "br":
					result += "\n";
					break;

				case "del": {
					const delContent = this.#renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.#theme.strikethrough(delContent) + stylePrefix;
					break;
				}

				case "html":
					// Render inline HTML as plain text
					if ("raw" in token && typeof token.raw === "string") {
						result += applyTextWithNewlines(token.raw);
					}
					break;

				default:
					// Handle any other inline token types as plain text
					if ("text" in token && typeof token.text === "string") {
						result += applyTextWithNewlines(token.text);
					}
			}
		}

		return result;
	}

	/** Render children in their own width, then add the item's structural prefix. */
	#renderList(token: ListToken, width: number, styleContext?: InlineStyleContext): string[] {
		const lines: string[] = [];
		for (const [index, item] of token.items.entries()) {
			const bullet = token.ordered ? `${(token.start ?? 1) + index}. ` : "- ";
			const task = item.task ? (item.checked ? "[x] " : "[ ] ") : "";
			const prefix = bullet + task;
			const indentWidth = Math.min(visibleWidth(prefix), Math.max(0, width - 1));
			const children = item.tokens ?? [];
			const itemLines = children.flatMap((child, i) =>
				this.#renderToken(child, Math.max(1, width - indentWidth), children[i + 1]?.type, styleContext),
			);
			if (itemLines.length === 0) itemLines.push("");
			lines.push(this.#theme.listBullet(prefix) + itemLines[0]);
			for (const line of itemLines.slice(1)) lines.push(padding(indentWidth) + line);
		}
		return lines;
	}

	/** Shared layout for Markdown and structured plugin tables. */
	#renderTable(
		token: TableToken,
		availableWidth: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
		painted?: PaintedTableRows,
	): string[] {
		const headers = token.header.map(cell => this.#renderInlineTokens(cell.tokens || [], styleContext));
		const lines = renderTable(
			headers,
			(this.#tablePreviewRows === undefined ? token.rows : token.rows.slice(0, this.#tablePreviewRows)).map(row =>
				row.map(cell => this.#renderInlineTokens(cell.tokens || [], styleContext)),
			),
			availableWidth,
			{
				symbols: this.#theme.symbols.table,
				bold: text => this.#theme.bold(text),
				compact: this.#compactBlocks,
				showHeader: !this.#omitEmptyTableHeaders || headers.some(header => Bun.stripANSI(header).trim() !== ""),
			},
			token.align,
			undefined,
			painted,
		);
		if (this.#tablePreviewRows !== undefined && token.rows.length > this.#tablePreviewRows)
			lines.push(...wrapTextWithAnsi(`${token.rows.length - this.#tablePreviewRows} more rows`, availableWidth));
		if (nextTokenType && nextTokenType !== "space") lines.push("");
		return lines;
	}
}

/**
 * Render inline markdown (bold, italic, code, links, strikethrough) to a styled string.
 * Unlike the full Markdown component, this produces a single line with no block-level elements.
 */
export function renderInlineMarkdown(text: string, mdTheme: MarkdownTheme, baseColor?: (t: string) => string): string {
	const tokens = markdownParser.lexer(text);
	const applyText = baseColor ?? ((t: string) => t);
	let result = "";
	for (const token of tokens) {
		if (token.type === "paragraph" && token.tokens) {
			result += renderInlineTokens(token.tokens, mdTheme, applyText);
		} else if (token.type === "list") {
			result += token.items
				.map((item: Tokens.ListItem, index: number) => {
					const prefix = token.ordered ? `${(token.start || 1) + index}. ` : "• ";
					const content = item.tokens ? renderInlineTokens(item.tokens, mdTheme, applyText) : applyText(item.text);
					return `${applyText(prefix)}${content}`;
				})
				.join(applyText(" "));
		} else if ("text" in token && typeof token.text === "string") {
			result += applyText(token.text);
		}
	}
	return result;
}

function renderInlineTokens(tokens: Token[], mdTheme: MarkdownTheme, applyText: (t: string) => string): string {
	let result = "";
	const styleReset = applyText("");
	for (const token of tokens) {
		switch (token.type) {
			case "latex": {
				const latexToken = token as LatexToken;
				result += applyText(
					!latexToken.pending ? (renderLatex(latexToken.text) ?? latexToken.raw) : latexToken.raw,
				);
				break;
			}
			case "text":
				if (token.tokens && token.tokens.length > 0) {
					result += renderInlineTokens(token.tokens, mdTheme, applyText);
				} else {
					result += applyText(token.text);
				}
				break;
			case "strong":
				result += mdTheme.bold(renderInlineTokens(token.tokens || [], mdTheme, applyText)) + styleReset;
				break;
			case "em":
				result += mdTheme.italic(renderInlineTokens(token.tokens || [], mdTheme, applyText)) + styleReset;
				break;
			case "codespan":
				result += mdTheme.code(token.text) + styleReset;
				break;
			case "del":
				result += mdTheme.strikethrough(renderInlineTokens(token.tokens || [], mdTheme, applyText)) + styleReset;
				break;
			case "link": {
				const linkText = renderInlineTokens(token.tokens || [], mdTheme, applyText);
				result += mdTheme.link(mdTheme.underline(linkText)) + styleReset;
				break;
			}
			default:
				if ("text" in token && typeof token.text === "string") {
					result += applyText(token.text);
				}
				break;
		}
	}
	return result;
}
