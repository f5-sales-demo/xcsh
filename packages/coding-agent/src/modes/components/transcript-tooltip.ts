import { extractSegments, TERMINAL, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { type ThemeColor, theme } from "../theme/theme";

export interface RelatedStatusNotice {
	id: string;
	title: string;
}

export interface TranscriptTooltip {
	above?: boolean;
	style?: "uptime-day";
	showOnHover?: boolean;
	lines: { text: string; tone?: ThemeColor; notice?: RelatedStatusNotice; heading?: true; spaceBefore?: true }[];
}

export interface PaintedTooltip {
	top: number;
	left: number;
	width: number;
	lines: string[];
	pointer?: { row: number; col: number; text: string };
	notices: { row: number; start: number; end: number; notice: RelatedStatusNotice }[];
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
	const interior = panelWidth - 4;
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
	const spaces = tooltip.lines.filter(line => line.spaceBefore).length;
	const spaced = room >= wanted + spaces;
	const visible = (
		spaced
			? paragraphs.flatMap((part, index) => (tooltip.lines[index]?.spaceBefore ? [{ text: "" }, ...part] : part))
			: body
	).slice(0, room - 2);
	const left = Math.max(0, Math.min(width - panelWidth, Math.floor((anchor.start + anchor.end - panelWidth) / 2)));
	const top =
		(placeAbove ? anchor.row - visible.length - 2 : anchor.row + 1) + (placeAbove ? -1 : 1) * Number(showPointer);
	const start = left + 2;
	const hovered = mouse && visible[mouse.row - top - 1];
	const activeNotice =
		hovered?.notice && mouse && mouse.col >= start && mouse.col < start + visibleWidth(hovered.text)
			? hovered.notice.id
			: undefined;
	const anchorCol = Math.floor((anchor.start + anchor.end) / 2);
	const point = Math.max(0, Math.min(panelWidth - 3, anchorCol - left - 1));
	const panel = (text: string) => theme.bg("toolPendingBg", text);
	const edge = (text: string) => theme.fg("muted", text);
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
	const notices: PaintedTooltip["notices"] = [];
	const rail = edge("│");
	for (const [index, item] of visible.entries()) {
		const text = item.text;
		const length = visibleWidth(text);
		const underline = item.notice && item.notice.id === activeNotice;
		const label = underline ? theme.underline(text) : item.heading ? theme.bold(text) : text;
		const colored = theme.fg(item.notice ? "mdLink" : (item.tone ?? "text"), label);
		lines.push(panel(`${rail} ${colored}${" ".repeat(Math.max(0, interior - length))} ${rail}`));
		if (item.notice && length)
			notices.push({ row: top + 1 + index, start, end: start + length, notice: item.notice });
	}
	lines.push(border("╰", "╯", placeAbove && !uptimeDay ? "┬" : undefined));
	return { top, left, width: panelWidth, lines, pointer, notices };
}

const reset = "\x1b]8;;\x1b\\\x1b[0m";

/** The transcript retains its original layout and selection text. */
export function paintTranscriptOverlay(
	lines: string[],
	popup: Omit<PaintedTooltip, "notices">,
	width: number,
): string[] {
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
