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
		nameContains: Type.Optional(
			Type.String({ description: "Inventory name filter hint. The user request supplies the actual filter." }),
		),
		columns: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 30 })),
		workspace: Type.Optional(Type.String()),
		namespace: Type.Optional(
			Type.String({ description: "Page namespace hint. Fixed inventory routes supply their namespace." }),
		),
		objectNamespace: Type.Optional(
			Type.String({ description: "Object namespace when it differs from the page namespace." }),
		),
		collection: Type.Optional(
			Type.Union([Type.Literal("forms"), Type.Literal("api-fields"), Type.Literal("workflows"), Type.Null()], {
				description:
					"Select a documentation collection only when requested. Use null for general Console searches.",
			}),
		),
	},
	{ additionalProperties: false },
);

function consoleInventoryToolRead(question: string) {
	const prefix =
		/^(?:please )?(?:use|using|with) (?:the )?(?:tool )?[\x60"']?xcsh_console[\x60"']?(?: inventory)?(?: to|,)?\s+/i;
	const input = question.trim();
	const text = input.replace(prefix, "");
	const clauses = text.split(/[,;]\s*then\s+/i);
	const definition = /^(?:explain|define)\s+[^"'\x60“”‘’\r\n]+$/i;
	// Only split an unquoted explanation and one independently parsed read.
	const split = clauses.length === 2 ? clauses.findIndex(clause => definition.test(clause)) : -1;
	const explanation = clauses[split];
	const intent = consoleInventoryIntent((explanation && clauses[1 - split]) || text);
	const prepare = explanation !== undefined || prefix.test(input);
	if (intent?.kind === "query" || intent?.kind === "origin-pool") return { query: intent.query, prepare, explanation };
	if (intent?.kind !== "list" && intent?.kind !== "detail") return;
	const route = consoleInventoryRoute(intent.routeId);
	if (!route) return;
	return {
		query: {
			...newConsoleInventoryQuery(route, intent.namespace),
			namespaceScope: intent.namespaceScope,
			filters: intent.object ? { exactName: intent.object } : {},
		},
		prepare,
		explanation,
	};
}

export function prepareConsoleInventoryRead(question: string) {
	const read = consoleInventoryToolRead(question);
	if (read?.prepare && read.query.routeId)
		return {
			name: "xcsh_console",
			arguments: { action: "inventory", query: read.query.routeId },
			explanation: read.explanation,
		};
}

export class XcshConsoleTool implements AgentTool<typeof schema, ConsoleLookup> {
	readonly name = "xcsh_console";
	readonly label = "Console";
	readonly description =
		"Search the local F5 Distributed Cloud Console catalog, resolve a verified Console link, or render a read-only inventory card for an explicitly requested route. Use the inventory action with an exact route ID for a requested read. The user request supplies display options.";
	readonly parameters = schema;
	constructor(private readonly session: ToolSession) {}

	async execute(id: string, params: Static<typeof schema>, signal?: AbortSignal) {
		const execution = captureXcshToolExecution(this.session.settings);
		const { action } = params;
		let lookup: ConsoleLookup;
		if (action === "inventory") {
			const message = await this.#inventory(id, params, execution, signal);
			lookup = { message, links: [], matches: [] };
		} else {
			lookup = lookupConsole(consoleContext(execution), {
				...params,
				action,
				collection: params.collection ?? undefined,
			});
		}
		return { content: [{ type: "text" as const, text: formatConsoleLookup(lookup) }], details: lookup };
	}

	async #inventory(
		id: string,
		params: Static<typeof schema>,
		execution: ReturnType<typeof captureXcshToolExecution>,
		signal?: AbortSignal,
	) {
		const route = consoleInventoryRoute(params.query);
		const exact = consoleInventoryToolRead(this.session.getActiveHumanQuestion?.() ?? "")?.query;
		// Strict providers may send empty optional strings and default display
		// fields. Scope still comes from the request and the registered route.
		const namespace = params.namespace?.trim();
		const workspace = params.workspace?.trim();
		if (
			!this.session.showInventory ||
			!route ||
			!exact ||
			exact.routeId !== route.id ||
			params.objectNamespace?.trim() ||
			(workspace && workspace !== route.workspace) ||
			(namespace &&
				(route.scope.kind !== "fixed" || exact.namespaceScope === "explicit") &&
				namespace !== exact.namespace)
		)
			return "Give the exact inventory destination and any scope or filter in your request.";
		return this.session.showInventory(exact, execution, signal, id);
	}
}
