import { extractSegments, TERMINAL, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { type ThemeColor, theme } from "../theme/theme";

export interface TranscriptTooltip {
	above?: boolean;
	lines: { text: string; tone?: ThemeColor; href?: string; heading?: true }[];
}

export interface PaintedTooltip {
	top: number;
	left: number;
	width: number;
	lines: string[];
	links: { row: number; start: number; end: number; href: string }[];
}

export function placeTranscriptTooltip(
	tooltip: TranscriptTooltip,
	anchor: { row: number; start: number; end: number },
	width: number,
	height: number,
): PaintedTooltip | undefined {
	const panelWidth = Math.min(
		width,
		tooltip.above ? 54 : 62,
		Math.max(12, ...tooltip.lines.map(line => visibleWidth(line.text) + 4)),
	);
	if (panelWidth < 6) return;
	const interior = panelWidth - 4;
	const body = tooltip.lines.flatMap(item => wrapTextWithAnsi(item.text, interior).map(text => ({ ...item, text })));
	const above = anchor.row;
	const below = height - anchor.row - 1;
	const wanted = body.length + 2;
	const placeAbove = tooltip.above
		? above >= wanted || (above >= below && below < wanted)
		: below < wanted && above > below;
	const space = placeAbove ? above : below;
	if (space < 3) return;
	const visible = body.slice(0, space - 2);
	const left = Math.max(0, Math.min(width - panelWidth, Math.floor((anchor.start + anchor.end - panelWidth) / 2)));
	const top = placeAbove ? anchor.row - visible.length - 2 : anchor.row + 1;
	const links: PaintedTooltip["links"] = [];
	const point = Math.max(0, Math.min(panelWidth - 3, Math.floor((anchor.start + anchor.end) / 2) - left - 1));
	const border = (start: string, end: string, stem?: string) => {
		const rule = stem ? "─".repeat(point) + stem + "─".repeat(panelWidth - 3 - point) : "─".repeat(panelWidth - 2);
		return theme.bg("toolPendingBg", theme.fg("muted", start + rule + end));
	};
	const lines = [border("╭", "╮", placeAbove ? undefined : "┴")];
	for (const [index, item] of visible.entries()) {
		const text = item.text;
		const length = visibleWidth(text);
		const label = item.href ? theme.underline(text) : item.heading ? theme.bold(text) : text;
		const border = theme.fg("muted", "│");
		lines.push(
			theme.bg(
				"toolPendingBg",
				`${border} ${theme.fg(item.tone ?? "text", label)}${" ".repeat(Math.max(0, interior - length))} ${border}`,
			),
		);
		if (item.href && length)
			links.push({ row: top + 1 + index, start: left + 2, end: left + 2 + length, href: item.href });
	}
	lines.push(border("╰", "╯", placeAbove ? "┬" : undefined));
	return { top, left, width: panelWidth, lines, links };
}

const reset = "\x1b]8;;\x1b\\\x1b[0m";

/** The transcript retains its original layout and selection text. */
export function paintTranscriptTooltip(lines: string[], popup: PaintedTooltip, width: number): string[] {
	if (lines.slice(popup.top, popup.top + popup.lines.length).some(line => TERMINAL.isImageLine(line))) return lines;
	const result = [...lines];
	const right = popup.left + popup.width;
	for (const [index, line] of popup.lines.entries()) {
		const row = popup.top + index;
		const base = result[row];
		if (base === undefined) continue;
		const { before, beforeWidth, after } = extractSegments(base, popup.left, right, width - right, true);
		result[row] = truncateToWidth(
			before + " ".repeat(Math.max(0, popup.left - beforeWidth)) + reset + line + reset + after,
			width,
		);
	}
	return result;
}
