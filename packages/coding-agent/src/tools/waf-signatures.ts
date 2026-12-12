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

function candidateFinding(c: CandidateReport, unavailable?: boolean): string {
	const groups = new Map<string, string[]>();
	for (const { signature, basis } of c.associations) {
		const ids = groups.get(basis) ?? [];
		ids.push(signature.id);
		groups.set(basis, ids);
	}
	const mappings = [...groups].map(
		([basis, ids]) => `${basis}: ${ids.length <= 3 ? ids.join(", ") : `${ids.length} signatures`}`,
	);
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

export function signatureView(report: SignatureReport, expanded: boolean, width: number): PluginView {
	const sections: NonNullable<PluginView["sections"]>[number][] = [];
	const visible = (expanded ? report.candidates : report.candidates?.slice(0, 3)) ?? [];
	for (const candidate of visible) {
		sections.push({
			kind: "fields",
			title: candidate.id,
			previewFields: "all",
			values: {
				Finding: candidateFinding(candidate, report.catalogUnavailable),
				Sources: (expanded ? candidate.links : candidate.links.slice(0, 2)).join("\n"),
			},
		});
		if (expanded) {
			for (const { signature, basis, url } of candidate.associations)
				sections.push({
					kind: "fields",
					title: `${signature.id} · ${signature.name}`,
					previewFields: "all",
					values: {
						Association: basis,
						Accuracy: signature.accuracy,
						Risk: signature.risk,
						References: [url, ...signature.references].filter(Boolean).join("\n"),
					},
				});
			for (const row of candidate.coverage?.rows ?? [])
				sections.push({
					kind: "fields",
					title: `${candidate.id} · ${row.kind}/${row.name}`,
					previewFields: "all",
					values: { "Configured posture": row.status, Evidence: row.evidence.join("\n") },
				});
		}
	}
	const signatures = additionalSignatures(report, visible);
	if (signatures.length) {
		const columns = [
			{ key: "id", label: "ID", minWidth: 9 },
			{ key: "name", label: "Signature" },
		];
		if (width >= 75) columns.push({ key: "risk", label: "Risk" }, { key: "accuracy", label: "Accuracy" });
		if (width >= 100) columns.push({ key: "systems", label: "Affected systems" });
		sections.push({
			kind: "table",
			title: visible.length
				? "Additional literal matches"
				: report.candidates
					? "Literal catalog matches"
					: undefined,
			columns,
			rows: signatures.map(s => ({ ...s, systems: s.systems.join(", ") })),
			previewRows: signatures.length,
		});
		if (!report.coverage && (expanded || report.show))
			for (const s of signatures) {
				sections.push({
					kind: "fields",
					title: `${s.id} · ${s.name}`,
					previewFields: "all",
					values: {
						"Attack type": s.attack_type,
						Risk: s.risk,
						Accuracy: s.accuracy,
						Systems: s.systems.join(", "),
						"Last update": s.last_update ?? "Unavailable",
						Description: s.description ?? "Unavailable",
						References: s.references.join("\n") || "None listed",
					},
				});
			}
	}
	if (report.coverage && (!report.candidates || expanded || report.show)) {
		sections.push({
			kind: "table",
			columns: [
				{ key: "name", label: "Application" },
				{ key: "kind", label: "Kind" },
				{ key: "status", label: "Configured posture" },
			],
			rows: report.coverage.rows.map(r => ({ ...r })),
			previewRows: report.coverage.rows.length,
		});
		if (expanded || report.show)
			for (const r of report.coverage.rows)
				sections.push({
					kind: "fields",
					title: `${r.kind}/${r.name}`,
					values: { Evidence: r.evidence.join("\n") },
					previewFields: "all",
				});
	}
	if (report.candidates && report.notes.length)
		sections.push({
			kind: "fields",
			title: "Search evidence",
			values: { Results: report.notes.join("\n") },
			previewFields: "all",
		});
	if (report.clarification) sections.push({ kind: "markdown", text: report.clarification });
	return {
		summary: report.summary,
		warnings: report.candidates ? undefined : report.notes,
		sections,
		expandedEvidence: "provided",
		completeness: "provided",
	};
}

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
	readonly name = "waf_signatures";
	readonly label = "WAF signatures";
	readonly parameters = schema;
	readonly description =
		"Look up the live F5 WAF signature catalog, exact CVEs, and application WAF coverage. Use for signature, vulnerability protection and catalog questions.";
	private readonly catalog = new SignatureCatalog();
	private previous?: { key: string; query: string; nickname: boolean };
	private invocation = 0;
	constructor(private readonly session: ToolSession) {}
	readonly presentation = {
		result: (result: AgentToolResult<SignatureReport>, options: { expanded: boolean; width?: number }) =>
			result.details ? signatureView(result.details, options.expanded, options.width ?? 80) : undefined,
	};

	async execute(
		_id: string,
		args: Static<typeof schema>,
		signal?: AbortSignal,
	): Promise<AgentToolResult<SignatureReport>> {
		const { environment, source, authority } = captureContextExecution(this.session.settings);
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
				]),
			)
			.digest("hex");
		const transport = token && new SingleAttemptTransport(token, signal);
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
