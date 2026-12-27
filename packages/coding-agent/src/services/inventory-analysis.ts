import type { Context } from "@f5-sales-demo/pi-ai";

export interface InventoryAnalysis {
	resourceLabel: string;
	prepare: () => Context;
	render: (output: string) => string | undefined;
	fallback?: () => string;
}

export type AnalyzeInventory = (analysis: InventoryAnalysis, signal: AbortSignal) => Promise<string | undefined>;

export function inventoryReportText(markdown: string): string {
	// The sidebar displays labels. Console destinations are transport metadata.
	return markdown.replace(/\[((?:\\.|[^\]\\\n])+)\]\(<https:\/\/[^\n>]+>\)/gu, "$1");
}
