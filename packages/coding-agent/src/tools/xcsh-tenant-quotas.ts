import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@f5-sales-demo/pi-ai";
import { Text } from "@f5-sales-demo/pi-tui";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { renderQuotaCard } from "../modes/components/tenant-quota-report";
import { captureXcshToolExecution } from "../services/context-execution";
import { constrainQuotaArguments } from "../services/tenant-quota-intent";
import { formatTenantQuotaSummary } from "../services/tenant-quota-report";
import {
	queryTenantQuotas,
	type TenantQuotaQuery,
	type TenantQuotaReport,
	tenantQuotaToolIntent,
} from "../services/tenant-quotas";
import { XCSH_NAMESPACE } from "../services/xcsh-env";
import type { ToolSession } from "./index";

const objectCount = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

const schema = Type.Object(
	{
		key: Type.Optional(Type.String()),
		category: Type.Optional(Type.Union([Type.Literal("objects"), Type.Literal("resources"), Type.Literal("apis")])),
		count: Type.Optional(objectCount),
		checks: Type.Optional(
			Type.Array(Type.Object({ key: Type.String(), count: objectCount }, { additionalProperties: false }), {
				minItems: 2,
			}),
		),
		followUp: Type.Optional(Type.Boolean()),
		verifyLimits: Type.Optional(Type.Boolean()),
		inventoryNamespace: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

type QuotaToolResult = AgentToolResult<TenantQuotaReport | undefined> & { isError?: boolean };

export class XcshTenantQuotasTool implements AgentTool<typeof schema> {
	readonly name = "xcsh_tenant_quotas";
	readonly label = "Tenant quotas";
	readonly description =
		"F5 quota by exact key. Use count for one capacity check or checks for several object keys and counts. Follow up after /tenant-quotas or chat. Use inventoryNamespace on request.";
	readonly parameters = schema;
	readonly strict = false;
	readonly concurrency = "exclusive";

	constructor(private readonly session: ToolSession) {}

	async execute(_id: string, params: TenantQuotaQuery, signal?: AbortSignal): Promise<QuotaToolResult> {
		const snapshot = captureXcshToolExecution(this.session.settings);
		const owner = this.session.getSessionManager?.();
		const question = this.session.getActiveHumanQuestion?.();
		const intent = question ? tenantQuotaToolIntent(snapshot, owner, question) : undefined;
		const query =
			intent && "query" in intent
				? intent.query
				: question
					? constrainQuotaArguments(question, params, snapshot.environment[XCSH_NAMESPACE])
					: { ...params };
		// Omit blank optional fields some providers synthesize for unspecified arguments.
		if (query.key === "") delete query.key;
		if (query.inventoryNamespace === "") delete query.inventoryNamespace;
		if (!intent && !Value.Check(schema, query))
			throw new Error("Provide an exact quota key and a positive safe integer quantity.");
		const result =
			intent && "clarification" in intent ? intent : await queryTenantQuotas(snapshot, query, owner, signal);
		if ("clarification" in result)
			return { content: [{ type: "text", text: result.clarification }], details: undefined };
		const report = result.report;
		return {
			content: [{ type: "text", text: formatTenantQuotaSummary(report) }],
			details: report,
		};
	}
}

/** Coordinates a quota result with a later assistant answer in the same user turn. */
export class TenantQuotaTranscript {
	#quotaText?: string;
	#toolCount = 0;

	reset(): void {
		this.#quotaText = undefined;
		this.#toolCount = 0;
	}

	onToolResult(
		name: string,
		result: Pick<ToolResultMessage, "content" | "details" | "isError">,
		hasCard: boolean,
	): void {
		this.#toolCount++;
		if (name === "xcsh_tenant_quotas" && !result.isError && hasCard)
			this.#quotaText = result.content
				.flatMap(part => (part.type === "text" ? [part.text] : []))
				.join(" ")
				.trim();
	}

	isDuplicate(message: AssistantMessage): boolean {
		const text = this.#quotaText;
		return Boolean(
			text &&
				this.#toolCount === 1 &&
				message.stopReason === "stop" &&
				message.preparedAnswerFor === "xcsh_tenant_quotas" &&
				message.content.every(part => part.type === "text") &&
				message.content
					.map(part => part.text)
					.join(" ")
					.trim() === text,
		);
	}

	onAssistantReply(message: AssistantMessage): boolean {
		if (!this.#quotaText || this.#toolCount !== 1 || message.stopReason !== "stop") return false;
		if (message.content.some(part => part.type === "toolCall")) return false;
		const duplicate = this.isDuplicate(message);
		this.reset();
		return duplicate;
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
