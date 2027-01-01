import { ABLITERATION_FLASH_MODEL, type Context, type Model } from "@f5-sales-demo/pi-ai";
import { prompt } from "@f5-sales-demo/pi-utils";
import summaryTemplate from "../prompts/system/inventory-fact-summary.md" with { type: "text" };
import { apiFields, parseApiJson } from "../tools/xcsh-api-presentation";
import { joinInventorySections } from "./inventory-resource-document";

export interface InventoryAnalysis {
	resourceLabel: string;
	prepare: () => Context;
	render: (output: string) => string | undefined;
	fallback?: () => string;
}

export type AnalyzeInventory = (analysis: InventoryAnalysis, signal: AbortSignal) => Promise<string | undefined>;

export function inventoryAnalysisMaxTokens(
	analysis: Pick<InventoryAnalysis, "resourceLabel">,
	model: Pick<Model, "api" | "provider" | "id" | "reasoning" | "maxTokens">,
): number {
	if (analysis.resourceLabel !== "Origin Pool" || !model.reasoning) return 540;
	// These utility routes share the completion budget between reasoning and the JSON answer.
	const sharesBudget =
		model.api === "google-vertex" ||
		(model.api === "openai-completions" &&
			model.provider === "abliteration" &&
			model.id === ABLITERATION_FLASH_MODEL);
	return sharesBudget ? Math.min(2048, model.maxTokens) : 540;
}

export function inventoryReportText(markdown: string): string {
	// The sidebar displays labels. Console destinations are transport metadata.
	return markdown.replace(/\[((?:\\.|[^\]\\\n])+)\]\(<https:\/\/[^\n>]+>\)/gu, "$1");
}

export async function analyzeInventoryFacts(
	resourceLabel: string,
	facts: Readonly<Record<string, string>>,
	coverage: string,
	analyze: AnalyzeInventory,
	checkCurrent: () => void,
	signal: AbortSignal,
) {
	const keys = Object.keys(facts);
	const render = (order: readonly string[]) => joinInventorySections([...order.map(id => `- ${facts[id]}`), coverage]);
	const fallback = () => render(keys);
	checkCurrent();
	signal.throwIfAborted();
	const summarize = async () =>
		analyze(
			{
				resourceLabel,
				prepare: () => ({
					systemPrompt: prompt.render(summaryTemplate),
					messages: [{ role: "user", content: JSON.stringify(facts), timestamp: Date.now() }],
				}),
				render: output => {
					const parsed = apiFields(parseApiJson(output));
					const order = parsed?.order;
					const valid =
						Array.isArray(order) &&
						order.length > 0 &&
						order.length <= 3 &&
						new Set(order).size === order.length &&
						order.every(id => typeof id === "string" && Object.hasOwn(facts, id));
					return render(valid ? order : keys);
				},
				fallback,
			},
			signal,
		);
	const summary = await summarize().catch(() => undefined);
	checkCurrent();
	signal.throwIfAborted();
	return summary ?? fallback();
}
