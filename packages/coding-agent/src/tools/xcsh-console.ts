import type { AgentTool } from "@f5-sales-demo/pi-agent-core";
import { type Static, Type } from "@sinclair/typebox";
import { type ConsoleLookup, consoleContext, formatConsoleLookup, lookupConsole } from "../internal-urls/console-links";
import { consoleInventoryRoute, newConsoleInventoryQuery } from "../services/console-inventory";
import { consoleInventoryIntent } from "../services/console-inventory-intent";
import { captureXcshToolExecution } from "../services/context-execution";
import type { ToolSession } from "./index";

const schema = Type.Object(
	{
		action: Type.Union([Type.Literal("search"), Type.Literal("link"), Type.Literal("inventory")]),
		query: Type.String({
			description: "Search term, exact resource kind, or Console route ID. For inventory use the exact route ID.",
		}),
		name: Type.Optional(Type.String({ description: "Object name for link or inventory lookup." })),
		nameContains: Type.Optional(Type.String({ description: "Inventory name filter, when requested by the user." })),
		columns: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 30 })),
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
		"Search the local F5 Distributed Cloud Console catalog, resolve a verified Console link, or render a read-only inventory card for an explicitly requested route. Supply an exact route ID for inventory.";
	readonly parameters = schema;
	constructor(private readonly session: ToolSession) {}

	async execute(_id: string, params: Static<typeof schema>, signal?: AbortSignal) {
		const execution = captureXcshToolExecution(this.session.settings);
		const { action } = params;
		let lookup: ConsoleLookup;
		if (action === "inventory") {
			const message = await this.#inventory(params, execution, signal);
			lookup = { message, links: [], matches: [] };
		} else lookup = lookupConsole(consoleContext(execution), { ...params, action });
		return { content: [{ type: "text" as const, text: formatConsoleLookup(lookup) }], details: lookup };
	}

	async #inventory(
		params: Static<typeof schema>,
		execution: ReturnType<typeof captureXcshToolExecution>,
		signal?: AbortSignal,
	) {
		const route = consoleInventoryRoute(params.query);
		const question = this.session
			.getActiveHumanQuestion?.()
			?.replace(
				/^(?:please )?(?:use|using|with) (?:the )?(?:tool )?[`"']?xcsh_console[`"']?(?: inventory)?(?: to|,)?\s+/i,
				"",
			);
		const intent = question ? consoleInventoryIntent(question) : undefined;
		const exact =
			intent?.kind === "query" || intent?.kind === "origin-pool"
				? intent.query
				: (intent?.kind === "list" || intent?.kind === "detail") && route && intent.routeId === route.id
					? {
							...newConsoleInventoryQuery(route, intent.namespace),
							namespaceScope: intent.namespaceScope,
							filters: intent.object ? { exactName: intent.object } : {},
						}
					: undefined;
		if (
			!this.session.showInventory ||
			!route ||
			!exact ||
			exact.routeId !== route.id ||
			params.objectNamespace !== undefined ||
			(params.workspace !== undefined && params.workspace !== route.workspace) ||
			(params.namespace !== undefined &&
				params.namespace !== (exact.namespace || (route.scope.kind === "fixed" ? route.scope.namespace : ""))) ||
			(params.name !== undefined && params.name !== exact.filters.exactName) ||
			(params.nameContains !== undefined && params.nameContains !== exact.filters.name) ||
			(params.columns !== undefined && JSON.stringify(params.columns) !== JSON.stringify(exact.columns))
		)
			return "Give the exact inventory destination and any scope or filter in your request.";
		return this.session.showInventory(exact, execution, signal);
	}
}
