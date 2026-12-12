import { createHash } from "node:crypto";
import type { AgentTool, AgentToolResult, PluginView } from "@f5-sales-demo/pi-agent-core";
import { SingleAttemptTransport } from "@f5-sales-demo/xcsh-f5-core";
import { type Static, Type } from "@sinclair/typebox";
import { captureContextExecution } from "../services/context-execution";
import { assessApplications, type CoverageReport } from "../services/waf-coverage";
import {
	exactCve,
	publishedCna,
	publishedRecord,
	resolveNickname,
	type Signature,
	SignatureCatalog,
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
					"Resolve a vulnerability nickname through configured search and a published CVE Numbering Authority record.",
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

export interface SignatureReport {
	summary: string;
	notes: string[];
	signatures: Signature[];
	show: boolean;
	coverage?: CoverageReport;
}

export function signatureView(report: SignatureReport, expanded: boolean, width: number): PluginView {
	const sections: NonNullable<PluginView["sections"]>[number][] = [];
	if (report.signatures.length) {
		const columns = [
			{ key: "id", label: "ID", minWidth: 9 },
			{ key: "name", label: "Signature" },
		];
		if (width >= 75) columns.push({ key: "risk", label: "Risk" }, { key: "accuracy", label: "Accuracy" });
		if (width >= 100) columns.push({ key: "systems", label: "Affected systems" });
		sections.push({
			kind: "table",
			columns,
			rows: report.signatures.map(s => ({ ...s, systems: s.systems.join(", ") })),
			previewRows: report.signatures.length,
		});
		if (!report.coverage && (expanded || report.show))
			for (const s of report.signatures) {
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
	if (report.coverage) {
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
	return {
		summary: report.summary,
		warnings: report.notes,
		sections,
		expandedEvidence: "provided",
		completeness: "provided",
	};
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
		if (!url || !token) throw Error("Select an F5 context with /context before looking up signatures.");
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
		const transport = new SingleAttemptTransport(token, signal);
		const read = async (path: string) => {
			const response = await transport.request({ url: url + path, method: "GET" });
			if (response.httpStatus < 200 || response.httpStatus >= 300)
				throw Error(`F5 read failed for ${path} (HTTP ${response.httpStatus})`);
			return response.body;
		};
		const revision = ++this.invocation;
		const notes: string[] = [];
		let query = args.query.trim();
		let nickname = Boolean(args.nickname);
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
		const catalog = await this.catalog.refresh(key, read);
		let matches = catalog.find(query);
		let unresolved = false;
		if (nickname && query && !exactCve.test(query) && !/^\d+$/.test(query)) {
			const mapping = await resolveNickname(
				query,
				async alias => {
					if (this.session.getToolDefinition && !this.session.getToolDefinition("web_search"))
						throw Error("Web search unavailable in this session");
					const { runSearchQuery } = await import("../web/search");
					const result = await runSearchQuery(
						{ query: `Vendor advisory or CVE Numbering Authority record explicitly naming ${alias}`, limit: 8 },
						signal,
						this.session,
					);
					if (result.isError) throw Error(result.details.error ?? "Web search unavailable");
					return result.details.response?.sources ?? [];
				},
				id => publishedRecord(id, signal),
			);
			signal?.throwIfAborted();
			notes.push(mapping.note);
			if (mapping.cve) {
				query = mapping.cve;
				matches = catalog.find(query);
			} else unresolved = true;
		}
		if (exactCve.test(query) && !matches.length) {
			const id = query.toUpperCase();
			try {
				const record = publishedCna(await publishedRecord(id, signal), id);
				notes.push(
					record
						? `Published CVE record: ${id}${record.title ? ` · ${String(record.title)}` : ""}`
						: "Publication unverified in CVE Services.",
				);
			} catch {
				signal?.throwIfAborted();
				notes.push("CVE Services unavailable; publication unverified.");
			}
		}
		if (revision === this.invocation && (nickname || exactCve.test(query) || /^\d+$/.test(query)))
			this.previous = { key, query, nickname: unresolved };
		const pages = Math.max(1, Math.ceil(matches.length / size));
		if (page > pages) throw Error(`Page ${page} is outside the available range (1–${pages}).`);
		let summary = `${matches.length} matching signature${matches.length === 1 ? "" : "s"}${query ? ` for ${query}` : ""}`;
		if (unresolved)
			summary = matches.length
				? `${matches.length} literal catalog matches for ${query}; CVE mapping unverified`
				: `No literal catalog match for ${query}; nickname unresolved`;
		else if (!matches.length && exactCve.test(query))
			summary = `No F5 signature explicitly references ${query.toUpperCase()}`;
		summary += ` · catalog ${catalog.version} · ${catalog.entries.length} total`;
		if (environment.XCSH_CONTEXT_NAME) summary += ` · ${environment.XCSH_CONTEXT_NAME}`;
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
			report.coverage = await assessApplications(ns, unresolved ? [] : matches, read, signal, catalog.version);
			const counts = new Map<string, number>();
			for (const row of report.coverage.rows) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
			notes.push(
				ns +
					" · " +
					report.coverage.rows.length +
					" applications" +
					(report.coverage.warnings.length ? " observed (incomplete inventory)" : "") +
					" · " +
					[...counts].map(([s, n]) => `${n} ${s}`).join(", "),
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
