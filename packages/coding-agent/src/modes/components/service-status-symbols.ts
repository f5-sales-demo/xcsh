import { theme } from "../theme/theme";

export function statusColor(status: string): "success" | "warning" | "error" | "muted" {
	if (status === "operational" || status === "none") return "success";
	if (/major|critical/.test(status)) return "error";
	return status === "unknown" || !status ? "muted" : "warning";
}

export function statusGlyph(status: string): string {
	if (status === "operational" || status === "none") return theme.getSymbolPreset() === "ascii" ? "[+]" : "[✓]";
	if (/major|critical/.test(status)) return theme.status.error;
	if (/maintenance/.test(status)) return theme.status.pending;
	if (status === "unknown" || !status) return "?";
	return theme.status.warning;
}
