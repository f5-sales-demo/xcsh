import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@f5-sales-demo/pi-agent-core";
import { type Static, Type } from "@sinclair/typebox";
import {
	CLOUDSTATUS_TOOL_NAME,
	cloudstatusMapRequested,
	cloudstatusPathRequested,
} from "../routing/cloudstatus-intent";
import {
	cloudstatusSummary,
	collectCloudstatus,
	type StatusOperation,
	statusOperations,
} from "../services/cloudstatus/briefing";
import { collectNetwork, type NetworkOperation, networkOperations } from "../services/cloudstatus/network";
import { StatuspageClient, statuspageForRequest } from "../services/cloudstatus/statuspage";
import { captureXcshToolExecution } from "../services/context-execution";
import type { ToolSession } from "./index";
import { RenderMapTool } from "./render-map";

const schema = Type.Object(
	{
		operation: Type.Union([...statusOperations, ...networkOperations].map(value => Type.Literal(value))),
		query: Type.Optional(Type.String({ maxLength: 240 })),
		provider: Type.Optional(Type.Union([Type.Literal("f5"), Type.Literal("configured")])),
	},
	{ additionalProperties: false },
);

function result(text: string, details?: unknown): AgentToolResult<unknown> {
	return { content: [{ type: "text", text }], details };
}

export class XcshCloudstatusTool implements AgentTool<typeof schema, unknown> {
	readonly name = CLOUDSTATUS_TOOL_NAME;
	readonly label = "Cloudstatus";
	readonly parameters = schema;
	readonly description =
		"Read F5 public service status, current incidents, maintenance, component health or explicit notice history. " +
		"Use locations for Regional Edge facts and map only for an explicitly requested visual. Inspect performs DNS and RDAP " +
		"with routing evidence, route reads BGP and RPKI, peering accepts an ASN, and path requires an explicit active diagnostic request. " +
		"Use provider=configured only for the locally configured alternative Statuspage.";
	readonly strict = false;

	constructor(private readonly session: ToolSession) {}

	async execute(
		id: string,
		{ operation, query = "", provider }: Static<typeof schema>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<unknown>,
	): Promise<AgentToolResult<unknown>> {
		const question = this.session.getActiveHumanQuestion?.();
		if (query.length > 240 || /[\x00-\x1f\x7f]/.test(query)) throw new Error("Invalid Cloudstatus query.");
		if ((statusOperations as readonly string[]).includes(operation)) {
			if (operation === "search" && !query.trim()) return result("Provide a component or notice search query.");
			if (provider === "configured" && !process.env.STATUSPAGE_URL)
				return result("Set STATUSPAGE_URL to the provider's public Statuspage.");
			const client = provider === "configured" ? statuspageForRequest() : new StatuspageClient();
			const snapshot = captureXcshToolExecution(this.session.settings);
			const report = await collectCloudstatus(client, operation as StatusOperation, query, {
				snapshot,
				settings: this.session.settings,
				signal,
				onPublic: publicReport => onUpdate?.(result(cloudstatusSummary(publicReport), publicReport)),
			});
			return result(cloudstatusSummary(report), report);
		}
		if (!(networkOperations as readonly string[]).includes(operation))
			throw new Error("Unsupported Cloudstatus operation.");
		if (operation === "path" && question && !cloudstatusPathRequested(question))
			return result("Path diagnostics require an explicit request for an active network probe.");
		const selected = operation === "map" && question && !cloudstatusMapRequested(question) ? "locations" : operation;
		const evidence = await collectNetwork(selected as NetworkOperation, query, signal);
		const summary = JSON.stringify(evidence.report);
		if (selected !== "map" || !evidence.locations?.length) return result(summary, evidence.report);
		const map = await new RenderMapTool(this.session).execute(
			id,
			{ title: "F5 Regional Edges", locations: evidence.locations },
			signal,
		);
		return { ...map, content: [...map.content, { type: "text", text: summary }] };
	}
}
