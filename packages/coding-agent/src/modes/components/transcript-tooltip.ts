import { extractSegments, TERMINAL, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { terminalWebHyperlink } from "../../tui/hyperlink";
import { bgAnsi, fgAnsi, type ThemeColor, theme } from "../theme/theme";

export interface TranscriptTooltip {
	above?: boolean;
	style?: "uptime-day";
	lines: { text: string; tone?: ThemeColor; href?: string; heading?: true }[];
}

export interface PaintedTooltip {
	top: number;
	left: number;
	width: number;
	lines: string[];
	pointer?: { row: number; col: number; text: string };
}

export function placeTranscriptTooltip(
	tooltip: TranscriptTooltip,
	anchor: { row: number; start: number; end: number },
	width: number,
	height: number,
	mouse?: { row: number; col: number },
): PaintedTooltip | undefined {
	const uptimeDay = tooltip.style === "uptime-day";
	const panelWidth = Math.min(
		width,
		uptimeDay
			? 52
			: Math.min(tooltip.above ? 54 : 62, Math.max(12, ...tooltip.lines.map(line => visibleWidth(line.text) + 4))),
	);
	if (panelWidth < 6) return;
	const padding = " ".repeat(uptimeDay && panelWidth >= 38 ? 4 : 1);
	const interior = panelWidth - 2 * (padding.length + 1);
	const paragraphs = tooltip.lines.map(item => wrapTextWithAnsi(item.text, interior).map(text => ({ ...item, text })));
	const body = paragraphs.flat();
	const above = anchor.row;
	const below = height - anchor.row - 1;
	const wanted = body.length + 2;
	const placeAbove = tooltip.above
		? above >= wanted || (above >= below && below < wanted)
		: below < wanted && above > below;
	const space = placeAbove ? above : below;
	if (space < 3) return;
	// Keep the date and status visible when there is limited room for the popup.
	const showPointer = uptimeDay && space > wanted;
	const room = space - Number(showPointer);
	const spaced = uptimeDay && room >= wanted + paragraphs.length - 1;
	const visible = (
		spaced ? paragraphs.flatMap((part, index) => (index ? [{ text: "" }, ...part] : part)) : body
	).slice(0, room - 2);
	const left = Math.max(0, Math.min(width - panelWidth, Math.floor((anchor.start + anchor.end - panelWidth) / 2)));
	const top =
		(placeAbove ? anchor.row - visible.length - 2 : anchor.row + 1) + (placeAbove ? -1 : 1) * Number(showPointer);
	const start = left + padding.length + 1;
	const hovered = mouse && visible[mouse.row - top - 1];
	const activeHref =
		hovered?.href && mouse && mouse.col >= start && mouse.col < start + visibleWidth(hovered.text)
			? hovered.href
			: undefined;
	const anchorCol = Math.floor((anchor.start + anchor.end) / 2);
	const point = Math.max(0, Math.min(panelWidth - 3, anchorCol - left - 1));
	const mode = theme.getColorMode();
	const palette = uptimeDay && {
		background: bgAnsi("#ffffff", mode),
		border: fgAnsi("#eff1f7", mode),
		text: fgAnsi("#0f1e57", mode),
		muted: fgAnsi("#a0a7c2", mode),
	};
	const panel = (text: string) => (palette ? `${palette.background}${text}\x1b[49m` : theme.bg("toolPendingBg", text));
	const edge = (text: string) => (palette ? `${palette.border}${text}\x1b[39m` : theme.fg("muted", text));
	const pointer = showPointer
		? { row: anchor.row + (placeAbove ? -1 : 1), col: anchorCol, text: edge(placeAbove ? "▼" : "▲") }
		: undefined;
	const border = (start: string, end: string, stem?: string) => {
		if (!stem) return panel(edge(start + "─".repeat(panelWidth - 2) + end));
		const leftEdge = start + "─".repeat(point);
		const rightEdge = "─".repeat(panelWidth - 3 - point) + end;
		return panel(edge(leftEdge + stem + rightEdge));
	};
	const lines = [border("╭", "╮", placeAbove || uptimeDay ? undefined : "┴")];
	const rail = edge("│");
	for (const item of visible) {
		const text = item.text;
		const length = visibleWidth(text);
		const underline = item.href && (!uptimeDay || item.href === activeHref);
		const label = underline ? theme.underline(text) : item.heading ? theme.bold(text) : text;
		const colored = palette
			? `${item.tone === "muted" ? palette.muted : palette.text}${label}\x1b[39m`
			: theme.fg(item.tone ?? "text", label);
		const content = item.href && length ? terminalWebHyperlink(item.href, colored) : colored;
		lines.push(panel(rail + padding + content + " ".repeat(Math.max(0, interior - length)) + padding + rail));
	}
	lines.push(border("╰", "╯", placeAbove && !uptimeDay ? "┬" : undefined));
	return { top, left, width: panelWidth, lines, pointer };
}

const reset = "\x1b]8;;\x1b\\\x1b[0m";

/** The transcript retains its original layout and selection text. */
export function paintTranscriptTooltip(lines: string[], popup: PaintedTooltip, width: number): string[] {
	if (lines.slice(popup.top, popup.top + popup.lines.length).some(line => TERMINAL.isImageLine(line))) return lines;
	const result = [...lines];
	const overlay = (row: number, left: number, right: number, line: string) => {
		const base = result[row];
		if (base === undefined || TERMINAL.isImageLine(base)) return;
		const { before, beforeWidth, after } = extractSegments(base, left, right, width - right, true);
		result[row] = truncateToWidth(
			before + " ".repeat(Math.max(0, left - beforeWidth)) + reset + line + reset + after,
			width,
		);
	};
	for (const [index, line] of popup.lines.entries()) {
		overlay(popup.top + index, popup.left, popup.left + popup.width, line);
	}
	const { pointer } = popup;
	if (pointer) overlay(pointer.row, pointer.col, pointer.col + 1, pointer.text);
	return result;
}
