import { createHash } from "node:crypto";
import type { AgentTool, AgentToolResult, PluginView } from "@f5-sales-demo/pi-agent-core";
import { SingleAttemptTransport } from "@f5-sales-demo/xcsh-f5-core";
import { type Static, Type } from "@sinclair/typebox";
import { captureContextExecution } from "../services/context-execution";
import {
	assessApplications,
	type CoverageReport,
	configuredAction,
	policySettings,
	verifyDeployedCatalog,
} from "../services/waf-coverage";
import { cveCriteria, readKev, readNvd } from "../services/waf-cve-criteria";
import { lookupWafEvidence, type WafEvidence, wafEventRequest } from "../services/waf-evidence";
import {
	type ProtectionTarget,
	qualificationFailed,
	qualifyWafProtection,
	type WafQualification,
} from "../services/waf-qualification";
import { readF5Advisory, researchSignatures, searchCveKeywords } from "../services/waf-research";
import {
	addResearchCoverage,
	type CandidateReport,
	configuration,
	type ScopedCoverage,
	scopeCoverage,
} from "../services/waf-research-coverage";
import {
	type CoverageScope,
	exactCve,
	isSignatureFilter,
	publicVulnerabilityQuery,
	publishedRecord,
	type ReadApi,
	type Signature,
	SignatureCatalog,
	type SignatureRequest,
	signatureOperations,
} from "../services/waf-signatures";
import { XCSHApiClient } from "../services/xcsh-api-client";
import { assertDelegatedRequest } from "../services/xcsh-delegated-access";
import { urlHyperlink } from "../tui/hyperlink";
import type { ToolSession } from "./index";

const schema = Type.Object(
	{
		operation: Type.Optional(Type.Union(signatureOperations.map(operation => Type.Literal(operation)))),
		request: Type.Optional(
			Type.Object(
				{
					path: Type.Optional(Type.String({ pattern: "^/[^?#\\s]*$", maxLength: 2048 })),
					host: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9.-]+$", maxLength: 253 })),
					method: Type.Optional(Type.String({ pattern: "^[A-Z]{3,12}$" })),
				},
				{ additionalProperties: false },
			),
		),
		query: Type.Optional(
			Type.String({
				maxLength: 200,
				description:
					"CVE, ID, text, or field filter (risk:, accuracy:, system:, attack_type:, name:). Empty to browse.",
			}),
		),
		coverage: Type.Optional(
			Type.Boolean({ description: "Check application configuration in the bound default namespace." }),
		),
		publicOnly: Type.Optional(
			Type.Boolean({ description: "Verify public CVEs and cite advisories without reading the tenant." }),
		),
		defaultPolicy: Type.Optional(
			Type.Boolean({ description: "Compare signatures with F5's documented default accuracy selection." }),
		),
		applicationRequired: Type.Optional(
			Type.Boolean({ description: "Ask for an application when the request is about one unspecified target." }),
		),
		observed: Type.Optional(
			Type.Boolean({ description: "Look for actual enforcement. Supply exact request evidence if available." }),
		),
		scope: Type.Optional(Type.Union([Type.Literal("http"), Type.Literal("cdn"), Type.Literal("load-balancers")])),
		evidence: Type.Optional(
			Type.Object(
				{
					requestId: Type.String({ description: "Exact F5 request UUID." }),
					start: Type.String({ description: "ISO UTC start (Z)." }),
					end: Type.String({ description: "ISO UTC end (Z)." }),
				},
				{ additionalProperties: false },
			),
		),
		nickname: Type.Optional(
			Type.Boolean({
				description:
					"Research a vulnerability description (default for free text). Set false for a literal catalog search.",
			}),
		),
		previous: Type.Optional(
			Type.Boolean({ description: "Use the last vulnerability lookup in this session and context." }),
		),
		application: Type.Optional(
			Type.String({ minLength: 1, maxLength: 253, description: "Application name for coverage or evidence." }),
		),
		show: Type.Optional(Type.Boolean({ description: "Show signature details." })),
		page: Type.Optional(Type.Integer({ minimum: 1 })),
		size: Type.Optional(Type.Union([Type.Literal(10), Type.Literal(50), Type.Literal(100)])),
	},
	{ additionalProperties: false },
);

interface PreviousLookup {
	key: string;
	contextChangeId?: string;
	query: string;
	nickname: boolean;
	publicOnly?: boolean;
	coverage?: boolean;
	scope?: CoverageScope;
	application?: string;
	resolvedApplication?: string;
	verifiedCves?: string[];
}

export interface SignatureReport {
	summary: string;
	notes: string[];
	signatures: Signature[];
	totalMatches?: number;
	show: boolean;
	coverage?: ScopedCoverage;
	candidates?: CandidateReport[];
	combinedCoverage?: boolean;
	catalogUnavailable?: boolean;
	clarification?: string;
	criteria?: string[];
	lookup?: PreviousLookup;
	evidence?: WafEvidence;
	qualification?: WafQualification;
	defaultPolicy?: boolean;
	submission?: { id: string; request: SignatureRequest };
}

const defaultAccuracy = policySettings({});

function clarificationResult(clarification: string): AgentToolResult<SignatureReport> {
	return {
		content: [{ type: "text", text: clarification }],
		details: { summary: clarification, clarification, notes: [], signatures: [], show: false },
	};
}

function namespaceCoverage(report: ScopedCoverage): string | undefined {
	const scope = report.scope;
	if (!scope) return;
	const inventory = report.warnings.some(warning => /inventory.*incomplete/i.test(warning))
		? " observed (incomplete inventory)"
		: "";
	const noun = scope.namespaceTotal === 1 ? "application" : "applications";
	const posture = scope.namespaceTotal && scope.namespacePosture ? ` · ${scope.namespacePosture}` : "";
	return `Namespace ${scope.namespace} · ${scope.namespaceTotal} ${noun}${inventory}${posture}`;
}

function coverageSummary(report: ScopedCoverage): string[] {
	const lines = [];
	if (report.scope?.application) lines.push(`Application scope: ${report.scope.application}`);
	const namespace = namespaceCoverage(report);
	if (namespace) lines.push(namespace);
	if (report.collections) lines.push(`Collections checked: ${report.collections.join(", ")}`);
	const verified = report.rows.filter(row => row.verifiedSites?.length).length;
	lines.push(
		verified
			? `Matching catalog deployment verified at named sites for ${verified} applications. Other sites unverified.`
			: "Serving-site signature deployment unverified.",
	);
	return lines;
}

function signatureAssociations(c: CandidateReport, defaultPolicy?: boolean): Array<[string, string]> {
	const groups = new Map<string, string[]>();
	for (const { signature, basis } of c.associations) {
		const ids = groups.get(basis) ?? [];
		const selection =
			defaultPolicy && basis !== "Catalog text" ? ` · default ${configuredAction(defaultAccuracy, signature)}` : "";
		const label = `${signature.id} · ${signature.accuracy || "Unknown"} accuracy${selection}`;
		if (!ids.includes(label)) ids.push(label);
		groups.set(basis, ids);
	}
	return [...groups].map(([basis, ids]) => [basis, ids.join(", ")]);
}

function candidateFinding(c: CandidateReport, report: SignatureReport): string {
	const mappings = signatureAssociations(c, report.defaultPolicy).map(([basis, ids]) => `${basis}: ${ids}`);
	return [
		c.reason,
		c.published
			? c.matched === false
				? "Published CVE · Search lead only"
				: "Published CVE"
			: "Publication unverified",
		...mappings,
		...(c.findings ?? []),
		...(mappings.length || report.lookup?.publicOnly
			? []
			: [report.catalogUnavailable ? "F5 catalog unavailable" : "No F5 signature association found"]),
		...(c.coverage
			? [c.advisoryCoverage ? `Advisory-linked signatures: ${configuration(c.coverage)}` : configuration(c.coverage)]
			: c.coverageUnknown
				? ["CVE-specific configuration unknown"]
				: []),
	].join(" · ");
}

function additionalSignatures(report: SignatureReport, candidates: CandidateReport[]): Signature[] {
	const grouped = new Set(candidates.flatMap(c => c.associations.map(a => a.signature.id)));
	return report.signatures.filter(s => !grouped.has(s.id));
}

type Section = NonNullable<PluginView["sections"]>[number];

function fields(values: Record<string, string>, title?: string): Section {
	return { kind: "fields", title, values, previewFields: "all", layout: "plain" };
}

function referenceList(title: string, references: readonly string[]): Section {
	const items = referenceItems(references);
	if (!items.length) return { kind: "code", title, text: "None listed" };
	return {
		kind: "list",
		title,
		items,
	};
}

function referenceItems(references: readonly string[]): string[] {
	return [...new Set(references.filter(reference => typeof reference === "string" && reference.trim()))].map(
		reference => (/^(?:https?:\/\/|www\.)/i.test(reference) ? urlHyperlink(reference, reference) : reference),
	);
}

function singleSignatureTable(report: SignatureReport): PluginView {
	const signature = report.signatures[0]!;
	const references = referenceItems(signature.references);
	return {
		sections: [
			{
				kind: "table",
				layout: "spans",
				title: "WAF signatures",
				columns: [
					{ key: "signature", label: "Signature", minWidth: 12 },
					{ key: "attack_type", label: "Attack type", minWidth: 7 },
					{ key: "risk", label: "Signature risk", minWidth: 4 },
					{ key: "accuracy", label: "Accuracy", minWidth: 6 },
					{ key: "systems", label: "Systems", minWidth: 6 },
					{ key: "updated", label: "Updated", minWidth: 6 },
				],
				rows: [
					{
						signature: `${signature.id} · ${signature.name}`,
						attack_type: signature.attack_type,
						risk: signature.risk,
						accuracy: signature.accuracy,
						systems: signature.systems.join(", ") || "Unavailable",
						updated: signature.last_update ?? "Unavailable",
					},
				],
				previewRows: 1,
				spanRows: [
					{ label: "Result", text: report.summary },
					...(report.notes.length ? [{ label: "Notes", items: report.notes }] : []),
					...(report.catalogUnavailable && !report.notes.some(note => /F5 catalog unavailable/i.test(note))
						? [{ label: "Warning", text: "F5 catalog unavailable" }]
						: []),
					...(report.clarification ? [{ label: "Clarification", text: report.clarification }] : []),
					{ label: "Description", text: signature.description || "Unavailable" },
					{ label: "References", items: references.length ? references : ["None listed"] },
				],
			},
		],
		hasHiddenDetails: false,
		expandedEvidence: "provided",
		completeness: "provided",
	};
}

function signatureDetails(s: Signature, links: string[]): Section[] {
	return [
		fields(
			{
				"Attack type": s.attack_type || "Unavailable",
				"Signature risk label": s.risk || "Unavailable",
				Accuracy: s.accuracy || "Unavailable",
				Systems: s.systems.join(", ") || "Unavailable",
				"Last update": s.last_update ?? "Unavailable",
			},
			`${s.id} · ${s.name}`,
		),
		{ kind: "code", title: `Description · ${s.id}`, text: s.description || "Unavailable" },
		referenceList(`References · ${s.id}`, [...s.references, ...links]),
	];
}

const verifiedDeployment = /^Verified signature catalog .+ deployed at application site (.+)$/;
const unverifiedDeployment = /^Signature deployment unverified at (.+)$/;

function policyReasonFromTrace(line: string): string | undefined {
	const trace =
		/ · (Configured to block|Monitoring or staged|WAF disabled or signature excluded|Mixed by route or signature|Unknown|Blocking WAF attached|Monitoring WAF attached) · (.+)$/s.exec(
			line,
		);
	if (!trace) return;
	const [, status, reason] = trace;
	// Earlier sessions stored read errors in the same field as policy outcomes.
	if (
		status === "Unknown" &&
		!/^(?:missing signature accuracy|unresolved |staging evidence unavailable|blocking selected;|CVE-specific enforcement unverified|Service policy |unrecognized route|Application disabled)/.test(
			reason!,
		)
	)
		return "WAF configuration evidence unavailable";
	return reason;
}

function coverageSections(
	report: ScopedCoverage,
	warnings: Set<string>,
	diagnostics: Section[],
	application?: string,
	cves?: ReadonlyMap<string, string[]>,
): Section[] {
	const sections: Section[] = [];
	const selected = report.scope?.application ?? application;
	const namespace = namespaceCoverage(report);
	if (selected) sections.push({ kind: "code", text: `Application scope: ${selected}` });
	if (namespace) sections.push({ kind: "code", text: namespace });
	if (report.collections)
		sections.push({ kind: "code", text: `Collections checked: ${report.collections.join(", ")}` });
	if (selected && !report.rows.length && !report.warnings.some(warning => warning.startsWith("Application ")))
		warnings.add("Application not found in the visible inventory.");

	for (const {
		name,
		kind,
		status,
		evidence,
		policyReasons,
		verifiedSites,
		reportedSitesVerified,
		routes,
	} of report.rows) {
		const label = `${name} · ${kind}`;
		const reasons = new Set(
			policyReasons ?? evidence.map(policyReasonFromTrace).filter(reason => reason !== undefined),
		);
		const sites = new Set(verifiedSites);
		const unverified = new Set<string>();
		const traces: string[] = [];
		for (const line of evidence) {
			const verified = verifiedDeployment.exec(line)?.[1];
			const unchecked = unverifiedDeployment.exec(line)?.[1];
			if (verified) sites.add(verified);
			else if (unchecked) unverified.add(unchecked);
			else {
				const reason = policyReasonFromTrace(line);
				const summary = `${status} · ${reason}`;
				if (!reason || !reasons.has(reason) || (line !== `Default · ${summary}` && line !== `${name} · ${summary}`))
					traces.push(line);
			}
		}
		const deployment = reportedSitesVerified
			? "Verified at all reported sites"
			: unverified.size
				? `Unverified at ${[...unverified].join(", ")}`
				: sites.size
					? "Unverified at other sites"
					: "Unverified";
		sections.push(
			fields(
				{
					"Configured posture": status,
					...(reasons.size ? { "Policy reasons": [...reasons].join("; ") } : {}),
					...(sites.size ? { "Verified serving sites": [...sites].join(", ") } : {}),
					"Serving-site deployment": deployment,
				},
				label,
			),
		);
		for (const route of routes ?? []) {
			sections.push(fields(routeFields(route), route.route));
			if (route.signatures.length)
				sections.push(
					fields(
						Object.fromEntries(route.signatures.map(finding => signatureActionFinding(finding, cves))),
						"Signature applicability",
					),
				);
		}
		if (traces.length) diagnostics.push(referenceList(`Application diagnostics · ${label}`, traces));
	}
	if (report.rows.length) return [{ kind: "code", title: "Application coverage", text: "" }, ...sections];
	return sections;
}

function routeFields(route: NonNullable<CoverageReport["rows"][number]["routes"]>[number]): Record<string, string> {
	const settings = route.settings;
	return {
		...(route.match ? { "Path match": route.match } : {}),
		...(route.policy ? { "App Firewall": route.policy } : {}),
		...(route.attachment ? { Attachment: route.attachment } : {}),
		...(settings
			? {
					Mode: settings.mode,
					"Accuracy selection": `${settings.selection} · High ${settings.actions.high} · Medium ${settings.actions.medium} · Low ${settings.actions.low}`,
					"Attack type selection": settings.attackTypes,
					Staging: settings.staging,
					"Automatic suppression": settings.suppression,
					"AI mitigation threshold": settings.aiThreshold,
					...(["High risk", "High and medium risk"].includes(settings.aiThreshold)
						? {
								"Eligible AI signals":
									"High-confidence signatures, signature combinations, injection indicators and resource-exploitation indicators",
							}
						: {}),
					...(settings.warnings.length ? { "Configuration warnings": settings.warnings.join(" · ") } : {}),
				}
			: {}),
		...(route.exclusions ? { Exclusions: route.exclusions } : {}),
	};
}

type RouteSignature = NonNullable<CoverageReport["rows"][number]["routes"]>[number]["signatures"][number];

function signatureActionFinding(
	{ signature, action, status, reason, effectiveStatus, deploymentGap }: RouteSignature,
	cves?: ReadonlyMap<string, string[]>,
): [string, string] {
	return [
		[...(cves?.get(signature.id) ?? []), signature.id].join(" · "),
		`${signature.accuracy || "Unknown"} accuracy · configured ${action} · ${status} (${reason})${deploymentGap ? ` · Effective ${effectiveStatus} (${deploymentGap})` : ""} · ${signature.risk || "Unknown"} signature risk · ${signature.attack_type || "Unknown attack type"}`,
	];
}

function cvesBySignature(candidates: CandidateReport[]): ReadonlyMap<string, string[]> {
	const groups = new Map<string, string[]>();
	for (const candidate of candidates) {
		if (!candidate.published || candidate.matched === false) continue;
		for (const { signature, basis } of candidate.associations) {
			if (basis === "Catalog text") continue;
			const group = groups.get(signature.id) ?? [];
			if (!group.includes(candidate.id)) group.push(candidate.id);
			groups.set(signature.id, group);
		}
	}
	return groups;
}

function scopeFindings(report: ScopedCoverage, cves?: ReadonlyMap<string, string[]>): string[] {
	return report.rows.flatMap(row => [
		`${row.kind}/${row.name} · ${row.status}`,
		row.reportedSitesVerified
			? `Serving-site deployment verified at all reported sites: ${row.verifiedSites?.join(", ")}.`
			: row.verifiedSites?.length
				? `Serving-site deployment verified at ${row.verifiedSites.join(", ")}. Other sites unverified.`
				: "Serving-site deployment unverified.",
		...(row.policyReasons ?? []),
		...(row.routes ?? []).flatMap(route => [
			`${route.route} · ${Object.entries(routeFields(route))
				.map(([key, value]) => `${key}: ${value}`)
				.join(" · ")}`,
			...route.signatures.map(finding => signatureActionFinding(finding, cves).join(" · ")),
		]),
	]);
}

const evidenceOutcomes = {
	observed: "Exact security event observed",
	missing: "Matching security event missing",
	ambiguous: "Security-event evidence ambiguous",
	unavailable: "Security-event evidence unavailable",
};

function evidenceFindings(report: WafEvidence) {
	const event = report.event;
	const fields: Record<string, string> = {
		Namespace: report.namespace,
		Application: report.application,
		"Request ID": report.request.requestId,
		"UTC window": `${report.request.start} to ${report.request.end}`,
	};
	if (!event) return { ...fields, Finding: report.diagnostics.at(-1) ?? "No exact event could be verified." };
	return {
		...fields,
		"Event time": event.time,
		"Virtual host": event.virtualHost,
		"Serving site": event.site ?? "Unavailable",
		"Security event type": event.type ?? "Unavailable",
		"Actual action": event.action ?? "Unavailable",
		"Recommended action": event.recommendedAction ?? "Unavailable",
		"Request risk level": event.requestRisk ?? "Unavailable",
		"Security-event score": event.score === undefined ? "Unavailable" : String(event.score),
		...event.scoreComponents,
		Violations: event.violations.join(", ") || "None returned",
	};
}

function matchedSignatures(report: WafEvidence): string[] {
	return (report.event?.signatures ?? []).map(signature =>
		[
			signature.id,
			signature.name ?? "Catalog unresolved",
			`State ${signature.state ?? "unavailable"}`,
			...(signature.name
				? [
						`Accuracy ${signature.accuracy || "unavailable"}`,
						`Signature risk label ${signature.catalogRisk || "unavailable"}`,
						`Attack type ${signature.attackType || "unavailable"}`,
					]
				: []),
		].join(" · "),
	);
}

function evidenceView(report: WafEvidence, expanded: boolean): PluginView {
	const sections: Section[] = [fields(evidenceFindings(report))];
	if (report.event)
		sections.push(
			referenceList(
				"Matched signatures",
				matchedSignatures(report).length ? matchedSignatures(report) : ["None returned"],
			),
		);
	if (expanded && report.diagnostics.length) sections.push(referenceList("Lookup diagnostics", report.diagnostics));
	return {
		summary: evidenceOutcomes[report.status],
		sections,
		hasHiddenDetails: !expanded && report.diagnostics.length > 0,
		expandedEvidence: "provided",
		completeness: "provided",
	};
}

export function hasSingleSignatureTable(details: unknown): boolean {
	if (!details || typeof details !== "object") return false;
	const report = details as Partial<SignatureReport>;
	return (
		typeof report.summary === "string" &&
		Array.isArray(report.notes) &&
		Array.isArray(report.signatures) &&
		report.signatures.length === 1 &&
		(report.totalMatches ?? 1) === 1 &&
		!report.coverage &&
		!report.candidates
	);
}

function qualificationFields(result: WafQualification): Record<string, string> {
	return {
		Verdict: result.verdict === "failed" ? "Qualification failed" : result.verdict === "yes" ? "Yes" : "No",
		Finding: result.reason,
		...(result.scope && { Scope: result.scope }),
		...(result.configuration?.length && { Configuration: result.configuration.join(" · ") }),
		...(result.traffic && { "Live traffic evidence": result.traffic }),
		...(result.remediation?.length && { Remediation: result.remediation.join(" ") }),
	};
}

export function signatureView(report: SignatureReport, expanded: boolean, application?: string): PluginView {
	if (report.evidence) return evidenceView(report.evidence, expanded);
	if (hasSingleSignatureTable(report)) return singleSignatureTable(report);
	const sections: Section[] = [];
	if (report.qualification)
		sections.push(fields(qualificationFields(report.qualification), "Protection qualification"));
	const warnings = new Set<string>();
	const diagnostics: Section[] = [];
	if (report.criteria?.length) sections.push(fields({ Criteria: report.criteria.join(" · ") }));
	const searchEvidence = new Set<string>();
	const readDiagnostics = new Set<string>();
	const webSourceUrls: string[] = [];
	const candidates = report.candidates ?? [];
	const cves = cvesBySignature(candidates);
	const hasVerifiedMatches = candidates.some(candidate => candidate.matched);
	const coverage = report.coverage;
	const coverageReports = [coverage, ...candidates.map(candidate => candidate.coverage)];
	if (
		coverageReports.some(result =>
			result?.rows.some(row =>
				row.routes?.some(
					route => route.settings?.selection === "Custom" || route.settings?.attackTypes.startsWith("Custom"),
				),
			),
		)
	)
		sections.push({
			kind: "code",
			text: "Custom accuracy and attack-type settings select from the F5 signature catalog. Tenant-authored definitions require a separate verified source.",
		});
	const notes = new Set([...report.notes, ...coverageReports.flatMap(result => result?.warnings ?? [])]);
	let namespacePosture: string | undefined;

	for (const note of notes) {
		// Restored reports may still carry the original display summaries and expansion instructions.
		if (note.startsWith("Expand for ")) continue;
		const text = note.replace(/ Expand for application evidence\.$/, "");
		const legacyTotal = coverage && !coverage.scope && /^(.*?) · (\d+) applications?\b/.exec(text);
		const inventoryRead = /^(\w+ inventory incomplete): (.+)$/s.exec(text);
		if (inventoryRead) {
			warnings.add(inventoryRead[1]!);
			readDiagnostics.add(text);
		} else if (legacyTotal) {
			if (!application && Number(legacyTotal[2]) > coverage.rows.length && coverage.rows.length === 1)
				application = coverage.rows[0]!.name;
			namespacePosture = `Namespace ${text}`;
		} else if (!candidates.length && coverage && text.startsWith("Namespace ")) {
			namespacePosture = text;
		} else if (/^(?:Namespace |Application configuration in namespace |Literal matches page )/.test(text)) {
			sections.push({ kind: "code", text });
		} else if (text.startsWith("Web sources:")) {
			webSourceUrls.push(...text.slice("Web sources:".length).trim().split(/\s+/).filter(Boolean));
		} else if (/^(?:CVE Program:|Configured web search:|F5 catalog .*:|NVD:|Checked publication for )/.test(text)) {
			searchEvidence.add(text);
		} else if (
			!/^(?:Matching catalog deployment verified at named sites|Serving-site signature deployment unverified)/.test(
				text,
			)
		) {
			warnings.add(text);
		}
	}

	if (coverage && !report.combinedCoverage)
		sections.push(...coverageSections(coverage, warnings, diagnostics, application));
	if (webSourceUrls.length) sections.push(referenceList("Web sources", webSourceUrls));

	const signatures = new Map(report.signatures.map(signature => [signature.id, { signature, links: [] as string[] }]));
	for (const candidate of candidates) {
		const mappings = signatureAssociations(candidate, report.defaultPolicy);
		const posture = candidate.coverage
			? `${candidate.advisoryCoverage ? "Advisory-linked signatures: " : ""}${configuration(candidate.coverage)}`
			: candidate.coverageUnknown
				? "CVE-specific configuration unknown"
				: undefined;
		const id = exactCve.test(candidate.id)
			? urlHyperlink(`https://www.cve.org/CVERecord?id=${candidate.id}`, candidate.id)
			: candidate.id;
		const target = hasVerifiedMatches && candidate.matched === false ? diagnostics : sections;
		target.push(
			fields(
				{
					Match: candidate.reason,
					...(mappings.length
						? Object.fromEntries(mappings)
						: report.catalogUnavailable || report.lookup?.publicOnly
							? {}
							: { Signatures: "No F5 signature association found" }),
					...(candidate.findings?.length ? { Evidence: candidate.findings.join(" · ") } : {}),
					...(posture ? { "Configured posture": posture } : {}),
				},
				`${id} · ${candidate.published ? (candidate.matched === false ? "Published · Search lead" : "Published") : "Publication unverified"}`,
			),
		);
		if (candidate.links.length) {
			const sources = referenceList(`Sources · ${candidate.id}`, candidate.links);
			if (report.criteria && !(report.lookup?.publicOnly && candidate.matched)) diagnostics.push(sources);
			else sections.push(sources);
		}
		if (candidate.coverage && !report.combinedCoverage)
			sections.push(
				...coverageSections(candidate.coverage, warnings, diagnostics, application, cvesBySignature([candidate])),
			);
		for (const { signature, url } of candidate.associations) {
			let entry = signatures.get(signature.id);
			if (!entry) {
				entry = { signature, links: [] };
				signatures.set(signature.id, entry);
			}
			if (url) entry.links.push(url);
		}
	}
	if (coverage && report.combinedCoverage)
		sections.push(...coverageSections(coverage, warnings, diagnostics, application, cves));

	for (const { signature, links } of signatures.values()) {
		const target = report.criteria ? diagnostics : sections;
		target.push(...signatureDetails(signature, links));
	}
	if (report.criteria && report.signatures.length)
		sections.push(
			referenceList(
				"Catalog text matches",
				report.signatures.map(s => `${s.id} · ${s.name}`),
			),
		);
	if (report.clarification && report.clarification !== report.summary)
		sections.push({ kind: "code", text: report.clarification });
	if (
		report.catalogUnavailable &&
		![...warnings].some(warning => /F5 catalog|F5 login profile to check signature associations/i.test(warning))
	)
		warnings.add("F5 catalog unavailable; signature counts unknown.");
	if (searchEvidence.size) diagnostics.unshift(referenceList("Search evidence", [...searchEvidence]));
	if (readDiagnostics.size) diagnostics.unshift(referenceList("Inventory read diagnostics", [...readDiagnostics]));
	return {
		summary: namespacePosture ? `${namespacePosture}\n${report.summary}` : report.summary,
		warnings: [...warnings],
		sections: expanded ? [...sections, ...diagnostics] : sections,
		hasHiddenDetails: !expanded && diagnostics.length > 0,
		expandedEvidence: "provided",
		completeness: "provided",
	};
}

export const WAF_SIGNATURE_TOOL_NAME = "waf_signatures";
export const WAF_SIGNATURE_TITLE = "WAF signatures";

function hasEvidenceValues(value: unknown): boolean {
	return Boolean(
		value && typeof value === "object" && Object.values(value).some(item => typeof item === "string" && item.trim()),
	);
}

export const wafSignaturePresentation = {
	call(args: Record<string, unknown>): PluginView {
		const values: Record<string, string> = {};
		for (const [key, value] of Object.entries(args ?? {})) {
			if (value !== undefined && !(key === "evidence" && args.query && !hasEvidenceValues(value)))
				values[key === "query" ? "Query" : key] =
					key === "query" && !value
						? "Browse catalog"
						: key === "evidence"
							? "Exact request evidence"
							: String(value);
		}
		return { sections: [fields(values)] };
	},
	result(
		result: AgentToolResult<SignatureReport>,
		options: { expanded: boolean },
		args?: Record<string, unknown>,
	): PluginView {
		try {
			const report = result.details;
			if (typeof report?.summary === "string" && Array.isArray(report.signatures) && Array.isArray(report.notes))
				return signatureView(
					report,
					options.expanded,
					typeof args?.application === "string" ? args.application : undefined,
				);
		} catch {
			// The stored report may use a schema this renderer does not recognize.
		}
		const text = result.content
			.filter(c => c.type === "text")
			.map(c => c.text)
			.join("\n");
		return {
			sections: [{ kind: "code", text }],
			hasHiddenDetails: false,
			expandedEvidence: "provided",
		};
	},
};

export class WafSignaturesTool implements AgentTool<typeof schema, SignatureReport> {
	readonly name = WAF_SIGNATURE_TOOL_NAME;
	readonly label = WAF_SIGNATURE_TITLE;
	readonly parameters = schema;
	readonly description =
		"Use for F5 WAF policy, signature or vulnerability coverage, catalog lookup, public research, and observed enforcement. " +
		"Pass only public vulnerability terms as query, and the named application and kind separately. For observed blocking supply the exact F5 request UUID and UTC window.";
	private readonly catalog = new SignatureCatalog();
	private previous?: PreviousLookup;
	private invocation = 0;
	constructor(private readonly session: ToolSession) {}
	readonly presentation = wafSignaturePresentation;

	async execute(
		_id: string,
		args: Static<typeof schema>,
		signal?: AbortSignal,
	): Promise<AgentToolResult<SignatureReport>> {
		const { environment, authority, delegatedTenant } = captureContextExecution(this.session.settings);
		const url = environment.XCSH_API_URL?.replace(/\/+$/, ""),
			token = environment.XCSH_API_TOKEN,
			ns = environment.XCSH_NAMESPACE ?? "";
		const binding = [
			this.session.getSessionId?.(),
			url,
			ns,
			environment.XCSH_LOGIN_PROFILE,
			authority,
			delegatedTenant?.tenantId,
		];
		const key = createHash("sha256").update(JSON.stringify(binding)).digest("hex");
		const catalogKey = createHash("sha256")
			.update(JSON.stringify([key, token]))
			.digest("hex");
		const transport =
			token &&
			new SingleAttemptTransport(
				token,
				signal,
				delegatedTenant && url ? requestUrl => assertDelegatedRequest(url, requestUrl) : undefined,
			);
		const read: ReadApi = async (path, body) => {
			if (!url || !transport)
				throw Error("Select an F5 login profile with /login before reading the catalog or application inventory.");
			const response = await transport.request({ url: url + path, method: body ? "POST" : "GET", body });
			if (response.httpStatus < 200 || response.httpStatus >= 300)
				throw Error(`F5 read failed for ${path} (HTTP ${response.httpStatus})`);
			return response.body;
		};
		const revision = ++this.invocation;
		const notes: string[] = [];
		const branch = this.session.getSessionManager?.().getBranch() ?? [];
		const contextChange = branch.findLastIndex(entry => entry.type === "login_change");
		const contextChangeId = branch[contextChange]?.id;
		let query = args.query?.trim() ?? "";
		let scope = args.scope;
		let application = args.application;
		let previous: PreviousLookup | undefined;
		const policy = args.operation === "policy";
		const observed = args.operation === "observed" || (!args.operation && args.observed);
		const requestedScope = args.scope;
		if (
			args.operation === "research" &&
			(args.application || args.coverage || args.scope || args.request || args.evidence || args.defaultPolicy)
		)
			throw Error("Public CVE research accepts vulnerability terms only.");
		let nickname =
			args.nickname ?? (args.operation !== "catalog" && Boolean(query && !isSignatureFilter.test(query)));
		let coverage = args.operation ? args.operation === "coverage" : args.coverage;
		let publicOnly = args.operation ? args.operation === "research" : args.publicOnly;
		if (args.previous) {
			previous = this.previous?.contextChangeId === contextChangeId ? this.previous : undefined;
			for (let i = branch.length - 1; !previous && i > contextChange; i--) {
				const entry = branch[i]!;
				if (entry.type === "custom_message" && entry.customType === WAF_SIGNATURE_TITLE)
					previous = (entry.details as SignatureReport | undefined)?.lookup;
				if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === this.name)
					previous = (entry.message.details as SignatureReport | undefined)?.lookup;
			}
			if (previous?.key !== key) {
				if (policy || observed)
					return clarificationResult(
						"Which application should I check? Specify HTTP or CDN if the name is shared.",
					);
				if (args.applicationRequired)
					return clarificationResult("Which application and CVE, signature ID or vulnerability should I check?");
				throw Error("Which CVE, signature ID or vulnerability nickname should I look up?");
			}
			if (!query && !policy) {
				query = previous.verifiedCves?.join(", ") || previous.query;
				nickname = previous.nickname;
			} else if (/^v?\d+(?:\.\d+)+$/i.test(query)) {
				const criteria = cveCriteria(previous.query);
				const product = [
					criteria.term,
					...Object.entries(criteria.products).map(([key, value]) => `${key}: ${value}`),
				]
					.filter(Boolean)
					.join(" ");
				if (!product) throw Error("Which product should I check at that version?");
				query = `${product} version ${query}`;
			}
			scope ??= previous.scope;
			const target = previous.resolvedApplication;
			if (!application && !args.defaultPolicy && !publicOnly && target) {
				// A kind-only follow-up asks to resolve the destination from its inventory.
				application =
					!requestedScope || target.startsWith(`${requestedScope}_loadbalancers/`)
						? requestedScope || observed
							? target
							: (previous.application ?? target)
						: undefined;
			}
			coverage ??= previous.coverage;
			publicOnly ??= !policy && !observed && !coverage && previous.publicOnly;
		}
		if (observed && !(args.evidence?.requestId?.trim() && args.evidence.start?.trim() && args.evidence.end?.trim()))
			return clarificationResult(
				`To verify actual blocking, provide ${application ? "" : "the application name and kind, "}the exact F5 request UUID, and the UTC start and end of its event window. Configured actions describe policy. Actual blocking requires a matching security event.`,
			);
		if (publicOnly && (coverage || args.defaultPolicy || application || args.evidence))
			throw Error(
				"A public CVE lookup accepts vulnerability terms only. Use coverage for application configuration.",
			);
		const readObserved = async (qualifiedApplication: string, request: NonNullable<typeof args.evidence>) => {
			if (!url || !token) throw Error("Select an F5 login profile to verify request evidence.");
			const api = new XCSHApiClient({ apiUrl: url, apiToken: token, delegatedTenant });
			return lookupWafEvidence(
				ns,
				qualifiedApplication,
				request,
				read,
				async (path, body) => {
					const response = await api.readAssistantData(path, body, signal);
					if (response.status < 200 || response.status >= 300)
						throw Error(`F5 event query failed for ${path} (HTTP ${response.status})`);
					return response.body;
				},
				() => this.catalog.refresh(catalogKey, read),
				signal,
			);
		};

		if (
			args.evidence &&
			(observed || (!args.operation && (!args.query?.trim() || hasEvidenceValues(args.evidence))))
		) {
			if (!url || !token || !application)
				return clarificationResult("Select an F5 login profile and supply an application for request evidence.");
			if (!application.includes("/") && (scope === "http" || scope === "cdn"))
				application = `${scope}_loadbalancers/${application}`;
			const evidence = await readObserved(application, args.evidence);
			const event = evidence.event;
			const blocked =
				evidence.status === "observed" &&
				event?.type?.toLowerCase() === "waf_sec_event" &&
				/^(?:block|blocked|block_request)$/i.test(event.action ?? "");
			const wantedIds =
				previous?.verifiedCves ?? (previous?.query && /^\d+$/.test(previous.query) ? [previous.query] : []);
			const linked =
				!wantedIds.length ||
				wantedIds.some(
					id =>
						event?.signatures.some(signature => signature.id === id || signature.cves?.includes(id)) ||
						event?.scoreComponents.CVE === id,
				);
			const summary = blocked
				? linked
					? "Blocking verified by an exact security event"
					: "Exact WAF block observed. The event's association with the requested vulnerability is unverified."
				: evidenceOutcomes[evidence.status];
			const findings = Object.entries(evidenceFindings(evidence)).map(([label, value]) => `${label}: ${value}`);
			return {
				content: [{ type: "text", text: [summary, ...findings, ...matchedSignatures(evidence)].join("\n") }],
				details: { summary, notes, signatures: [], show: false, evidence },
			};
		}
		if (policy && args.defaultPolicy && !application) {
			const { high, medium, low } = defaultAccuracy.actions;
			const summary = `Documented default accuracy selection · High ${high} · Medium ${medium} · Low ${low}`;
			return {
				content: [{ type: "text", text: summary }],
				details: { summary, notes, signatures: [], show: false, defaultPolicy: true },
			};
		}
		const kindSwitch = Boolean(
			args.previous && (requestedScope === "http" || requestedScope === "cdn") && !application,
		);
		if (args.applicationRequired && !application && !kindSwitch)
			return clarificationResult("Which application should I check? Specify HTTP or CDN if the name is shared.");
		if (kindSwitch && (!ns || !url || !transport))
			return clarificationResult("Select an F5 login profile and namespace to resolve the application.");
		if (policy) {
			if (!ns || !url || !transport)
				return clarificationResult("Select an F5 login profile and namespace to inspect application policy.");
			const full = await assessApplications(
				ns,
				[],
				read,
				signal,
				undefined,
				scope,
				application,
				undefined,
				args.request,
				kindSwitch,
			);
			const result = scopeCoverage(full, ns, application);
			const resolved = result.rows.length === 1 ? result.rows[0] : undefined;
			const lookup = resolved
				? {
						key,
						contextChangeId,
						query: previous?.query ?? "",
						nickname: previous?.nickname ?? false,
						application: application ?? resolved.name,
						resolvedApplication: `${resolved.kind}/${resolved.name}`,
						coverage: previous?.coverage,
						verifiedCves: previous?.verifiedCves,
						scope,
					}
				: undefined;
			if (lookup && revision === this.invocation) this.previous = lookup;
			const summary = "Application WAF policy";
			return {
				content: [
					{
						type: "text",
						text: [summary, ...coverageSummary(result), ...scopeFindings(result), ...result.warnings].join("\n"),
					},
				],
				details: { summary, notes: result.warnings, coverage: result, lookup, signatures: [], show: false },
			};
		}
		const page = args.page ?? 1,
			size = args.size ?? 10;
		if (!Number.isSafeInteger(page) || page < 1 || ![10, 50, 100].includes(size))
			throw Error("Invalid catalog page or page size.");
		if (coverage && !query) return clarificationResult("Which CVE, signature ID or vulnerability should I check?");
		const exact = query
			.toUpperCase()
			.split(/\s*,\s*/)
			.every(id => exactCve.test(id));
		const multiple = exact && query.includes(",");
		const numeric = /^\d+$/.test(query);
		const hostname = url && URL.canParse(url) ? new URL(url).hostname : undefined;
		const term =
			(nickname || publicOnly) && !numeric
				? publicVulnerabilityQuery(query, [
						application,
						ns,
						url,
						hostname,
						hostname?.split(".")[0],
						token,
						environment.XCSH_LOGIN_PROFILE,
						delegatedTenant?.routeName,
					])
				: "";
		if ((nickname || publicOnly) && query && !numeric && !term)
			throw Error("Supply vulnerability terms without private identifiers or URLs.");
		if (publicOnly && !term) throw Error("Supply public vulnerability terms for CVE research.");
		const snapshot = publicOnly ? undefined : this.catalog.refresh(catalogKey, read);
		const checkProtection = async (report: SignatureReport, targets: ProtectionTarget[], version?: string) => {
			if (!coverage || !application || args.defaultPolicy) return;
			if (!args.evidence || !hasEvidenceValues(args.evidence)) {
				report.qualification = qualificationFailed(
					"Supply the exact request UUID and UTC window to verify live enforcement.",
				);
				return;
			}
			const row = report.coverage?.rows.length === 1 ? report.coverage.rows[0] : undefined;
			if (!row || !version || targets.some(target => !target.signatures.length) || !targets.length) {
				report.qualification = qualificationFailed(
					"The application or requested signatures could not be verified.",
				);
				return;
			}
			const qualifiedApplication = `${row.kind}/${row.name}`;
			const observed = await readObserved(qualifiedApplication, args.evidence);
			const request = observed[wafEventRequest];
			if (observed.event?.type?.toLowerCase() !== "waf_sec_event" || !request) {
				report.qualification = qualificationFailed(
					"The exact WAF event did not supply a verifiable request host, path and method.",
				);
				return;
			}
			if (
				args.request &&
				Object.entries(args.request).some(([key, value]) => request[key as keyof typeof request] !== value)
			) {
				report.qualification = qualificationFailed(
					"The exact WAF event does not match the requested route selectors.",
				);
				return;
			}
			const signatures = [
				...new Map(
					targets.flatMap(target => target.signatures.map(signature => [signature.id, signature] as const)),
				).values(),
			];
			const reassessed = await assessApplications(
				ns,
				signatures,
				read,
				signal,
				version,
				scope,
				qualifiedApplication,
				undefined,
				request,
			);
			const servingSite = observed.event?.site;
			const qualifiedRow = reassessed.rows.length === 1 ? reassessed.rows[0] : undefined;
			if (qualifiedRow && servingSite && !qualifiedRow.verifiedSites?.includes(servingSite)) {
				// The exact WAF event supplies a request-specific site even when the listener returns no site inventory.
				const deployed = await verifyDeployedCatalog(servingSite, version, read).catch(() => false);
				signal?.throwIfAborted();
				if (deployed) qualifiedRow.verifiedSites = [...(qualifiedRow.verifiedSites ?? []), servingSite];
			}
			report.qualification = qualifyWafProtection(reassessed, observed, targets);
			if (report.qualification.verdict !== "failed") {
				report.summary = `${report.qualification.verdict === "yes" ? "Yes" : "No"} · ${report.qualification.reason}`;
			}
		};

		const saveLookup = (report: SignatureReport, verifiedCves?: string[]) => {
			if (!report.lookup) return;
			const rows = report.coverage?.rows ?? [];
			const target = rows.length === 1 && (application || kindSwitch) ? rows[0] : undefined;
			report.lookup.resolvedApplication = target && `${target.kind}/${target.name}`;
			if (target && !report.lookup.application) report.lookup.application = target.name;
			report.lookup.verifiedCves = verifiedCves?.length ? verifiedCves : undefined;
			if (revision === this.invocation) this.previous = report.lookup;
		};
		const publicLookup = Boolean(
			term && (!exact || coverage || multiple || args.nickname || publicOnly || args.defaultPolicy),
		);
		const catalog =
			publicLookup || multiple
				? undefined
				: await snapshot?.catch(error => {
						if (!exact) throw error;
						return undefined;
					});
		const matches = catalog?.find(query) ?? [];
		const lookup =
			query && (term || exact || numeric)
				? { key, contextChangeId, query: term || query, nickname, scope, application, coverage, publicOnly }
				: undefined;
		if (publicLookup || multiple || (exact && !matches.length)) {
			const research = await researchSignatures(
				term || query.toUpperCase(),
				{
					catalog: snapshot,
					catalogConfigured: publicOnly ? undefined : Boolean(url && transport),
					web: async publicQuery => {
						if (this.session.getToolDefinition && !this.session.getToolDefinition("web_search"))
							throw Error("Web search disabled in this session");
						const { runSearchQuery } = await import("../web/search");
						const deadline = AbortSignal.timeout(45_000);
						const searchSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
						const result = await runSearchQuery(
							{ query: publicQuery, limit: 8 },
							searchSignal,
							this.session,
						).catch(error => {
							signal?.throwIfAborted();
							if (deadline.aborted) throw Error("Web search deadline exceeded");
							throw error;
						});
						const response = result.details.response;
						if (!response || (result.isError && !response.sources.length && !response.citations?.length))
							throw Error(result.details.error ?? "Web search unavailable");
						return { ...response, partial: result.isError, error: result.details.error };
					},
					keyword: publicQuery => searchCveKeywords(publicQuery, signal),
					record: id => publishedRecord(id, signal),
					nvd: criteria => readNvd(criteria, signal),
					kev: () => readKev(signal),
					advisory: url => readF5Advisory(url, signal),
				},
				signal,
			);
			const matched = research.candidates.filter(candidate => candidate.matched).length;
			const candidates: CandidateReport[] = research.candidates;
			const pages = Math.max(1, Math.ceil(research.literal.length / size));
			if (page > pages) throw Error(`Page ${page} is outside the available range (1–${pages}).`);
			const label = term || query;
			const onlyId = matched === 1 ? candidates.find(candidate => candidate.matched)?.id : undefined;
			const resultLabel =
				onlyId ??
				(matched
					? `${matched} verified CVE matches`
					: research.incomplete
						? "No CVE match verified · incomplete evidence"
						: "No verified CVE matches");
			const report: SignatureReport = {
				summary: onlyId === label.toUpperCase() ? `${onlyId} · Published` : `${label} · ${resultLabel}`,
				notes: research.notes,
				signatures: research.literal.slice((page - 1) * size, page * size),
				show: Boolean(args.show),
				candidates,
				criteria: research.criteria,
				lookup,
				defaultPolicy: args.defaultPolicy,
				combinedCoverage: research.family || exact || Boolean(application) || kindSwitch,
				catalogUnavailable: !publicOnly && !research.catalog,
				clarification: research.clarify
					? "Which product, version or vendor advisory identifies the vulnerability?"
					: undefined,
			};
			if (args.defaultPolicy)
				report.notes.push(
					"Documented default accuracy selection: High and Medium selected; Low excluded. Name the application to verify its attached policy.",
				);
			if (pages > 1) report.notes.push(`Literal matches page ${page}/${pages} (--page N).`);
			if (coverage && ns && transport && url) {
				await addResearchCoverage(
					report,
					candidates,
					ns,
					read,
					application,
					research.catalog?.version,
					signal,
					scope,
					undefined,
					args.request,
					kindSwitch,
				);
			} else if (coverage)
				report.notes.push("Select an F5 login profile and default namespace to check application configuration.");
			saveLookup(
				report,
				candidates
					.filter(candidate => candidate.published && candidate.matched !== false)
					.map(candidate => candidate.id),
			);
			const verifiedTargets = candidates
				.filter(candidate => candidate.published && candidate.matched !== false)
				.map(candidate => ({
					id: candidate.id,
					signatures: candidate.associations
						.filter(item => item.basis !== "Catalog text")
						.map(item => item.signature),
				}));
			const missingExact =
				exact &&
				query
					.toUpperCase()
					.split(/\s*,\s*/)
					.some(id => !verifiedTargets.some(target => target.id === id));
			await checkProtection(
				report,
				!exact || missingExact || report.clarification ? [] : verifiedTargets,
				research.catalog?.version,
			);
			const cves = cvesBySignature(candidates);
			return {
				content: [
					{
						type: "text",
						text: [
							report.summary,
							...(report.qualification
								? Object.entries(qualificationFields(report.qualification)).map(
										([label, value]) => `${label}: ${value}`,
									)
								: []),
							...(report.criteria?.length ? [`Criteria: ${report.criteria.join(" · ")}`] : []),
							...candidates
								.filter(c => !matched || c.matched !== false)
								.map(c => `${c.id} · ${candidateFinding(c, report)}\n${c.links.slice(0, 2).join(" ")}`),
							...report.notes,
							...new Set(
								[
									report.coverage,
									...(report.combinedCoverage ? [] : candidates.map(candidate => candidate.coverage)),
								].flatMap(coverage =>
									coverage ? [...coverageSummary(coverage), ...scopeFindings(coverage, cves)] : [],
								),
							),
							...additionalSignatures(report, candidates).map(s => `${s.id} · ${s.name}`),
							...(report.clarification ? [report.clarification] : []),
						].join("\n"),
					},
				],
				details: report,
			};
		}
		if (!catalog) throw Error("F5 catalog unavailable.");
		const pages = Math.max(1, Math.ceil(matches.length / size));
		if (page > pages) throw Error(`Page ${page} is outside the available range (1–${pages}).`);
		let summary = `${matches.length} matching signature${matches.length === 1 ? "" : "s"}${query ? ` for ${query}` : ""}`;
		summary += ` · catalog ${catalog.version} · ${catalog.entries.length} total`;
		if (pages > 1) summary += ` · page ${page}/${pages} (--page N, --size 10|50|100)`;
		const shown = matches.slice((page - 1) * size, page * size);
		if (args.defaultPolicy)
			notes.push(
				...shown.map(
					signature =>
						`Documented default · ${signature.id} · ${signature.accuracy || "Unknown"} accuracy · ${configuredAction(defaultAccuracy, signature)}`,
				),
			);
		const report: SignatureReport = {
			summary,
			notes,
			signatures: shown,
			totalMatches: matches.length,
			lookup,
			show: Boolean(args.show),
		};
		if (coverage) {
			if (!exactCve.test(query) && matches.length > 100)
				throw Error("Narrow coverage to a CVE, signature ID or more specific query.");
			const full = await assessApplications(
				ns,
				matches,
				read,
				signal,
				catalog.version,
				scope,
				application,
				undefined,
				args.request,
				kindSwitch,
			);
			report.coverage = scopeCoverage(full, ns, application);
			notes.push(...report.coverage.warnings);
		}
		await checkProtection(
			report,
			numeric && matches.length ? [{ id: query, signatures: matches }] : [],
			catalog.version,
		);
		const text = [
			report.summary,
			...(report.qualification
				? Object.entries(qualificationFields(report.qualification)).map(([label, value]) => `${label}: ${value}`)
				: []),
			...notes,
			...(report.coverage ? [...coverageSummary(report.coverage), ...report.coverage.warnings] : []),
			...report.signatures.map(s => `${s.id} · ${s.name}`),
			...(report.coverage ? scopeFindings(report.coverage) : []),
		];
		saveLookup(report);
		return { content: [{ type: "text", text: text.join("\n") }], details: report };
	}
}
