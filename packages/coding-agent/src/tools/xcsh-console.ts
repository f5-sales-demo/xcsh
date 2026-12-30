import type { AgentTool } from "@f5-sales-demo/pi-agent-core";
import { type Static, Type } from "@sinclair/typebox";
import { consoleContext, formatConsoleLookup, lookupConsole } from "../internal-urls/console-links";
import { type ConsoleNavigationLookup, lookupConsoleNavigation } from "../internal-urls/console-navigation";
import { analyzeCapabilityRequest } from "../routing/capability-classification";
import {
	formatLoadBalancerWalkthrough,
	loadBalancerWalkthroughResource,
} from "../services/chrome-console/load-balancer-walkthrough";
import { consoleInventoryRoute, newConsoleInventoryQuery } from "../services/console-inventory";
import { consoleInventoryIntent } from "../services/console-inventory-intent";
import { captureXcshToolExecution } from "../services/context-execution";
import type { ToolSession } from "./index";

const schema = Type.Object(
	{
		action: Type.Union([
			Type.Literal("search"),
			Type.Literal("link"),
			Type.Literal("navigate"),
			Type.Literal("walkthrough"),
			Type.Literal("inventory"),
		]),
		query: Type.String({
			description:
				"Search term, Console navigation subject, exact resource kind, or Console route ID. For inventory use the exact route ID.",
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

export class XcshConsoleTool implements AgentTool<typeof schema, ConsoleNavigationLookup> {
	readonly name = "xcsh_console";
	readonly label = "Console";
	readonly description =
		"Search the F5 Distributed Cloud Console catalog, resolve a verified link, give menu directions with navigate, or render read-only inventory for an explicitly requested route. Use navigate for questions about where to click and walkthrough for instructions to create an HTTP load balancer. Use the inventory action with an exact route ID for a requested read.";
	readonly parameters = schema;
	constructor(private readonly session: ToolSession) {}

	async execute(id: string, params: Static<typeof schema>, signal?: AbortSignal) {
		const execution = captureXcshToolExecution(this.session.settings);
		const { action } = params;
		let lookup: ConsoleNavigationLookup;
		if (action === "walkthrough") {
			const requested = this.session.getActiveHumanQuestion?.();
			if (
				params.query !== loadBalancerWalkthroughResource ||
				!requested ||
				!analyzeCapabilityRequest(requested).clauses.some(clause => clause.consoleWalkthrough === params.query)
			)
				return {
					content: [{ type: "text" as const, text: "Ask for instructions to create an HTTP load balancer." }],
					details: { message: "No matching walkthrough request", links: [], matches: [] },
				};
			const status = await this.session.previewLoadBalancer?.(id, signal);
			const captures = this.session.getSessionManager?.().browserScreenshotsForCall(id) ?? [];
			const text = formatLoadBalancerWalkthrough(captures, status);
			return { content: [{ type: "text" as const, text }], details: { message: text, links: [], matches: [] } };
		}
		if (action === "inventory") {
			const message = await this.#inventory(id, params, execution, signal);
			lookup = { message, links: [], matches: [] };
		} else if (action === "navigate") {
			const { query, namespace, workspace } = params;
			lookup = lookupConsoleNavigation(consoleContext(execution), { query, namespace, workspace });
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
