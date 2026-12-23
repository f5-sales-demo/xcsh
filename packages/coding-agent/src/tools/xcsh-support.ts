import type { AgentTool } from "@f5-sales-demo/pi-agent-core";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { captureXcshToolExecution } from "../services/context-execution";
import {
	type SupportQuery,
	SupportService,
	supportPriorities,
	supportTypes,
	supportWorkspaces,
} from "../services/xcsh-support";
import { formatSupportResult } from "../services/xcsh-support-presentation";
import type { ToolSession } from "./index";

const schema = Type.Object(
	{
		action: Type.Union([Type.Literal("list"), Type.Literal("get"), Type.Literal("comments"), Type.Literal("draft")]),
		scope: Type.Optional(
			Type.Union([Type.Literal("standard"), Type.Literal("admin")], { description: "List scope." }),
		),
		caseId: Type.Optional(Type.String({ description: "Provider case ID for get. Use caseId from the list." })),
		objectName: Type.Optional(
			Type.String({ description: "XC object name for comments. Use objectName from the list or detail." }),
		),
		createdUntilTimestamp: Type.Optional(
			Type.String({ description: "Comments cutoff in UTC RFC 3339. Defaults to current time." }),
		),
		draft: Type.Optional(
			Type.Object(
				{
					workspace: Type.String({
						description: `Exact Workspace label. Choose from ${supportWorkspaces.map(workspace => workspace.label).join(", ")}.`,
					}),
					namespace: Type.Optional(Type.String({ description: "Required except for Automation and Other." })),
					type: Type.String({
						description: `Exact Type label. Choose from ${Object.keys(supportTypes).join(", ")}.`,
					}),
					topic: Type.String({
						description: Object.entries(supportTypes)
							.map(([type, topics]) => `${type}: ${topics.join(", ")}`)
							.join(". "),
					}),
					priority: Type.String({ description: supportPriorities.map(priority => priority.value).join(", ") }),
					subject: Type.String(),
					productData: Type.String(),
					timeline: Type.Optional(Type.String()),
					ongoing: Type.Optional(Type.Boolean()),
					timezone: Type.Optional(
						Type.String({ description: "Exact Console Timezone label. Omit when unspecified." }),
					),
					additionalDetails: Type.Optional(Type.String()),
				},
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false },
);

function queryFromParams(params: Static<typeof schema>): SupportQuery {
	if (!Value.Check(schema, params)) throw new Error("Provide valid Support action arguments.");
	const { action, scope, caseId, objectName, createdUntilTimestamp, draft } = params;
	switch (action) {
		case "list":
			return { action, scope };
		case "get":
			if (!caseId) throw new Error("Provide a provider case ID for get.");
			return { action, caseId };
		case "comments":
			if (!objectName) throw new Error("Provide an XC object name for comments.");
			return { action, objectName, createdUntilTimestamp };
		case "draft":
			if (!draft) throw new Error("Provide the draft fields for a preview.");
			return { action, ...draft };
	}
}

export class XcshSupportTool implements AgentTool<typeof schema> {
	readonly name = "xcsh_support";
	readonly label = "Support";
	readonly description =
		"List F5 Distributed Cloud support requests, read case details or comments, or preview a draft locally. Use explicit admin scope only when requested. Drafts do not submit requests.";
	readonly parameters = schema;
	readonly strict = false;

	constructor(
		private readonly session: ToolSession,
		private readonly fetch?: ConstructorParameters<typeof SupportService>[2],
	) {}

	async execute(_id: string, params: Static<typeof schema>, signal?: AbortSignal) {
		const query = queryFromParams(params);
		const { settings } = this.session;
		const service = new SupportService(settings, captureXcshToolExecution(settings), this.fetch);
		const result = await service.execute(query, signal);
		service.assertCurrent(signal);
		return {
			content: [{ type: "text" as const, text: formatSupportResult(result) }],
			details: result,
			isWarning:
				("partial" in result && result.partial) ||
				(result.action === "draft" && result.namespaceEligibility === "unverified"),
		};
	}
}
