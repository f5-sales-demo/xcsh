import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import { Text } from "@f5-sales-demo/pi-tui";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { renderQuotaCard } from "../modes/components/tenant-quota-report";
import { supportQuotaClauses } from "../routing/support-quota-clauses";
import { captureXcshToolExecution, isUnchangedConsoleExecution } from "../services/context-execution";
import { constrainQuotaArguments } from "../services/tenant-quota-intent";
import { formatTenantQuotaSummary } from "../services/tenant-quota-report";
import {
	queryTenantQuotas,
	rememberQuotaCategoryClarification,
	type TenantQuotaQuery,
	type TenantQuotaReport,
	tenantQuotaToolIntent,
} from "../services/tenant-quotas";
import { XCSH_NAMESPACE } from "../services/xcsh-env";
import type { ToolSession } from "./index";

const objectCount = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

const selection = {
	key: Type.Optional(Type.String({ description: "Exact quota counter key. Use this field for a named counter." })),
	category: Type.Optional(
		Type.Union([Type.Literal("objects"), Type.Literal("resources"), Type.Literal("apis")], {
			description: "Filter by objects, resources, or apis. Omit category to include all three.",
		}),
	),
	count: Type.Optional(objectCount),
	verifyLimits: Type.Optional(Type.Boolean()),
	inventoryNamespace: Type.Optional(Type.String()),
};
const schema = Type.Object(
	{
		...selection,
		requests: Type.Optional(
			Type.Array(Type.Object(selection, { additionalProperties: false }), {
				minItems: 2,
				maxItems: 12,
				description:
					"Use only for separate quota requests explicitly stated in the current user message. Keep their order and omit other arguments.",
			}),
		),
		checks: Type.Optional(
			Type.Array(Type.Object({ key: Type.String(), count: objectCount }, { additionalProperties: false }), {
				minItems: 2,
				description:
					"Check headroom for multiple planned object kinds together. Supply the exact key and proposed count for each kind.",
			}),
		),
		followUp: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

type QuotaToolResult = AgentToolResult<TenantQuotaReport | undefined> & { isError?: boolean };

export class XcshTenantQuotasTool implements AgentTool<typeof schema> {
	readonly name = "xcsh_quotas";
	readonly label = "Tenant quotas";
	readonly description =
		"Read F5 quotas by category or exact key. For planned object capacity, use key and count for one kind or checks for several. Use requests for separate quota selections explicitly stated in the current user message. Follow up after /quotas or chat.";
	readonly parameters = schema;
	readonly strict = false;
	readonly concurrency = "exclusive";

	constructor(private readonly session: ToolSession) {}

	async execute(_id: string, params: TenantQuotaQuery, signal?: AbortSignal): Promise<QuotaToolResult> {
		const snapshot = captureXcshToolExecution(this.session.settings);
		const owner = this.session.getSessionManager?.();
		const question = this.session.getActiveHumanQuestion?.();
		const quotaParts = question
			? supportQuotaClauses(question)?.clauses.filter(part => part.domain === "quota")
			: undefined;
		const quotaQuestion = quotaParts?.length === 1 ? quotaParts[0].text : question;
		const intent = question
			? tenantQuotaToolIntent(snapshot, owner, question, quotaQuestion ?? undefined)
			: undefined;
		const query =
			intent && "query" in intent
				? intent.query
				: quotaQuestion
					? constrainQuotaArguments(quotaQuestion, params, snapshot.environment[XCSH_NAMESPACE])
					: { ...params };
		// Omit blank optional fields some providers synthesize for unspecified arguments.
		if (query.key === "") delete query.key;
		if (query.inventoryNamespace === "") delete query.inventoryNamespace;
		if (!intent && !Value.Check(schema, query))
			throw new Error("Provide an exact quota key and a positive safe integer quantity.");
		const sessionId = owner?.getSessionId();
		const leaf = owner?.getLeafId?.();
		const isCurrent = () =>
			!owner?.getBranch ||
			(this.session.getSessionManager?.() === owner &&
				owner.getSessionId() === sessionId &&
				(!leaf || owner.getBranch().some(entry => entry.id === leaf)) &&
				isUnchangedConsoleExecution(this.session.settings, snapshot));
		const result =
			intent && "clarification" in intent
				? intent
				: await queryTenantQuotas(snapshot, query, owner, signal, isCurrent);
		if ("clarification" in result) {
			if ("pendingKey" in result && result.pendingKey && question && isCurrent())
				rememberQuotaCategoryClarification(snapshot, owner, question, result.pendingKey);
			return { content: [{ type: "text", text: result.clarification }], details: undefined };
		}
		const report = result.report;
		return {
			content: [{ type: "text", text: formatTenantQuotaSummary(report) }],
			details: report,
		};
	}
}

export const xcshTenantQuotasRenderer = {
	inline: true,
	mergeCallAndResult: true,
	renderCall: () => new Text("Reading tenant quotas", 0, 0),
	renderResult(result: QuotaToolResult) {
		const report = result.details;
		if (!report) {
			const content = result.content[0];
			return new Text(content?.type === "text" ? content.text : "", 0, 0);
		}
		return {
			invalidate() {},
			render: (width: number) => renderQuotaCard(report, width),
		};
	},
};
