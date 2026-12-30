import type { Context } from "@f5-sales-demo/pi-ai";
import { prompt } from "@f5-sales-demo/pi-utils";
import summaryTemplate from "../prompts/system/health-check-summary.md" with { type: "text" };
import { apiFields, parseApiJson } from "../tools/xcsh-api-presentation";
import { inventoryReportText } from "./inventory-analysis";
import type { InventoryDependencyEvidence } from "./inventory-dependency-presentation";
import { inventoryResourceDocument, joinInventorySections } from "./inventory-resource-document";

const systemPrompt = prompt.render(summaryTemplate);

export interface HealthCheckAnalysisEvidence {
	dependencies?: InventoryDependencyEvidence;
	probeSettings?: Record<string, string>;
	probeReports?: { partial: boolean; siteCounts: Record<string, number>; failureReasons?: readonly string[] };
	localStatusSites?: {
		reportingSites: number;
		checkedSites: number;
		unavailableSites: number;
		conditionSiteCounts: { condition: string; result: string; sites: number }[];
	};
}

const list = new Intl.ListFormat("en");

function probeResultText(probes: HealthCheckAnalysisEvidence["probeReports"]): string | undefined {
	if (!probes) return;
	const counts = Object.entries(probes.siteCounts).map(([status, count]) => count + " " + status);
	if (!counts.length && !probes.partial) return;
	const passing = probes.siteCounts.passing;
	const outcomes =
		counts.length === 1 && passing
			? passing + (passing === 1 ? " reporting site passed." : " reporting sites passed.")
			: counts.length
				? "Reporting sites included " + list.format(counts) + "."
				: "Probe outcomes could not be verified.";
	const reasons = probes.failureReasons?.length
		? "Reported failures included " + list.format(probes.failureReasons) + "."
		: undefined;
	const summary = [outcomes, reasons, probes.partial ? "Probe coverage is partial." : undefined]
		.filter(Boolean)
		.join(" ");
	return summary.length < 160 ? summary : undefined;
}

function usedByText(dependencies: HealthCheckAnalysisEvidence["dependencies"]): string | undefined {
	if (!dependencies) return;
	const counts = Object.entries(dependencies.resourceCounts).flatMap(([kind, count]) => {
		// Service policies are described through their load balancer attachments.
		if (kind === "Service Policies") return [];
		const label = count === 1 ? kind.replace(/s$/, "") : kind;
		const value = count + " " + label.toLowerCase().replace(/\b(?:http|tcp)\b/g, protocol => protocol.toUpperCase());
		return [
			kind === "Origin Pools" && count === 1 && dependencies.singleOriginPool
				? value + " (" + dependencies.singleOriginPool + ")"
				: value,
		];
	});
	if (!counts.length) return;
	const summary = "Used by " + list.format(counts) + ".";
	return summary.length < 160 ? summary : undefined;
}

function localStatusText(local: HealthCheckAnalysisEvidence["localStatusSites"]): string | undefined {
	if (!local) return;
	const { reportingSites, checkedSites, conditionSiteCounts } = local;
	const coverage = "Local Status checked " + checkedSites + " of " + reportingSites + " reporting sites.";
	if (!conditionSiteCounts.length) return coverage;
	const labels = conditionSiteCounts.map(({ condition, result, sites }) => {
		const [status, ...reasons] = result.split(" · ");
		const label = condition === "Operational" ? status : condition + " " + status;
		return { label: reasons.length ? label + " (" + reasons.join(" · ") + ")" : label, sites };
	});
	const details = labels.every(({ sites }) => sites === checkedSites)
		? "All checked sites reported " + labels.map(({ label }) => label).join(", ") + "."
		: labels.map(({ label, sites }) => sites + " " + label).join(", ") + ".";
	const summary = coverage + " " + details;
	return summary.length < 160 ? summary : undefined;
}

function singleSiteStatusText(report: string): string | undefined {
	const section = /^### Local Status · ([^\n]+)\n\n((?:\|[^\n]+\n?)+)/m.exec(report);
	if (!section) return;
	const conditions = [...section[2]!.matchAll(/^\| (Validation|Operational) \| ((?:\\.|[^|\n])+?) \|/gm)].map(
		([, type, result]) => (type === "Validation" ? type + " " + result : result!.replace(/ · (.+)$/, " ($1)")),
	);
	if (!conditions.length) return;
	const summary = section[1] + " reported " + list.format(conditions) + ".";
	return summary.length < 160 ? summary : undefined;
}

export function prepareHealthCheckAnalysis(markdown: string, evidence: HealthCheckAnalysisEvidence): Context {
	const report = inventoryReportText(markdown);
	// Ground coverage wording in reported gaps rather than a false completeness flag.
	const facts = {
		...evidence,
		probeResultText: probeResultText(evidence.probeReports),
		usedByText: usedByText(evidence.dependencies),
		localStatusText: localStatusText(evidence.localStatusSites) ?? singleSiteStatusText(report),
	};
	const content = JSON.stringify({ report, evidence: facts }, (key, value: unknown) =>
		key === "partial" && value === false ? undefined : value,
	);
	return {
		systemPrompt,
		messages: [{ role: "user", content, timestamp: Date.now() }],
	};
}

export function fallbackHealthCheckAnalysis(
	markdown: string,
	secrets: readonly string[],
	evidence: HealthCheckAnalysisEvidence,
): string {
	const { text } = inventoryResourceDocument(secrets);
	const probes = evidence.probeReports;
	const summary =
		probeResultText(probes) ??
		(Object.keys(probes?.siteCounts ?? {}).length
			? "Verified reporting-site probe outcomes are listed in the report."
			: "Site-level probe outcomes are unavailable.");
	const localStatus =
		localStatusText(evidence.localStatusSites) ?? singleSiteStatusText(inventoryReportText(markdown));
	const settings = Object.entries(evidence.probeSettings ?? {})
		.slice(0, 3)
		.map(([label, value]) => `${label}: ${value}`);
	const facts = [
		usedByText(evidence.dependencies),
		evidence.dependencies?.partial ? "Dependency coverage is partial." : undefined,
		localStatus,
		...settings,
	].flatMap(fact => {
		const safe = text(fact);
		return safe ? [`- ${safe}`] : [];
	});
	return joinInventorySections([text(summary) ?? "", facts.join("\n")]);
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
