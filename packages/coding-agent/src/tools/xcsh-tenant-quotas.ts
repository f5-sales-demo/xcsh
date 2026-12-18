import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import type { AssistantMessage } from "@f5-sales-demo/pi-ai";
import { Text } from "@f5-sales-demo/pi-tui";
import { quotaHeadroom } from "@f5-sales-demo/xcsh-f5-core";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import type { ToolExecutionHandle } from "../modes/components/tool-execution";
import { captureXcshToolExecution } from "../services/context-execution";
import {
	formatTenantQuotaDetails,
	formatTenantQuotaScope,
	formatTenantQuotaSummary,
	queryTenantQuotas,
	type TenantQuotaReport,
} from "../services/tenant-quotas";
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

const countWords = [
	"zero",
	"one",
	"two",
	"three",
	"four",
	"five",
	"six",
	"seven",
	"eight",
	"nine",
	"ten",
	"eleven",
	"twelve",
];

function bareRelativeCount(question: string | null | undefined): number | undefined {
	const match = question
		?.trim()
		.match(
			/^(?:(?:what about|how about|and|can i add|could i add)\s+)?(\d+|[a-z]+)\s+more(?:[?!.]+(?:\s*check capacity only[?!.]*)?)?$/i,
		);
	if (!match) return undefined;
	const word = match[1].toLowerCase();
	const count = /^\d+$/.test(word) ? Number(word) : countWords.indexOf(word);
	return count >= 0 ? count : undefined;
}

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
		const count = bareRelativeCount(this.session.getActiveHumanQuestion?.());
		const query: Static<typeof schema> = count === undefined ? { ...params } : { count, followUp: true };
		if (query.key === "") delete query.key;
		if (query.inventoryNamespace === "") delete query.inventoryNamespace;
		if (!Value.Check(schema, query))
			throw new Error("Provide an exact quota key and a positive safe integer quantity.");
		const result = await queryTenantQuotas(
			captureXcshToolExecution(this.session.settings),
			query,
			this.session.getSessionManager?.(),
			signal,
		);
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
	if (!report.key || !row || report.rows.length !== 1) return false;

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
	#quota?: { card: ToolExecutionHandle; report: TenantQuotaReport };
	#toolCount = 0;

	reset(): void {
		this.#quota = undefined;
		this.#toolCount = 0;
	}

	onToolResult(
		name: string,
		result: { isError: boolean; details?: unknown },
		card: ToolExecutionHandle | undefined,
	): void {
		this.#toolCount++;
		if (name === "xcsh_tenant_quotas" && !result.isError && result.details && card)
			this.#quota = { card, report: result.details as TenantQuotaReport };
	}

	onAssistantReply(message: AssistantMessage): void {
		const quota = this.#quota;
		if (!quota || this.#toolCount !== 1 || message.stopReason !== "stop") return;
		if (message.content.some(part => part.type === "toolCall")) return;
		const answer = message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join(" ");
		if (replyRepeatsQuotaFigures(quota.report, answer)) quota.card.setReportInDetails?.();
		this.reset();
	}
}

export const xcshTenantQuotasRenderer = {
	mergeCallAndResult: true,
	renderCall: () => new Text("Reading tenant quotas…", 0, 0),
	renderResult(result: QuotaToolResult, options: RenderResultOptions & { renderContext?: Record<string, unknown> }) {
		const report = result.details;
		if (!report) return new Text("", 0, 0);
		if (options.expanded) return new Text(formatTenantQuotaDetails(report, true), 0, 0);
		const text = options.renderContext?.reportInDetails
			? [...formatTenantQuotaScope(report), "Expand for quota report"].join("\n")
			: formatTenantQuotaSummary(report);
		return new Text(text, 0, 0);
	},
};
