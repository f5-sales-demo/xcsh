import { createHash } from "node:crypto";
import type { AgentTool, AgentToolResult, PluginView } from "@f5-sales-demo/pi-agent-core";
import { SingleAttemptTransport } from "@f5-sales-demo/xcsh-f5-core";
import { type Static, Type } from "@sinclair/typebox";
import { captureContextExecution } from "../services/context-execution";
import { assessApplications, type CoverageReport, prepareApplicationAssessment } from "../services/waf-coverage";
import { type Candidate, researchSignatures, searchCveKeywords } from "../services/waf-research";
import {
	exactCve,
	publishedRecord,
	type ReadApi,
	type Signature,
	SignatureCatalog,
	vulnerabilityDescription,
} from "../services/waf-signatures";
import { assertDelegatedRequest } from "../services/xcsh-delegated-access";
import { urlHyperlink } from "../tui/hyperlink";
import type { ToolSession } from "./index";

const schema = Type.Object(
	{
		query: Type.String({
			maxLength: 200,
			description:
				"CVE, ID, text, or field filter (risk:, accuracy:, system:, attack_type:, name:). Empty to browse.",
		}),
		coverage: Type.Optional(
			Type.Boolean({ description: "Check application configuration in the bound default namespace." }),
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
			Type.String({ minLength: 1, maxLength: 253, description: "Show coverage evidence for one application name." }),
		),
		show: Type.Optional(Type.Boolean({ description: "Show signature details." })),
		page: Type.Optional(Type.Integer({ minimum: 1 })),
		size: Type.Optional(Type.Union([Type.Literal(10), Type.Literal(50), Type.Literal(100)])),
	},
	{ additionalProperties: false },
);

interface CandidateReport extends Candidate {
	coverageUnknown?: boolean;
	advisoryCoverage?: boolean;
	coverage?: CoverageReport;
}

export interface SignatureReport {
	summary: string;
	notes: string[];
	signatures: Signature[];
	totalMatches?: number;
	show: boolean;
	coverage?: CoverageReport;
	candidates?: CandidateReport[];
	catalogUnavailable?: boolean;
	clarification?: string;
}

function configuration(report: CoverageReport): string {
	const counts = new Map<string, number>();
	for (const row of report.rows) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
	return [...counts].map(([status, n]) => `${n} ${status}`).join(", ") || "No visible applications";
}

function signatureAssociations(c: CandidateReport): Array<[string, string]> {
	const groups = new Map<string, string[]>();
	for (const { signature, basis } of c.associations) {
		const ids = groups.get(basis) ?? [];
		ids.push(signature.id);
		groups.set(basis, ids);
	}
	return [...groups].map(([basis, ids]) => [basis, ids.length <= 3 ? ids.join(", ") : `${ids.length} signatures`]);
}

function candidateFinding(c: CandidateReport, unavailable?: boolean): string {
	const mappings = signatureAssociations(c).map(([basis, ids]) => `${basis}: ${ids}`);
	return [
		c.reason,
		c.published ? "Published CVE" : "Publication unverified",
		...mappings,
		...(mappings.length ? [] : [unavailable ? "F5 catalog unavailable" : "No F5 signature association found"]),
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
					{ key: "risk", label: "Risk", minWidth: 4 },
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

function signatureDetails(s: Signature, basis?: string, url?: string): Section[] {
	return [
		fields(
			{
				...(basis ? { Association: basis } : {}),
				"Attack type": s.attack_type,
				Risk: s.risk,
				Accuracy: s.accuracy,
				Systems: s.systems.join(", "),
				"Last update": s.last_update ?? "Unavailable",
			},
			`${s.id} · ${s.name}`,
		),
		{ kind: "code", title: "Description", text: s.description || "Unavailable" },
		referenceList("References", url ? [url, ...s.references] : s.references),
	];
}

function coverageSections(report: CoverageReport, evidence: boolean, title?: string): Section[] {
	if (!report.rows.length) return [];
	const sections: Section[] = [
		{
			kind: "table",
			title,
			columns: [
				{ key: "name", label: "Application" },
				{ key: "kind", label: "Resource kind", minWidth: 13 },
				{ key: "status", label: "Configured posture", minWidth: 18 },
			],
			rows: report.rows.map(({ name, kind, status }) => ({ name, kind, status })),
			previewRows: report.rows.length,
			layout: "frameless",
		},
	];
	if (evidence) {
		for (const { name, kind, evidence, verifiedSites } of report.rows) {
			const deployment = evidence.filter(line => line.startsWith("Verified signature catalog "));
			const policy = evidence.filter(line => !line.startsWith("Verified signature catalog "));
			const sites = deployment.join("\n") || verifiedSites?.join(", ");
			if (policy.length || sites)
				sections.push(
					fields(
						{
							...(policy.length ? { "Policy evidence": policy.join("\n") } : {}),
							...(sites ? { "Verified serving sites": sites } : {}),
						},
						`${name} · ${kind}`,
					),
				);
		}
	}
	return sections;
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

export function signatureView(report: SignatureReport, expanded: boolean): PluginView {
	if (hasSingleSignatureTable(report)) return singleSignatureTable(report);
	const sections: Section[] = [];
	const warnings: string[] = [];
	const searchEvidence: string[] = [];
	const webSourceUrls: string[] = [];
	const candidates = report.candidates ?? [];
	const visible = expanded ? candidates : candidates.slice(0, 3);
	const signatures = additionalSignatures(report, visible);
	const coverage = report.coverage;
	const showSignatureDetails = (expanded || report.show) && !coverage;
	let namespacePosture: string | undefined;
	let hasHiddenDetails =
		candidates.length > visible.length || (!showSignatureDetails && !coverage && signatures.length > 0);

	for (const note of report.notes) {
		// Previously saved reports include literal expansion instructions in the model-facing text.
		if (note.startsWith("Expand for ")) continue;
		const text = note.replace(/ Expand for application evidence\.$/, "");
		if (!candidates.length && coverage && text.startsWith("Namespace ")) {
			namespacePosture = text;
		} else if (/^(?:Namespace |Application configuration in namespace |Literal matches page )/.test(text)) {
			sections.push({ kind: "code", text });
		} else if (text.startsWith("Web sources:")) {
			webSourceUrls.push(...text.slice("Web sources:".length).trim().split(/\s+/).filter(Boolean));
		} else if (/^(?:CVE Program:|Configured web search:|F5 catalog .*:)/.test(text)) {
			searchEvidence.push(text);
		} else {
			warnings.push(text);
		}
	}

	if (coverage) {
		const showTable = !report.candidates || expanded;
		if (showTable) sections.push(...coverageSections(coverage, expanded, "Application coverage"));
		hasHiddenDetails ||=
			coverage.rows.length > 0 &&
			(!showTable || coverage.rows.some(row => row.evidence.length || row.verifiedSites?.length));
	}
	for (const candidate of visible) {
		const mappings = signatureAssociations(candidate);
		const posture = candidate.coverage
			? `${candidate.advisoryCoverage ? "Advisory-linked signatures: " : ""}${configuration(candidate.coverage)}`
			: candidate.coverageUnknown
				? "CVE-specific configuration unknown"
				: undefined;
		const id = exactCve.test(candidate.id)
			? urlHyperlink(`https://www.cve.org/CVERecord?id=${candidate.id}`, candidate.id)
			: candidate.id;
		sections.push(
			fields(
				{
					Match: candidate.reason,
					...(mappings.length
						? Object.fromEntries(mappings)
						: report.catalogUnavailable
							? {}
							: { Signatures: "No F5 signature association found" }),
					...(posture ? { "Configured posture": posture } : {}),
				},
				`${id} · ${candidate.published ? "Published" : "Publication unverified"}`,
			),
		);
		if (expanded) {
			if (candidate.links.length) sections.push(referenceList("Sources", candidate.links));
			if (candidate.coverage) sections.push(...coverageSections(candidate.coverage, true, "Application coverage"));
			for (const { signature, basis, url } of candidate.associations)
				sections.push(...signatureDetails(signature, basis, url));
		}
		hasHiddenDetails ||= Boolean(
			candidate.links.length || candidate.associations.length || candidate.coverage?.rows.length,
		);
	}

	if (signatures.length && !(signatures.length === 1 && showSignatureDetails)) {
		sections.push({
			kind: "table",
			layout: "frameless",
			title: visible.length
				? "Additional literal matches"
				: report.candidates
					? "Literal catalog matches"
					: undefined,
			columns: [
				{ key: "id", label: "ID", minWidth: Math.max(...signatures.map(s => s.id.length)) },
				{ key: "name", label: "Signature", minWidth: 14 },
				{ key: "risk", label: "Risk" },
				{ key: "accuracy", label: "Accuracy" },
				{ key: "systems", label: "Affected systems" },
			],
			rows: signatures.map(s => ({ ...s, systems: s.systems.join(", ") || "—" })),
			previewRows: signatures.length,
		});
	}
	if (showSignatureDetails) sections.push(...signatures.flatMap(s => signatureDetails(s)));
	if (expanded && searchEvidence.length)
		sections.push(
			fields(
				Object.fromEntries(
					searchEvidence.map(line => {
						const separator = line.indexOf(":");
						return separator < 0 ? [line, ""] : [line.slice(0, separator), line.slice(separator + 1).trim()];
					}),
				),
				"Search evidence",
			),
		);
	if (expanded && webSourceUrls.length) sections.push(referenceList("Web sources", webSourceUrls));
	if (report.clarification) sections.push({ kind: "code", text: report.clarification });
	if (report.catalogUnavailable && !warnings.some(warning => /F5 catalog unavailable/i.test(warning)))
		warnings.unshift("F5 catalog unavailable; signature counts unknown.");
	return {
		summary: namespacePosture ? `${namespacePosture}\n${report.summary}` : report.summary,
		warnings: [...new Set(warnings)],
		sections,
		hasHiddenDetails: !expanded && (hasHiddenDetails || searchEvidence.length > 0),
		expandedEvidence: "provided",
		completeness: "provided",
	};
}

export const WAF_SIGNATURE_TOOL_NAME = "waf_signatures";
export const WAF_SIGNATURE_TITLE = "WAF signatures";

export const wafSignaturePresentation = {
	call(args: Record<string, unknown>): PluginView {
		const values: Record<string, string> = {};
		for (const [key, value] of Object.entries(args ?? {})) {
			if (value !== undefined)
				values[key === "query" ? "Query" : key] = key === "query" && !value ? "Browse catalog" : String(value);
		}
		return { sections: [fields(values)] };
	},
	result(result: AgentToolResult<SignatureReport>, options: { expanded: boolean }): PluginView {
		try {
			const report = result.details;
			if (typeof report?.summary === "string" && Array.isArray(report.signatures) && Array.isArray(report.notes))
				return signatureView(report, options.expanded);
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

async function addResearchCoverage(
	report: SignatureReport,
	candidates: CandidateReport[],
	ns: string,
	read: ReadApi,
	application?: string,
	version?: string,
	signal?: AbortSignal,
) {
	const assess = await prepareApplicationAssessment(ns, read, signal, version);
	const warnings = new Set<string>();
	const assessed = new Map<string, CoverageReport>();
	const evaluate = async (signatures: Signature[]) => {
		const group = signatures.map(s => s.id).join(",");
		let result = assessed.get(group);
		if (!result) {
			const full = await assess(signatures);
			for (const warning of full.warnings) warnings.add(warning);
			result = application
				? { ...full, rows: full.rows.filter(r => r.name === application || `${r.kind}/${r.name}` === application) }
				: full;
			assessed.set(group, result);
		}
		return result;
	};
	for (const candidate of candidates) {
		const explicit = candidate.associations.filter(a => a.basis === "Explicit CVE reference");
		const linked = explicit.length ? explicit : candidate.associations.filter(a => a.basis === "F5 advisory");
		if (candidate.published && linked.length) {
			candidate.coverage = await evaluate(linked.map(a => a.signature));
			candidate.advisoryCoverage = !explicit.length;
		} else candidate.coverageUnknown = true;
	}
	if (!candidates.length || candidates.some(c => !c.coverage)) {
		report.coverage = await evaluate([]);
		report.notes.push(
			`Namespace ${ns}: ${configuration(report.coverage)}. ${!candidates.length ? "CVE-specific enforcement unknown. " : ""}Expand for application evidence.`,
		);
	}
	if (!report.coverage) report.notes.push(`Application configuration in namespace ${ns}.`);
	if (application && ![...assessed.values()].some(r => r.rows.length))
		report.notes.push("Application not found in the visible inventory.");
	report.notes.push(...warnings);
	const verified = [...assessed.values()].some(r => r.rows.some(row => row.verifiedSites?.length));
	report.notes.push(
		verified
			? "Expand for verified serving sites per candidate and application."
			: "Serving-site signature deployment unverified.",
	);
}

export class WafSignaturesTool implements AgentTool<typeof schema, SignatureReport> {
	readonly name = WAF_SIGNATURE_TOOL_NAME;
	readonly label = WAF_SIGNATURE_TITLE;
	readonly parameters = schema;
	readonly description =
		"Look up the live F5 WAF signature catalog, exact CVEs, and application WAF coverage. Use for signature, vulnerability protection and catalog questions.";
	private readonly catalog = new SignatureCatalog();
	private previous?: { key: string; query: string; nickname: boolean };
	private invocation = 0;
	constructor(private readonly session: ToolSession) {}
	readonly presentation = wafSignaturePresentation;

	async execute(
		_id: string,
		args: Static<typeof schema>,
		signal?: AbortSignal,
	): Promise<AgentToolResult<SignatureReport>> {
		const { environment, source, authority, delegatedTenant } = captureContextExecution(this.session.settings);
		const url = environment.XCSH_API_URL?.replace(/\/+$/, ""),
			token = environment.XCSH_API_TOKEN,
			ns = environment.XCSH_NAMESPACE ?? "";
		const key = createHash("sha256")
			.update(
				JSON.stringify([
					this.session.getSessionId?.(),
					url,
					token,
					ns,
					environment.XCSH_CONTEXT_NAME,
					source,
					authority,
					delegatedTenant?.tenantId,
				]),
			)
			.digest("hex");
		const transport =
			token &&
			new SingleAttemptTransport(
				token,
				signal,
				delegatedTenant && url ? requestUrl => assertDelegatedRequest(url, requestUrl) : undefined,
			);
		const read = async (path: string) => {
			if (!url || !transport)
				throw Error("Select an F5 context with /context before reading the catalog or application inventory.");
			const response = await transport.request({ url: url + path, method: "GET" });
			if (response.httpStatus < 200 || response.httpStatus >= 300)
				throw Error(`F5 read failed for ${path} (HTTP ${response.httpStatus})`);
			return response.body;
		};
		const revision = ++this.invocation;
		const notes: string[] = [];
		let query = args.query.trim();
		let nickname =
			args.nickname ?? Boolean(query && !/^(?:name|risk|accuracy|attack[_ -]?type|systems?):/i.test(query));
		if (args.previous && !query) {
			if (this.previous?.key !== key)
				throw Error("Which CVE, signature ID or vulnerability nickname should I look up?");
			query = this.previous.query;
			nickname = this.previous.nickname;
		}
		const page = args.page ?? 1,
			size = args.size ?? 10;
		if (!Number.isSafeInteger(page) || page < 1 || ![10, 50, 100].includes(size))
			throw Error("Invalid catalog page or page size.");
		if (args.coverage && !query) throw Error("Supply a CVE or signature for coverage.");
		const snapshot = this.catalog.refresh(key, read);
		const exact = exactCve.test(query);
		const description = nickname && !exact && !/^\d+$/.test(query) ? vulnerabilityDescription(query) : "";
		const catalog = description
			? undefined
			: await snapshot.catch(error => {
					if (!exact) throw error;
					return undefined;
				});
		const matches = catalog?.find(query) ?? [];
		if (revision === this.invocation && (description || exact || /^\d+$/.test(query)))
			this.previous = { key, query: description || query, nickname: !!description };
		if (description || (exact && !matches.length)) {
			const term = description || query.toUpperCase();
			const research = await researchSignatures(
				term,
				{
					catalog: snapshot,
					web: async alias => {
						if (this.session.getToolDefinition && !this.session.getToolDefinition("web_search"))
							throw Error("Web search unavailable in this session");
						const { runSearchQuery } = await import("../web/search");
						const result = await runSearchQuery({ query: alias, limit: 8 }, signal, this.session);
						const response = result.details.response;
						if (!response || (result.isError && !response.sources.length && !response.citations?.length))
							throw Error(result.details.error ?? "Web search unavailable");
						return { ...response, partial: result.isError };
					},
					keyword: alias => searchCveKeywords(alias, signal),
					record: id => publishedRecord(id, signal),
				},
				signal,
			);
			const candidates: CandidateReport[] = research.candidates;
			const pages = Math.max(1, Math.ceil(research.literal.length / size));
			if (page > pages) throw Error(`Page ${page} is outside the available range (1–${pages}).`);
			const report: SignatureReport = {
				summary: candidates.length
					? `${term} · ${candidates.length} possible CVE ${candidates.length === 1 ? "match" : "matches"}`
					: `${term} · CVE identity unverified`,
				notes: research.notes,
				signatures: research.literal.slice((page - 1) * size, page * size),
				show: Boolean(args.show),
				candidates,
				catalogUnavailable: !research.catalog,
				clarification: research.clarify
					? "Which product, version or vendor advisory identifies the vulnerability?"
					: undefined,
			};
			if (exact && research.catalog) report.summary = `No F5 signature explicitly references ${term}`;
			if (pages > 1) report.notes.push(`Literal matches page ${page}/${pages} (--page N).`);
			if (candidates.length > 3) report.notes.push(`Expand for ${candidates.length - 3} more candidates.`);
			if (args.coverage && ns && transport && url) {
				await addResearchCoverage(
					report,
					candidates,
					ns,
					read,
					args.application,
					research.catalog?.version,
					signal,
				);
			} else if (args.coverage)
				report.notes.push("Select an F5 context and default namespace to check application configuration.");
			return {
				content: [
					{
						type: "text",
						text: [
							report.summary,
							...candidates
								.slice(0, 3)
								.map(
									c =>
										`${c.id} · ${candidateFinding(c, report.catalogUnavailable)}\n${c.links.slice(0, 2).join(" ")}`,
								),
							...report.notes,
							...additionalSignatures(report, candidates.slice(0, 3)).map(s => `${s.id} · ${s.name}`),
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
		const report: SignatureReport = {
			summary,
			notes,
			signatures: matches.slice((page - 1) * size, page * size),
			totalMatches: matches.length,
			show: Boolean(args.show),
		};
		if (args.coverage) {
			if (!exactCve.test(query) && matches.length > 100)
				throw Error("Narrow coverage to a CVE, signature ID or more specific query.");
			report.coverage = await assessApplications(ns, matches, read, signal, catalog.version);
			notes.push(
				ns +
					" · " +
					report.coverage.rows.length +
					" applications" +
					(report.coverage.warnings.length ? " observed (incomplete inventory)" : "") +
					" · " +
					configuration(report.coverage),
			);
			notes.push(...report.coverage.warnings);
			const verified = report.coverage.rows.filter(r => r.verifiedSites?.length);
			notes.push(
				verified.length
					? `Matching catalog deployment verified at named sites for ${verified.length} applications; see application evidence. Other sites unverified.`
					: "Serving-site signature deployment unverified.",
			);
			if (args.application) {
				report.coverage.rows = report.coverage.rows.filter(
					r => r.name === args.application || `${r.kind}/${r.name}` === args.application,
				);
				if (!report.coverage.rows.length) notes.push("Application not found in the visible inventory.");
				report.show = true;
			}
		}
		const text = [
			summary,
			...notes,
			...report.signatures.map(s => `${s.id} · ${s.name}`),
			...(report.coverage?.rows ?? []).map(r => `${r.kind}/${r.name} · ${r.status}`),
		];
		return { content: [{ type: "text", text: text.join("\n") }], details: report };
	}
}
