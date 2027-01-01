import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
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

export function inventoryAnalysisModelOptions(
	analysis: Pick<InventoryAnalysis, "resourceLabel">,
	model: Pick<Model, "api" | "provider" | "id" | "reasoning" | "maxTokens" | "thinking">,
) {
	const defaults = { maxTokens: 540, thinkingLevel: ThinkingLevel.Low };
	if (analysis.resourceLabel !== "Origin Pool" || !model.reasoning) return defaults;
	// Vertex counts reasoning and answer tokens against one output limit.
	if (model.api === "google-vertex") return { ...defaults, maxTokens: Math.min(2048, model.maxTokens) };
	// The Flash utility can spend even a larger allowance entirely on reasoning.
	// This structured summary already receives verified facts and has a separate grounded fallback.
	if (
		model.api === "openai-completions" &&
		model.provider === "abliteration" &&
		model.id === ABLITERATION_FLASH_MODEL &&
		model.thinking?.supportedLevels.some(level => level.effort === "none")
	)
		return { ...defaults, thinkingLevel: ThinkingLevel.Off };
	return defaults;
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
	const maxFacts = 3;
	const fallbackOrder = Object.keys(facts).slice(0, maxFacts);
	const render = (order: readonly string[]) => joinInventorySections([...order.map(id => `- ${facts[id]}`), coverage]);
	const fallback = () => render(fallbackOrder);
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
						order.length <= maxFacts &&
						new Set(order).size === order.length &&
						order.every(id => typeof id === "string" && Object.hasOwn(facts, id));
					return render(valid ? order : fallbackOrder);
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
