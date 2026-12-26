import type { Context } from "@f5-sales-demo/pi-ai";
import { prompt } from "@f5-sales-demo/pi-utils";
import summaryTemplate from "../prompts/system/health-check-summary.md" with { type: "text" };
import { apiFields, parseApiJson } from "../tools/xcsh-api-presentation";
import type { InventoryDependencyEvidence } from "./inventory-dependency-presentation";
import { inventoryResourceDocument, joinInventorySections } from "./inventory-resource-document";

const systemPrompt = prompt.render(summaryTemplate);

export interface HealthCheckAnalysisEvidence {
	dependencies?: InventoryDependencyEvidence;
	probeSettings?: Record<string, string>;
	probeReports?: { partial: boolean; siteCounts: Record<string, number> };
	localStatusSites?: {
		reportingSites: number;
		checkedSites: number;
		unavailableSites: number;
		conditionSiteCounts: { condition: string; result: string; sites: number }[];
	};
}

function localStatusText(local: HealthCheckAnalysisEvidence["localStatusSites"]): string | undefined {
	if (!local) return;
	const { reportingSites, checkedSites, conditionSiteCounts } = local;
	const coverage = "Local Status checked " + checkedSites + " of " + reportingSites + " reporting sites.";
	if (!conditionSiteCounts.length) return coverage;
	const labels = conditionSiteCounts.map(({ condition, result, sites }) => {
		const [status, reason] = result.split(" · ", 2);
		const label = condition === "Operational" ? status : condition + " " + status;
		return { label: reason ? label + " (" + reason + ")" : label, sites };
	});
	const details = labels.every(({ sites }) => sites === checkedSites)
		? "All checked sites reported " + labels.map(({ label }) => label).join(", ") + "."
		: labels.map(({ label, sites }) => sites + " " + label).join(", ") + ".";
	const summary = coverage + " " + details;
	return summary.length < 160 ? summary : undefined;
}

export function prepareHealthCheckAnalysis(markdown: string, evidence: HealthCheckAnalysisEvidence): Context {
	// The sidebar displays labels. Console destinations are transport metadata.
	const report = markdown.replace(/\[((?:\\.|[^\]\\\n])+)\]\(<https:\/\/[^\n>]+>\)/gu, "$1");
	// Ground coverage wording in reported gaps rather than a false completeness flag.
	const facts = { ...evidence, localStatusText: localStatusText(evidence.localStatusSites) };
	const content = JSON.stringify({ report, evidence: facts }, (key, value: unknown) =>
		key === "partial" && value === false ? undefined : value,
	);
	return {
		systemPrompt,
		messages: [{ role: "user", content, timestamp: Date.now() }],
	};
}

export function renderHealthCheckAnalysis(
	output: string,
	secrets: readonly string[],
	evidence: HealthCheckAnalysisEvidence,
): string | undefined {
	const json = output.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i, "$1");
	const answer = apiFields(parseApiJson(json));
	const { text } = inventoryResourceDocument(secrets);
	const field = (value: unknown) => (typeof value === "string" ? text(value) : undefined);
	const summary = field(answer?.summary);
	const dependencies = evidence.dependencies;
	const hasDependencies = Object.keys(dependencies?.resourceCounts ?? {}).length > 0;
	const usedBy = hasDependencies ? field(answer?.usedBy) : undefined;
	if (!summary || (hasDependencies && !usedBy)) return;
	const hasRelationships = Boolean(dependencies?.policyAttachments.length || dependencies?.subsetSelections.length);
	const relationships = hasRelationships ? field(answer?.relationships) : undefined;
	const usage = [usedBy, dependencies?.partial ? "Dependency coverage is partial." : undefined]
		.filter(Boolean)
		.join(" ");
	const findings = [usage, relationships, field(answer?.configuration), field(answer?.localStatus)].flatMap(finding =>
		finding ? [`- ${finding}`] : [],
	);
	return joinInventorySections([summary, findings.join("\n")]);
}
