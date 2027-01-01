import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@f5-sales-demo/pi-agent-core";
import { type Static, Type } from "@sinclair/typebox";
import { analyzeCapabilityRequest } from "../routing/capability-classification";
import { CLOUDSTATUS_TOOL_NAME, cloudstatusPathRequested } from "../routing/cloudstatus-intent";
import {
	cloudstatusSummary,
	collectCloudstatus,
	type StatusOperation,
	statusOperations,
} from "../services/cloudstatus/briefing";
import { collectCloudstatusLocations, publicLocationEvidenceOnly } from "../services/cloudstatus/location";
import { captureXcshToolExecution } from "../services/context-execution";
import { collectNetwork, type NetworkOperation, networkOperations } from "../services/network-evidence/collector";
import { StatuspageClient, statuspageForRequest } from "../services/statuspage/statuspage";
import type { ToolSession } from "./index";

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
		"Use locations for Regional Edge facts. When authenticated_inventory is available, report those API coordinates " +
		"and cite the active F5 login profile separately from supporting public evidence. Use xcsh_map for requested maps. " +
		"Inspect performs DNS and RDAP " +
		"with routing evidence, route reads BGP and RPKI, peering accepts an ASN, and path requires an explicit active diagnostic request. " +
		"Use provider=configured only for the locally configured alternative Statuspage.";
	readonly strict = false;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_id: string,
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
			const incidentQuestion =
				provider === "f5" && operation === "incidents"
					? ((question
							? analyzeCapabilityRequest(question).clauses.find(
									({ cloudstatus }) =>
										cloudstatus?.intent.operation === operation &&
										cloudstatus.intent.provider === provider &&
										(cloudstatus.intent.query ?? "") === query &&
										cloudstatus.topics?.length === 1 &&
										cloudstatus.topics[0] === "disruption",
								)?.cloudstatus?.question
							: undefined) ?? (query ? "Current F5 incidents" : undefined))
					: undefined;
			const report = await collectCloudstatus(client, operation as StatusOperation, query, {
				snapshot,
				settings: this.session.settings,
				signal,
				incidentQuestion,
				onPublic: publicReport => onUpdate?.(result(cloudstatusSummary(publicReport), publicReport)),
			});
			return result(cloudstatusSummary(report), report);
		}
		if (String(operation) === "map") throw new Error("Use xcsh_map with operation regional_edges.");
		if (!(networkOperations as readonly string[]).includes(operation))
			throw new Error("Unsupported Cloudstatus operation.");
		if (operation === "path" && question && !cloudstatusPathRequested(question))
			return result("Path diagnostics require an explicit request for an active network probe.");
		const evidence =
			operation === "locations" || operation === "location"
				? await collectCloudstatusLocations(operation, query, {
						settings: this.session.settings,
						snapshot: captureXcshToolExecution(this.session.settings),
						signal,
						publicOnly: provider === "configured" || publicLocationEvidenceOnly(question ?? ""),
					})
				: await collectNetwork(operation as NetworkOperation, query, signal);
		return result(JSON.stringify(evidence), evidence);
	}
}
