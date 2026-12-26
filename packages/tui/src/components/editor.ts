import { $flag, logger } from "@f5-sales-demo/pi-utils";
import {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	type CombinedAutocompleteProvider,
	getFileMentionAtCursor,
	isDirectoryCompletionValue,
} from "../autocomplete";
import { BracketedPasteHandler } from "../bracketed-paste";
import { getKeybindings, type KeybindingsManager } from "../keybindings";
import { extractPrintableText, matchesKey } from "../keys";
import { KillRing } from "../kill-ring";
import type { SgrMouseEvent } from "../mouse";
import type { SymbolTheme } from "../symbols";
import { type Component, CURSOR_MARKER, type Focusable } from "../tui";
import {
	getSegmenter,
	getWordNavKind,
	moveWordLeft,
	moveWordRight,
	padding,
	replaceTabs,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
} from "../utils";
import { SelectList, type SelectListLayoutOptions, type SelectListTheme } from "./select-list";

const FILE_MENTION_SELECT_LIST_LAYOUT: SelectListLayoutOptions = { presentation: "file-suggestions" };
const DEFAULT_AUTOCOMPLETE_LAYOUT: SelectListLayoutOptions = { presentation: "compact-with-selected-detail" };

function sanitizeLoadedText(text: string): string {
	return replaceTabs(text.replace(/\r\n/g, "\n").replace(/\r/g, "\n"))
		.split("")
		.filter(char => char === "\n" || char.charCodeAt(0) >= 32)
		.join("");
}

const segmenter = getSegmenter();

/**
 * Represents a chunk of text for word-wrap layout.
 * Tracks both the text content and its position in the original line.
 */
interface TextChunk {
	text: string;
	startIndex: number;
	endIndex: number;
}

/**
 * Split a line into word-wrapped chunks.
 * Wraps at word boundaries when possible, falling back to character-level
 * wrapping for words longer than the available width.
 *
 * @param line - The text line to wrap
 * @param maxWidth - Maximum visible width per chunk
 * @returns Array of chunks with text and position information
 */
function wordWrapLine(line: string, maxWidth: number): TextChunk[] {
	if (!line || maxWidth <= 0) {
		return [{ text: "", startIndex: 0, endIndex: 0 }];
	}

	const lineWidth = visibleWidth(line);
	if (lineWidth <= maxWidth) {
		return [{ text: line, startIndex: 0, endIndex: line.length }];
	}

	const chunks: TextChunk[] = [];

	// Split into tokens (words and whitespace runs)
	const tokens: { text: string; startIndex: number; endIndex: number; isWhitespace: boolean }[] = [];
	let currentToken = "";
	let tokenStart = 0;
	let inWhitespace = false;
	let charIndex = 0;

	for (const seg of segmenter.segment(line)) {
		const grapheme = seg.segment;
		const graphemeIsWhitespace = getWordNavKind(grapheme) === "whitespace";

		if (currentToken === "") {
			inWhitespace = graphemeIsWhitespace;
			tokenStart = charIndex;
		} else if (graphemeIsWhitespace !== inWhitespace) {
			// Token type changed - save current token
			tokens.push({
				text: currentToken,
				startIndex: tokenStart,
				endIndex: charIndex,
				isWhitespace: inWhitespace,
			});
			currentToken = "";
			tokenStart = charIndex;
			inWhitespace = graphemeIsWhitespace;
		}

		currentToken += grapheme;
		charIndex += grapheme.length;
	}

	// Push final token
	if (currentToken) {
		tokens.push({
			text: currentToken,
			startIndex: tokenStart,
			endIndex: charIndex,
			isWhitespace: inWhitespace,
		});
	}

	// Build chunks using word wrapping
	let currentChunk = "";
	let currentWidth = 0;
	let chunkStartIndex = 0;
	let atLineStart = true; // Track if we're at the start of a line (for skipping whitespace)

	function consumePrefixToWidth(text: string, availableWidth: number): { text: string; len: number } {
		let prefix = "";
		let prefixWidth = 0;
		let len = 0;
		for (const seg of segmenter.segment(text)) {
			const grapheme = seg.segment;
			const graphemeWidth = visibleWidth(grapheme);
			if (prefixWidth + graphemeWidth > availableWidth) break;
			prefix += grapheme;
			prefixWidth += graphemeWidth;
			len += grapheme.length;
			if (prefixWidth === availableWidth) break;
		}
		return { text: prefix, len };
	}
	function hasWideGrapheme(text: string): boolean {
		for (const seg of segmenter.segment(text)) {
			if (visibleWidth(seg.segment) > 1) return true;
		}
		return false;
	}
	for (const token of tokens) {
		const tokenWidth = visibleWidth(token.text);

		// Skip leading whitespace at line start
		if (atLineStart && token.isWhitespace) {
			chunkStartIndex = token.endIndex;
			continue;
		}
		atLineStart = false;

		// If this single token is wider than maxWidth, we need to break it
		if (tokenWidth > maxWidth) {
			// If we're mid-line, try to use the remaining width by consuming a prefix of this long token.
			let consumedPrefix = "";
			let consumedPrefixLen = 0; // JS string index (code units) consumed from token.text
			if (currentChunk && currentWidth < maxWidth) {
				const remainingWidth = maxWidth - currentWidth;
				const consumed = consumePrefixToWidth(token.text, remainingWidth);
				consumedPrefix = consumed.text;
				consumedPrefixLen = consumed.len;
			}
			// First, push any accumulated chunk (optionally filled with the prefix).
			if (currentChunk) {
				if (consumedPrefix) {
					chunks.push({
						text: currentChunk + consumedPrefix,
						startIndex: chunkStartIndex,
						endIndex: token.startIndex + consumedPrefixLen,
					});
					currentChunk = "";
					currentWidth = 0;
					chunkStartIndex = token.startIndex + consumedPrefixLen;
				} else {
					chunks.push({
						text: currentChunk,
						startIndex: chunkStartIndex,
						endIndex: token.startIndex,
					});
					currentChunk = "";
					currentWidth = 0;
					chunkStartIndex = token.startIndex;
				}
			}
			// Break the remaining long token by grapheme
			const remainingText = consumedPrefixLen > 0 ? token.text.slice(consumedPrefixLen) : token.text;
			let tokenChunk = "";
			let tokenChunkWidth = 0;
			let tokenChunkStart = token.startIndex + consumedPrefixLen;
			let tokenCharIndex = token.startIndex + consumedPrefixLen;
			for (const seg of segmenter.segment(remainingText)) {
				const grapheme = seg.segment;
				const graphemeWidth = visibleWidth(grapheme);
				if (tokenChunkWidth + graphemeWidth > maxWidth && tokenChunk) {
					chunks.push({
						text: tokenChunk,
						startIndex: tokenChunkStart,
						endIndex: tokenCharIndex,
					});
					tokenChunk = grapheme;
					tokenChunkWidth = graphemeWidth;
					tokenChunkStart = tokenCharIndex;
				} else {
					tokenChunk += grapheme;
					tokenChunkWidth += graphemeWidth;
				}
				tokenCharIndex += grapheme.length;
			}
			// Keep remainder as start of next chunk
			if (tokenChunk) {
				currentChunk = tokenChunk;
				currentWidth = tokenChunkWidth;
				chunkStartIndex = tokenChunkStart;
			}
			continue;
		}

		// Check if adding this token would exceed width
		if (currentWidth + tokenWidth > maxWidth) {
			// For wide-character tokens (e.g., CJK runs), prefer using remaining width before wrapping
			// the whole token to the next line. This avoids leaving a short ASCII word alone.
			if (currentChunk && !token.isWhitespace && currentWidth < maxWidth && hasWideGrapheme(token.text)) {
				const remainingWidth = maxWidth - currentWidth;
				const consumed = consumePrefixToWidth(token.text, remainingWidth);
				if (consumed.text) {
					chunks.push({
						text: currentChunk + consumed.text,
						startIndex: chunkStartIndex,
						endIndex: token.startIndex + consumed.len,
					});
					const remainder = token.text.slice(consumed.len);
					currentChunk = remainder;
					currentWidth = visibleWidth(remainder);
					chunkStartIndex = token.startIndex + consumed.len;
					atLineStart = false;
					continue;
				}
			}
			// Push current chunk (trimming trailing whitespace for display)
			const trimmedChunk = currentChunk.trimEnd();
			if (trimmedChunk || chunks.length === 0) {
				chunks.push({
					text: trimmedChunk,
					startIndex: chunkStartIndex,
					endIndex: chunkStartIndex + currentChunk.length,
				});
			}
			// Start new line - skip leading whitespace
			atLineStart = true;
			if (token.isWhitespace) {
				currentChunk = "";
				currentWidth = 0;
				chunkStartIndex = token.endIndex;
			} else {
				currentChunk = token.text;
				currentWidth = tokenWidth;
				chunkStartIndex = token.startIndex;
				atLineStart = false;
			}
		} else {
			// Add token to current chunk
			currentChunk += token.text;
			currentWidth += tokenWidth;
		}
	}

	// Push final chunk
	if (currentChunk) {
		chunks.push({
			text: currentChunk,
			startIndex: chunkStartIndex,
			endIndex: line.length,
		});
	}

	return chunks.length > 0 ? chunks : [{ text: "", startIndex: 0, endIndex: 0 }];
}

const DEFAULT_PAGE_SCROLL_LINES = 10;

interface EditorState {
	lines: string[];
	cursorLine: number;
	cursorCol: number;
	elements?: EditorElement[];
	elementText?: string;
}

export interface EditorElement {
	id: string;
	label: string;
	start: number;
	end: number;
	submissionText?: string;
}

export interface EditorSnapshot {
	text: string;
	cursor: { line: number; col: number };
	elements: EditorElement[];
	pastes?: [number, string][];
}

interface LayoutLine {
	text: string;
	offset: number;
	hasCursor: boolean;
	cursorPos?: number;
}

export interface EditorTheme {
	borderColor: (str: string) => string;
	selectList: SelectListTheme;
	symbols: SymbolTheme;
	editorPaddingX?: number;
	/** Style function for inline hint/ghost text (dim text after cursor) */
	hintStyle?: (text: string) => string;
}

export interface EditorTopBorder {
	/** The status content (already styled) */
	content: string;
	/** Visible width of the content */
	width: number;
}

interface HistoryEntry {
	prompt: string;
}

interface HistoryStorage {
	add(prompt: string, cwd: string): void;
	getRecent(cwd: string, limit: number): HistoryEntry[];
}

type HistoryCursorAnchor = "start" | "end";

interface FileMentionCompletion {
	cursorLine: number;
	cursorCol: number;
	text: string;
	start: number;
	prefix: string;
	controller: AbortController;
	status: "pending" | "ready" | "empty";
	selectedValue?: string;
}

export class Editor implements Component, Focusable {
	#state: EditorState = {
		lines: [""],
		cursorLine: 0,
		cursorCol: 0,
	};

	/** Focusable interface - set by TUI when focus changes */
	#focused = false;

	get focused(): boolean {
		return this.#focused;
	}

	set focused(focused: boolean) {
		this.#focused = focused;
		if (!focused) this.#autocompleteRequest?.abort();
	}

	#theme: EditorTheme;
	#useTerminalCursor = false;

	/** When set, replaces the normal cursor glyph at end-of-text with this ANSI-styled string. */
	cursorOverride: string | undefined;
	/** Display width of the cursorOverride glyph (needed because override may contain ANSI escapes). */
	cursorOverrideWidth: number | undefined;
	#promptGutter: string | undefined;

	// Store last layout width for cursor navigation
	#lastLayoutWidth: number = 80;
	#paddingXOverride: number | undefined;
	#maxHeight?: number;
	#scrollOffset: number = 0;
	inlineMouseTracking = false;
	#mouseFrame?: { width: number; text: string; rows: LayoutLine[]; first: number; left: number; maxScroll: number };
	#mouseAnchor?: number;
	#mousePressed = false;
	#manualScroll = false;

	// Emacs-style kill ring
	#killRing = new KillRing();
	#lastAction: "kill" | "yank" | null = null;

	// Character jump mode
	#jumpMode: "forward" | "backward" | null = null;

	// Preferred visual column for vertical cursor movement (sticky column)
	#preferredVisualCol: number | null = null;

	// Border color (can be changed dynamically)
	borderColor: (str: string) => string;

	// Autocomplete support
	#autocompleteProvider?: AutocompleteProvider;
	#autocompleteList?: SelectList;
	#autocompleteMouseFrame?: { list: SelectList; start: number; end: number };
	#autocompleteState: "regular" | "force" | null = null;
	#autocompletePrefix: string = "";
	#explicitAutocompleteSelection = false;
	#autocompleteRequestId: number = 0;
	#autocompleteRequest?: AbortController;
	#fileMention?: FileMentionCompletion;
	#autocompleteMaxVisible: number = 8;
	#viewportRows?: number;
	onAutocompleteUpdate?: () => void;

	// Paste tracking for large pastes
	#pastes: Map<number, string> = new Map();
	#pasteCounter: number = 0;

	// Bracketed paste mode buffering
	#pasteHandler = new BracketedPasteHandler();

	// Prompt history for up/down navigation
	#history: string[] = [];
	#historyIndex: number = -1; // -1 = not browsing, 0 = most recent, 1 = older, etc.
	#historyStorage?: HistoryStorage;
	#historyScope?: { readonly cwd: string };
	#localHistory = new Map<string | undefined, string[]>();
	#failedHistoryWrites = new Set<string>();

	// Undo stack for editor state changes
	#undoStack: EditorState[] = [];
	#suspendUndo = false;
	#submittedSnapshot?: EditorSnapshot;
	#editCursor?: number;
	#editRange?: { start: number; end: number };
	#editDirection?: "backward" | "forward";

	// Debounce timer for autocomplete updates
	#autocompleteTimeout?: NodeJS.Timeout;

	/** Return false to retain the full draft when a submission arrives too early. */
	onSubmitAttempt?: () => boolean;
	onSubmit?: (text: string) => void;
	onAltEnter?: (text: string) => void;
	onChange?: (text: string) => void;
	onPaste?: (text: string) => boolean;
	onAutocompleteCancel?: () => void;
	#disableSubmit = false;
	#submitBlocks = new Set<symbol>();
	get disableSubmit(): boolean {
		return this.#disableSubmit || this.#submitBlocks.size > 0;
	}
	set disableSubmit(value: boolean) {
		this.#disableSubmit = value;
	}
	setSubmitBlocked(owner: symbol, blocked: boolean): void {
		if (blocked) this.#submitBlocks.add(owner);
		else this.#submitBlocks.delete(owner);
	}

	// Custom top border (for status line integration)
	#topBorderContent?: EditorTopBorder | ((availableWidth: number) => EditorTopBorder);
	#borderVisible = true;

	constructor(theme: EditorTheme) {
		this.#theme = theme;
		this.borderColor = theme.borderColor;
	}

	setAutocompleteProvider(provider: AutocompleteProvider): void {
		this.#cancelAutocomplete();
		this.#autocompleteProvider = provider;
	}

	/**
	 * Set custom content for the top border (e.g., status line).
	 * A function receives the available width in the current layout.
	 * Pass undefined to use the default plain border.
	 */
	setTopBorder(content: EditorTopBorder | ((availableWidth: number) => EditorTopBorder) | undefined): void {
		this.#topBorderContent = content;
	}

	/**
	 * Show or hide the editor border chrome.
	 */
	setBorderVisible(borderVisible: boolean): void {
		this.#borderVisible = borderVisible;
	}

	setPromptGutter(promptGutter: string | undefined): void {
		this.#promptGutter = promptGutter;
	}

	/**
	 * Get the width for a status line given the total terminal width, even before it is installed.
	 */
	getTopBorderAvailableWidth(terminalWidth: number): number {
		return this.#getTopBorderLayout(terminalWidth, this.#getEditorPaddingX(), true).fillWidth;
	}

	/**
	 * Use the real terminal cursor instead of rendering a cursor glyph.
	 */
	setUseTerminalCursor(useTerminalCursor: boolean): void {
		this.#useTerminalCursor = useTerminalCursor;
	}

	getUseTerminalCursor(): boolean {
		return this.#useTerminalCursor;
	}

	setMaxHeight(maxHeight: number | undefined): void {
		if (this.#maxHeight === maxHeight) return;
		this.#maxHeight = maxHeight;
		// Don't reset scrollOffset — #updateScrollOffset will clamp it on next render
	}

	setPaddingX(paddingX: number): void {
		this.#paddingXOverride = Math.max(0, paddingX);
	}

	getAutocompleteMaxVisible(): number {
		return this.#autocompleteMaxVisible;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		const newMaxVisible = Number.isFinite(maxVisible) ? Math.max(3, Math.min(20, Math.floor(maxVisible))) : 8;
		if (this.#autocompleteMaxVisible !== newMaxVisible) {
			this.#autocompleteMaxVisible = newMaxVisible;
		}
	}

	setViewportRows(rows: number): void {
		this.#viewportRows = Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : undefined;
	}

	setHistoryStorage(storage: HistoryStorage): void {
		this.#historyStorage = storage;
	}

	get historyScope(): { readonly cwd: string } | undefined {
		return this.#historyScope;
	}

	setHistoryScope(cwd: string): void {
		if (this.#historyScope?.cwd === cwd) return;
		this.#historyScope = { cwd };
		this.#history = [];
		if (this.#historyIndex !== -1) {
			this.#historyIndex = -1;
			this.#setTextInternal("");
		}
	}

	/** Save a submitted prompt under the folder captured at submission. */
	addToHistory(text: string, cwd = this.#historyScope?.cwd): void {
		const trimmed = text.trim();
		if (!trimmed) return;

		const local = this.#localHistory.get(cwd) ?? [];
		if (local[0] !== trimmed) {
			local.unshift(trimmed);
			if (local.length > 100) local.pop();
			this.#localHistory.set(cwd, local);
		}

		// Always let SQLite compare against the latest committed row, even if
		// this editor's previous submission was identical.
		if (this.#historyStorage && cwd !== undefined) {
			try {
				this.#historyStorage.add(trimmed, cwd);
			} catch (error) {
				this.#failedHistoryWrites.add(cwd);
				logger.error("HistoryStorage add failed", { error: String(error) });
			}
		}
	}

	#readHistory(): string[] {
		const cwd = this.#historyScope?.cwd;
		if (this.#historyStorage && cwd !== undefined && !this.#failedHistoryWrites.has(cwd)) {
			try {
				return this.#historyStorage.getRecent(cwd, 100).map(entry => entry.prompt);
			} catch (error) {
				logger.error("HistoryStorage getRecent failed", { error: String(error) });
			}
		}
		return [...(this.#localHistory.get(cwd) ?? [])];
	}

	#isEditorEmpty(): boolean {
		return this.#state.lines.length === 1 && this.#state.lines[0] === "";
	}

	#isOnFirstVisualLine(): boolean {
		const visualLines = this.#buildVisualLineMap(this.#lastLayoutWidth);
		const currentVisualLine = this.#findCurrentVisualLine(visualLines);
		return currentVisualLine === 0;
	}

	#isOnLastVisualLine(): boolean {
		const visualLines = this.#buildVisualLineMap(this.#lastLayoutWidth);
		const currentVisualLine = this.#findCurrentVisualLine(visualLines);
		return currentVisualLine === visualLines.length - 1;
	}

	#navigateHistory(direction: 1 | -1): void {
		this.#resetKillSequence();
		if (this.#historyIndex === -1 && direction === -1) this.#history = this.#readHistory();
		if (this.#history.length === 0) return;
		const newIndex = this.#historyIndex - direction; // Up(-1) increases index, Down(1) decreases
		if (newIndex < -1 || newIndex >= this.#history.length) return;
		this.#historyIndex = newIndex;
		if (this.#historyIndex === -1) {
			// Returned to "current" state - clear editor
			this.#setTextInternal("", "end");
		} else {
			const cursorAnchor: HistoryCursorAnchor = direction === -1 ? "start" : "end";
			this.#setTextInternal(this.#history[this.#historyIndex] || "", cursorAnchor);
		}
	}
	/** Internal setText that doesn't reset history state - used by navigateHistory */
	#setTextInternal(text: string, cursorAnchor: HistoryCursorAnchor = "end"): void {
		this.#editCursor = undefined;
		this.#editRange = undefined;
		this.#undoStack.length = 0;
		this.#state.elements = [];
		this.#state.elementText = undefined;
		this.#submittedSnapshot = undefined;
		const lines = sanitizeLoadedText(text).split("\n");
		this.#state.lines = lines.length === 0 ? [""] : lines;
		if (cursorAnchor === "start") {
			this.#state.cursorLine = 0;
			this.#setCursorCol(0);
		} else {
			this.#state.cursorLine = this.#state.lines.length - 1;
			this.#setCursorCol(this.#state.lines[this.#state.cursorLine]?.length || 0);
		}
		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	invalidate(): void {
		// No cached state to invalidate currently
	}

	#getEditorPaddingX(): number {
		const padding = this.#paddingXOverride ?? this.#theme.editorPaddingX ?? 2;
		return Math.max(0, padding);
	}

	#getHorizontalChromeWidth(paddingX: number): number {
		return this.#borderVisible ? paddingX + 1 : 0;
	}

	#getTopBorderLayout(width: number, paddingX: number, hasStatus: boolean) {
		// Status mode reserves a trailing column and removes one dash on the left.
		const effectiveWidth = width - (hasStatus ? 1 : 0);
		const box = this.#theme.symbols.boxRound;
		const leftPadding = hasStatus ? Math.max(0, paddingX - 1) : paddingX;
		const left = box.topLeft + box.horizontal.repeat(leftPadding);
		const right = box.horizontal.repeat(paddingX) + box.topRight;
		const chromeWidth = this.#borderVisible ? visibleWidth(left) + visibleWidth(right) : 0;
		return { effectiveWidth, left, right, fillWidth: Math.max(0, effectiveWidth - chromeWidth) };
	}

	#getPromptGutterWidth(width: number, paddingX: number): number {
		if (this.#borderVisible || !this.#promptGutter) return 0;
		const chromeWidth = 2 * this.#getHorizontalChromeWidth(paddingX);
		const availableWidth = Math.max(0, width - chromeWidth);
		return Math.min(visibleWidth(this.#promptGutter), availableWidth);
	}

	#getPromptGutter(
		width: number,
		paddingX: number,
	): { firstLine: string; continuation: string; width: number } | undefined {
		if (this.#borderVisible || !this.#promptGutter) return undefined;
		const gutterWidth = this.#getPromptGutterWidth(width, paddingX);
		if (gutterWidth === 0) return undefined;
		return {
			firstLine: sliceByColumn(this.#promptGutter, 0, gutterWidth, true),
			continuation: padding(gutterWidth),
			width: gutterWidth,
		};
	}

	#getContentWidth(width: number, paddingX: number): number {
		const chromeWidth = 2 * this.#getHorizontalChromeWidth(paddingX);
		return Math.max(0, width - chromeWidth - this.#getPromptGutterWidth(width, paddingX));
	}

	#getLayoutWidth(width: number, paddingX: number): number {
		const contentWidth = this.#getContentWidth(width, paddingX);
		const cursorReserve = this.#borderVisible && paddingX === 0 ? 1 : 0;
		// Keep cursor/scroll layout addressable even when a borderless prompt gutter consumes every visible column.
		return Math.max(1, contentWidth - cursorReserve);
	}

	#getVisibleContentHeight(contentLines: number): number {
		if (this.#maxHeight === undefined) return contentLines;
		const verticalChrome = this.#borderVisible ? 2 : 0;
		return Math.max(1, this.#maxHeight - verticalChrome);
	}

	#getStyledInputCursor(): { text: string; width: number } {
		const cursorChar = this.#theme.symbols.inputCursor;
		return { text: `\x1b[5m${cursorChar}\x1b[0m`, width: visibleWidth(cursorChar) };
	}

	#renderEndOfLineCursorAtWidthLimit(
		before: string,
		marker: string,
		maxWidth: number,
		replacement?: { text: string; width: number },
	): { text: string; width: number } {
		const beforeGraphemes = [...segmenter.segment(before)];
		const lastGrapheme = beforeGraphemes[beforeGraphemes.length - 1]?.segment;
		const lastGraphemeWidth = lastGrapheme ? visibleWidth(lastGrapheme) : 0;
		const builtInCursor = this.#getStyledInputCursor();
		const fallbackReplacement = lastGrapheme
			? { text: `\x1b[7m${lastGrapheme}\x1b[0m`, width: lastGraphemeWidth }
			: builtInCursor;
		const clampReplacement = (candidate: { text: string; width: number }): { text: string; width: number } => {
			let text = sliceByColumn(candidate.text, 0, maxWidth, true);
			let width = visibleWidth(text);
			if (width > maxWidth) {
				text = "";
				width = 0;
			}
			return { text, width };
		};

		let clampedReplacement = clampReplacement(replacement ?? fallbackReplacement);
		if (replacement && clampedReplacement.width === 0) {
			// A custom override that cannot fit at all should first fall back to the highlighted tail.
			clampedReplacement = clampReplacement(fallbackReplacement);
		}
		if (lastGrapheme && clampedReplacement.width === 0) {
			// If even the highlighted trailing grapheme cannot fit, show the built-in single-column cursor.
			clampedReplacement = clampReplacement(builtInCursor);
		}

		const replacedSpanWidth = Math.min(maxWidth, Math.max(lastGraphemeWidth, clampedReplacement.width));
		const prefixWidth = Math.max(0, maxWidth - replacedSpanWidth);
		const beforePrefix = sliceByColumn(before, 0, prefixWidth, true);
		const replacementPad = padding(Math.max(0, replacedSpanWidth - clampedReplacement.width));
		return {
			text: `${beforePrefix}${replacementPad}${clampedReplacement.text}${marker}`,
			width: visibleWidth(beforePrefix) + replacedSpanWidth,
		};
	}

	#renderTerminalCursorMarker(text: string, marker: string, maxWidth: number): string {
		if (!marker) return text;
		if (visibleWidth(text) < maxWidth) {
			return text + marker;
		}

		let insertAt = text.length;
		let offset = 0;
		for (const seg of segmenter.segment(text)) {
			if (visibleWidth(seg.segment) > 0) {
				insertAt = offset;
			}
			offset += seg.segment.length;
		}

		return `${text.slice(0, insertAt)}${marker}${text.slice(insertAt)}`;
	}

	#getPageScrollStep(totalVisualLines: number): number {
		const visibleHeight =
			this.#maxHeight === undefined ? DEFAULT_PAGE_SCROLL_LINES : this.#getVisibleContentHeight(totalVisualLines);
		return Math.max(1, visibleHeight - 1);
	}

	#updateScrollOffset(layoutWidth: number, layoutLines: LayoutLine[], visibleHeight: number): void {
		if (layoutLines.length <= visibleHeight) {
			this.#scrollOffset = 0;
			return;
		}

		if (this.#manualScroll) {
			this.#scrollOffset = Math.min(this.#scrollOffset, layoutLines.length - visibleHeight);
			return;
		}

		const visualLines = this.#buildVisualLineMap(layoutWidth);
		const cursorLine = this.#findCurrentVisualLine(visualLines);
		if (cursorLine < this.#scrollOffset) {
			this.#scrollOffset = cursorLine;
		} else if (cursorLine >= this.#scrollOffset + visibleHeight) {
			this.#scrollOffset = cursorLine - visibleHeight + 1;
		}

		const maxOffset = Math.max(0, layoutLines.length - visibleHeight);
		this.#scrollOffset = Math.min(this.#scrollOffset, maxOffset);
	}

	render(width: number): string[] {
		const paddingX = this.#getEditorPaddingX();
		const {
			effectiveWidth,
			left,
			right,
			fillWidth: topFillWidth,
		} = this.#getTopBorderLayout(width, paddingX, this.#topBorderContent !== undefined);
		const borderVisible = this.#borderVisible;
		const promptGutter = this.#getPromptGutter(effectiveWidth, paddingX);
		const contentAreaWidth = this.#getContentWidth(effectiveWidth, paddingX);
		const layoutWidth = this.#getLayoutWidth(effectiveWidth, paddingX);
		if (this.#mouseFrame?.width !== width && this.#mousePressed) this.cancelMouseInteraction();
		this.#lastLayoutWidth = layoutWidth;

		// Box-drawing characters for rounded corners
		const box = this.#theme.symbols.boxRound;
		const topLeft = this.borderColor(left);
		const topRight = this.borderColor(right);
		const bottomLeft = this.borderColor(`${box.bottomLeft}${box.horizontal}${padding(Math.max(0, paddingX - 1))}`);
		const horizontal = this.borderColor(box.horizontal);

		// Layout the text
		const layoutLines = this.#layoutText(layoutWidth);
		const visibleContentHeight = this.#getVisibleContentHeight(layoutLines.length);
		this.#updateScrollOffset(layoutWidth, layoutLines, visibleContentHeight);
		const visibleLayoutLines = layoutLines.slice(this.#scrollOffset, this.#scrollOffset + visibleContentHeight);

		const selected = this.#selectedMouseRange();
		const result: string[] = [];

		if (borderVisible) {
			if (this.#topBorderContent) {
				const { content, width: statusWidth } =
					typeof this.#topBorderContent === "function"
						? this.#topBorderContent(topFillWidth)
						: this.#topBorderContent;
				if (statusWidth <= topFillWidth) {
					// Status fits - add fill after it
					const fillWidth = topFillWidth - statusWidth;
					result.push(topLeft + content + this.borderColor(box.horizontal.repeat(fillWidth)) + topRight);
				} else {
					// Status too long - truncate it
					const truncated = truncateToWidth(content, Math.max(0, topFillWidth - 1));
					const truncatedWidth = visibleWidth(truncated);
					const fillWidth = Math.max(0, topFillWidth - truncatedWidth);
					result.push(topLeft + truncated + this.borderColor(box.horizontal.repeat(fillWidth)) + topRight);
				}
			} else {
				result.push(topLeft + horizontal.repeat(topFillWidth) + topRight);
			}
		}

		// Render each layout line
		// Emit hardware cursor marker only when focused and not showing autocomplete
		const emitCursorMarker = this.focused && !this.#autocompleteState;
		const lineContentWidth = contentAreaWidth;

		// Compute inline hint text (dim ghost text after cursor)
		const inlineHint = this.#getInlineHint();
		const hintStyle = this.#theme.hintStyle ?? ((t: string) => `\x1b[2m${t}\x1b[0m`);

		for (let visibleIndex = 0; visibleIndex < visibleLayoutLines.length; visibleIndex++) {
			const layoutLine = visibleLayoutLines[visibleIndex]!;
			let displayText = layoutLine.text;
			if (selected) {
				const start = Math.max(0, selected.start - layoutLine.offset);
				const end = Math.min(displayText.length, selected.end - layoutLine.offset);
				if (end > start) {
					displayText = `${displayText.slice(0, start)}\x1b[7m${displayText.slice(start, end)}\x1b[27m${displayText.slice(end)}`;
				}
			}
			let displayWidth = visibleWidth(layoutLine.text);
			let cursorInPadding = false;
			const showPromptGutter = promptGutter !== undefined && visibleIndex === 0;
			const gutterText =
				promptGutter === undefined ? "" : showPromptGutter ? promptGutter.firstLine : promptGutter.continuation;

			// Add cursor if this line has it
			const hasCursor =
				!selected && !this.#manualScroll && layoutLine.hasCursor && layoutLine.cursorPos !== undefined;
			const marker = emitCursorMarker ? CURSOR_MARKER : "";

			if (!borderVisible && displayWidth > lineContentWidth) {
				displayText = sliceByColumn(displayText, 0, lineContentWidth, true);
				displayWidth = visibleWidth(displayText);
			}

			if (!borderVisible && lineContentWidth === 0) {
				if (hasCursor && !this.#useTerminalCursor) {
					const zeroWidthCursorBudget = visibleWidth(gutterText);
					const zeroWidthCursorReplacement = this.cursorOverride
						? { text: this.cursorOverride, width: this.cursorOverrideWidth ?? 1 }
						: this.#getStyledInputCursor();
					if (showPromptGutter && zeroWidthCursorBudget > 0) {
						// Keep the leading prompt glyph visible when the gutter consumes the whole row.
						const promptGlyph = [...segmenter.segment(gutterText)][0]?.segment ?? "";
						const promptGlyphWidth = visibleWidth(promptGlyph);
						const remainingCursorWidth = Math.max(0, zeroWidthCursorBudget - promptGlyphWidth);
						if (remainingCursorWidth === 0) {
							result.push(`\x1b[7m${promptGlyph}\x1b[0m${marker}`);
						} else {
							const widthLimitedCursor = this.#renderEndOfLineCursorAtWidthLimit(
								"",
								marker,
								remainingCursorWidth,
								zeroWidthCursorReplacement,
							);
							result.push(`${promptGlyph}${widthLimitedCursor.text}`);
						}
					} else {
						const widthLimitedCursor = this.#renderEndOfLineCursorAtWidthLimit(
							gutterText,
							marker,
							zeroWidthCursorBudget,
							zeroWidthCursorReplacement,
						);
						result.push(widthLimitedCursor.text);
					}
				} else if (hasCursor && this.#useTerminalCursor) {
					result.push(this.#renderTerminalCursorMarker(gutterText, marker, visibleWidth(gutterText)));
				} else {
					result.push(gutterText + (hasCursor ? marker : ""));
				}
				continue;
			}

			if (hasCursor && this.#useTerminalCursor) {
				if (marker) {
					const before = displayText.slice(0, layoutLine.cursorPos);
					const after = displayText.slice(layoutLine.cursorPos);
					if (after.length === 0 && inlineHint) {
						const hintText = hintStyle(truncateToWidth(inlineHint, Math.max(0, lineContentWidth - displayWidth)));
						displayText = before + marker + hintText;
						displayWidth += visibleWidth(inlineHint);
					} else if (after.length === 0 && !borderVisible && displayWidth >= lineContentWidth) {
						displayText = this.#renderTerminalCursorMarker(before, marker, lineContentWidth);
					} else if (borderVisible && after.length === 0 && displayWidth <= lineContentWidth) {
						const { text: cursorGlyph, width: cursorGlyphWidth } = this.#getStyledInputCursor();
						displayText = before + marker + cursorGlyph;
						displayWidth += cursorGlyphWidth;
						if (displayWidth > lineContentWidth && paddingX > 0) {
							cursorInPadding = true;
						}
					} else {
						displayText = before + marker + after;
					}
				}
			} else if (hasCursor && !this.#useTerminalCursor) {
				const before = displayText.slice(0, layoutLine.cursorPos);
				const after = displayText.slice(layoutLine.cursorPos);

				if (after.length > 0) {
					// Cursor is on a character (grapheme) - replace it with highlighted version
					// Get the first grapheme from 'after'
					const afterGraphemes = [...segmenter.segment(after)];
					const firstGrapheme = afterGraphemes[0]?.segment || "";
					const restAfter = after.slice(firstGrapheme.length);
					const cursor = `\x1b[7m${firstGrapheme}\x1b[0m`;
					displayText = before + marker + cursor + restAfter;
					// displayWidth stays the same - we're replacing, not adding
				} else if (this.cursorOverride) {
					// Cursor override replaces the normal end-of-text cursor glyph
					const overrideWidth = this.cursorOverrideWidth ?? 1;
					if (!borderVisible && displayWidth + overrideWidth > lineContentWidth) {
						// Borderless editors have no spare padding cell for an end-of-line cursor glyph.
						// Preserve cursorOverride by replacing the tail of the line with it.
						const widthLimitedCursor = this.#renderEndOfLineCursorAtWidthLimit(before, marker, lineContentWidth, {
							text: this.cursorOverride,
							width: overrideWidth,
						});
						displayText = widthLimitedCursor.text;
						displayWidth = widthLimitedCursor.width;
					} else if (inlineHint) {
						const availWidth = Math.max(0, lineContentWidth - displayWidth - overrideWidth);
						const hintText = hintStyle(truncateToWidth(inlineHint, availWidth));
						displayText = before + marker + this.cursorOverride + hintText;
						displayWidth += overrideWidth + Math.min(visibleWidth(inlineHint), availWidth);
					} else {
						displayText = before + marker + this.cursorOverride;
						displayWidth += overrideWidth;
					}
				} else {
					// Cursor is at the end - add thin cursor glyph
					const { text: cursor, width: cursorWidth } = this.#getStyledInputCursor();
					if (!borderVisible && displayWidth + cursorWidth > lineContentWidth) {
						// Borderless editors have no spare padding cell for an end-of-line cursor glyph.
						// Highlight the last grapheme so the cursor stays visible without consuming width.
						const widthLimitedCursor = this.#renderEndOfLineCursorAtWidthLimit(before, marker, lineContentWidth);
						displayText = widthLimitedCursor.text;
						displayWidth = widthLimitedCursor.width;
					} else if (inlineHint) {
						const availWidth = Math.max(0, lineContentWidth - displayWidth - cursorWidth);
						const hintText = hintStyle(truncateToWidth(inlineHint, availWidth));
						displayText = before + marker + cursor + hintText;
						displayWidth += cursorWidth + Math.min(visibleWidth(inlineHint), availWidth);
					} else {
						displayText = before + marker + cursor;
						displayWidth += cursorWidth;
					}
					if (displayWidth > lineContentWidth && paddingX > 0) {
						cursorInPadding = true;
					}
				}
			}

			const linePad = padding(Math.max(0, lineContentWidth - displayWidth));

			if (!borderVisible) {
				result.push(gutterText + displayText + linePad);
				continue;
			}

			// All lines have consistent borders based on padding
			const isLastLine = visibleIndex === visibleLayoutLines.length - 1;
			const rightPaddingWidth = Math.max(0, paddingX - (cursorInPadding ? 1 : 0));
			// When the hardware cursor sits on the padding space before the border,
			// the border's ANSI foreground color can make the cursor invisible.
			// Insert a reset before the border so the cursor uses default colors.
			const cursorAtEnd =
				hasCursor && this.#useTerminalCursor && (layoutLine.cursorPos ?? 0) >= layoutLine.text.length;
			const padReset = cursorAtEnd ? "\x1b[0m" : "";
			if (isLastLine) {
				const bottomRightPadding = Math.max(0, paddingX - 1 - (cursorInPadding ? 1 : 0));
				const bottomRightAdjusted = this.borderColor(
					`${padding(bottomRightPadding)}${box.horizontal}${box.bottomRight}`,
				);
				result.push(`${bottomLeft}${displayText}${linePad}${padReset}${bottomRightAdjusted}`);
			} else {
				const leftBorder = this.borderColor(`${box.vertical}${padding(paddingX)}`);
				const rightBorder = this.borderColor(`${padding(rightPaddingWidth)}${box.vertical}`);
				result.push(leftBorder + displayText + linePad + padReset + rightBorder);
			}
		}

		this.#mouseFrame = this.inlineMouseTracking
			? {
					width,
					text: this.getText(),
					rows: visibleLayoutLines,
					first: borderVisible ? 1 : 0,
					left: borderVisible ? visibleWidth(box.vertical) + paddingX : (promptGutter?.width ?? 0),
					maxScroll: Math.max(0, layoutLines.length - visibleContentHeight),
				}
			: undefined;

		this.#autocompleteMouseFrame = undefined;
		// Add autocomplete list if active
		if (this.#autocompleteState && this.#autocompleteList) {
			const isSlashMenu = this.#autocompletePrefix.startsWith("/") && !this.#autocompletePrefix.includes(" ");
			const availableRows =
				isSlashMenu && this.#viewportRows !== undefined
					? Math.max(1, this.#viewportRows - result.length - 4)
					: Number.POSITIVE_INFINITY;
			const autocompleteResult = this.#autocompleteList.render(effectiveWidth, availableRows);
			if (this.#mouseFrame) this.#mouseFrame = undefined;
			if (isSlashMenu) result.unshift(...autocompleteResult);
			else {
				if (this.#autocompleteList.getSelectedItem()?.argumentCompletion) {
					this.#autocompleteMouseFrame = {
						list: this.#autocompleteList,
						start: result.length,
						end: result.length + autocompleteResult.length,
					};
				}
				result.push(...autocompleteResult);
			}
		} else if (this.#fileMention) {
			const status = this.#fileMention.status === "pending" ? "Searching files…" : "No matching files";
			const message = truncateToWidth(`  ${status}`, effectiveWidth);
			result.push(this.#theme.hintStyle?.(message) ?? message);
		}

		// Guard: clamp any oversized lines to prevent ANSI corruption from terminal wrapping
		// Strip CURSOR_MARKER before measuring — it's an APC sequence that visibleWidth
		// miscounts as visible chars; the TUI strips it later in #extractCursorPosition.
		for (let i = 0; i < result.length; i++) {
			const stripped = result[i].replaceAll(CURSOR_MARKER, "");
			const w = visibleWidth(stripped);
			if (w > width) {
				if ($flag("PI_DEBUG_EDITOR_WIDTH")) {
					const section =
						i === 0 && borderVisible
							? "top-border"
							: i === result.length - 1 && borderVisible
								? "bottom-border"
								: borderVisible
									? "middle-line"
									: "borderless";
					logger.warn(`Editor line ${i} exceeds width (${w} > ${width}) in ${section}`);
				}
				const hadMarker = result[i] !== stripped;
				result[i] = sliceByColumn(stripped, 0, width, true) + (hadMarker ? CURSOR_MARKER : "");
			}
		}

		return result;
	}

	get hasMouseCapture(): boolean {
		return this.#mousePressed;
	}

	cancelMouseInteraction(): void {
		this.#mouseAnchor = undefined;
		this.#mousePressed = false;
		this.#manualScroll = false;
	}

	#selectedMouseRange(): { start: number; end: number } | undefined {
		const end = this.#cursorOffset();
		const anchor = this.#mouseAnchor;
		return anchor !== undefined && anchor !== end
			? { start: Math.min(anchor, end), end: Math.max(anchor, end) }
			: undefined;
	}

	clearMouseSelection(): boolean {
		if (this.#mouseAnchor === undefined) return false;
		this.cancelMouseInteraction();
		return true;
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		const menu = this.#autocompleteMouseFrame;
		if (menu && menu.list === this.#autocompleteList && row >= menu.start && row < menu.end) {
			menu.list.routeMouse(event, row - menu.start, col);
			return;
		}
		const frame = this.#mouseFrame;
		if (!frame || frame.text !== this.getText() || !frame.rows.length) return;
		const visualRow = row - frame.first;
		const inside = visualRow >= 0 && visualRow < frame.rows.length;
		if (event.wheel !== null && inside) {
			this.#manualScroll = true;
			this.#scrollOffset = Math.max(0, Math.min(frame.maxScroll, this.#scrollOffset + event.wheel * 3));
			return;
		}
		const press = event.leftClick && inside;
		if (!press && !(this.#mousePressed && (event.motion || event.release) && (event.button & 3) === 0)) return;
		const line = frame.rows[Math.max(0, Math.min(frame.rows.length - 1, visualRow))]!;
		let offset = line.offset;
		const column = visualRow < 0 ? 0 : visualRow >= frame.rows.length ? Infinity : col - frame.left;
		let cell = 0;
		for (const { segment } of segmenter.segment(line.text)) {
			const cells = visibleWidth(segment);
			if (column < cell + cells / 2) break;
			cell += cells;
			offset += segment.length;
		}
		this.#syncElements();
		const element = this.#state.elements?.find(element => element.start < offset && offset < element.end);
		if (element) offset = offset - element.start < element.end - offset ? element.start : element.end;
		if (press && !(event.button & 4)) this.#mouseAnchor = offset;
		if (press) this.#mouseAnchor ??= this.#cursorOffset();
		this.#mousePressed = !event.release;
		this.#manualScroll = false;
		this.#preferredVisualCol = null;
		this.#setCursorOffset(offset);
		if (event.release && this.#mouseAnchor === offset) this.#mouseAnchor = undefined;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") && this.clearMouseSelection()) return;
		this.#syncElements();
		const selection = this.#selectedMouseRange();
		this.cancelMouseInteraction();
		const kb = getKeybindings();
		if (
			selection &&
			(extractPrintableText(data) ||
				kb.matches(data, "tui.editor.deleteCharBackward") ||
				kb.matches(data, "tui.editor.deleteCharForward"))
		) {
			this.#recordUndoState();
			this.#editRange = selection;
			const text = this.getText();
			this.#state.lines = (text.slice(0, selection.start) + text.slice(selection.end)).split("\n");
			this.#setCursorOffset(selection.start);
			this.#syncElements();
			if (!extractPrintableText(data)) {
				this.#refreshFileMention();
				this.onChange?.(this.getText());
				return;
			}
			this.#withUndoSuspended(() => this.#handleInput(data));
			this.#syncElements();
			this.#refreshFileMention();
			return;
		}
		const before = this.#cursorOffset();
		const previousLine = this.#state.cursorLine;
		const previousCol = this.#state.cursorCol;
		const previousText = this.#state.lines[previousLine];
		const bindings = getKeybindings();
		this.#editDirection = (
			["tui.editor.deleteCharBackward", "tui.editor.deleteWordBackward", "tui.editor.deleteToLineStart"] as const
		).some(action => bindings.matches(data, action))
			? "backward"
			: (
						[
							"tui.editor.deleteCharForward",
							"tui.editor.deleteWordForward",
							"tui.editor.deleteToLineEnd",
						] as const
					).some(action => bindings.matches(data, action))
				? "forward"
				: undefined;
		const backward = bindings.matches(data, "tui.editor.deleteCharBackward") || matchesKey(data, "shift+backspace");
		const forward = bindings.matches(data, "tui.editor.deleteCharForward") || matchesKey(data, "shift+delete");
		const element = this.#state.elements?.find(entry =>
			backward
				? entry.start < before && before <= entry.end
				: forward && entry.start <= before && before < entry.end,
		);
		if (element) {
			this.#jumpMode = null;
			this.removeElement(element.id);
			this.#editDirection = undefined;
			return;
		}
		this.#handleInput(data);
		this.#syncElements();
		const after = this.#cursorOffset();
		const interior = this.#state.elements?.find(entry => entry.start < after && after < entry.end);
		if (interior) this.#setCursorOffset(after < before ? interior.start : interior.end);
		this.#editDirection = undefined;
		if (
			this.#state.cursorLine !== previousLine ||
			this.#state.cursorCol !== previousCol ||
			this.#state.lines[previousLine] !== previousText
		) {
			this.#refreshFileMention();
		}
	}

	#handleInput(data: string): void {
		const kb = getKeybindings();

		// Handle character jump mode (awaiting next character to jump to)
		if (this.#jumpMode !== null) {
			// Cancel if the hotkey is pressed again
			if (kb.matches(data, "tui.editor.jumpForward") || kb.matches(data, "tui.editor.jumpBackward")) {
				this.#jumpMode = null;
				return;
			}

			const printableText = extractPrintableText(data);
			if (printableText) {
				const direction = this.#jumpMode;
				this.#jumpMode = null;
				this.#jumpToChar(printableText, direction);
				return;
			}

			// Control character - cancel and fall through to normal handling
			this.#jumpMode = null;
		}

		// Handle bracketed paste mode
		const paste = this.#pasteHandler.process(data);
		if (paste.handled) {
			if (paste.pasteContent !== undefined) {
				this.#handlePaste(paste.pasteContent);
				if (paste.remaining.length > 0) {
					this.handleInput(paste.remaining);
				}
			}
			return;
		}

		// Handle special key combinations first

		// Ctrl+C is reserved by parent components for app-level handling.
		// Do not consume arbitrary user-bound "copy" keys here, since the editor
		// has no copy implementation and would make those keys disappear.
		if (matchesKey(data, "ctrl+c")) {
			return;
		}

		// Undo
		if (kb.matches(data, "tui.editor.undo")) {
			this.#applyUndo();
			return;
		}

		const slashMenu = this.isShowingSlashCommandMenu();
		const emacsUp = slashMenu && matchesKey(data, "ctrl+p");
		const emacsDown = slashMenu && matchesKey(data, "ctrl+n");
		const autocompleteNavigation =
			emacsUp ||
			emacsDown ||
			kb.matches(data, "tui.select.up") ||
			kb.matches(data, "tui.select.down") ||
			kb.matches(data, "tui.select.pageUp") ||
			kb.matches(data, "tui.select.pageDown");
		const autocompleteSubmit = kb.matches(data, "tui.input.submit") || data === "\n";
		const autocompleteTab = kb.matches(data, "tui.input.tab");

		if (this.#fileMention && !this.#isCurrentFileMention(this.#fileMention)) {
			this.#refreshFileMention();
		}
		if ((this.#autocompleteState || this.#autocompleteRequest) && kb.matches(data, "tui.select.cancel")) {
			this.#cancelAutocomplete(true);
			return;
		}
		if (this.#fileMention && !this.#autocompleteList) {
			if (autocompleteTab) this.#refreshFileMention(true);
			if (autocompleteTab || autocompleteSubmit || autocompleteNavigation) return;
		}

		// Handle autocomplete special keys first (but don't block other input)
		if (this.#autocompleteState && this.#autocompleteList) {
			if (autocompleteNavigation || autocompleteSubmit || autocompleteTab) {
				if (autocompleteNavigation) {
					if (emacsUp || emacsDown) this.#autocompleteList.moveSelectionWrapped(emacsUp ? -1 : 1);
					else this.#autocompleteList.handleInput(data);
					this.#explicitAutocompleteSelection = true;
					this.onAutocompleteUpdate?.();
					return;
				}

				// If Tab was pressed, always apply the selection
				if (autocompleteTab) {
					const line = this.#state.lines[this.#state.cursorLine] ?? "";
					if (
						this.#autocompletePrefix.startsWith("/") &&
						line.slice(0, this.#state.cursorCol) !== this.#autocompletePrefix
					) {
						void this.#updateAutocomplete();
						return;
					}
					const selected = this.#autocompleteList.getSelectedItem();
					if (selected?.argumentCompletion && !this.#isCurrentArgumentCompletion()) {
						void this.#updateAutocomplete();
						return;
					}
					if (selected?.unselectedEnter === "submit-typed" && !this.#autocompletePrefix.startsWith("/")) {
						const beforeCursor = line.slice(0, this.#state.cursorCol);
						if (beforeCursor.slice(beforeCursor.indexOf(" ") + 1) !== this.#autocompletePrefix) {
							void this.#updateAutocomplete();
							return;
						}
					}
					if (selected && this.#autocompleteProvider)
						this.#applyAutocompleteItem(
							selected,
							selected.argumentCompletion === "continue" ||
								this.#isSlashCommandNameAutocompleteSelection() ||
								isDirectoryCompletionValue(selected.value),
						);
					return;
				}

				// If Enter was pressed on a slash command, apply completion and submit
				if (autocompleteSubmit && this.#autocompletePrefix.startsWith("/")) {
					// Check for stale autocomplete state due to debounce
					const currentLine = this.#state.lines[this.#state.cursorLine] ?? "";
					const currentTextBeforeCursor = currentLine.slice(0, this.#state.cursorCol);
					if (currentTextBeforeCursor !== this.#autocompletePrefix) {
						// Autocomplete is stale - cancel and fall through to normal submission
						this.#cancelAutocomplete();
					} else {
						const selected = this.#autocompleteList.getSelectedItem();
						const defaultEnter = this.#explicitAutocompleteSelection ? undefined : selected?.unselectedEnter;
						if (defaultEnter === "wait") return;
						if (defaultEnter !== "submit-typed" && selected && this.#autocompleteProvider) {
							const result = this.#autocompleteProvider.applyCompletion(
								this.#state.lines,
								this.#state.cursorLine,
								this.#state.cursorCol,
								selected,
								this.#autocompletePrefix,
							);

							this.#state.lines = result.lines;
							this.#state.cursorLine = result.cursorLine;
							this.#setCursorCol(result.cursorCol);
							result.onApplied?.();
						}
						this.#cancelAutocomplete();
					}
					// Don't return - fall through to submission logic
				}
				// Live selectors can submit the typed value without picking the default row.
				else if (
					autocompleteSubmit &&
					!this.#explicitAutocompleteSelection &&
					this.#autocompleteList.getSelectedItem()?.unselectedEnter === "submit-typed"
				) {
					this.#cancelAutocomplete();
				} else if (autocompleteSubmit) {
					const selected = this.#autocompleteList.getSelectedItem();
					if (selected?.argumentCompletion) {
						if (this.#isCurrentArgumentCompletion()) this.#activateArgumentCompletion(selected);
						else this.submit();
					} else if (selected && this.#autocompleteProvider)
						this.#applyAutocompleteItem(selected, isDirectoryCompletionValue(selected.value));
					return;
				}
			}
			// For other keys (like regular typing), DON'T return here
			// Let them fall through to normal character handling
		}

		// Tab key - context-aware completion (but not when already autocompleting)
		if (autocompleteTab && !this.#autocompleteState) {
			this.#handleTabCompletion();
			return;
		}

		// Continue with rest of input handling
		// Ctrl+K - Delete to end of line
		if (matchesKey(data, "ctrl+k")) {
			this.#deleteToEndOfLine();
		}
		// Ctrl+U - Delete to start of line
		else if (matchesKey(data, "ctrl+u")) {
			this.#deleteToStartOfLine();
			if (this.#autocompleteList?.getSelectedItem()?.argumentCompletion) void this.#updateAutocomplete();
		}
		// Ctrl+W - Delete word backwards
		else if (matchesKey(data, "ctrl+w")) {
			this.#deleteWordBackwards();
		}
		// Option/Alt+Backspace - Delete word backwards
		else if (matchesKey(data, "alt+backspace")) {
			this.#deleteWordBackwards();
		}
		// Option/Alt+D - Delete word forwards
		else if (matchesKey(data, "alt+d") || matchesKey(data, "alt+delete")) {
			this.#deleteWordForwards();
		}
		// Ctrl+Y - Yank from kill ring
		else if (matchesKey(data, "ctrl+y")) {
			this.#yankFromKillRing();
		}
		// Alt+Y - Yank-pop (cycle kill ring)
		else if (matchesKey(data, "alt+y")) {
			this.#yankPop();
		}
		// Ctrl+A - Move to start of line
		else if (matchesKey(data, "ctrl+a")) {
			this.#moveToLineStart();
		}
		// Ctrl+E - Move to end of line
		else if (matchesKey(data, "ctrl+e")) {
			this.#moveToLineEnd();
		}
		// Alt+Enter - special handler if callback exists, otherwise new line
		else if (matchesKey(data, "alt+enter")) {
			if (this.onAltEnter) {
				this.onAltEnter(this.getText());
			} else {
				this.#addNewLine();
			}
		}
		// New line
		else if (
			(data.charCodeAt(0) === 10 && data.length > 1) || // Ctrl+Enter with modifiers
			data === "\x1b[13;5u" || // Ctrl+Enter (Kitty protocol)
			data === "\x1b[27;5;13~" || // Ctrl+Enter (legacy format)
			data === "\x1b\r" || // Option+Enter in some terminals (legacy)
			data === "\x1b[13;2~" || // Shift+Enter in some terminals (legacy format)
			kb.matches(data, "tui.input.newLine") || // Shift+Enter (Kitty protocol, handles lock bits)
			(data.length > 1 && data.includes("\x1b") && data.includes("\r")) ||
			(data === "\n" && data.length === 1) // Shift+Enter from iTerm2 mapping
		) {
			if (this.#shouldSubmitOnBackslashEnter(data, kb)) {
				this.#submitValue(true);
				return;
			}
			this.#addNewLine();
		}
		// Plain Enter - submit (handles both legacy \r and Kitty protocol with lock bits)
		else if (kb.matches(data, "tui.input.submit") || data === "\n") {
			// If submit is disabled, do nothing
			if (this.disableSubmit) {
				return;
			}

			this.#submitValue();
		}
		// Backspace (including Shift+Backspace)
		else if (kb.matches(data, "tui.editor.deleteCharBackward") || matchesKey(data, "shift+backspace")) {
			this.#handleBackspace();
		}
		// Line navigation shortcuts (Home/End keys)
		else if (kb.matches(data, "tui.editor.cursorLineStart")) {
			this.#moveToLineStart();
		} else if (kb.matches(data, "tui.editor.cursorLineEnd")) {
			this.#moveToLineEnd();
		}
		// Page navigation (PageUp/PageDown)
		else if (kb.matches(data, "tui.editor.pageUp")) {
			if (this.#isEditorEmpty()) {
				this.#navigateHistory(-1);
			} else if (this.#historyIndex > -1 && this.#isOnFirstVisualLine()) {
				this.#navigateHistory(-1);
			} else {
				this.#pageScroll(-1);
			}
		} else if (kb.matches(data, "tui.editor.pageDown")) {
			if (this.#historyIndex > -1 && this.#isOnLastVisualLine()) {
				this.#navigateHistory(1);
			} else {
				this.#pageScroll(1);
			}
		}
		// Forward delete (Fn+Backspace or Delete key, including Shift+Delete)
		else if (kb.matches(data, "tui.editor.deleteCharForward") || matchesKey(data, "shift+delete")) {
			this.#handleForwardDelete();
		}
		// Word navigation (Option/Alt + Arrow or Ctrl + Arrow)
		else if (kb.matches(data, "tui.editor.cursorWordLeft")) {
			// Word left
			this.#resetKillSequence();
			this.#moveWordBackwards();
		} else if (kb.matches(data, "tui.editor.cursorWordRight")) {
			// Word right
			this.#resetKillSequence();
			this.#moveWordForwards();
		}
		// Arrow keys
		else if (kb.matches(data, "tui.editor.cursorUp")) {
			// Up - history navigation or cursor movement
			if (this.#isEditorEmpty()) {
				this.#navigateHistory(-1); // Start browsing history
			} else if (this.#historyIndex > -1 && this.#isOnFirstVisualLine()) {
				this.#navigateHistory(-1); // Navigate to older history entry
			} else if (this.#isOnFirstVisualLine()) {
				// Already at top - jump to start of line
				this.#moveToLineStart();
			} else {
				this.#moveCursor(-1, 0); // Cursor movement (within text or history entry)
			}
		} else if (kb.matches(data, "tui.editor.cursorDown")) {
			// Down - history navigation or cursor movement
			if (this.#historyIndex > -1 && this.#isOnLastVisualLine()) {
				this.#navigateHistory(1); // Navigate to newer history entry or clear
			} else if (this.#isOnLastVisualLine()) {
				// Already at bottom - jump to end of line
				this.#moveToLineEnd();
			} else {
				this.#moveCursor(1, 0); // Cursor movement (within text or history entry)
			}
		} else if (kb.matches(data, "tui.editor.cursorRight")) {
			// Right
			this.#moveCursor(0, 1);
		} else if (kb.matches(data, "tui.editor.cursorLeft")) {
			// Left
			this.#moveCursor(0, -1);
		}
		// Shift+Space - insert regular space (Kitty protocol sends escape sequence)
		else if (matchesKey(data, "shift+space")) {
			this.#insertCharacter(" ");
		}
		// Character jump mode triggers
		else if (kb.matches(data, "tui.editor.jumpForward")) {
			this.#jumpMode = "forward";
		} else if (kb.matches(data, "tui.editor.jumpBackward")) {
			this.#jumpMode = "backward";
		}
		// Printable keystrokes, including Kitty CSI-u text-producing sequences.
		else {
			const printableText = extractPrintableText(data);
			if (printableText) {
				this.#insertCharacter(printableText);
			}
		}
	}

	#layoutText(contentWidth: number): LayoutLine[] {
		const layoutLines: LayoutLine[] = [];

		if (this.#state.lines.length === 0 || (this.#state.lines.length === 1 && this.#state.lines[0] === "")) {
			// Empty editor
			layoutLines.push({
				text: "",
				offset: 0,
				hasCursor: true,
				cursorPos: 0,
			});
			return layoutLines;
		}

		// Process each logical line
		let offset = 0;
		for (let i = 0; i < this.#state.lines.length; i++) {
			const line = this.#state.lines[i] || "";
			const isCurrentLine = i === this.#state.cursorLine;
			const lineVisibleWidth = visibleWidth(line);

			if (lineVisibleWidth <= contentWidth) {
				// Line fits in one layout line
				if (isCurrentLine) {
					layoutLines.push({
						text: line,
						offset,
						hasCursor: true,
						cursorPos: this.#state.cursorCol,
					});
				} else {
					layoutLines.push({
						text: line,
						offset,
						hasCursor: false,
					});
				}
			} else {
				// Line needs wrapping - use word-aware wrapping
				const chunks = wordWrapLine(line, contentWidth);

				for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
					const chunk = chunks[chunkIndex];
					if (!chunk) continue;

					const cursorPos = this.#state.cursorCol;
					const isLastChunk = chunkIndex === chunks.length - 1;

					// Determine if cursor is in this chunk
					// For word-wrapped chunks, we need to handle the case where
					// cursor might be in trimmed whitespace at end of chunk
					let hasCursorInChunk = false;
					let adjustedCursorPos = 0;

					if (isCurrentLine) {
						if (isLastChunk) {
							// Last chunk: cursor belongs here if >= startIndex
							hasCursorInChunk = cursorPos >= chunk.startIndex;
							adjustedCursorPos = cursorPos - chunk.startIndex;
						} else {
							// Non-last chunk: cursor belongs here if in range [startIndex, endIndex)
							// But we need to handle the visual position in the trimmed text
							hasCursorInChunk = cursorPos >= chunk.startIndex && cursorPos < chunk.endIndex;
							if (hasCursorInChunk) {
								adjustedCursorPos = cursorPos - chunk.startIndex;
								// Clamp to text length (in case cursor was in trimmed whitespace)
								if (adjustedCursorPos > chunk.text.length) {
									adjustedCursorPos = chunk.text.length;
								}
							}
						}
					}

					if (hasCursorInChunk) {
						layoutLines.push({
							text: chunk.text,
							offset: offset + chunk.startIndex,
							hasCursor: true,
							cursorPos: adjustedCursorPos,
						});
					} else {
						layoutLines.push({
							text: chunk.text,
							offset: offset + chunk.startIndex,
							hasCursor: false,
						});
					}
				}
			}
			offset += line.length + 1;
		}

		return layoutLines;
	}

	getText(): string {
		this.#syncElements();
		return this.#state.lines.join("\n");
	}

	#syncElements(): void {
		this.#state.elements ??= [];
		const text = this.#state.lines.join("\n");
		const previous = this.#state.elementText;
		if (previous !== undefined && previous !== text && this.#state.elements?.length) {
			let start = 0;
			while (start < previous.length && start < text.length && previous[start] === text[start]) start++;
			let oldEnd = previous.length;
			let newEnd = text.length;
			while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === text[newEnd - 1]) {
				oldEnd--;
				newEnd--;
			}
			const delta = newEnd - oldEnd;
			const cursor = this.#editCursor;
			let range = this.#editRange;
			if (!range && cursor !== undefined) {
				if (delta > 0) range = { start: cursor, end: cursor };
				else if (delta < 0 && this.#editDirection === "backward") range = { start: cursor + delta, end: cursor };
				else if (delta < 0 && this.#editDirection === "forward") range = { start: cursor, end: cursor - delta };
			}
			if (range && range.start >= 0 && range.end <= previous.length) {
				const nextEnd = range.end + delta;
				if (
					previous.slice(0, range.start) + text.slice(range.start, nextEnd) + previous.slice(range.end) ===
					text
				) {
					start = range.start;
					oldEnd = range.end;
				}
			}
			this.#state.elements = this.#state.elements.flatMap(element => {
				if (element.end <= start) return [element];
				if (element.start >= oldEnd)
					return [{ ...element, start: element.start + delta, end: element.end + delta }];
				return [];
			});
		}
		if (previous !== text) {
			this.#editCursor = undefined;
			this.#editRange = undefined;
		}
		this.#state.elementText = text;
	}

	#cursorOffset(): number {
		return (
			this.#state.lines.slice(0, this.#state.cursorLine).reduce((size, line) => size + line.length + 1, 0) +
			this.#state.cursorCol
		);
	}

	#setCursorOffset(offset: number): void {
		let remaining = Math.max(0, Math.min(offset, this.#state.lines.join("\n").length));
		let line = 0;
		while (line < this.#state.lines.length - 1 && remaining > this.#state.lines[line]!.length) {
			remaining -= this.#state.lines[line]!.length + 1;
			line++;
		}
		this.#state.cursorLine = line;
		this.#setCursorCol(remaining);
	}

	getSnapshot(): EditorSnapshot {
		const snapshot: EditorSnapshot = {
			text: this.getText(),
			cursor: this.getCursor(),
			elements: structuredClone(this.#state.elements ?? []),
		};
		if (this.#pastes.size) snapshot.pastes = [...this.#pastes];
		return snapshot;
	}

	restoreSnapshot(snapshot: EditorSnapshot): void {
		this.#editCursor = undefined;
		this.#editRange = undefined;
		const lines = snapshot.text.split("\n");
		const elements = [...snapshot.elements].sort((a, b) => a.start - b.start);
		const ids = new Set<string>();
		let end = 0;
		for (const element of elements) {
			if (
				!element.id ||
				ids.has(element.id) ||
				!element.label ||
				!Number.isInteger(element.start) ||
				!Number.isInteger(element.end) ||
				element.start < end ||
				element.end > snapshot.text.length ||
				snapshot.text.slice(element.start, element.end) !== element.label
			) {
				throw new Error("Invalid editor snapshot element");
			}
			ids.add(element.id);
			end = element.end;
		}
		if (
			sanitizeLoadedText(snapshot.text) !== snapshot.text ||
			!Number.isInteger(snapshot.cursor.line) ||
			!Number.isInteger(snapshot.cursor.col) ||
			snapshot.cursor.line < 0 ||
			snapshot.cursor.line >= lines.length ||
			snapshot.cursor.col < 0 ||
			snapshot.cursor.col > lines[snapshot.cursor.line]!.length
		) {
			throw new Error("Invalid editor snapshot cursor or text");
		}
		const pastes = new Map<number, string>();
		for (const [id, text] of snapshot.pastes ?? []) {
			if (!Number.isInteger(id) || id < 1 || pastes.has(id) || typeof text !== "string") {
				throw new Error("Invalid editor snapshot paste");
			}
			pastes.set(id, text);
		}
		this.#historyIndex = -1;
		this.#resetKillSequence();
		this.#cancelAutocomplete();
		this.#undoStack.length = 0;
		this.#submittedSnapshot = undefined;
		this.#state = {
			lines,
			cursorLine: snapshot.cursor.line,
			cursorCol: snapshot.cursor.col,
			elements: structuredClone(elements),
			elementText: snapshot.text,
		};
		this.#pastes = pastes;
		this.#pasteCounter = Math.max(0, ...pastes.keys());
		this.#preferredVisualCol = null;
		this.onChange?.(this.getText());
	}

	insertElement(element: Omit<EditorElement, "start" | "end">): void {
		this.#exitHistoryForEditing();
		this.#cancelAutocomplete();
		if (
			!element.id ||
			!element.label ||
			element.label.includes("\n") ||
			sanitizeLoadedText(element.label) !== element.label ||
			this.getRetainedElementIds().includes(element.id)
		)
			throw new Error("Invalid editor element");
		const start = this.#cursorOffset();
		const changed = this.onChange;
		this.onChange = undefined;
		try {
			this.#insertTextAtCursor(element.label);
			this.#syncElements();
			this.#state.elements ??= [];
			this.#state.elements.push({ ...element, start, end: start + element.label.length });
			this.#state.elements.sort((a, b) => a.start - b.start);
		} finally {
			this.onChange = changed;
		}
		changed?.(this.getText());
	}

	removeElement(id: string): void {
		this.#syncElements();
		const element = this.#state.elements?.find(entry => entry.id === id);
		if (!element) return;
		this.#recordUndoState();
		this.#editRange = { start: element.start, end: element.end };
		const text = this.getText();
		this.#state.lines = (text.slice(0, element.start) + text.slice(element.end)).split("\n");
		this.#setCursorOffset(element.start);
		this.#refreshFileMention();
		this.onChange?.(this.getText());
	}

	retireElement(id: string): void {
		this.#syncElements();
		for (const state of [this.#state, ...this.#undoStack]) {
			const element = state.elements?.find(entry => entry.id === id);
			if (!element) continue;
			const text = state.lines.join("\n");
			let cursor =
				state.lines.slice(0, state.cursorLine).reduce((size, line) => size + line.length + 1, 0) + state.cursorCol;
			const removed = element.end - element.start;
			state.lines = (text.slice(0, element.start) + text.slice(element.end)).split("\n");
			state.elements = (state.elements ?? [])
				.filter(entry => entry.id !== id)
				.map(entry =>
					entry.start >= element.end
						? { ...entry, start: entry.start - removed, end: entry.end - removed }
						: entry,
				);
			state.elementText = state.lines.join("\n");
			cursor = cursor >= element.end ? cursor - removed : Math.min(cursor, element.start);
			let line = 0;
			while (line < state.lines.length - 1 && cursor > state.lines[line]!.length) {
				cursor -= state.lines[line]!.length + 1;
				line++;
			}
			state.cursorLine = line;
			state.cursorCol = cursor;
		}
		this.#editCursor = undefined;
		this.#editRange = undefined;
		this.onChange?.(this.getText());
	}

	getRetainedElementIds(): string[] {
		this.#syncElements();
		return [
			...new Set(
				[
					...(this.#state.elements ?? []),
					...this.#undoStack.flatMap(state => state.elements ?? []),
					...(this.#submittedSnapshot?.elements ?? []),
				].map(element => element.id),
			),
		];
	}

	takeSubmittedSnapshot(): EditorSnapshot | undefined {
		const snapshot = this.#submittedSnapshot;
		this.#submittedSnapshot = undefined;
		return snapshot;
	}

	#expandPasteMarkers(text: string): string {
		let result = text;
		for (const [pasteId, pasteContent] of this.#pastes) {
			const markerRegex = new RegExp(`\\[paste #${pasteId}( (\\+\\d+ lines|\\d+ chars))?\\]`, "g");
			result = result.replace(markerRegex, () => pasteContent);
		}
		return result;
	}

	/**
	 * Get text with paste markers expanded to their actual content.
	 * Use this when you need the full content (e.g., for external editor).
	 */
	getExpandedText(): string {
		return this.#expandPasteMarkers(this.#state.lines.join("\n"));
	}

	submit(): void {
		if (!this.disableSubmit) this.#submitValue();
	}

	getSubmissionText(snapshot = this.getSnapshot()): string {
		let text = snapshot.text;
		for (const element of [...snapshot.elements].sort((a, b) => b.start - a.start)) {
			text = text.slice(0, element.start) + (element.submissionText ?? element.label) + text.slice(element.end);
		}
		for (const [id, content] of snapshot.pastes ?? []) {
			text = text.replace(new RegExp(`\\[paste #${id}( (\\+\\d+ lines|\\d+ chars))?\\]`, "g"), () => content);
		}
		return text.trim();
	}

	getLines(): string[] {
		return [...this.#state.lines];
	}

	getCursor(): { line: number; col: number } {
		return { line: this.#state.cursorLine, col: this.#state.cursorCol };
	}

	moveToLineStart(): void {
		this.#moveToLineStart();
		this.#refreshFileMention();
	}

	moveToLineEnd(): void {
		this.#moveToLineEnd();
		this.#refreshFileMention();
	}

	moveToMessageStart(): void {
		this.#moveToMessageStart();
		this.#refreshFileMention();
	}

	moveToMessageEnd(): void {
		this.#moveToMessageEnd();
		this.#refreshFileMention();
	}

	/**
	 * Undo the last meaningful edit while ignoring transient text that is still present at the cursor.
	 * Used for command-like autocomplete actions whose typed trigger should not count as the edit being undone.
	 */
	undoPastTransientText(transientText: string): void {
		if (transientText.length === 0) {
			this.#applyUndo();
			return;
		}

		const currentLine = this.#state.lines[this.#state.cursorLine] || "";
		const transientStartCol = this.#state.cursorCol - transientText.length;
		if (transientStartCol < 0 || currentLine.slice(transientStartCol, this.#state.cursorCol) !== transientText) {
			this.#applyUndo();
			return;
		}

		const beforeTransient = currentLine.slice(0, transientStartCol);
		const afterTransient = currentLine.slice(this.#state.cursorCol);
		this.#historyIndex = -1;
		this.#resetKillSequence();
		this.#preferredVisualCol = null;
		this.#state.lines[this.#state.cursorLine] = beforeTransient + afterTransient;
		this.#setCursorCol(transientStartCol);

		while (true) {
			const snapshot = this.#undoStack.at(-1);
			if (
				!snapshot ||
				!this.#matchesTransientUndoSnapshot(
					snapshot,
					transientText,
					transientStartCol,
					beforeTransient,
					afterTransient,
				)
			) {
				break;
			}
			this.#undoStack.pop();
		}

		if (this.#undoStack.length === 0) {
			if (this.onChange) {
				this.onChange(this.getText());
			}
			return;
		}

		this.#applyUndo();
	}

	setText(text: string): void {
		this.#historyIndex = -1; // Exit history browsing mode
		this.#resetKillSequence();
		this.#cancelAutocomplete();
		this.#setTextInternal(text);
	}

	/** Append recovered text without losing existing draft elements or moving the cursor. */
	appendDraftText(text: string): void {
		const snapshot = this.getSnapshot();
		this.restoreSnapshot({ ...snapshot, text: snapshot.text + sanitizeLoadedText(text) });
	}

	isHandlingPaste(data: string): boolean {
		return this.#pasteHandler.active || data.includes("\x1b[200~");
	}

	#exitHistoryForEditing(): void {
		if (this.#historyIndex === -1) return;
		if (this.#state.cursorLine === 0 && this.#state.cursorCol === 0) {
			this.#state.cursorLine = this.#state.lines.length - 1;
			const line = this.#state.lines[this.#state.cursorLine] || "";
			this.#setCursorCol(line.length);
		}
		this.#historyIndex = -1;
	}

	/** Insert text at the current cursor position */
	insertText(text: string): void {
		this.#exitHistoryForEditing();
		this.#resetKillSequence();
		this.#recordUndoState();

		const line = this.#state.lines[this.#state.cursorLine] || "";
		const before = line.slice(0, this.#state.cursorCol);
		const after = line.slice(this.#state.cursorCol);

		this.#state.lines[this.#state.cursorLine] = before + text + after;
		this.#setCursorCol(this.#state.cursorCol + text.length);

		this.#refreshFileMention();
		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	// All the editor methods from before...
	#insertCharacter(char: string): void {
		this.#exitHistoryForEditing();
		this.#resetKillSequence();
		this.#recordUndoState();

		const line = this.#state.lines[this.#state.cursorLine] || "";

		const before = line.slice(0, this.#state.cursorCol);
		const after = line.slice(this.#state.cursorCol);

		this.#state.lines[this.#state.cursorLine] = before + char + after;
		this.#setCursorCol(this.#state.cursorCol + char.length);

		if (this.onChange) {
			this.onChange(this.getText());
		}

		// Check if we should trigger or update autocomplete
		if (!this.#autocompleteState) {
			// Auto-trigger for "/" at the start of a line (slash commands)
			if (char === "/" && this.#isAtStartOfMessage()) {
				this.#tryTriggerAutocomplete();
			}
			// Auto-trigger for "#" prompt actions anywhere in the current token
			else if (char === "#") {
				this.#tryTriggerAutocomplete();
			}
			// Also auto-trigger when typing letters/path chars in a completable context
			else if (/[ a-zA-Z0-9.\-_/]/.test(char)) {
				const currentLine = this.#state.lines[this.#state.cursorLine] || "";
				const textBeforeCursor = currentLine.slice(0, this.#state.cursorCol);
				// Check if we're in a slash command (with or without space for arguments)
				if (textBeforeCursor.trimStart().startsWith("/")) {
					this.#tryTriggerAutocomplete();
				}
				// Check if we're in a # prompt action context
				else if (textBeforeCursor.match(/#[^\s#]*$/)) {
					this.#tryTriggerAutocomplete();
				}
			}
		} else {
			this.#debouncedUpdateAutocomplete();
		}
	}

	#handlePaste(pastedText: string): void {
		if (this.onPaste?.(pastedText)) return;
		this.#historyIndex = -1; // Exit history browsing mode
		this.#resetKillSequence();
		this.#recordUndoState();

		this.#withUndoSuspended(() => {
			// Clean the pasted text
			const cleanText = pastedText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

			// Convert tabs to spaces (4 spaces per tab)
			const tabExpandedText = cleanText.replace(/\t/g, "    ");

			// Filter out non-printable characters except newlines
			let filteredText = tabExpandedText
				.split("")
				.filter(char => char === "\n" || char.charCodeAt(0) >= 32)
				.join("");

			// If pasting a file path (starts with /, ~, or .) and the character before
			// the cursor is a word character, prepend a space for better readability
			if (/^[/~.]/.test(filteredText)) {
				const currentLine = this.#state.lines[this.#state.cursorLine] || "";
				const charBeforeCursor = this.#state.cursorCol > 0 ? currentLine[this.#state.cursorCol - 1] : "";
				if (charBeforeCursor && /\w/.test(charBeforeCursor)) {
					filteredText = ` ${filteredText}`;
				}
			}

			// Split into lines
			const pastedLines = filteredText.split("\n");

			// Check if this is a large paste (> 10 lines or > 1000 characters)
			const totalChars = filteredText.length;
			if (pastedLines.length > 10 || totalChars > 1000) {
				// Store the paste and insert a marker
				this.#pasteCounter++;
				const pasteId = this.#pasteCounter;
				this.#pastes.set(pasteId, filteredText);

				// Insert marker like "[paste #1 +123 lines]" or "[paste #1 1234 chars]"
				const marker =
					pastedLines.length > 10
						? `[paste #${pasteId} +${pastedLines.length} lines]`
						: `[paste #${pasteId} ${totalChars} chars]`;
				this.#insertTextAtCursor(marker);

				return;
			}

			if (pastedLines.length === 1) {
				// Single line - insert character by character to trigger autocomplete
				for (const char of filteredText) {
					this.#insertCharacter(char);
				}
				return;
			}

			// Multi-line paste - use insertTextAtCursor for proper handling
			this.#insertTextAtCursor(filteredText);
		});
	}

	#addNewLine(): void {
		this.#historyIndex = -1; // Exit history browsing mode
		this.#resetKillSequence();
		this.#recordUndoState();

		const currentLine = this.#state.lines[this.#state.cursorLine] || "";

		const before = currentLine.slice(0, this.#state.cursorCol);
		const after = currentLine.slice(this.#state.cursorCol);

		// Split current line
		this.#state.lines[this.#state.cursorLine] = before;
		this.#state.lines.splice(this.#state.cursorLine + 1, 0, after);

		// Move cursor to start of new line
		this.#state.cursorLine++;
		this.#setCursorCol(0);

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	#shouldSubmitOnBackslashEnter(data: string, kb: KeybindingsManager): boolean {
		if (this.disableSubmit) return false;
		if (!matchesKey(data, "enter")) return false;
		const submitKeys = kb.getKeys("tui.input.submit");
		const hasShiftEnter = submitKeys.includes("shift+enter") || submitKeys.includes("shift+return");
		if (!hasShiftEnter) return false;

		const currentLine = this.#state.lines[this.#state.cursorLine] || "";
		return this.#state.cursorCol > 0 && currentLine[this.#state.cursorCol - 1] === "\\";
	}

	#submitValue(removeTrailingBackslash = false): void {
		if (this.onSubmitAttempt?.() === false) return;
		this.#cancelAutocomplete();
		if (removeTrailingBackslash) this.#handleBackspace();
		this.#resetKillSequence();
		this.#submittedSnapshot = this.getSnapshot();
		let text = this.#submittedSnapshot.text;
		for (const element of [...this.#submittedSnapshot.elements].sort((a, b) => b.start - a.start)) {
			text = text.slice(0, element.start) + (element.submissionText ?? element.label) + text.slice(element.end);
		}
		const result = this.#expandPasteMarkers(text).trim();

		this.#state = { lines: [""], cursorLine: 0, cursorCol: 0 };
		this.#pastes.clear();
		this.#pasteCounter = 0;
		this.#historyIndex = -1;
		this.#scrollOffset = 0;
		this.#undoStack.length = 0;

		if (this.onChange) this.onChange("");
		if (this.onSubmit) this.onSubmit(result);
	}

	#handleBackspace(): void {
		this.#historyIndex = -1; // Exit history browsing mode
		this.#resetKillSequence();
		this.#recordUndoState();

		if (this.#state.cursorCol > 0) {
			// Delete grapheme before cursor (handles emojis, combining characters, etc.)
			const line = this.#state.lines[this.#state.cursorLine] || "";
			const beforeCursor = line.slice(0, this.#state.cursorCol);

			// Find the last grapheme in the text before cursor
			const graphemes = [...segmenter.segment(beforeCursor)];
			const lastGrapheme = graphemes[graphemes.length - 1];
			const graphemeLength = lastGrapheme ? lastGrapheme.segment.length : 1;

			const before = line.slice(0, this.#state.cursorCol - graphemeLength);
			const after = line.slice(this.#state.cursorCol);

			this.#state.lines[this.#state.cursorLine] = before + after;
			this.#setCursorCol(this.#state.cursorCol - graphemeLength);
		} else if (this.#state.cursorLine > 0) {
			// Merge with previous line
			const currentLine = this.#state.lines[this.#state.cursorLine] || "";
			const previousLine = this.#state.lines[this.#state.cursorLine - 1] || "";

			this.#state.lines[this.#state.cursorLine - 1] = previousLine + currentLine;
			this.#state.lines.splice(this.#state.cursorLine, 1);

			this.#state.cursorLine--;
			this.#setCursorCol(previousLine.length);
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}

		// Update or re-trigger autocomplete after backspace
		if (this.#autocompleteState) {
			this.#debouncedUpdateAutocomplete();
		} else {
			// If autocomplete was cancelled (no matches), re-trigger if we're in a completable context
			const currentLine = this.#state.lines[this.#state.cursorLine] || "";
			const textBeforeCursor = currentLine.slice(0, this.#state.cursorCol);
			// Slash command context
			if (textBeforeCursor.trimStart().startsWith("/")) {
				this.#tryTriggerAutocomplete();
			}
			// # prompt action context
			else if (textBeforeCursor.match(/#[^\s#]*$/)) {
				this.#tryTriggerAutocomplete();
			}
		}
	}

	/**
	 * Set cursor column and clear preferredVisualCol.
	 * Use this for all non-vertical cursor movements to reset sticky column behavior.
	 */
	#setCursorCol(col: number): void {
		this.#autocompleteRequest?.abort();
		this.#state.cursorCol = col;
		this.#preferredVisualCol = null;
	}

	/**
	 * Move cursor to a target visual line, applying sticky column logic.
	 * Shared by moveCursor() and pageScroll().
	 */
	#moveToVisualLine(
		visualLines: Array<{ logicalLine: number; startCol: number; length: number }>,
		currentVisualLine: number,
		targetVisualLine: number,
	): void {
		const currentVL = visualLines[currentVisualLine];
		const targetVL = visualLines[targetVisualLine];

		if (currentVL && targetVL) {
			const currentVisualCol = this.#state.cursorCol - currentVL.startCol;

			// For non-last segments, clamp to length-1 to stay within the segment
			const isLastSourceSegment =
				currentVisualLine === visualLines.length - 1 ||
				visualLines[currentVisualLine + 1]?.logicalLine !== currentVL.logicalLine;
			const sourceMaxVisualCol = isLastSourceSegment ? currentVL.length : Math.max(0, currentVL.length - 1);

			const isLastTargetSegment =
				targetVisualLine === visualLines.length - 1 ||
				visualLines[targetVisualLine + 1]?.logicalLine !== targetVL.logicalLine;
			const targetMaxVisualCol = isLastTargetSegment ? targetVL.length : Math.max(0, targetVL.length - 1);

			const moveToVisualCol = this.#computeVerticalMoveColumn(
				currentVisualCol,
				sourceMaxVisualCol,
				targetMaxVisualCol,
			);

			// Set cursor position
			this.#state.cursorLine = targetVL.logicalLine;
			const targetCol = targetVL.startCol + moveToVisualCol;
			const logicalLine = this.#state.lines[targetVL.logicalLine] || "";
			this.#state.cursorCol = Math.min(targetCol, logicalLine.length);
		}
	}

	/**
	 * Compute the target visual column for vertical cursor movement.
	 * Implements the sticky column decision table.
	 */
	#computeVerticalMoveColumn(
		currentVisualCol: number,
		sourceMaxVisualCol: number,
		targetMaxVisualCol: number,
	): number {
		const hasPreferred = this.#preferredVisualCol !== null;
		const cursorInMiddle = currentVisualCol < sourceMaxVisualCol;
		const targetTooShort = targetMaxVisualCol < currentVisualCol;

		if (!hasPreferred || cursorInMiddle) {
			if (targetTooShort) {
				this.#preferredVisualCol = currentVisualCol;
				return targetMaxVisualCol;
			}
			this.#preferredVisualCol = null;
			return currentVisualCol;
		}

		const targetCantFitPreferred = targetMaxVisualCol < this.#preferredVisualCol!;
		if (targetTooShort || targetCantFitPreferred) {
			return targetMaxVisualCol;
		}

		const result = this.#preferredVisualCol!;
		this.#preferredVisualCol = null;
		return result;
	}

	#moveToLineStart(): void {
		this.#resetKillSequence();
		this.#setCursorCol(0);
	}

	#moveToLineEnd(): void {
		this.#resetKillSequence();
		const currentLine = this.#state.lines[this.#state.cursorLine] || "";
		this.#setCursorCol(currentLine.length);
	}

	#moveToMessageStart(): void {
		this.#resetKillSequence();
		this.#state.cursorLine = 0;
		this.#setCursorCol(0);
	}

	#moveToMessageEnd(): void {
		this.#resetKillSequence();
		this.#state.cursorLine = this.#state.lines.length - 1;
		const currentLine = this.#state.lines[this.#state.cursorLine] || "";
		this.#setCursorCol(currentLine.length);
	}

	#resetKillSequence(): void {
		this.#lastAction = null;
	}

	#withUndoSuspended<T>(fn: () => T): T {
		const wasSuspended = this.#suspendUndo;
		this.#suspendUndo = true;
		try {
			return fn();
		} finally {
			this.#suspendUndo = wasSuspended;
		}
	}

	#recordUndoState(): void {
		this.#syncElements();
		this.#editCursor = this.#cursorOffset();
		if (this.#suspendUndo) return;
		this.#undoStack.push(structuredClone(this.#state));
	}

	#applyUndo(): void {
		this.#editCursor = undefined;
		this.#editRange = undefined;
		const snapshot = this.#undoStack.pop();
		if (!snapshot) return;

		this.#historyIndex = -1;
		this.#resetKillSequence();
		this.#preferredVisualCol = null;
		Object.assign(this.#state, snapshot);

		if (this.onChange) {
			this.onChange(this.getText());
		}

		if (this.#autocompleteState) {
			this.#debouncedUpdateAutocomplete();
		} else {
			const currentLine = this.#state.lines[this.#state.cursorLine] || "";
			const textBeforeCursor = currentLine.slice(0, this.#state.cursorCol);
			if (textBeforeCursor.trimStart().startsWith("/")) {
				this.#tryTriggerAutocomplete();
			} else if (textBeforeCursor.match(/#[^\s#]*$/)) {
				this.#tryTriggerAutocomplete();
			}
		}
	}

	#matchesTransientUndoSnapshot(
		snapshot: EditorState,
		transientText: string,
		transientStartCol: number,
		beforeTransient: string,
		afterTransient: string,
	): boolean {
		if (snapshot.cursorLine !== this.#state.cursorLine) return false;
		if (snapshot.lines.length !== this.#state.lines.length) return false;

		const transientLength = snapshot.cursorCol - transientStartCol;
		if (transientLength < 0 || transientLength >= transientText.length) return false;

		for (let i = 0; i < snapshot.lines.length; i++) {
			if (i === this.#state.cursorLine) continue;
			if (snapshot.lines[i] !== this.#state.lines[i]) return false;
		}

		return (
			snapshot.lines[snapshot.cursorLine] ===
			beforeTransient + transientText.slice(0, transientLength) + afterTransient
		);
	}

	#recordKill(text: string, direction: "forward" | "backward", accumulate = this.#lastAction === "kill"): void {
		if (!text) return;
		this.#killRing.push(text, { prepend: direction === "backward", accumulate });
		this.#lastAction = "kill";
	}

	#insertTextAtCursor(text: string): void {
		this.#historyIndex = -1;
		this.#resetKillSequence();
		this.#recordUndoState();

		const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
		const lines = normalized.split("\n");

		if (lines.length === 1) {
			const line = this.#state.lines[this.#state.cursorLine] || "";
			const before = line.slice(0, this.#state.cursorCol);
			const after = line.slice(this.#state.cursorCol);
			this.#state.lines[this.#state.cursorLine] = before + normalized + after;
			this.#setCursorCol(this.#state.cursorCol + normalized.length);
		} else {
			const currentLine = this.#state.lines[this.#state.cursorLine] || "";
			const beforeCursor = currentLine.slice(0, this.#state.cursorCol);
			const afterCursor = currentLine.slice(this.#state.cursorCol);

			const newLines: string[] = [];
			for (let i = 0; i < this.#state.cursorLine; i++) {
				newLines.push(this.#state.lines[i] || "");
			}

			newLines.push(beforeCursor + (lines[0] || ""));
			for (let i = 1; i < lines.length - 1; i++) {
				newLines.push(lines[i] || "");
			}
			newLines.push((lines[lines.length - 1] || "") + afterCursor);

			for (let i = this.#state.cursorLine + 1; i < this.#state.lines.length; i++) {
				newLines.push(this.#state.lines[i] || "");
			}

			this.#state.lines = newLines;
			this.#state.cursorLine += lines.length - 1;
			this.#setCursorCol((lines[lines.length - 1] || "").length);
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	#yankFromKillRing(): void {
		const text = this.#killRing.peek();
		if (!text) return;
		this.#insertTextAtCursor(text);
		this.#lastAction = "yank";
	}

	#yankPop(): void {
		if (this.#lastAction !== "yank") return;
		if (this.#killRing.length <= 1) return;

		this.#historyIndex = -1;
		this.#recordUndoState();

		this.#withUndoSuspended(() => {
			if (!this.#deleteYankedText()) return;
			this.#killRing.rotate();
			const text = this.#killRing.peek();
			if (text) {
				this.#insertTextAtCursor(text);
			}
		});

		this.#lastAction = "yank";
	}

	/**
	 * Delete the most recently yanked text from the buffer.
	 *
	 * This is a best-effort operation and assumes the cursor is still positioned
	 * at the end of the yanked text.
	 */
	#deleteYankedText(): boolean {
		const yankedText = this.#killRing.peek();
		if (!yankedText) return false;

		const yankLines = yankedText.split("\n");
		const endLine = this.#state.cursorLine;
		const endCol = this.#state.cursorCol;
		const startLine = endLine - (yankLines.length - 1);
		if (startLine < 0) return false;

		if (yankLines.length === 1) {
			const line = this.#state.lines[endLine] ?? "";
			const startCol = endCol - yankedText.length;
			if (startCol < 0) return false;
			if (line.slice(startCol, endCol) !== yankedText) return false;

			this.#state.lines[endLine] = line.slice(0, startCol) + line.slice(endCol);
			this.#state.cursorLine = endLine;
			this.#setCursorCol(startCol);
			return true;
		}

		const firstInserted = yankLines[0] ?? "";
		const lastInserted = yankLines[yankLines.length - 1] ?? "";
		const firstLineText = this.#state.lines[startLine] ?? "";
		const lastLineText = this.#state.lines[endLine] ?? "";

		if (!firstLineText.endsWith(firstInserted)) return false;
		if (endCol !== lastInserted.length) return false;
		if (lastLineText.slice(0, endCol) !== lastInserted) return false;

		const startCol = firstLineText.length - firstInserted.length;
		if (startCol < 0) return false;

		const suffix = lastLineText.slice(endCol);
		const newLine = firstLineText.slice(0, startCol) + suffix;

		this.#state.lines.splice(startLine, yankLines.length, newLine);
		this.#state.cursorLine = startLine;
		this.#setCursorCol(startCol);
		return true;
	}

	#deleteToStartOfLine(): void {
		this.#historyIndex = -1; // Exit history browsing mode
		this.#recordUndoState();

		const currentLine = this.#state.lines[this.#state.cursorLine] || "";
		let deletedText = "";

		if (this.#state.cursorCol > 0) {
			// Delete from start of line up to cursor
			deletedText = currentLine.slice(0, this.#state.cursorCol);
			this.#state.lines[this.#state.cursorLine] = currentLine.slice(this.#state.cursorCol);
			this.#setCursorCol(0);
		} else if (this.#state.cursorLine > 0) {
			// At start of line - merge with previous line
			deletedText = "\n";
			const previousLine = this.#state.lines[this.#state.cursorLine - 1] || "";
			this.#state.lines[this.#state.cursorLine - 1] = previousLine + currentLine;
			this.#state.lines.splice(this.#state.cursorLine, 1);
			this.#state.cursorLine--;
			this.#setCursorCol(previousLine.length);
		}

		this.#recordKill(deletedText, "backward");

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	#deleteToEndOfLine(): void {
		this.#historyIndex = -1; // Exit history browsing mode
		this.#recordUndoState();

		const currentLine = this.#state.lines[this.#state.cursorLine] || "";
		let deletedText = "";

		if (this.#state.cursorCol < currentLine.length) {
			// Delete from cursor to end of line
			deletedText = currentLine.slice(this.#state.cursorCol);
			this.#state.lines[this.#state.cursorLine] = currentLine.slice(0, this.#state.cursorCol);
		} else if (this.#state.cursorLine < this.#state.lines.length - 1) {
			// At end of line - merge with next line
			const nextLine = this.#state.lines[this.#state.cursorLine + 1] || "";
			deletedText = "\n";
			this.#state.lines[this.#state.cursorLine] = currentLine + nextLine;
			this.#state.lines.splice(this.#state.cursorLine + 1, 1);
		}

		this.#recordKill(deletedText, "forward");

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	#deleteWordBackwards(): void {
		this.#historyIndex = -1; // Exit history browsing mode
		this.#recordUndoState();

		const currentLine = this.#state.lines[this.#state.cursorLine] || "";

		// If at start of line, behave like backspace at column 0 (merge with previous line)
		if (this.#state.cursorCol === 0) {
			if (this.#state.cursorLine > 0) {
				this.#recordKill("\n", "backward");
				const previousLine = this.#state.lines[this.#state.cursorLine - 1] || "";
				this.#state.lines[this.#state.cursorLine - 1] = previousLine + currentLine;
				this.#state.lines.splice(this.#state.cursorLine, 1);
				this.#state.cursorLine--;
				this.#setCursorCol(previousLine.length);
			}
		} else {
			const oldCursorCol = this.#state.cursorCol;
			this.#moveWordBackwards();
			const deleteFrom = this.#state.cursorCol;
			this.#setCursorCol(oldCursorCol);

			const deletedText = currentLine.slice(deleteFrom, oldCursorCol);
			this.#state.lines[this.#state.cursorLine] =
				currentLine.slice(0, deleteFrom) + currentLine.slice(this.#state.cursorCol);
			this.#setCursorCol(deleteFrom);
			this.#recordKill(deletedText, "backward");
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	#deleteWordForwards(): void {
		this.#historyIndex = -1; // Exit history browsing mode
		this.#recordUndoState();

		const currentLine = this.#state.lines[this.#state.cursorLine] || "";

		if (this.#state.cursorCol >= currentLine.length) {
			if (this.#state.cursorLine < this.#state.lines.length - 1) {
				this.#recordKill("\n", "forward");
				const nextLine = this.#state.lines[this.#state.cursorLine + 1] || "";
				this.#state.lines[this.#state.cursorLine] = currentLine + nextLine;
				this.#state.lines.splice(this.#state.cursorLine + 1, 1);
			}
		} else {
			const oldCursorCol = this.#state.cursorCol;
			this.#moveWordForwards();
			const deleteTo = this.#state.cursorCol;
			this.#setCursorCol(oldCursorCol);

			const deletedText = currentLine.slice(oldCursorCol, deleteTo);
			this.#state.lines[this.#state.cursorLine] = currentLine.slice(0, oldCursorCol) + currentLine.slice(deleteTo);
			this.#recordKill(deletedText, "forward");
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	#handleForwardDelete(): void {
		this.#historyIndex = -1; // Exit history browsing mode
		this.#resetKillSequence();
		this.#recordUndoState();

		const currentLine = this.#state.lines[this.#state.cursorLine] || "";

		if (this.#state.cursorCol < currentLine.length) {
			// Delete grapheme at cursor position (handles emojis, combining characters, etc.)
			const afterCursor = currentLine.slice(this.#state.cursorCol);

			// Find the first grapheme at cursor
			const graphemes = [...segmenter.segment(afterCursor)];
			const firstGrapheme = graphemes[0];
			const graphemeLength = firstGrapheme ? firstGrapheme.segment.length : 1;

			const before = currentLine.slice(0, this.#state.cursorCol);
			const after = currentLine.slice(this.#state.cursorCol + graphemeLength);
			this.#state.lines[this.#state.cursorLine] = before + after;
		} else if (this.#state.cursorLine < this.#state.lines.length - 1) {
			// At end of line - merge with next line
			const nextLine = this.#state.lines[this.#state.cursorLine + 1] || "";
			this.#state.lines[this.#state.cursorLine] = currentLine + nextLine;
			this.#state.lines.splice(this.#state.cursorLine + 1, 1);
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}

		// Update or re-trigger autocomplete after forward delete
		if (this.#autocompleteState) {
			this.#debouncedUpdateAutocomplete();
		} else {
			const currentLine = this.#state.lines[this.#state.cursorLine] || "";
			const textBeforeCursor = currentLine.slice(0, this.#state.cursorCol);
			// Slash command context
			if (textBeforeCursor.trimStart().startsWith("/")) {
				this.#tryTriggerAutocomplete();
			}
			// # prompt action context
			else if (textBeforeCursor.match(/#[^\s#]*$/)) {
				this.#tryTriggerAutocomplete();
			}
		}
	}

	/**
	 * Build a mapping from visual lines to logical positions.
	 * Returns an array where each element represents a visual line with:
	 * - logicalLine: index into this.#state.lines
	 * - startCol: starting column in the logical line
	 * - length: length of this visual line segment
	 */
	#buildVisualLineMap(width: number): Array<{ logicalLine: number; startCol: number; length: number }> {
		const visualLines: Array<{ logicalLine: number; startCol: number; length: number }> = [];

		for (let i = 0; i < this.#state.lines.length; i++) {
			const line = this.#state.lines[i] || "";
			const lineVisWidth = visibleWidth(line);
			if (line.length === 0) {
				// Empty line still takes one visual line
				visualLines.push({ logicalLine: i, startCol: 0, length: 0 });
			} else if (lineVisWidth <= width) {
				visualLines.push({ logicalLine: i, startCol: 0, length: line.length });
			} else {
				// Line needs wrapping - use word-aware wrapping
				const chunks = wordWrapLine(line, width);
				for (const chunk of chunks) {
					visualLines.push({
						logicalLine: i,
						startCol: chunk.startIndex,
						length: chunk.endIndex - chunk.startIndex,
					});
				}
			}
		}

		return visualLines;
	}

	/**
	 * Find the visual line index for the current cursor position.
	 */
	#findCurrentVisualLine(visualLines: Array<{ logicalLine: number; startCol: number; length: number }>): number {
		for (let i = 0; i < visualLines.length; i++) {
			const vl = visualLines[i];
			if (!vl) continue;
			if (vl.logicalLine === this.#state.cursorLine) {
				const colInSegment = this.#state.cursorCol - vl.startCol;
				// Cursor is in this segment if it's within range
				// For the last segment of a logical line, cursor can be at length (end position)
				const isLastSegmentOfLine =
					i === visualLines.length - 1 || visualLines[i + 1]?.logicalLine !== vl.logicalLine;
				if (colInSegment >= 0 && (colInSegment < vl.length || (isLastSegmentOfLine && colInSegment <= vl.length))) {
					return i;
				}
			}
		}
		// Fallback: return last visual line
		return visualLines.length - 1;
	}

	#moveCursor(deltaLine: number, deltaCol: number): void {
		this.#resetKillSequence();
		const visualLines = this.#buildVisualLineMap(this.#lastLayoutWidth);
		const currentVisualLine = this.#findCurrentVisualLine(visualLines);

		if (deltaLine !== 0) {
			const targetVisualLine = currentVisualLine + deltaLine;

			if (targetVisualLine >= 0 && targetVisualLine < visualLines.length) {
				this.#moveToVisualLine(visualLines, currentVisualLine, targetVisualLine);
			}
		}

		if (deltaCol !== 0) {
			const currentLine = this.#state.lines[this.#state.cursorLine] || "";

			if (deltaCol > 0) {
				// Moving right - move by one grapheme (handles emojis, combining characters, etc.)
				if (this.#state.cursorCol < currentLine.length) {
					const afterCursor = currentLine.slice(this.#state.cursorCol);
					const graphemes = [...segmenter.segment(afterCursor)];
					const firstGrapheme = graphemes[0];
					this.#setCursorCol(this.#state.cursorCol + (firstGrapheme ? firstGrapheme.segment.length : 1));
				} else if (this.#state.cursorLine < this.#state.lines.length - 1) {
					// Wrap to start of next logical line
					this.#state.cursorLine++;
					this.#setCursorCol(0);
				} else {
					// At end of last line - can't move, but set preferredVisualCol for up/down navigation
					const currentVL = visualLines[currentVisualLine];
					if (currentVL) {
						this.#preferredVisualCol = this.#state.cursorCol - currentVL.startCol;
					}
				}
			} else {
				// Moving left - move by one grapheme (handles emojis, combining characters, etc.)
				if (this.#state.cursorCol > 0) {
					const beforeCursor = currentLine.slice(0, this.#state.cursorCol);
					const graphemes = [...segmenter.segment(beforeCursor)];
					const lastGrapheme = graphemes[graphemes.length - 1];
					this.#setCursorCol(this.#state.cursorCol - (lastGrapheme ? lastGrapheme.segment.length : 1));
				} else if (this.#state.cursorLine > 0) {
					// Wrap to end of previous logical line
					this.#state.cursorLine--;
					const prevLine = this.#state.lines[this.#state.cursorLine] || "";
					this.#setCursorCol(prevLine.length);
				}
			}
		}
	}

	#pageScroll(direction: -1 | 1): void {
		this.#resetKillSequence();
		const visualLines = this.#buildVisualLineMap(this.#lastLayoutWidth);
		const currentVisualLine = this.#findCurrentVisualLine(visualLines);
		const step = this.#getPageScrollStep(visualLines.length);
		const targetVisualLine = Math.max(0, Math.min(visualLines.length - 1, currentVisualLine + direction * step));
		if (targetVisualLine === currentVisualLine) return;
		this.#moveToVisualLine(visualLines, currentVisualLine, targetVisualLine);
	}

	#moveWordBackwards(): void {
		const currentLine = this.#state.lines[this.#state.cursorLine] || "";

		// If at start of line, move to end of previous line
		if (this.#state.cursorCol === 0) {
			if (this.#state.cursorLine > 0) {
				this.#state.cursorLine--;
				const prevLine = this.#state.lines[this.#state.cursorLine] || "";
				this.#setCursorCol(prevLine.length);
			}
			return;
		}

		this.#setCursorCol(moveWordLeft(currentLine, this.#state.cursorCol));
	}

	/**
	 * Jump to the first occurrence of a character in the specified direction.
	 * Multi-line search. Case-sensitive. Skips the current cursor position.
	 */
	#jumpToChar(char: string, direction: "forward" | "backward"): void {
		this.#resetKillSequence();
		const isForward = direction === "forward";
		const lines = this.#state.lines;

		const end = isForward ? lines.length : -1;
		const step = isForward ? 1 : -1;

		for (let lineIdx = this.#state.cursorLine; lineIdx !== end; lineIdx += step) {
			const line = lines[lineIdx] || "";
			const isCurrentLine = lineIdx === this.#state.cursorLine;

			// Current line: start after/before cursor; other lines: search full line
			const searchFrom = isCurrentLine
				? isForward
					? this.#state.cursorCol + 1
					: this.#state.cursorCol - 1
				: undefined;

			const idx = isForward ? line.indexOf(char, searchFrom) : line.lastIndexOf(char, searchFrom);

			if (idx !== -1) {
				this.#state.cursorLine = lineIdx;
				this.#setCursorCol(idx);
				return;
			}
		}
		// No match found - cursor stays in place
	}

	#moveWordForwards(): void {
		const currentLine = this.#state.lines[this.#state.cursorLine] || "";

		// If at end of line, move to start of next line
		if (this.#state.cursorCol >= currentLine.length) {
			if (this.#state.cursorLine < this.#state.lines.length - 1) {
				this.#state.cursorLine++;
				this.#setCursorCol(0);
			}
			return;
		}

		this.#setCursorCol(moveWordRight(currentLine, this.#state.cursorCol));
	}

	// Helper method to check if cursor is at start of message (for slash command detection)
	#isAtStartOfMessage(): boolean {
		const currentLine = this.#state.lines[this.#state.cursorLine] || "";
		const beforeCursor = currentLine.slice(0, this.#state.cursorCol);

		// At start if line is empty, only contains whitespace, or is just "/"
		return beforeCursor.trim() === "" || beforeCursor.trim() === "/";
	}

	#isSlashCommandNameAutocompleteSelection(): boolean {
		if (this.#autocompleteState !== "regular") {
			return false;
		}

		const currentLine = this.#state.lines[this.#state.cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, this.#state.cursorCol).trimStart();
		return textBeforeCursor.startsWith("/") && !textBeforeCursor.includes(" ");
	}

	#isCurrentFileMention(request: FileMentionCompletion): boolean {
		const { lines, cursorLine, cursorCol } = this.#state;
		return (
			this.#fileMention === request &&
			request.cursorLine === cursorLine &&
			request.cursorCol === cursorCol &&
			request.text === lines[cursorLine]
		);
	}

	#refreshFileMention(immediate = false): void {
		const provider = this.#autocompleteProvider;
		if (!provider) return;
		const { lines, cursorLine, cursorCol } = this.#state;
		const text = lines[cursorLine] ?? "";
		const mention = getFileMentionAtCursor(text, cursorCol);
		const previous = this.#fileMention;
		if (!mention) {
			if (previous) {
				this.#cancelAutocomplete();
				this.onAutocompleteUpdate?.();
			}
			return;
		}
		if (!immediate && previous && this.#isCurrentFileMention(previous)) return;

		const sameMention = previous?.cursorLine === cursorLine && previous.start === mention.start;
		const selectedValue = sameMention
			? (this.#autocompleteList?.getSelectedItem()?.value ?? previous.selectedValue)
			: undefined;
		this.#cancelAutocomplete();
		const request: FileMentionCompletion = {
			cursorLine,
			cursorCol,
			text,
			start: mention.start,
			prefix: mention.prefix,
			controller: new AbortController(),
			status: "pending",
			selectedValue,
		};
		this.#fileMention = request;
		this.#autocompleteState = "regular";
		const snapshot = [...lines];
		const refresh = async () => {
			this.#autocompleteTimeout = undefined;
			const { signal } = request.controller;
			try {
				const suggestions = await provider.getSuggestions(snapshot, cursorLine, cursorCol, signal);
				if (!this.#isCurrentFileMention(request)) return;
				if (suggestions?.prefix === request.prefix && suggestions.items.length > 0) {
					this.#autocompletePrefix = suggestions.prefix;
					this.#autocompleteList = this.#createAutocompleteList(suggestions.prefix, suggestions.items);
					this.#autocompleteList.setSelectedIndex(
						suggestions.items.findIndex(item => item.value === selectedValue),
					);
					request.status = "ready";
				} else {
					request.status = "empty";
				}
			} catch (error) {
				if (!this.#isCurrentFileMention(request)) return;
				logger.warn("File autocomplete failed", { error });
				request.status = "empty";
			}
			this.onAutocompleteUpdate?.();
		};
		if (immediate || !previous) {
			void refresh();
		} else {
			this.#autocompleteTimeout = setTimeout(refresh, 100);
		}
		this.onAutocompleteUpdate?.();
	}

	// Autocomplete methods
	#refreshSlashNameSuggestions(): boolean {
		const provider = this.#autocompleteProvider;
		if (!provider?.getSlashNameSuggestions || this.#state.cursorLine !== 0) return false;
		const line = this.#state.lines[0] ?? "";
		const prefix = line.slice(0, this.#state.cursorCol);
		if (!prefix.startsWith("/") || /\s/.test(prefix)) return false;
		this.#autocompleteRequest?.abort();
		++this.#autocompleteRequestId;
		this.#setRegularSuggestions(provider.getSlashNameSuggestions(prefix));
		return true;
	}

	#setRegularSuggestions(suggestions: AutocompleteSuggestions | null): void {
		if (suggestions?.items.length) {
			this.#autocompletePrefix = suggestions.prefix;
			this.#autocompleteList = this.#createAutocompleteList(suggestions.prefix, suggestions.items);
			this.#autocompleteState = "regular";
		} else this.#cancelAutocomplete();
		this.onAutocompleteUpdate?.();
	}

	async #tryTriggerAutocomplete(explicitTab: boolean = false): Promise<void> {
		if (!this.#autocompleteProvider || this.#refreshSlashNameSuggestions()) return;
		const { lines, cursorLine, cursorCol } = this.#state;
		if (getFileMentionAtCursor(lines[cursorLine] ?? "", cursorCol)) {
			this.#refreshFileMention(explicitTab);
			return;
		}
		// Check if we should trigger file completion on Tab
		if (explicitTab) {
			const provider = this.#autocompleteProvider as CombinedAutocompleteProvider;
			const shouldTrigger =
				!provider.shouldTriggerFileCompletion ||
				provider.shouldTriggerFileCompletion(this.#state.lines, this.#state.cursorLine, this.#state.cursorCol);
			if (!shouldTrigger) {
				return;
			}
		}

		await this.#requestRegularSuggestions();
	}

	async #requestRegularSuggestions(): Promise<void> {
		const provider = this.#autocompleteProvider;
		if (!provider) return;
		this.#autocompleteRequest?.abort();
		const request = new AbortController();
		this.#autocompleteRequest = request;
		const requestId = ++this.#autocompleteRequestId;
		const { lines, cursorLine, cursorCol } = this.#state;
		const snapshot = [...lines];
		try {
			const suggestions = await provider.getSuggestions(snapshot, cursorLine, cursorCol, request.signal);
			if (
				request.signal.aborted ||
				requestId !== this.#autocompleteRequestId ||
				this.#state.cursorLine !== cursorLine ||
				this.#state.cursorCol !== cursorCol ||
				this.#state.lines[cursorLine] !== snapshot[cursorLine]
			)
				return;
			this.#setRegularSuggestions(suggestions);
		} catch (error) {
			if (!request.signal.aborted) logger.warn("Autocomplete failed", { error });
		} finally {
			if (this.#autocompleteRequest === request) this.#autocompleteRequest = undefined;
		}
	}

	#isCurrentArgumentCompletion(): boolean {
		const line = this.#state.lines[this.#state.cursorLine] ?? "";
		const space = line.indexOf(" ");
		return (
			space >= 0 &&
			this.#state.lines.length === 1 &&
			this.#state.cursorCol === line.length &&
			line.slice(space + 1) === this.#autocompletePrefix
		);
	}

	#applyAutocompleteItem(item: AutocompleteItem, chain: boolean): void {
		const result = this.#autocompleteProvider!.applyCompletion(
			this.#state.lines,
			this.#state.cursorLine,
			this.#state.cursorCol,
			item,
			this.#autocompletePrefix,
		);
		this.#state.lines = result.lines;
		this.#state.cursorLine = result.cursorLine;
		this.#setCursorCol(result.cursorCol);
		this.#cancelAutocomplete();
		this.onChange?.(this.getText());
		result.onApplied?.();
		if (chain) queueMicrotask(() => void this.#tryTriggerAutocomplete());
	}

	#activateArgumentCompletion(item: AutocompleteItem): void {
		if (!this.#autocompleteProvider || !this.#isCurrentArgumentCompletion()) return;
		this.#applyAutocompleteItem(item, item.argumentCompletion === "continue");
		if (item.argumentCompletion === "submit") this.submit();
	}

	#createAutocompleteList(prefix: string, items: AutocompleteItem[]): SelectList {
		this.#explicitAutocompleteSelection = false;
		const layout: SelectListLayoutOptions = prefix.startsWith("@")
			? FILE_MENTION_SELECT_LIST_LAYOUT
			: prefix.startsWith("/")
				? { presentation: "slash-commands", matchPrefix: prefix }
				: DEFAULT_AUTOCOMPLETE_LAYOUT;
		const list = new SelectList(items, this.#autocompleteMaxVisible, this.#theme.selectList, layout);
		if (items.some(item => item.argumentCompletion)) {
			list.onSelectionChange = () => {
				this.#explicitAutocompleteSelection = true;
				this.onAutocompleteUpdate?.();
			};
			list.onSelect = item => {
				if (item.argumentCompletion) this.#activateArgumentCompletion(item);
			};
		}
		return list;
	}

	#handleTabCompletion(): void {
		if (!this.#autocompleteProvider) return;

		const currentLine = this.#state.lines[this.#state.cursorLine] || "";
		const beforeCursor = currentLine.slice(0, this.#state.cursorCol);

		if (getFileMentionAtCursor(currentLine, this.#state.cursorCol)) {
			this.#refreshFileMention(true);
			return;
		}

		// Check if we're in a slash command context
		if (beforeCursor.startsWith("/")) {
			this.#handleSlashCommandCompletion();
		} else {
			this.#forceFileAutocomplete(true);
		}
	}

	#handleSlashCommandCompletion(): void {
		this.#tryTriggerAutocomplete(true);
	}

	/*
https://github.com/EsotericSoftware/spine-runtimes/actions/runs/19536643416/job/559322883
17 this job fails with https://github.com/EsotericSoftware/spine-runtimes/actions/runs/19
536643416/job/55932288317 have a  look at .gi
    */
	async #forceFileAutocomplete(explicitTab: boolean = false): Promise<void> {
		if (!this.#autocompleteProvider) return;

		// Check if provider supports force file suggestions via runtime check
		const provider = this.#autocompleteProvider as {
			getForceFileSuggestions?: CombinedAutocompleteProvider["getForceFileSuggestions"];
		};
		if (typeof provider.getForceFileSuggestions !== "function") {
			await this.#tryTriggerAutocomplete(true);
			return;
		}

		const requestId = ++this.#autocompleteRequestId;
		const suggestions = await provider.getForceFileSuggestions(
			this.#state.lines,
			this.#state.cursorLine,
			this.#state.cursorCol,
		);
		if (requestId !== this.#autocompleteRequestId) return;

		if (suggestions && suggestions.items.length > 0) {
			// If there's exactly one suggestion and this was an explicit Tab press, apply it immediately
			if (explicitTab && suggestions.items.length === 1) {
				const item = suggestions.items[0]!;
				const shouldChainDirectoryCompletion = isDirectoryCompletionValue(item.value);
				const result = this.#autocompleteProvider.applyCompletion(
					this.#state.lines,
					this.#state.cursorLine,
					this.#state.cursorCol,
					item,
					suggestions.prefix,
				);

				this.#state.lines = result.lines;
				this.#state.cursorLine = result.cursorLine;
				this.#setCursorCol(result.cursorCol);

				if (this.onChange) {
					this.onChange(this.getText());
				}
				if (shouldChainDirectoryCompletion) {
					queueMicrotask(() => void this.#tryTriggerAutocomplete());
				}
				return;
			}

			this.#autocompletePrefix = suggestions.prefix;
			this.#autocompleteList = this.#createAutocompleteList(suggestions.prefix, suggestions.items);
			this.#autocompleteState = "force";
			this.onAutocompleteUpdate?.();
		} else {
			this.#cancelAutocomplete();
			this.onAutocompleteUpdate?.();
		}
	}

	#cancelAutocomplete(notifyCancel: boolean = false): void {
		const wasAutocompleting = this.#autocompleteState !== null;
		this.#clearAutocompleteTimeout();
		this.#autocompleteRequestId += 1;
		this.#autocompleteRequest?.abort();
		this.#autocompleteRequest = undefined;
		this.#fileMention?.controller.abort();
		this.#fileMention = undefined;
		this.#autocompleteState = null;
		this.#autocompleteList = undefined;
		this.#autocompletePrefix = "";
		if (notifyCancel && wasAutocompleting) {
			this.onAutocompleteCancel?.();
		}
	}

	isShowingAutocomplete(): boolean {
		return this.#autocompleteState !== null;
	}

	isShowingSlashCommandMenu(): boolean {
		return Boolean(
			this.#autocompleteList &&
				this.#autocompletePrefix.startsWith("/") &&
				this.#isSlashCommandNameAutocompleteSelection(),
		);
	}

	async #updateAutocomplete(): Promise<void> {
		if (!this.#autocompleteState || !this.#autocompleteProvider || this.#refreshSlashNameSuggestions()) return;

		// In force mode, use forceFileAutocomplete to get suggestions
		if (this.#autocompleteState === "force") {
			this.#forceFileAutocomplete();
			return;
		}

		await this.#requestRegularSuggestions();
	}

	#debouncedUpdateAutocomplete(): void {
		if (this.#fileMention) return;
		if (this.#state.lines[this.#state.cursorLine]?.startsWith("/")) {
			this.#clearAutocompleteTimeout();
			void this.#updateAutocomplete();
			return;
		}
		if (this.#autocompleteTimeout) {
			clearTimeout(this.#autocompleteTimeout);
		}
		this.#autocompleteTimeout = setTimeout(() => {
			this.#updateAutocomplete();
			this.#autocompleteTimeout = undefined;
		}, 100);
	}

	#clearAutocompleteTimeout(): void {
		if (this.#autocompleteTimeout) {
			clearTimeout(this.#autocompleteTimeout);
			this.#autocompleteTimeout = undefined;
		}
	}

	/**
	 * Get inline hint text to show as dim ghost text after the cursor.
	 * Checks selected autocomplete item's hint first, then falls back to provider.
	 */
	#getInlineHint(): string | null {
		// Check selected autocomplete item for a hint
		if (this.#autocompleteState && this.#autocompleteList) {
			const selected = this.#autocompleteList.getSelectedItem();
			return selected?.hint ?? null;
		}

		// Fall back to provider's getInlineHint
		if (this.#autocompleteProvider?.getInlineHint) {
			return this.#autocompleteProvider.getInlineHint(
				this.#state.lines,
				this.#state.cursorLine,
				this.#state.cursorCol,
			);
		}

		return null;
	}
}
