import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type FuzzyFindOptions, fuzzyFind } from "@f5-sales-demo/pi-natives";
import { getProjectDir } from "@f5-sales-demo/pi-utils";

const PATH_DELIMITERS = new Set([" ", "\t", '"', "'", "="]);

function buildAutocompleteFuzzyDiscoveryProfile(
	query: string,
	basePath: string,
	signal?: AbortSignal,
): FuzzyFindOptions {
	return {
		query,
		path: basePath,
		maxResults: 100,
		hidden: true,
		gitignore: true,
		cache: true,
		signal,
	};
}

function findLastDelimiter(text: string): number {
	for (let i = text.length - 1; i >= 0; i -= 1) {
		if (PATH_DELIMITERS.has(text[i] ?? "")) {
			return i;
		}
	}
	return -1;
}

function findUnclosedQuoteStart(text: string): number | null {
	let inQuotes = false;
	let quoteStart = -1;

	for (let i = 0; i < text.length; i += 1) {
		if (text[i] === '"') {
			inQuotes = !inQuotes;
			if (inQuotes) {
				quoteStart = i;
			}
		}
	}

	return inQuotes ? quoteStart : null;
}

function isTokenStart(text: string, index: number): boolean {
	return index === 0 || PATH_DELIMITERS.has(text[index - 1] ?? "");
}

function extractQuotedPrefix(text: string): string | null {
	const quoteStart = findUnclosedQuoteStart(text);
	if (quoteStart === null) {
		return null;
	}

	if (quoteStart > 0 && text[quoteStart - 1] === "@") {
		if (!isTokenStart(text, quoteStart - 1)) {
			return null;
		}
		return text.slice(quoteStart - 1);
	}

	if (!isTokenStart(text, quoteStart)) {
		return null;
	}

	return text.slice(quoteStart);
}

/** The prefix is the query at the caret, while the range covers the whole mention. */
export function getFileMentionAtCursor(
	line: string,
	cursorCol: number,
): { prefix: string; start: number; end: number } | null {
	const before = line.slice(0, cursorCol);
	const quoted = extractQuotedPrefix(before);
	if (quoted?.startsWith('@"')) {
		const closingQuote = line.indexOf('"', cursorCol);
		return {
			prefix: quoted,
			start: cursorCol - quoted.length,
			end: closingQuote === -1 ? line.length : closingQuote + 1,
		};
	}

	const start = findLastDelimiter(before) + 1;
	if (start === cursorCol || line[start] !== "@") return null;
	// The caret can also sit between the @ and the opening quote.
	if (line[cursorCol] === '"' && cursorCol === start + 1) {
		const closingQuote = line.indexOf('"', cursorCol + 1);
		return { prefix: "@", start, end: closingQuote === -1 ? line.length : closingQuote + 1 };
	}

	let end = cursorCol;
	while (end < line.length && !PATH_DELIMITERS.has(line[end])) end++;
	return { prefix: before.slice(start), start, end };
}

function parsePathPrefix(prefix: string): { rawPrefix: string; isAtPrefix: boolean; isQuotedPrefix: boolean } {
	if (prefix.startsWith('@"')) {
		return { rawPrefix: prefix.slice(2), isAtPrefix: true, isQuotedPrefix: true };
	}
	if (prefix.startsWith('"')) {
		return { rawPrefix: prefix.slice(1), isAtPrefix: false, isQuotedPrefix: true };
	}
	if (prefix.startsWith("@")) {
		return { rawPrefix: prefix.slice(1), isAtPrefix: true, isQuotedPrefix: false };
	}
	return { rawPrefix: prefix, isAtPrefix: false, isQuotedPrefix: false };
}

/** Whether a completion value represents a directory, including quoted and Windows paths. */
export function isDirectoryCompletionValue(value: string): boolean {
	return /[\\/]["']?$/.test(value);
}

function buildCompletionValue(
	path: string,
	options: { isDirectory: boolean; isAtPrefix: boolean; isQuotedPrefix: boolean },
): string {
	const needsQuotes = options.isQuotedPrefix || path.includes(" ");
	const prefix = options.isAtPrefix ? "@" : "";

	if (!needsQuotes) {
		return `${prefix}${path}`;
	}

	const openQuote = `${prefix}"`;
	const closeQuote = options.isDirectory ? "" : '"';
	return `${openQuote}${path}${closeQuote}`;
}

/**
 * Check if query is a subsequence of target (fuzzy match).
 * "wig" matches "skill:wig" because w-i-g appear in order.
 */
function fuzzyMatch(query: string, target: string): boolean {
	if (query.length === 0) return true;
	if (query.length > target.length) return false;

	let qi = 0;
	for (let ti = 0; ti < target.length && qi < query.length; ti++) {
		if (query[qi] === target[ti]) qi++;
	}
	return qi === query.length;
}

export interface AutocompleteItem {
	/** Enter on the default row either waits for explicit navigation or submits the typed text. */
	unselectedEnter?: import("./components/select-list").SelectItem["unselectedEnter"];
	argumentCompletion?: import("./components/select-list").SelectItem["argumentCompletion"];
	value: string;
	label: string;
	description?: string;
	/** Selected skill provenance, separate from the action description. */
	detail?: string;
	/** Dim hint text shown inline after cursor when this item is selected */
	hint?: string;
}

export interface SlashCommand {
	name: string;
	description?: string;
	caseInsensitive?: boolean;
	requiresExplicitSelection?: boolean;
	/** Extra context for selected skill rows. */
	detail?: string;
	/** Commands can become available while an editor is open. */
	isAvailable?(): boolean;
	getArgumentCompletions?(
		argumentPrefix: string,
		signal?: AbortSignal,
	): AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
	/** Return inline hint text for the current argument state (shown as dim ghost text after cursor) */
	getInlineHint?(argumentText: string): string | null;
}

export interface AutocompleteSuggestions {
	items: AutocompleteItem[];
	prefix: string;
}

export interface AutocompleteProvider {
	/** Get autocomplete suggestions for current text/cursor position */
	getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		signal?: AbortSignal,
	): Promise<AutocompleteSuggestions | null>;

	/** Synchronous command-name lookup for input that can arrive in one terminal read. */
	getSlashNameSuggestions?(prefix: string): AutocompleteSuggestions | null;

	/** Apply the selected item and return new text + cursor position */
	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): {
		lines: string[];
		cursorLine: number;
		cursorCol: number;
		onApplied?: () => void;
	};

	/** Get inline hint text to show as dim ghost text after the cursor */
	getInlineHint?(lines: string[], cursorLine: number, cursorCol: number): string | null;
}

export interface SlashCommandAutocompleteOptions {
	getUsage?: () => ReadonlyMap<string, number>;
	/** Submit an unmatched name literally unless the user selects a suggestion. */
	submitUnmatchedSlashNames?: boolean;
}

// Combined provider that handles both slash commands and file paths.
export class CombinedAutocompleteProvider implements AutocompleteProvider {
	#commands: (SlashCommand | AutocompleteItem)[];
	#basePath: string;
	// Intentionally separate from pi-natives cache: this cache is a local,
	// per-directory readdir fast-path for prefix completions. Global fuzzy
	// discovery continues to use native fuzzyFind + shared scan cache.
	#dirCache: Map<string, { entries: fs.Dirent[]; timestamp: number }> = new Map();
	readonly #DIR_CACHE_TTL = 2000; // 2 seconds

	constructor(
		commands: (SlashCommand | AutocompleteItem)[] = [],
		basePath: string = getProjectDir(),
		private readonly slashOptions: SlashCommandAutocompleteOptions = {},
	) {
		this.#commands = commands.toSorted((a, b) =>
			this.#commandName(a).toLowerCase().localeCompare(this.#commandName(b).toLowerCase(), "en"),
		);
		this.#basePath = basePath;
	}

	#commandName(command: SlashCommand | AutocompleteItem): string {
		return "name" in command ? command.name : command.value;
	}

	#isAvailable(command: SlashCommand | AutocompleteItem): boolean {
		return !("name" in command) || command.isAvailable?.() !== false;
	}

	#findCommand(name: string): SlashCommand | AutocompleteItem | undefined {
		return this.#commands.find(
			command =>
				this.#commandName(command) === name ||
				("caseInsensitive" in command && command.caseInsensitive && command.name === name.toLowerCase()),
		);
	}

	getSlashNameSuggestions(text: string): AutocompleteSuggestions | null {
		if (!text.startsWith("/") || /\s/.test(text)) return null;
		const prefix = text.slice(1); // Remove the "/"
		const lowerPrefix = prefix.toLowerCase();

		const exactCommand = this.#findCommand(prefix);
		const submitTyped = exactCommand && !this.#isAvailable(exactCommand);
		const usage = this.slashOptions.getUsage?.();
		const matches = this.#commands
			.filter(
				command => this.#commandName(command).toLowerCase().startsWith(lowerPrefix) && this.#isAvailable(command),
			)
			.map(command => {
				const name = this.#commandName(command);
				const exact = name.toLowerCase() === lowerPrefix;
				const unselectedEnter = submitTyped
					? "submit-typed"
					: !exact && "requiresExplicitSelection" in command && command.requiresExplicitSelection
						? "wait"
						: prefix && !exactCommand && this.slashOptions.submitUnmatchedSlashNames
							? "submit-typed"
							: undefined;
				return {
					exact,
					count: usage?.get(name) ?? 0,
					item: {
						value: name,
						label: `/${name}`,
						...(command.description ? { description: command.description } : {}),
						...(command.detail ? { detail: command.detail } : {}),
						...(unselectedEnter ? { unselectedEnter } : {}),
					} satisfies AutocompleteItem,
				};
			})
			.sort((a, b) => Number(b.exact) - Number(a.exact) || b.count - a.count)
			.map(match => match.item);

		if (matches.length === 0) return null;

		return {
			items: matches,
			prefix: text,
		};
	}

	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		signal?: AbortSignal,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		const mention = getFileMentionAtCursor(currentLine, cursorCol);
		if (mention) {
			const items = await this.#getFileMentionSuggestions(mention.prefix, signal);
			return items.length > 0 ? { items, prefix: mention.prefix } : null;
		}

		// Check for slash commands
		if (textBeforeCursor.startsWith("/")) {
			const spaceIndex = textBeforeCursor.indexOf(" ");

			if (spaceIndex === -1) {
				// No space yet - complete command names
				return this.getSlashNameSuggestions(textBeforeCursor);
			} else {
				// Space found - complete command arguments
				const commandName = textBeforeCursor.slice(1, spaceIndex); // Command without "/"
				const argumentText = textBeforeCursor.slice(spaceIndex + 1); // Text after space

				const command = this.#findCommand(commandName);
				if (
					!command ||
					!this.#isAvailable(command) ||
					!("getArgumentCompletions" in command) ||
					!command.getArgumentCompletions
				) {
					return null; // No argument completion for this command
				}

				const argumentSuggestions = await command.getArgumentCompletions(argumentText, signal);
				if (signal?.aborted || !this.#isAvailable(command) || !argumentSuggestions?.length) {
					return null;
				}

				return {
					items: argumentSuggestions,
					prefix: argumentText,
				};
			}
		}

		// Check for file paths - triggered by Tab or if we detect a path pattern
		const pathMatch = this.#extractPathPrefix(textBeforeCursor, false);

		if (pathMatch !== null) {
			const suggestions = await this.#getFileSuggestions(pathMatch);
			if (suggestions.length === 0) return null;

			// Check if we have an exact match that is a directory
			// In that case, we might want to return suggestions for the directory content instead
			// But only if the prefix ends with /
			if (suggestions.length === 1 && suggestions[0]?.value === pathMatch && !pathMatch.endsWith("/")) {
				// Exact match found (e.g. user typed "src" and "src/" is the only match)
				// We still return it so user can select it and add /
				return {
					items: suggestions,
					prefix: pathMatch,
				};
			}

			return {
				items: suggestions,
				prefix: pathMatch,
			};
		}

		return null;
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number } {
		const currentLine = lines[cursorLine] || "";
		const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
		const afterCursor = currentLine.slice(cursorCol);

		// Check if we're completing a slash command (prefix starts with "/" but NOT a file path)
		// Slash commands are at the start of the line and don't contain path separators after the first /
		const isSlashCommand = prefix.startsWith("/") && beforePrefix.trim() === "" && !prefix.slice(1).includes("/");
		if (isSlashCommand) {
			// This is a command name completion
			const suffix = afterCursor.replace(/^\S*/, "");
			const separator = /^\s/.test(suffix) ? "" : " ";
			const newLine = `${beforePrefix}/${item.value}${separator}${suffix}`;
			const newLines = [...lines];
			newLines[cursorLine] = newLine;

			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforePrefix.length + item.value.length + 2, // +2 for "/" and space
			};
		}

		// Check if we're completing a file attachment (prefix starts with "@")
		if (prefix.startsWith("@")) {
			const mention = getFileMentionAtCursor(currentLine, cursorCol);
			if (mention?.prefix !== prefix) return { lines, cursorLine, cursorCol };

			const afterMention = currentLine.slice(mention.end);
			const isDirectory = isDirectoryCompletionValue(item.value);
			const suffix = isDirectory || /^[\t ]/.test(afterMention) ? "" : " ";
			const newLines = [...lines];
			newLines[cursorLine] = beforePrefix + item.value + suffix + afterMention;
			return {
				lines: newLines,
				cursorLine,
				cursorCol: mention.start + item.value.length + (isDirectory ? 0 : 1),
			};
		}

		// Check if we're in a slash command context (beforePrefix contains "/command ")
		const textBeforeCursor = currentLine.slice(0, cursorCol);
		if (textBeforeCursor.includes("/") && textBeforeCursor.includes(" ")) {
			// This is likely a command argument completion
			const newLine = beforePrefix + item.value + afterCursor;
			const newLines = [...lines];
			newLines[cursorLine] = newLine;

			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforePrefix.length + item.value.length,
			};
		}

		// For file paths, complete the path
		const newLine = beforePrefix + item.value + afterCursor;
		const newLines = [...lines];
		newLines[cursorLine] = newLine;

		return {
			lines: newLines,
			cursorLine,
			cursorCol: beforePrefix.length + item.value.length,
		};
	}

	// Extract a path-like prefix from the text before cursor
	#extractPathPrefix(text: string, forceExtract: boolean = false): string | null {
		const quotedPrefix = extractQuotedPrefix(text);
		if (quotedPrefix) {
			return quotedPrefix;
		}

		const lastDelimiterIndex = findLastDelimiter(text);
		const pathPrefix = lastDelimiterIndex === -1 ? text : text.slice(lastDelimiterIndex + 1);

		// For forced extraction (Tab key), always return something
		if (forceExtract) {
			return pathPrefix;
		}

		// For natural triggers, return if it looks like a path, ends with /, starts with ~/, .
		// Only return empty string if the text looks like it's starting a path context
		if (pathPrefix.includes("/") || pathPrefix.startsWith(".") || pathPrefix.startsWith("~/")) {
			return pathPrefix;
		}

		// Return empty string only after a space (not for completely empty text)
		// Empty text should not trigger file suggestions - that's for forced Tab completion
		if (pathPrefix === "" && text.endsWith(" ")) {
			return pathPrefix;
		}

		return null;
	}

	// Expand home directory (~/) to actual home path
	#expandHomePath(filePath: string): string {
		if (filePath.startsWith("~/")) {
			const expandedPath = path.join(os.homedir(), filePath.slice(2));
			// Preserve trailing slash if original path had one
			return filePath.endsWith("/") && !expandedPath.endsWith("/") ? `${expandedPath}/` : expandedPath;
		} else if (filePath === "~") {
			return os.homedir();
		}
		return filePath;
	}

	async #getFileMentionSuggestions(prefix: string, signal?: AbortSignal): Promise<AutocompleteItem[]> {
		const { rawPrefix, isQuotedPrefix } = parsePathPrefix(prefix);
		if (signal?.aborted) return [];
		const hasParent = rawPrefix.includes("/");
		if (hasParent || rawPrefix === "" || rawPrefix === "~") {
			const direct = await this.#getFileSuggestions(prefix, signal);
			if (
				direct.length ||
				rawPrefix.endsWith("/") ||
				rawPrefix.startsWith("~/") ||
				path.isAbsolute(rawPrefix) ||
				!hasParent ||
				signal?.aborted
			) {
				return direct;
			}
		}

		const fuzzy = await this.#getFuzzyFileSuggestions(rawPrefix, { isQuotedPrefix, signal });
		if (fuzzy.length || hasParent || signal?.aborted) return fuzzy;
		return this.#getFileSuggestions(prefix, signal);
	}

	async #getCachedDirEntries(searchDir: string): Promise<fs.Dirent[]> {
		const now = Date.now();
		const cached = this.#dirCache.get(searchDir);

		if (cached && now - cached.timestamp < this.#DIR_CACHE_TTL) {
			return cached.entries;
		}

		const entries = await fs.promises.readdir(searchDir, { withFileTypes: true });
		this.#dirCache.set(searchDir, { entries, timestamp: now });

		if (this.#dirCache.size > 100) {
			const sortedKeys = [...this.#dirCache.entries()]
				.sort((a, b) => a[1].timestamp - b[1].timestamp)
				.slice(0, 50)
				.map(([key]) => key);
			for (const key of sortedKeys) {
				this.#dirCache.delete(key);
			}
		}

		return entries;
	}

	invalidateDirCache(dir?: string): void {
		if (dir) {
			this.#dirCache.delete(dir);
		} else {
			this.#dirCache.clear();
		}
	}

	// Get file/directory suggestions for a given path prefix
	async #getFileSuggestions(prefix: string, signal?: AbortSignal): Promise<AutocompleteItem[]> {
		try {
			let searchDir: string;
			let searchPrefix: string;
			const { rawPrefix, isAtPrefix, isQuotedPrefix } = parsePathPrefix(prefix);
			let expandedPrefix = rawPrefix;

			// Handle home directory expansion
			if (expandedPrefix.startsWith("~")) {
				expandedPrefix = this.#expandHomePath(expandedPrefix);
			}

			const isRootPrefix =
				rawPrefix === "" ||
				rawPrefix === "./" ||
				rawPrefix === "../" ||
				rawPrefix === "~" ||
				rawPrefix === "~/" ||
				rawPrefix === "/" ||
				(isAtPrefix && rawPrefix === "");

			if (isRootPrefix) {
				// Complete from specified position
				if (rawPrefix.startsWith("~") || expandedPrefix.startsWith("/")) {
					searchDir = expandedPrefix;
				} else {
					searchDir = path.join(this.#basePath, expandedPrefix);
				}
				searchPrefix = "";
			} else if (rawPrefix.endsWith("/")) {
				// If prefix ends with /, show contents of that directory
				if (rawPrefix.startsWith("~") || expandedPrefix.startsWith("/")) {
					searchDir = expandedPrefix;
				} else {
					searchDir = path.join(this.#basePath, expandedPrefix);
				}
				searchPrefix = "";
			} else {
				// Split into directory and file prefix
				const dir = path.dirname(expandedPrefix);
				const file = path.basename(expandedPrefix);
				if (rawPrefix.startsWith("~") || expandedPrefix.startsWith("/")) {
					searchDir = dir;
				} else {
					searchDir = path.join(this.#basePath, dir);
				}
				searchPrefix = file;
			}

			const entries = await this.#getCachedDirEntries(searchDir);
			const suggestions: AutocompleteItem[] = [];

			for (const entry of entries) {
				if (signal?.aborted) return [];
				if (!entry.name.toLowerCase().startsWith(searchPrefix.toLowerCase())) {
					continue;
				}
				// Skip .git directory
				if (entry.name === ".git") {
					continue;
				}

				// Check if entry is a directory (or a symlink pointing to a directory)
				let isDirectory = entry.isDirectory();
				if (!isDirectory && entry.isSymbolicLink()) {
					try {
						const fullPath = path.join(searchDir, entry.name);
						isDirectory = (await fs.promises.stat(fullPath)).isDirectory();
					} catch {
						// Broken symlink, file deleted between readdir and stat, or permission error
						continue;
					}
				}

				let relativePath: string;
				const name = entry.name;
				const displayPrefix = rawPrefix;

				if (displayPrefix.endsWith("/")) {
					// If prefix ends with /, append entry to the prefix
					relativePath = displayPrefix + name;
				} else if (displayPrefix.includes("/")) {
					// Preserve ~/ format for home directory paths
					if (displayPrefix.startsWith("~/")) {
						const homeRelativeDir = displayPrefix.slice(2); // Remove ~/
						const dir = path.dirname(homeRelativeDir);
						relativePath = `~/${dir === "." ? name : path.join(dir, name)}`;
					} else if (displayPrefix.startsWith("/")) {
						// Absolute path - construct properly
						const dir = path.dirname(displayPrefix);
						if (dir === "/") {
							relativePath = `/${name}`;
						} else {
							relativePath = `${dir}/${name}`;
						}
					} else {
						relativePath = path.join(path.dirname(displayPrefix), name);
						if (displayPrefix.startsWith("./") && !relativePath.startsWith("./")) {
							relativePath = `./${relativePath}`;
						}
					}
				} else {
					// For standalone entries, preserve ~/ if original prefix was ~/
					if (displayPrefix.startsWith("~")) {
						relativePath = `~/${name}`;
					} else {
						relativePath = name;
					}
				}

				const pathValue = isDirectory ? `${relativePath}/` : relativePath;
				const value = buildCompletionValue(pathValue, {
					isDirectory,
					isAtPrefix,
					isQuotedPrefix,
				});

				suggestions.push({
					value,
					label: name + (isDirectory ? "/" : ""),
				});
			}

			// Sort directories first, then alphabetically
			suggestions.sort((a, b) => {
				const aIsDir = a.value.endsWith("/");
				const bIsDir = b.value.endsWith("/");
				if (aIsDir && !bIsDir) return -1;
				if (!aIsDir && bIsDir) return 1;
				return a.label.localeCompare(b.label);
			});

			return suggestions;
		} catch {
			// Directory doesn't exist or not accessible
			return [];
		}
	}

	async #getFuzzyFileSuggestions(
		query: string,
		options: { isQuotedPrefix: boolean; signal?: AbortSignal },
	): Promise<AutocompleteItem[]> {
		try {
			const split = query.lastIndexOf("/") + 1;
			const displayBase = query.slice(0, split);
			const searchPath = path.resolve(this.#basePath, displayBase);
			const fuzzyQuery = query.slice(split);
			const result = await fuzzyFind(buildAutocompleteFuzzyDiscoveryProfile(fuzzyQuery, searchPath, options.signal));
			if (options.signal?.aborted) return [];
			const lowerQuery = fuzzyQuery.toLowerCase();
			const filteredMatches = result.matches.filter(entry => {
				const p = entry.path.endsWith("/") ? entry.path.slice(0, -1) : entry.path;
				const normalized = p.replaceAll("\\", "/");
				if (/(^|\/)\.git(\/|$)/.test(normalized)) {
					return false;
				}
				return lowerQuery.length === 0 || fuzzyMatch(lowerQuery, normalized.toLowerCase());
			});
			const topEntries = filteredMatches.slice(0, 20);
			const basenameCounts = new Map<string, number>();
			for (const entry of topEntries) {
				const name = path.basename(entry.path);
				basenameCounts.set(name, (basenameCounts.get(name) ?? 0) + 1);
			}
			const suggestions: AutocompleteItem[] = [];
			for (const { path: entryPath, isDirectory } of topEntries) {
				const pathWithoutSlash = entryPath.endsWith("/") ? entryPath.slice(0, -1) : entryPath;
				const displayPath = displayBase + pathWithoutSlash;
				const entryName = path.basename(pathWithoutSlash);
				const showParent = path.dirname(pathWithoutSlash) !== "." || (basenameCounts.get(entryName) ?? 0) > 1;
				const completionPath = isDirectory ? `${displayPath}/` : displayPath;
				const value = buildCompletionValue(completionPath, {
					isDirectory,
					isAtPrefix: true,
					isQuotedPrefix: options.isQuotedPrefix,
				});
				suggestions.push({
					value,
					label: entryName + (isDirectory ? "/" : ""),
					...(showParent && { description: path.dirname(displayPath) }),
				});
			}
			return suggestions;
		} catch {
			return [];
		}
	}

	// Force file completion (called on Tab key) - always returns suggestions
	async getForceFileSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		if (getFileMentionAtCursor(currentLine, cursorCol)) {
			return this.getSuggestions(lines, cursorLine, cursorCol);
		}

		// Don't trigger if we're typing a slash command at the start of the line
		if (textBeforeCursor.trim().startsWith("/") && !textBeforeCursor.trim().includes(" ")) {
			return null;
		}

		// Force extract path prefix - this will always return something
		const pathMatch = this.#extractPathPrefix(textBeforeCursor, true);
		if (pathMatch !== null) {
			const suggestions = await this.#getFileSuggestions(pathMatch);
			if (suggestions.length === 0) return null;

			return {
				items: suggestions,
				prefix: pathMatch,
			};
		}

		return null;
	}

	// Check if we should trigger file completion (called on Tab key)
	shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		// Don't trigger if we're typing a slash command at the start of the line
		if (textBeforeCursor.trim().startsWith("/") && !textBeforeCursor.trim().includes(" ")) {
			return false;
		}

		return true;
	}

	/** Get inline hint text for slash commands with subcommand hints */
	getInlineHint(lines: string[], cursorLine: number, cursorCol: number): string | null {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		if (!textBeforeCursor.startsWith("/")) return null;

		const spaceIndex = textBeforeCursor.indexOf(" ");
		if (spaceIndex === -1) return null;

		const commandName = textBeforeCursor.slice(1, spaceIndex);
		const argumentText = textBeforeCursor.slice(spaceIndex + 1);

		const command = this.#findCommand(commandName);

		if (!command || !this.#isAvailable(command) || !("getInlineHint" in command) || !command.getInlineHint) {
			return null;
		}

		return command.getInlineHint(argumentText);
	}
}
