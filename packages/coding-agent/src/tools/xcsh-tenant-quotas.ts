import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@f5-sales-demo/pi-ai";
import { Text } from "@f5-sales-demo/pi-tui";
import { quotaHeadroom } from "@f5-sales-demo/xcsh-f5-core";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { renderQuotaCard } from "../modes/components/tenant-quota-report";
import type { ToolExecutionHandle } from "../modes/components/tool-execution";
import { captureXcshToolExecution } from "../services/context-execution";
import { constrainQuotaArguments } from "../services/tenant-quota-intent";
import {
	formatTenantQuotaSummary,
	queryTenantQuotas,
	type TenantQuotaReport,
	tenantQuotaToolIntent,
} from "../services/tenant-quotas";
import { XCSH_NAMESPACE } from "../services/xcsh-env";
import type { ToolSession } from "./index";

const schema = Type.Object(
	{
		key: Type.Optional(Type.String()),
		category: Type.Optional(Type.Union([Type.Literal("objects"), Type.Literal("resources"), Type.Literal("apis")])),
		count: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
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
		"F5 quota by exact key. count for capacity. followUp after /tenant-quotas or chat. inventoryNamespace on request.";
	readonly parameters = schema;
	readonly strict = false;
	readonly concurrency = "exclusive";

	constructor(private readonly session: ToolSession) {}

	async execute(_id: string, params: Static<typeof schema>, signal?: AbortSignal): Promise<QuotaToolResult> {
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

function replyRepeatsQuotaFigures(report: TenantQuotaReport, answer: string): boolean {
	const row = report.rows?.[0];
	if (report.verifyLimits || !report.key || !row || report.rows.length !== 1) return false;

	const normalized = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
	const words = normalized(answer);
	if (!words.includes(normalized(row.key))) return false;

	const numbers = new Set((answer.replace(/(?<=\d),(?=\d{3}\b)/g, "").match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number));
	const values = row.category === "apis" ? [row.rate, row.burst] : [row.used, row.maximum];
	if (row.category === "objects") values.push(quotaHeadroom(row));
	if (values.some(value => value == null || value < 0 || !numbers.has(value))) return false;
	if (row.category === "apis" && row.unit && !words.includes(normalized(row.unit))) return false;

	const inventory = report.inventory;
	return (
		!inventory ||
		(inventory.count !== undefined && numbers.has(inventory.count) && words.includes(normalized(inventory.namespace)))
	);
}

/** Coordinates a quota result with a later assistant answer in the same user turn. */
export class TenantQuotaTranscript {
	#quota?: { card: ToolExecutionHandle; report?: TenantQuotaReport; text: string };
	#toolCount = 0;

	reset(): void {
		this.#quota = undefined;
		this.#toolCount = 0;
	}

	onToolResult(
		name: string,
		result: Pick<ToolResultMessage, "content" | "details" | "isError">,
		card: ToolExecutionHandle | undefined,
	): void {
		this.#toolCount++;
		if (name === "xcsh_tenant_quotas" && !result.isError && card)
			this.#quota = {
				card,
				report: result.details as TenantQuotaReport | undefined,
				text: result.content
					.flatMap(part => (part.type === "text" ? [part.text] : []))
					.join(" ")
					.trim(),
			};
	}

	isDuplicate(message: AssistantMessage): boolean {
		const quota = this.#quota;
		return Boolean(
			quota &&
				this.#toolCount === 1 &&
				message.stopReason === "stop" &&
				(quota.report || message.preparedAnswerFor === "xcsh_tenant_quotas") &&
				quota.text &&
				message.content.every(part => part.type === "text") &&
				message.content
					.map(part => part.text)
					.join(" ")
					.trim() === quota.text,
		);
	}

	onAssistantReply(message: AssistantMessage): boolean {
		const quota = this.#quota;
		if (!quota || this.#toolCount !== 1 || message.stopReason !== "stop") return false;
		if (message.content.some(part => part.type === "toolCall")) return false;
		const duplicate = this.isDuplicate(message);
		this.reset();
		if (duplicate) return true;
		const answer = message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join(" ");
		if (quota.report && replyRepeatsQuotaFigures(quota.report, answer)) quota.card.setReportInDetails?.();
		return false;
	}
}

export const xcshTenantQuotasRenderer = {
	inline: true,
	mergeCallAndResult: true,
	renderCall: () => new Text("Reading tenant quotas", 0, 0),
	renderResult(result: QuotaToolResult, options: RenderResultOptions & { renderContext?: Record<string, unknown> }) {
		const report = result.details;
		if (!report) {
			const content = result.content[0];
			return new Text(content?.type === "text" ? content.text : "", 0, 0);
		}
		return {
			invalidate() {},
			render: (width: number) =>
				renderQuotaCard(report, width, options.expanded, Boolean(options.renderContext?.reportInDetails)),
		};
	},
};
