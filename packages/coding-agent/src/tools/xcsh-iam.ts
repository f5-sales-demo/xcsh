import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { type ConsoleLink, consoleContext, lookupConsole } from "../internal-urls/console-links";
import iamDescription from "../prompts/tools/xcsh-iam.md" with { type: "text" };
import { XCSH_CONTEXT_NAME } from "../services/xcsh-env";
import { type IamQuery, type IamReport, readIamReport, validateIamQuery } from "../services/xcsh-iam";
import { iamCollectionNames, iamCollections } from "../services/xcsh-iam-paths";
import { xcshRequestScope } from "../services/xcsh-request-scope";
import type { ToolSession } from "./index";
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
		page: Type.Optional(Type.Integer({ minimum: 1, maximum: Math.floor(Number.MAX_SAFE_INTEGER / 100) })),
		pageSize: Type.Optional(Type.Union([Type.Literal(10), Type.Literal(50), Type.Literal(100)])),
		contextName: Type.Optional(inputText),
	},
	{ additionalProperties: false },
);

export type IamToolReport = IamReport & { consoleLinks: ConsoleLink[] };
export type IamToolResult = AgentToolResult<IamToolReport | undefined> & { isError?: boolean };

export function isIamToolReport(value: unknown): value is IamToolReport {
	if (!value || typeof value !== "object") return false;
	const report = value as Partial<IamToolReport>;
	return (
		report.schemaVersion === 1 &&
		!!report.scope &&
		!!report.counts &&
		(report.collection === undefined || Object.hasOwn(iamCollections, report.collection)) &&
		Array.isArray(report.rows) &&
		Array.isArray(report.warnings) &&
		Array.isArray(report.consoleLinks)
	);
}

function failure(message: string): IamToolResult {
	return { content: [{ type: "text", text: message }], details: undefined, isError: true };
}

export class XcshIamTool implements AgentTool<typeof schema, IamToolReport | undefined> {
	readonly name = "xcsh_iam";
	readonly label = "IAM";
	readonly description = iamDescription.trim();
	readonly parameters = schema;
	readonly strict = false;
	readonly concurrency = "exclusive";
	readonly #api: XcshApiTool;

	constructor(session: ToolSession) {
		this.#api = new XcshApiTool(session);
	}

	async execute(_id: string, params: IamQuery, signal?: AbortSignal): Promise<IamToolResult> {
		if (!Value.Check(schema, params)) return failure("Provide a read-only IAM action and supported arguments.");
		const issue = validateIamQuery(params);
		if (issue) return failure(issue);
		try {
			const report = await this.#api.withIamRead(
				params.contextName,
				async (get, snapshot): Promise<IamToolReport> => {
					const scope = {
						tenant: xcshRequestScope(snapshot, []).tenant ?? null,
						contextName:
							snapshot.authority === "context" ? (snapshot.environment[XCSH_CONTEXT_NAME] ?? null) : null,
					};
					const report = await readIamReport(params, scope, get, signal);
					const context = consoleContext(snapshot);
					const collections = report.collection ? [report.collection] : iamCollectionNames;
					const consoleLinks = collections.flatMap(
						collection =>
							lookupConsole(context, { action: "link", query: iamCollections[collection].route }).links,
					);
					return { ...report, consoleLinks };
				},
				signal,
			);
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
					"The active XC context changed. Run the IAM report again.",
					"Tenant-wide IAM reports are unavailable in this namespace-scoped session.",
					"The active XC context does not match the requested IAM context.",
					"Activate an XC context with a standard API token.",
				].includes(error.message)
			)
				return failure(error.message);
			return failure("The IAM report could not be completed.");
		}
	}
}
