/**
 * Tool wrappers for extensions.
 */

import {
	type AgentTool,
	type AgentToolContext,
	AgentToolError,
	type AgentToolUpdateCallback,
} from "@f5-sales-demo/pi-agent-core";
import type { ImageContent, TextContent } from "@f5-sales-demo/pi-ai";
import type { Static, TSchema } from "@sinclair/typebox";
import type { Theme } from "../../modes/theme/theme";
import { withToolInteraction } from "../../session/user-interactions";
import { applyToolProxy } from "../tool-proxy";
import type { ExtensionRunner } from "./runner";
import type { RegisteredTool, ToolAdvisoryEvaluation, ToolCallEventResult } from "./types";

function attachAdvisories<TDetails>(
	result: { content: (TextContent | ImageContent)[]; details?: TDetails },
	evaluation: ToolAdvisoryEvaluation,
): { content: (TextContent | ImageContent)[]; details?: TDetails } {
	if (evaluation.advisories.length === 0 && evaluation.diagnostics.length === 0) return result;
	const notices: TextContent[] = [
		...evaluation.advisories.map(advisory => ({
			type: "text" as const,
			text: `Advisory [${advisory.code}] (${advisory.provenance.owner}): ${advisory.message}`,
		})),
		...evaluation.diagnostics.map(diagnostic => ({
			type: "text" as const,
			text: `Advisory diagnostic [${diagnostic.code}] (${diagnostic.owner}): ${diagnostic.message}`,
		})),
	];
	const originalDetails =
		result.details && typeof result.details === "object" && !Array.isArray(result.details)
			? (result.details as Record<string, unknown>)
			: result.details === undefined
				? {}
				: { resultDetails: result.details };
	return {
		content: [...result.content, ...notices],
		details: {
			...originalDetails,
			advisories: evaluation.advisories,
			advisoryDiagnostics: evaluation.diagnostics,
		} as TDetails,
	};
}

// Tool wrappers forward this symbol with the rest of the underlying tool's metadata.
const extensionRegistration = Symbol("extensionRegistration");

export function getExtensionToolRegistration(tool: AgentTool | undefined): RegisteredTool | undefined {
	return (tool as (AgentTool & { [extensionRegistration]?: RegisteredTool }) | undefined)?.[extensionRegistration];
}

/**
 * Adapts a RegisteredTool into an AgentTool.
 */
export class RegisteredToolAdapter implements AgentTool<any, any, any> {
	declare name: string;
	declare description: string;
	declare parameters: any;
	declare label: string;
	declare strict: boolean;
	declare executionKind?: AgentTool["executionKind"];
	declare getExecutionKind?: AgentTool["getExecutionKind"];

	renderCall?: (args: any, options: any, theme: any) => any;
	renderResult?: (result: any, options: any, theme: any, args?: any) => any;

	get [extensionRegistration](): RegisteredTool {
		return this.registeredTool;
	}

	constructor(
		private registeredTool: RegisteredTool,
		private runner: ExtensionRunner,
	) {
		// Only define render methods when the underlying definition provides them.
		// If these exist unconditionally on the prototype, ToolExecutionComponent
		// enters the custom-renderer path, gets undefined back, and silently
		// discards tool result text (extensions without renderers show blank).
		if (registeredTool.definition.renderCall) {
			this.renderCall = (args: any, options: any, theme: any) =>
				registeredTool.definition.renderCall!(args, options, theme as Theme);
		}
		if (registeredTool.definition.renderResult) {
			this.renderResult = (result: any, options: any, theme: any, args?: any) =>
				registeredTool.definition.renderResult!(
					result,
					{ expanded: options.expanded, isPartial: options.isPartial, spinnerFrame: options.spinnerFrame },
					theme as Theme,
					args,
				);
		}
		applyToolProxy(registeredTool.definition, this);
	}

	async execute(
		toolCallId: string,
		params: any,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<any>,
		_context?: AgentToolContext,
	) {
		return this.registeredTool.definition.execute(
			toolCallId,
			params,
			signal,
			onUpdate,
			this.runner.createContext(this.name === "chrome_console" ? toolCallId : undefined),
		);
	}
}

/**
 * Backward-compatible factory function wrapper.
 */
export function wrapRegisteredTool(registeredTool: RegisteredTool, runner: ExtensionRunner): AgentTool {
	return new RegisteredToolAdapter(registeredTool, runner);
}

/**
 * Wrap all registered tools into AgentTools.
 */
export function wrapRegisteredTools(registeredTools: RegisteredTool[], runner: ExtensionRunner): AgentTool[] {
	return registeredTools.map(rt => wrapRegisteredTool(rt, runner));
}

/**
 * Wraps a tool with extension callbacks for interception.
 * - Emits tool_call event before execution (can block)
 * - Emits tool_result event after execution (can modify result)
 */
export class ExtensionToolWrapper<TParameters extends TSchema = TSchema, TDetails = unknown>
	implements AgentTool<TParameters, TDetails>
{
	declare name: string;
	declare description: string;
	declare parameters: TParameters;
	declare label: string;
	declare strict: boolean;
	declare executionKind?: AgentTool["executionKind"];
	declare getExecutionKind?: AgentTool["getExecutionKind"];

	constructor(
		private tool: AgentTool<TParameters, TDetails>,
		private runner: ExtensionRunner,
	) {
		applyToolProxy(tool, this);
	}

	/**
	 * Forward browser mode changes when available.
	 */
	restartForModeChange(): Promise<void> {
		const target = this.tool as { restartForModeChange?: () => Promise<void> };
		if (!target.restartForModeChange) return Promise.resolve();
		return target.restartForModeChange();
	}

	async execute(
		toolCallId: string,
		params: Static<TParameters>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails, TParameters>,
		context?: AgentToolContext,
	) {
		const advisoryEvaluation = await this.runner.evaluateAdvisories({
			type: "tool_call",
			toolName: this.tool.name,
			toolCallId,
			input: params as Record<string, unknown>,
		});

		// Emit tool_call event - extensions can block execution
		if (this.runner.hasHandlers("tool_call")) {
			try {
				const callResult = (await withToolInteraction(toolCallId, () =>
					this.runner.emitToolCall({
						type: "tool_call",
						toolName: this.tool.name,
						toolCallId,
						input: params as Record<string, unknown>,
					}),
				)) as ToolCallEventResult | undefined;

				if (callResult?.block) {
					const reason = callResult.reason || "Tool execution was blocked by an extension";
					throw new Error(reason);
				}
			} catch (err) {
				if (err instanceof Error) {
					throw err;
				}
				throw new Error(`Extension failed, blocking execution: ${String(err)}`);
			}
		}

		// Execute the actual tool
		let result: { content: any; details?: TDetails; isError?: boolean };
		let executionError: Error | undefined;

		try {
			result = await this.tool.execute(toolCallId, params, signal, onUpdate, context);
			if (result.isError === true) {
				const text =
					result.content
						.filter((block: TextContent | ImageContent): block is TextContent => block.type === "text")
						.map((block: TextContent) => block.text)
						.join("\n") || "Tool returned an error";
				throw new AgentToolError(text, { content: result.content, details: result.details });
			}
		} catch (err) {
			executionError = err instanceof Error ? err : new Error(String(err));
			result =
				err instanceof AgentToolError
					? err.result
					: {
							content: [{ type: "text", text: executionError.message }],
							details: undefined as TDetails,
						};
		}

		// Emit tool_result event - extensions can modify the result and error status
		if (this.runner.hasHandlers("tool_result")) {
			const resultResult = await this.runner.emitToolResult({
				type: "tool_result",
				toolName: this.tool.name,
				toolCallId,
				input: params as Record<string, unknown>,
				content: result.content,
				details: result.details,
				isError: !!executionError,
			});

			if (resultResult) {
				const modifiedContent: (TextContent | ImageContent)[] = resultResult.content ?? result.content;
				const modifiedDetails = (resultResult.details ?? result.details) as TDetails;

				// Extension can override error status
				if (resultResult.isError === true && !executionError) {
					// Extension marks a successful result as error
					const textBlocks = (modifiedContent ?? []).filter((c): c is TextContent => c.type === "text");
					const errorText = textBlocks.map(t => t.text).join("\n") || "Tool result marked as error by extension";
					throw new AgentToolError(errorText, { content: modifiedContent, details: modifiedDetails });
				}
				if (resultResult.isError === false && executionError) {
					// Extension clears the error - return success
					return attachAdvisories({ content: modifiedContent, details: modifiedDetails }, advisoryEvaluation);
				}

				// Error status unchanged, but content/details may be modified
				if (executionError) {
					if (modifiedContent !== result.content || modifiedDetails !== result.details)
						throw new AgentToolError(executionError.message, {
							content: modifiedContent,
							details: modifiedDetails,
						});
					throw executionError;
				}
				return attachAdvisories({ content: modifiedContent, details: modifiedDetails }, advisoryEvaluation);
			}
		}

		// No extension modification
		if (executionError) {
			throw executionError;
		}
		return attachAdvisories(result, advisoryEvaluation);
	}
}
