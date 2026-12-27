import type { Context } from "@f5-sales-demo/pi-ai";
import { prompt } from "@f5-sales-demo/pi-utils";
import summaryTemplate from "../prompts/system/origin-pool-summary.md" with { type: "text" };
import { apiFields, parseApiJson } from "../tools/xcsh-api-presentation";
import { inventoryReportText } from "./inventory-analysis";
import type { InventoryDependencyEvidence } from "./inventory-dependency-presentation";
import {
	type InventoryValueRows,
	inventoryResourceDocument,
	joinInventorySections,
} from "./inventory-resource-document";

export interface OriginPoolProbeEvidence {
	check: string;
	siteCounts: Record<string, number>;
	failureReasons: readonly string[];
	settings?: InventoryValueRows;
}

export interface OriginPoolEndpointEvidence {
	name: string;
	configuration: InventoryValueRows;
	reportingSites: number;
	partial: boolean;
	probes: OriginPoolProbeEvidence[];
}

export interface OriginPoolConditionEvidence {
	kind: "Endpoint" | "Cluster";
	name: string;
	reports: string[];
}

export interface OriginPoolAnalysisEvidence {
	pool: string;
	configuration: Record<string, string | number | boolean | undefined>;
	dependencies?: InventoryDependencyEvidence;
	children: Record<"endpoints" | "clusters", { verified: string[]; partial: boolean }>;
	endpoints: OriginPoolEndpointEvidence[];
	conditions: OriginPoolConditionEvidence[];
}

const systemPrompt = prompt.render(summaryTemplate);
const list = new Intl.ListFormat("en");

export function prepareOriginPoolAnalysis(markdown: string, evidence: OriginPoolAnalysisEvidence): Context {
	return {
		systemPrompt,
		messages: [
			{
				role: "user",
				content: JSON.stringify({ report: inventoryReportText(markdown), evidence }),
				timestamp: Date.now(),
			},
		],
	};
}

export function renderOriginPoolAnalysis(
	output: string,
	evidence: OriginPoolAnalysisEvidence,
	secrets: readonly string[],
): string {
	const json = output.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i, "$1");
	const answer = apiFields(parseApiJson(json));
	const prose =
		answer &&
		Object.keys(answer).length === 2 &&
		typeof answer.relationships === "string" &&
		typeof answer.configuration === "string"
			? answer
			: undefined;
	const { text } = inventoryResourceDocument(secrets, undefined, 240);
	const outcomes = evidence.endpoints.flatMap(({ name, reportingSites, partial, probes }) => {
		const coverage = partial ? " Site reporting coverage is partial." : "";
		if (!probes.length)
			return [{ summary: `${name} · No site-level probe results were reported.${coverage}`, priority: 0 }];
		return probes.map(({ check, siteCounts, failureReasons }, index) => {
			const counts = Object.entries(siteCounts).map(([status, count]) => `${count} ${status}`);
			const reasons = failureReasons.length ? ` · ${list.format(failureReasons)}` : "";
			const unit = reportingSites === 1 ? "site" : "sites";
			const summary = `${name} · ${check} · ${reportingSites} reporting ${unit}: ${list.format(counts)}${reasons}.`;
			return {
				summary: summary + (index === 0 ? coverage : ""),
				priority: siteCounts.failing || siteCounts.conflicting ? 1 : 0,
			};
		});
	});
	const displayed = outcomes.length > 6 ? outcomes.sort((a, b) => b.priority - a.priority).slice(0, 6) : outcomes;
	const bullets = displayed.map(({ summary }) => `- ${summary}`);
	if (displayed.length < outcomes.length) bullets.push("- Further endpoint and check results appear in the report.");

	const childCounts = (["endpoints", "clusters"] as const).map(kind => {
		const { verified, partial } = evidence.children[kind];
		const label = verified.length === 1 ? kind.slice(0, -1) : kind;
		return `${verified.length} verified ${label}${partial ? " (partial coverage)" : ""}`;
	});
	const dependencies = Object.entries(evidence.dependencies?.resourceCounts ?? {});
	const { originServers, port, tls } = evidence.configuration;
	const configuration = [
		typeof originServers === "number" && `Configured origin servers: ${originServers}`,
		port !== undefined && `Backend port: ${port}`,
		typeof tls === "boolean" && `TLS: ${tls ? "enabled" : "disabled"}`,
	]
		.filter(Boolean)
		.join(" · ");
	const findings = [dependencies.length && prose?.relationships, prose?.configuration].flatMap(value =>
		typeof value === "string" && value.trim() ? ["- " + text(value.trim())] : [],
	);
	const probeSettings = new Set<string>();
	for (const { probes } of evidence.endpoints) {
		for (const { check, settings } of probes) {
			const configured = settings?.flatMap(([label, value]) =>
				value ? [label === "Probe" ? value : label + " " + value] : [],
			);
			if (configured?.length) probeSettings.add("- " + check + " · " + configured.join(" · "));
		}
	}
	const probes = [...probeSettings].slice(0, 4);
	if (probes.length < probeSettings.size) probes.push("- Further probe settings appear in the report.");

	const conditions = evidence.conditions
		.slice(0, 4)
		.map(({ kind, name, reports }) => `- ${kind} ${name} · ${list.format(reports)}.`);
	if (evidence.conditions.length > conditions.length) conditions.push("- Further conditions appear in the report.");
	return joinInventorySections([
		`${list.format(childCounts)}.`,
		bullets.join("\n"),
		configuration,
		!findings.length && dependencies.length
			? "Used by: " +
				list.format(dependencies.map(([kind, count]) => `${kind} (${count})`)) +
				(evidence.dependencies?.partial ? " (partial coverage)." : ".")
			: "",
		[...findings, ...probes, ...conditions].join("\n"),
	]);
}
