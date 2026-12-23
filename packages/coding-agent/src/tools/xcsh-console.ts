import type { AgentTool } from "@f5-sales-demo/pi-agent-core";
import { type Static, Type } from "@sinclair/typebox";
import { type ConsoleLookup, consoleContext, formatConsoleLookup, lookupConsole } from "../internal-urls/console-links";
import { captureXcshToolExecution } from "../services/context-execution";
import type { ToolSession } from "./index";

const schema = Type.Object(
	{
		action: Type.Union([Type.Literal("search"), Type.Literal("link")]),
		query: Type.String({ description: "Search term, exact resource kind, or Console route ID." }),
		name: Type.Optional(Type.String({ description: "Object name for link lookup." })),
		workspace: Type.Optional(Type.String()),
		namespace: Type.Optional(Type.String({ description: "Page namespace or namespace filter." })),
		objectNamespace: Type.Optional(
			Type.String({ description: "Object namespace when it differs from the page namespace." }),
		),
		collection: Type.Optional(
			Type.Union([Type.Literal("forms"), Type.Literal("api-fields"), Type.Literal("workflows")]),
		),
	},
	{ additionalProperties: false },
);

export class XcshConsoleTool implements AgentTool<typeof schema, ConsoleLookup> {
	readonly name = "xcsh_console";
	readonly label = "Console";
	readonly description =
		"Search the local F5 Distributed Cloud Console catalog or resolve a verified read-only Console link for the active context. Use search to find route IDs and link to open an exact route or resource kind.";
	readonly parameters = schema;
	constructor(private readonly session: ToolSession) {}

	async execute(_id: string, params: Static<typeof schema>) {
		const lookup = lookupConsole(consoleContext(captureXcshToolExecution(this.session.settings)), params);
		return { content: [{ type: "text" as const, text: formatConsoleLookup(lookup) }], details: lookup };
	}
}
