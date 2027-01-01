import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { padding, sliceByColumn, truncateToWidth, visibleWidth } from "@f5-sales-demo/pi-tui";
import { TERMINAL } from "@f5-sales-demo/pi-tui/terminal-capabilities";
import { parseBrowserScreenshotHref } from "../../services/browser-screenshots";
import { theme } from "../theme/theme";

export interface SourceRange {
	start: number;
	end: number;
	column?: number;
}

/** Bound to the inventory report that displayed the name. Never resolved from a URL. */
export interface InventoryResourceTarget {
	kind: "resource";
	context?: string;
	tenant?: string;
	resourceType?: string;
	route?: string;
	rowKey?: string;
	resourceLabel: string;
	namespace?: string | null;
	/** Originating collection scope for an OpenAPI row whose file owner may differ. */
	collectionNamespace?: string;
	name: string;
	report: string;
	row: number;
}

export interface InventoryResourceDocument {
	markdown: string;
	consoleLinks?: ReadonlySet<string>;
	analyze?(signal: AbortSignal): Promise<string | undefined>;
}

export type ReaderDestination =
	| { kind: "file"; path: string; range?: SourceRange }
	| { kind: "artifact"; id: string; session?: string }
	| { kind: "web"; url: string };

function decode(value: string): string | undefined {
	try {
		const decoded = decodeURIComponent(value);
		return /[\p{Cc}\p{Bidi_Control}]/u.test(decoded) ? undefined : decoded;
	} catch {
		return undefined;
	}
}

export function resolveReaderDestination(href: string, cwd: string): ReaderDestination | undefined {
	if (!href || href.length > 8192 || decode(href) === undefined) return;
	if (/^https?:\/\//i.test(href)) {
		if (URL.canParse(href)) return { kind: "web", url: new URL(href).href };
		return;
	}
	if (href.startsWith("artifact:")) {
		const match = /^artifact:\/\/(\d+)(?:\?session=([^&#]+))?$/.exec(href);
		if (match) return { kind: "artifact", id: match[1]!, session: match[2] && decode(match[2]) };
		return;
	}

	const location = /#L(\d+)(?:-L?(\d+))?$/i.exec(href);
	const suffix = location ?? /(?<!:):(\d+)(?::(\d+))?$/.exec(href);
	const target = suffix ? href.slice(0, suffix.index) : href;
	if (!target || /^(?:[?#]|\/\/)/.test(target) || /[?#]/.test(target)) return;
	let file: string;
	if (/^file:\//i.test(target)) {
		try {
			const url = new URL(target);
			if (url.hostname && url.hostname !== "localhost") return;
			file = fileURLToPath(url);
		} catch {
			return;
		}
	} else {
		if (/^[a-z][a-z\d+.-]*:/i.test(target) && !path.isAbsolute(target)) return;
		file = path.resolve(cwd, decode(target)!);
	}
	const start = Number(suffix?.[1]);
	const end = location?.[2] ? Number(location[2]) : start;
	const column = !location && suffix?.[2] ? Number(suffix[2]) : undefined;
	if (
		suffix &&
		(!Number.isSafeInteger(start) ||
			start < 1 ||
			!Number.isSafeInteger(end) ||
			end < start ||
			(column !== undefined && (!Number.isSafeInteger(column) || column < 1)))
	)
		return;
	return { kind: "file", path: file, range: suffix ? { start, end, column } : undefined };
}

export function isReaderLink(href: string): boolean {
	return parseBrowserScreenshotHref(href) !== undefined || resolveReaderDestination(href, "/") !== undefined;
}

/** Keep the transient URL in the painted frame, outside the searchable transcript. */
export function paintLinkDestination(lines: string[], row: number, width: number, destination: string): void {
	if (lines.length < 2 || width < 6) return;
	const hint = theme.fg("accent", truncateToWidth(` ${destination} `, width));
	const trailing = width - visibleWidth(hint);
	const target = row < lines.length - 1 ? row + 1 : row - 1;
	const line = lines[target] ?? "";
	// Graphics rows carry cursor movement as well as image bytes. They cannot be
	// sliced and repainted as text without shifting the rows below them.
	if (TERMINAL.isImageLine(line)) return;
	const prefix = sliceByColumn(line, 0, trailing, true);
	lines[target] = prefix + padding(trailing - visibleWidth(prefix)) + hint;
}
