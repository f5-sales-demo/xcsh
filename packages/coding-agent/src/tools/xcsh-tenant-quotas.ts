import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import { Text } from "@f5-sales-demo/pi-tui";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { captureXcshToolExecution } from "../services/context-execution";
import {
	formatTenantQuotaDetails,
	formatTenantQuotaSummary,
	queryTenantQuotas,
	type TenantQuotaReport,
} from "../services/tenant-quotas";
import type { ToolSession } from "./index";

const schema = Type.Object(
	{
		key: Type.Optional(Type.String({ description: "Exact quota counter key." })),
		category: Type.Optional(Type.Union([Type.Literal("objects"), Type.Literal("resources"), Type.Literal("apis")])),
		count: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
		followUp: Type.Optional(
			Type.Boolean({ description: "Reuse the previous quota selection in this session and tenant." }),
		),
		verifyLimits: Type.Optional(
			Type.Boolean({ description: "Independently verify configured limits when requested." }),
		),
		inventoryNamespace: Type.Optional(
			Type.String({ description: "Set only for an explicitly requested scoped inventory read." }),
		),
	},
	{ additionalProperties: false },
);

type QuotaToolResult = AgentToolResult<TenantQuotaReport | undefined> & { isError?: boolean };

export class XcshTenantQuotasTool implements AgentTool<typeof schema> {
	readonly name = "xcsh_tenant_quotas";
	readonly label = "Tenant quotas";
	readonly description =
		"Read fresh tenant-wide F5 XC quota, consumption, remaining object slots, or API rate and burst. " +
		"Use exact counter keys, such as healthcheck or namespace. Use count for a capacity question. " +
		"Use followUp for references to the previous quota question, including after /tenant-quotas. " +
		"Ask a focused question if the key or scope is ambiguous. Only specify inventoryNamespace for explicit inventory requests. " +
		"The result is displayed to the user. Avoid repeating its figures or claiming the observation reserves capacity.";
	readonly parameters = schema;
	readonly concurrency = "exclusive";

	constructor(private readonly session: ToolSession) {}

	async execute(_id: string, params: Static<typeof schema>, signal?: AbortSignal): Promise<QuotaToolResult> {
		if (!Value.Check(schema, params))
			throw new Error("Provide an exact quota key and a positive safe integer quantity.");
		const result = await queryTenantQuotas(
			captureXcshToolExecution(this.session.settings),
			params,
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

export const xcshTenantQuotasRenderer = {
	mergeCallAndResult: true,
	renderCall: () => new Text("Reading tenant quotas…", 0, 0),
	renderResult(result: QuotaToolResult, options: RenderResultOptions) {
		const report = result.details;
		const text =
			options.expanded && report
				? formatTenantQuotaDetails(report)
				: (result.content.find(item => item.type === "text")?.text ?? "");
		return new Text(text, 0, 0);
	},
};
