/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `xcsh -p "prompt"` - text output
 * - `xcsh --mode json "prompt"` - JSON event stream
 */
import type { AgentMessage, ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import type { AssistantMessage, ImageContent, Model } from "@f5-sales-demo/pi-ai";
import { CONSOLE_TRANSCRIPT } from "../internal-urls/console-question";
import { projectDocumentationTranscript } from "../internal-urls/public-citations";
import { AI_ASSISTANT_TRANSCRIPT_TYPE } from "../services/ai-assistant";
import { INVENTORY_TRANSCRIPT } from "../services/http-load-balancer-inventory";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import { finalAnswerText } from "../session/final-answer";
import { inventoryCard } from "../session/http-load-balancer-inventory";
import { localIdentityAnswer } from "../session/local-identity";
import type { SessionHeader } from "../session/session-manager";
import { IAM_TOOL } from "../session/xcsh-iam-intent";
import type { XcshApiToolDetails } from "../tools/xcsh-api";
import { formatAuditActivityText } from "../tools/xcsh-api-renderer";
import { formatIamReportText } from "../tools/xcsh-iam-renderer";
import { inventoryDetails } from "./components/inventory-card";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Require a fresh tool invocation for every supplied prompt. */
	requireToolCall?: boolean;
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
/**
 * The `{"type":"session"}` line that opens a `--mode json` stream, or undefined when the session has
 * no header.
 *
 * `model` and `provider` are added on the wire only. The assistant message events already carried
 * them but the header did not, so an exported transcript could not state which model produced it
 * without walking later events (#2459). `SessionHeader` is the persisted JSONL shape and is
 * deliberately untouched: adding fields there would bump the session version and require a migration
 * for a value already recoverable from the log.
 */
export function buildJsonSessionHeaderLine(
	header: SessionHeader | null,
	model: Model | undefined,
	thinkingLevel?: ThinkingLevel,
): string | undefined {
	if (!header) return undefined;
	const wireHeader = {
		...header,
		model: model?.id ?? null,
		provider: model ? String(model.provider) : null,
		thinking: thinkingLevel ?? null,
	};
	return `${JSON.stringify(wireHeader)}\n`;
}

function isHiddenContextMessage(message: AgentMessage): boolean {
	return (message.role === "custom" || message.role === "hookMessage") && message.display === false;
}

function isJsonVisibleMessage(message: AgentMessage): boolean {
	return (
		!isHiddenContextMessage(message) || (message.role === "custom" && message.customType === "api-catalog-preflight")
	);
}

export function buildJsonAgentEventLine(event: AgentSessionEvent): string | undefined {
	if ((event.type === "message_start" || event.type === "message_end") && !isJsonVisibleMessage(event.message)) {
		return undefined;
	}
	const publicEvent =
		event.type === "agent_end" ? { ...event, messages: event.messages.filter(isJsonVisibleMessage) } : event;
	return `${JSON.stringify(publicEvent)}\n`;
}

export async function runPrintMode(session: AgentSession, options: PrintModeOptions): Promise<0 | 1> {
	const { mode, messages = [], initialMessage, initialImages } = options;
	let toolCalls = 0;
	let missingRequiredToolCall = false;
	const outputWrites: Promise<void>[] = [];
	const writeOutput = (line: string) => {
		outputWrites.push(
			new Promise<void>((resolve, reject) => {
				process.stdout.write(line, error => (error ? reject(error) : resolve()));
			}),
		);
	};

	// Emit session header for JSON mode.
	if (mode === "json") {
		// A JSON header advertises a session identity to an external process. Make that
		// identity resumable before it becomes observable, even when this invocation
		// has no prompt and therefore would otherwise retain lazy persistence.
		await session.sessionManager.ensureOnDisk();
		const line = buildJsonSessionHeaderLine(session.sessionManager.getHeader(), session.model, session.thinkingLevel);
		if (line) writeOutput(line);
	}
	// Set up extensions for print mode (no UI, no command context)
	const extensionRunner = session.extensionRunner;
	if (extensionRunner) {
		extensionRunner.initialize(
			// ExtensionActions
			{
				sendMessage: (message, options) => {
					session.sendCustomMessage(message, options).catch(e => {
						process.stderr.write(`Extension sendMessage failed: ${e instanceof Error ? e.message : String(e)}\n`);
					});
				},
				sendUserMessage: (content, options) => {
					session.sendUserMessage(content, options).catch(e => {
						process.stderr.write(
							`Extension sendUserMessage failed: ${e instanceof Error ? e.message : String(e)}\n`,
						);
					});
				},
				appendEntry: (customType, data) => {
					session.sessionManager.appendCustomEntry(customType, data);
				},
				setLabel: (targetId, label) => {
					session.sessionManager.appendLabelChange(targetId, label);
				},
				getActiveTools: () => session.getActiveToolNames(),
				getAllTools: () => session.getAllToolNames(),
				setActiveTools: (toolNames: string[]) => session.setActiveToolsByName(toolNames),
				getCommands: () => [],
				setModel: async () => false,
				setModelFamily: family => session.setModelFamily(family),
				getThinkingLevel: () => session.thinkingLevel,
				setThinkingLevel: level => session.setThinkingLevel(level),
				getSessionName: () => session.sessionManager.getSessionName?.(),
				setSessionName: async (name: string) => {
					session.sessionManager.setSessionName?.(name);
				},
			},
			// ExtensionContextActions
			{
				getModel: () => session.model,
				getSearchDb: () => session.searchDb,
				isIdle: () => !session.isStreaming,
				abort: () => session.abort(),
				hasPendingMessages: () => session.queuedMessageCount > 0,
				shutdown: () => {},
				getContextUsage: () => session.getContextUsage(),
				getSystemPrompt: () => session.systemPrompt,
				compact: async instructionsOrOptions => {
					const instructions = typeof instructionsOrOptions === "string" ? instructionsOrOptions : undefined;
					const options =
						instructionsOrOptions && typeof instructionsOrOptions === "object"
							? instructionsOrOptions
							: undefined;
					await session.compact(instructions, options);
				},
			},
			// ExtensionCommandContextActions - commands invokable via prompt("/command")
			{
				getContextUsage: () => session.getContextUsage(),
				waitForIdle: () => session.agent.waitForIdle(),
				newSession: async options => {
					const success = await session.newSession({ parentSession: options?.parentSession });
					if (success && options?.setup) {
						await options.setup(session.sessionManager);
					}
					return { cancelled: !success };
				},
				branch: async entryId => {
					const result = await session.branch(entryId);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, options) => {
					const result = await session.navigateTree(targetId, { summarize: options?.summarize });
					return { cancelled: result.cancelled };
				},
				switchSession: async sessionPath => {
					const success = await session.switchSession(sessionPath);
					return { cancelled: !success };
				},
				reload: async () => {
					await session.reload();
				},
				compact: async instructionsOrOptions => {
					const instructions = typeof instructionsOrOptions === "string" ? instructionsOrOptions : undefined;
					const options =
						instructionsOrOptions && typeof instructionsOrOptions === "object"
							? instructionsOrOptions
							: undefined;
					await session.compact(instructions, options);
				},
			},
			// No UI context
		);
		extensionRunner.onError(err => {
			process.stderr.write(`Extension error (${err.extensionPath}): ${err.error}\n`);
		});
		// Emit session_start event
		await extensionRunner.emit({
			type: "session_start",
		});
	}

	let localIdentityAnswered = false;
	// Always subscribe to enable session persistence via _handleAgentEvent
	session.subscribe(event => {
		if (event.type === "tool_execution_start") toolCalls++;
		if (mode === "text" && event.type === "tool_execution_end" && event.toolName === "xcsh_api") {
			const text = formatAuditActivityText(
				{ ...event.result, details: event.result.details as XcshApiToolDetails | undefined },
				process.stdout.columns || 120,
			);
			if (text) writeOutput(`${text}\n`);
		}
		if (mode === "text" && event.type === "tool_execution_end" && event.toolName === IAM_TOOL) {
			const text = formatIamReportText(event.result, process.stdout.columns || 120);
			if (text) writeOutput(`${text}\n`);
		}
		if (
			mode === "text" &&
			event.type === "message_start" &&
			event.message.role === "custom" &&
			(event.message.customType === INVENTORY_TRANSCRIPT || event.message.customType === CONSOLE_TRANSCRIPT)
		) {
			const card =
				event.message.customType === INVENTORY_TRANSCRIPT ? inventoryCard(event.message.details) : undefined;
			const output = card ? inventoryDetails(card) : event.message.content;
			if (typeof output === "string" && output)
				writeOutput(`${output}
`);
		}
		const localAnswer = localIdentityAnswer(event);
		if (localAnswer !== undefined) {
			localIdentityAnswered = true;
			if (mode === "text") writeOutput(`${localAnswer}\n`);
		}

		if (mode === "json") {
			const line = buildJsonAgentEventLine(event);
			if (line) writeOutput(line);
		}
	});
	const sendPrompt = async (message: string, images?: ImageContent[]) => {
		localIdentityAnswered = false;
		const before = toolCalls;
		const requireNextCall = () => {
			if (session.model?.compat?.supportsToolChoice !== false) {
				session.toolChoiceQueue.pushOnce("required", { label: "print-required-tool", now: true });
			}
		};
		if (options.requireToolCall) {
			if (session.getActiveToolNames().length === 0) {
				throw new Error("--require-tool-call needs at least one active tool");
			}
			requireNextCall();
		}
		await session.prompt(message, { images });
		if (localIdentityAnswered) return;
		const submitted = session.state.messages.at(-1);
		if (
			submitted?.role === "custom" &&
			[AI_ASSISTANT_TRANSCRIPT_TYPE, INVENTORY_TRANSCRIPT].includes(submitted.customType)
		) {
			if (options.requireToolCall && toolCalls === before) missingRequiredToolCall = true;
			return;
		}
		for (let correction = 1; options.requireToolCall && toolCalls === before && correction <= 2; correction++) {
			const last = session.state.messages.at(-1);
			if (last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) break;
			process.stderr.write(`No fresh tool call observed; requesting execution (${correction}/2)\n`);
			requireNextCall();
			await session.prompt(
				"Your previous reply did not execute any tools in this invocation. Execute the original requested " +
					"operations now using actual tools; previous results do not count. Return the original success marker " +
					"only after the requested operations succeed. If execution is unavailable or fails, report that failure.",
			);
		}
		if (options.requireToolCall && toolCalls === before) missingRequiredToolCall = true;
	};

	// Send initial message with attachments
	if (initialMessage !== undefined) {
		await sendPrompt(initialMessage, initialImages);
	}

	// Send remaining messages
	for (const message of messages) {
		await sendPrompt(message);
	}

	if (localIdentityAnswered) {
		await Promise.all(outputWrites);
		return missingRequiredToolCall ? 1 : 0;
	}

	const state = session.state;
	const projected = projectDocumentationTranscript(state.messages);
	const lastMessage = projected[projected.length - 1];
	const assistantMsg = lastMessage?.role === "assistant" ? (lastMessage as AssistantMessage) : undefined;
	const direct =
		lastMessage?.role === "custom" &&
		[AI_ASSISTANT_TRANSCRIPT_TYPE, INVENTORY_TRANSCRIPT].includes(lastMessage.customType)
			? lastMessage
			: undefined;
	const iamFailure =
		assistantMsg?.preparedAnswerFor === IAM_TOOL &&
		state.messages
			.slice(state.messages.findLastIndex(message => message.role === "user"))
			.some(message => message.role === "toolResult" && message.toolName === IAM_TOOL && message.isError);
	const supportResult =
		assistantMsg?.preparedAnswerFor === "xcsh_support"
			? state.messages
					.slice(state.messages.findLastIndex(message => message.role === "user"))
					.findLast(message => message.role === "toolResult" && message.toolName === "xcsh_support")
			: undefined;
	const supportError = supportResult?.role === "toolResult" && supportResult.isError;
	const failed =
		iamFailure ||
		supportError ||
		missingRequiredToolCall ||
		assistantMsg?.stopReason === "error" ||
		assistantMsg?.stopReason === "aborted" ||
		(direct?.details as { failed?: boolean } | undefined)?.failed === true;
	if (missingRequiredToolCall) process.stderr.write("Model returned without the required fresh tool call\n");

	// In text mode, output final response or the terminal model error.
	if (mode === "text" && direct?.customType === AI_ASSISTANT_TRANSCRIPT_TYPE && typeof direct.content === "string") {
		writeOutput(`${direct.content}\n`);
	} else if (mode === "text" && supportResult?.role === "toolResult") {
		const text = supportResult.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
		if (supportError) process.stderr.write(`${text}\n`);
		else if (text) writeOutput(`${text}\n`);
	} else if (mode === "text" && assistantMsg) {
		if (failed) {
			if (!missingRequiredToolCall && !iamFailure)
				process.stderr.write(`${assistantMsg.errorMessage || `Request ${assistantMsg.stopReason}`}\n`);
		} else {
			const text = finalAnswerText(assistantMsg);
			if (text) writeOutput(`${text}\n`);
		}
	}

	// Await each record's actual write; an empty write can complete before a large Bun pipe write drains.
	await Promise.all(outputWrites);

	return failed ? 1 : 0;
}
