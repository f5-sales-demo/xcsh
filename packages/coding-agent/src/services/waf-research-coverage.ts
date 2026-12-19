import { type CoverageReport, prepareApplicationAssessment } from "./waf-coverage";
import type { Candidate } from "./waf-research";
import type { CoverageScope, ReadApi, Signature, WafRequestScope } from "./waf-signatures";

export interface ScopedCoverage extends CoverageReport {
	scope?: {
		namespace: string;
		application?: string;
		namespaceTotal: number;
		namespacePosture: string;
	};
}

export interface CandidateReport extends Candidate {
	coverageUnknown?: boolean;
	advisoryCoverage?: boolean;
	coverage?: ScopedCoverage;
}

export interface ResearchCoverage {
	notes: string[];
	coverage?: ScopedCoverage;
	combinedCoverage?: boolean;
	clarification?: string;
}

export function configuration(report: CoverageReport): string {
	const counts = new Map<string, number>();
	for (const row of report.rows) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
	return [...counts].map(([status, n]) => `${n} ${status}`).join(", ") || "No visible applications";
}

export function scopeCoverage(report: CoverageReport, namespace: string, application?: string): ScopedCoverage {
	return {
		...report,
		scope: {
			namespace,
			application,
			namespaceTotal: report.inventoryTotal ?? report.rows.length,
			namespacePosture: application ? "" : configuration(report),
		},
	};
}

export async function addResearchCoverage(
	report: ResearchCoverage,
	candidates: CandidateReport[],
	ns: string,
	read: ReadApi,
	application?: string,
	version?: string,
	signal?: AbortSignal,
	scope?: CoverageScope,
	assessmentTime?: number,
	request?: WafRequestScope,
	requireUnique?: boolean,
) {
	const assess = await prepareApplicationAssessment(
		ns,
		read,
		signal,
		version,
		scope,
		application,
		assessmentTime,
		request,
		requireUnique,
	);
	const warnings = new Set<string>();
	const assessed = new Map<string, ScopedCoverage>();
	const evaluate = async (signatures: Signature[]) => {
		const group = signatures.map(s => s.id).join(",");
		let result = assessed.get(group);
		if (!result) {
			const full = await assess(signatures);
			result = scopeCoverage(full, ns, application);
			for (const warning of result.warnings) warnings.add(warning);
			assessed.set(group, result);
		}
		return result;
	};
	for (const candidate of candidates) {
		const explicit = candidate.associations.filter(a => a.basis === "Explicit CVE reference");
		const linked = candidate.associations.filter(a => a.basis !== "Catalog text");
		if (linked.length && candidate.published && candidate.matched !== false && !report.clarification) {
			const coverage = await evaluate(linked.map(a => a.signature));
			if (coverage.rows.length) candidate.coverage = coverage;
			else report.coverage = coverage;
			candidate.advisoryCoverage = !explicit.length;
		}
		candidate.coverageUnknown = !candidate.coverage;
	}
	if (report.combinedCoverage) {
		const signatures = candidates.flatMap(candidate =>
			candidate.coverage ? candidate.associations.filter(a => a.basis !== "Catalog text").map(a => a.signature) : [],
		);
		report.coverage = await evaluate([...new Map(signatures.map(signature => [signature.id, signature])).values()]);
	} else if (!candidates.length || candidates.some(c => !c.coverage)) {
		report.coverage = await evaluate([]);
		if (!candidates.length) report.notes.push("CVE-specific enforcement unknown.");
	}
	report.notes.push(...warnings);
}
