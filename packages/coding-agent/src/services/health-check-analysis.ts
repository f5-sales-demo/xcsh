import type { Context } from "@f5-sales-demo/pi-ai";
import { prompt } from "@f5-sales-demo/pi-utils";
import summaryTemplate from "../prompts/system/health-check-summary.md" with { type: "text" };
import { apiFields, parseApiJson } from "../tools/xcsh-api-presentation";
import { inventoryResourceDocument, joinInventorySections } from "./inventory-resource-document";

const systemPrompt = prompt.render(summaryTemplate);

export function prepareHealthCheckAnalysis(markdown: string) {
	// The sidebar displays labels. Console destinations are transport metadata.
	const report = markdown.replace(/\[((?:\\.|[^\]\\\n])+)\]\(<https:\/\/[^\n>]+>\)/gu, "$1");
	// A coverage note can create a Used by section without any verified rows.
	const hasDependencies = /^### Used by\n\n\|/m.test(report);
	const context: Context = {
		systemPrompt,
		messages: [{ role: "user", content: JSON.stringify({ report, hasDependencies }), timestamp: Date.now() }],
	};
	return { context, hasDependencies };
}

export function renderHealthCheckAnalysis(
	output: string,
	secrets: readonly string[],
	hasDependencies: boolean,
): string | undefined {
	const json = output.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i, "$1");
	const answer = apiFields(parseApiJson(json));
	const { text } = inventoryResourceDocument(secrets);
	const field = (value: unknown) => (typeof value === "string" ? text(value) : undefined);
	const summary = field(answer?.summary);
	const usedBy = hasDependencies ? field(answer?.usedBy) : undefined;
	if (!summary || (hasDependencies && !usedBy)) return;
	const findings = [usedBy, field(answer?.configuration), field(answer?.localStatus)].flatMap(finding =>
		finding ? [`- ${finding}`] : [],
	);
	return joinInventorySections([summary, findings.join("\n")]);
}
