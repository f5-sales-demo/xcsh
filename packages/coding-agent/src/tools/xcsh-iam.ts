import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { consoleContext, lookupConsole } from "../internal-urls/console-links";
import iamDescription from "../prompts/tools/xcsh-iam.md" with { type: "text" };
import { XCSH_LOGIN_PROFILE } from "../services/xcsh-env";
import { type IamQuery, type IamToolReport, readIamReport, reuseIamList, validateIamQuery } from "../services/xcsh-iam";
import { iamCollectionNames, iamCollections } from "../services/xcsh-iam-paths";
import { xcshRequestScope } from "../services/xcsh-request-scope";
import {
	findIamReport,
	IAM_ANALYSIS_READ,
	IAM_REPORT_ALREADY_SHOWN,
	IAM_TOOL,
	type IamAnalysis,
	iamAnalysisFacts,
	iamBinding,
	isIamFollowUp,
} from "../session/xcsh-iam-intent";
import type { ActiveHumanInput, ToolSession } from "./index";
import { XcshApiTool } from "./xcsh-api";

const inputText = Type.String({ minLength: 1, maxLength: 253 });
const schema = Type.Object(
	{
		action: Type.Union([Type.Literal("list"), Type.Literal("show"), Type.Literal("overview")]),
		collection: Type.Optional(Type.Union(iamCollectionNames.map(name => Type.Literal(name)))),
		name: Type.Optional(inputText),
		filters: Type.Optional(
			Type.Object(
				{
					search: Type.Optional(inputText),
					status: Type.Optional(inputText),
					namespace: Type.Optional(inputText),
					group: Type.Optional(inputText),
					role: Type.Optional(inputText),
					apiGroup: Type.Optional(inputText),
					tenantOwner: Type.Optional(Type.Boolean()),
				},
				{ additionalProperties: false },
			),
		),
		contextName: Type.Optional(inputText),
	},
	{ additionalProperties: false },
);

export { type IamToolReport, isIamToolReport } from "../services/xcsh-iam";

export type IamToolResult = AgentToolResult<IamToolReport | undefined> & { isError?: boolean };
export const kPrepareIamAnalysis = Symbol("prepareIamAnalysis");

function failure(message: string): IamToolResult {
	return { content: [{ type: "text", text: message }], details: undefined, isError: true };
}

export class XcshIamTool implements AgentTool<typeof schema, IamToolReport | undefined> {
	readonly name = IAM_TOOL;
	readonly label = "IAM";
	readonly description = iamDescription.trim();
	readonly parameters = schema;
	readonly strict = false;
	// Keep older arguments visible to execute so it can return a specific migration error.
	readonly lenientArgValidation = true;
	readonly concurrency = "exclusive";
	readonly #api: XcshApiTool;
	readonly #preparedAnalyses = new Map<string, { selection: IamAnalysis; binding: string }>();
	readonly #shownReports = new WeakMap<ActiveHumanInput, Set<string>>();

	constructor(private readonly session: ToolSession) {
		this.#api = new XcshApiTool(session);
	}

	readonly [kPrepareIamAnalysis] = (callId: string, selection: IamAnalysis, binding: string): (() => void) => {
		this.#preparedAnalyses.set(callId, { selection, binding });
		return () => {
			this.#preparedAnalyses.delete(callId);
		};
	};

	async execute(id: string, params: IamQuery, signal?: AbortSignal): Promise<IamToolResult> {
		const analysis = this.#preparedAnalyses.get(id);
		const field = analysis?.selection.field;
		const accountField = field === "created" || field === "otpEnabled" ? field : undefined;
		if (params && typeof params === "object" && ("page" in params || "pageSize" in params))
			return failure("IAM reports now return all matches. Omit page and pageSize.");
		if (!Value.Check(schema, params)) return failure("Provide a read-only IAM action and supported arguments.");
		const issue = validateIamQuery(params);
		if (issue) return failure(issue);
		const turn = this.session.getActiveHumanInput?.();
		const shown = turn && (this.#shownReports.get(turn) ?? new Set<string>());
		let reportKey: string | undefined;
		try {
			const report = await this.#api.withIamRead(
				params.contextName,
				async (get, snapshot): Promise<IamToolReport | undefined> => {
					const scope = {
						tenant: xcshRequestScope(snapshot, []).tenant ?? null,
						contextName:
							snapshot.authority === "context" ? (snapshot.environment[XCSH_LOGIN_PROFILE] ?? null) : null,
					};
					const binding = iamBinding(snapshot);
					if (binding && shown) {
						reportKey = JSON.stringify([
							binding,
							params.action,
							params.collection,
							params.name,
							Object.entries(params.filters ?? {}).sort(),
						]);
						if (shown.has(reportKey)) return;
					}
					if (!accountField && binding && isIamFollowUp(this.session.getActiveHumanQuestion?.() ?? "")) {
						const previous = findIamReport(this.session.getSessionManager?.().getBranch() ?? [], binding);
						const reused = previous && reuseIamList(previous, params);
						if (reused) return reused;
						if (
							previous?.action === "show" &&
							params.action === "show" &&
							previous.lookup === "found" &&
							previous.completeness === "complete" &&
							previous.collection === params.collection &&
							previous.rows[0]?.name === params.name
						)
							return { ...previous, reused: true };
					}
					const report = await readIamReport(params, scope, get, signal, undefined, { accountField });
					const context = consoleContext(snapshot);
					const collections = report.collection ? [report.collection] : iamCollectionNames;
					const consoleLinks = collections.flatMap(
						collection =>
							lookupConsole(context, { action: "link", query: iamCollections[collection].route }).links,
					);
					return { ...report, consoleLinks, binding };
				},
				signal,
			);
			if (!report) return { content: [{ type: "text", text: IAM_REPORT_ALREADY_SHOWN }], details: undefined };
			if (analysis) {
				if (signal?.aborted || report.binding !== analysis.binding)
					return failure("The IAM analysis was superseded.");
				const facts = iamAnalysisFacts(report, analysis.selection);
				if (!facts) return failure("The requested IAM facts could not be verified.");
				return {
					content: [
						{ type: "text", text: IAM_ANALYSIS_READ },
						{ type: "text", text: facts },
					],
					details: undefined,
				};
			}
			if (turn && shown && reportKey && report.completeness === "complete") {
				shown.add(reportKey);
				this.#shownReports.set(turn, shown);
			}
			return {
				content: [{ type: "text", text: JSON.stringify(report) }],
				details: report,
				isError: report.completeness === "unavailable" || undefined,
			};
		} catch (error) {
			if (signal?.aborted) return failure("IAM report cancelled.");
			// Only report locally defined admission errors. Upstream responses and credentials stay private.
			if (
				error instanceof Error &&
				[
					"The active XC login profile changed. Run the IAM report again.",
					"Tenant-wide IAM reports are unavailable in this namespace-scoped session.",
					"The active XC login profile does not match the requested IAM context.",
					"Activate an XC login profile with a standard API token.",
				].includes(error.message)
			)
				return failure(error.message);
			return failure("The IAM report could not be completed.");
		}
	}
}
