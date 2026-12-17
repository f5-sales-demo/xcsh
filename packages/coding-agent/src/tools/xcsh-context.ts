import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@f5-sales-demo/pi-agent-core";
import { getXCSHConfigDir, prompt } from "@f5-sales-demo/pi-utils";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import template from "../prompts/tools/xcsh-context.md" with { type: "text" };
import { isRemoteAsk } from "../sandbox/remote-permissions";
import { recordConversationalContextSelection } from "../services/context-execution";
import { ContextError, ContextService, contextSelector } from "../services/xcsh-context";
import type { ToolSession } from "./index";

const schema = Type.Object(
	{
		action: Type.Union([
			Type.Literal("list"),
			Type.Literal("status"),
			Type.Literal("activate"),
			Type.Literal("validate"),
		]),
		selector: Type.Optional(Type.String({ minLength: 1, maxLength: 8192 })),
		source: Type.Optional(Type.Union([Type.Literal("local"), Type.Literal("global")])),
	},
	{ additionalProperties: false },
);

/** Conversational adapter to the same runtime selection used by /context. */
export class XcshContextTool implements AgentTool<typeof schema> {
	readonly name = "xcsh_context";
	readonly label = "Tenant context";
	readonly strict = false;
	readonly concurrency = "exclusive";
	readonly description = prompt.render(template);
	readonly parameters = schema;
	constructor(private readonly session: ToolSession) {}

	async execute(
		_id: string,
		args: Static<typeof schema>,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback,
		context?: AgentToolContext,
	): Promise<AgentToolResult<unknown>> {
		if (!Value.Check(schema, args)) throw new Error("Invalid context operation");
		if ((args.action === "activate" || args.action === "validate") && !args.selector)
			throw new Error("Context activation and validation require a saved context selector");
		if (args.action === "validate" && !args.source)
			throw new Error("Context validation requires the exact saved selector and source");
		const guard = () => {
			if (signal?.aborted) throw new Error("Context selection cancelled");
			if (this.session.getPlanModeState?.()?.enabled) throw new Error("Plan mode: context selection cannot change");
		};
		if (args.action === "activate") guard();
		try {
			const service = this.session.getContextService
				? await this.session.getContextService()
				: ContextService.initialized
					? ContextService.instance
					: ContextService.init(getXCSHConfigDir());
			if (args.action === "validate") {
				const scope = await service.validateSavedContext(args.selector!, args.source!, this.session.cwd, signal);
				return { content: [{ type: "text", text: JSON.stringify(scope) }], details: scope };
			}
			if (args.action === "list") {
				const contexts = (await service.listChoices(this.session.cwd)).flatMap(({ context: value, target }) =>
					value
						? [
								{
									selector: contextSelector(value),
									source: target.source,
									apiUrl: value.apiUrl,
									namespace: value.defaultNamespace,
									managedTenant: value.delegatedTenant?.routeName,
								},
							]
						: [],
				);
				return {
					content: [{ type: "text", text: JSON.stringify({ contexts }) }],
					details: { contextCount: contexts.length },
				};
			}
			if (args.action === "activate") {
				const target = service.prepareActivation(args.selector!, this.session.cwd, args.source);
				if (isRemoteAsk(this.session.settings)) {
					if (!context?.hasUI || !context.ui) throw new ContextError("Context selection approval unavailable");
					const choice = await context.ui.select(
						`Apply context ${target.name}: ${target.apiUrl}${target.managedTenant ? ` → ${target.managedTenant}` : ""}, namespace ${target.namespace}. Subsequent requests use this tenant and its effective credential.`,
						["Allow once", "Decline"],
						{ signal },
					);
					guard();
					if (choice !== "Allow once") throw new ContextError("Context selection declined");
				}
				await service.activate(target.target, { revision: target.revision, beforeCommit: guard }, this.session.cwd);
				const generation = service.getStatus().activationGeneration;
				const validation = await service.validateToken({ timeoutMs: 5000 });
				if (signal?.aborted)
					throw new ContextError("Context selection cancelled after activation; inspect status before continuing");
				const selection = service.getStatus();
				if (selection.activeContextName !== target.target.name || selection.activationGeneration !== generation) {
					throw new ContextError("Context changed during validation; inspect status before querying resources");
				}
				if (validation.status === "connected" && selection.authStatus === "connected")
					recordConversationalContextSelection(this.session.settings);
			}
			const status = service.getStatus();
			return { content: [{ type: "text", text: JSON.stringify(status) }], details: status };
		} catch (error) {
			if (error instanceof ContextError) throw error;
			if (signal?.aborted) throw new Error("Context selection cancelled");
			if (this.session.getPlanModeState?.()?.enabled && args.action === "activate") {
				throw new Error("Plan mode: context selection cannot change");
			}
			throw new Error("Context operation failed; inspect /context status and the saved context configuration");
		}
	}
}
