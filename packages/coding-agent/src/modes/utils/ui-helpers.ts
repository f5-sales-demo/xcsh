import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import type { AssistantMessage, ImageContent, Message } from "@f5-sales-demo/pi-ai";
import { Markdown, Spacer, Text, TruncatedText } from "@f5-sales-demo/pi-tui";
import { projectDocumentationTranscript } from "../../internal-urls/public-citations";
import { createMarkdownMediaOptions } from "../../media/markdown-resolver";
import { AnswerRecapComponent } from "../../modes/components/answer-recap";
import { AssistantMessageComponent } from "../../modes/components/assistant-message";
import { BashExecutionComponent } from "../../modes/components/bash-execution";
import { BranchSummaryMessageComponent } from "../../modes/components/branch-summary-message";
import { CompactionSummaryMessageComponent } from "../../modes/components/compaction-summary-message";
import { CustomMessageComponent } from "../../modes/components/custom-message";
import {
	createSystemGutter,
	createTextGutter,
	createToolGutter,
	GutterBlock,
} from "../../modes/components/gutter-block";
import { MediaMessageComponent } from "../../modes/components/media-message";
import { PluginLifecycleText } from "../../modes/components/plugin-lifecycle";
import { PythonExecutionComponent } from "../../modes/components/python-execution";
import { asyncBatchRecap, QuestionTranscriptComponent } from "../../modes/components/question-transcript";
import { RecapMessageComponent } from "../../modes/components/recap-message";
import { SkillMessageComponent } from "../../modes/components/skill-message";
import { createTranscriptToolCard, ToolExecutionComponent } from "../../modes/components/tool-execution";
import { UserMessageComponent } from "../../modes/components/user-message";
import { getMarkdownTheme, theme } from "../../modes/theme/theme";
import type { CompactionQueuedMessage, InteractiveModeContext } from "../../modes/types";
import { AI_ASSISTANT_TRANSCRIPT_TYPE } from "../../services/ai-assistant";
import { INVENTORY_TRANSCRIPT } from "../../services/http-load-balancer-inventory";
import {
	inventoryCard,
	inventoryMarkdownConsoleLinks,
	isInventoryMarkdown,
} from "../../session/http-load-balancer-inventory";
import { LOCAL_IDENTITY_TRANSCRIPT } from "../../session/local-identity";
import { type CustomMessage, SKILL_PROMPT_MESSAGE_TYPE, type SkillPromptDetails } from "../../session/messages";
import { readRecaps } from "../../session/recap";
import type { SessionContext } from "../../session/session-manager";
import { unseenAnswerRecap } from "../../shared-interactions/answer-recap";
import type { AsyncQuestionItem } from "../../shared-interactions/contract";
import { type CertificateResult, certificateReport, certificateSummary } from "../../tools/certificate-workflow";
import { DOMAIN_CHALLENGE_TOOL } from "../../tools/domain-challenge-pending";
import { formatBytes, formatDuration } from "../../tools/render-utils";
import { WAF_SIGNATURE_TITLE, WAF_SIGNATURE_TOOL_NAME } from "../../tools/waf-signatures";
import { consoleCardLinks } from "../../tools/xcsh-api-console";
import { resolveRetainedImageSource } from "../components/image-source-records";
import { InventoryCardComponent } from "../components/inventory-card";
import { PreparedToolTranscript } from "../components/prepared-tool-transcript";

type TextBlock = { type: "text"; text: string };

type QueuedMessages = {
	steering: string[];
	followUp: string[];
};

export class UiHelpers {
	#renderedAnswerIds = new Set<string>();
	#asyncQuestionBatches = new Map<string, { item: AsyncQuestionItem; questionIds: string[] }>();
	constructor(private ctx: InteractiveModeContext) {}

	/** Extract text content from a user message */
	getUserMessageText(message: Message): string {
		if (message.role !== "user") return "";
		const textBlocks =
			typeof message.content === "string"
				? [{ type: "text", text: message.content }]
				: message.content.filter((content): content is TextBlock => content.type === "text");
		return textBlocks.map(block => block.text).join("");
	}

	/**
	 * Show a status message in the chat.
	 *
	 * If multiple status messages are emitted back-to-back (without anything else being added to the chat),
	 * we update the previous status line instead of appending new ones to avoid log spam.
	 */
	showStatus(message: string, options?: { dim?: boolean; plugin?: boolean }): void {
		if (this.ctx.isBackgrounded) {
			return;
		}
		const children = this.ctx.chatContainer.children;
		const last = children.length > 0 ? children[children.length - 1] : undefined;
		const secondLast = children.length > 1 ? children[children.length - 2] : undefined;
		// User-facing results must remain legible; only explicitly secondary diagnostics are dimmed.
		const rendered = theme.fg(options?.dim ? "dim" : "text", message);

		if (
			last &&
			secondLast &&
			last === this.ctx.lastStatusText &&
			secondLast === this.ctx.lastStatusSpacer &&
			Boolean(options?.plugin) === last instanceof PluginLifecycleText
		) {
			this.ctx.lastStatusText.setText(rendered);
			this.ctx.ui.requestRender();
			return;
		}

		const spacer = new Spacer(1);
		const text = options?.plugin ? new PluginLifecycleText(message) : new Text(rendered, 1, 0);
		this.ctx.chatContainer.addChild(spacer);
		this.ctx.chatContainer.addChild(text);
		this.ctx.lastStatusSpacer = spacer;
		this.ctx.lastStatusText = text;
		this.ctx.ui.requestRender();
	}

	addMessageToChat(message: AgentMessage): void {
		switch (message.role) {
			case "bashExecution": {
				const component = new BashExecutionComponent(message.command, this.ctx.ui, message.excludeFromContext);
				if (message.output) {
					component.appendOutput(message.output);
				}
				component.setComplete(message.exitCode, message.cancelled, {
					truncation: message.meta?.truncation,
				});
				const gutter = createToolGutter(this.ctx.ui, component);
				gutter.setDone(component.outcome);
				this.ctx.chatContainer.addChild(gutter);
				break;
			}
			case "pythonExecution": {
				const component = new PythonExecutionComponent(message.code, this.ctx.ui, message.excludeFromContext);
				if (message.output) {
					component.appendOutput(message.output);
				}
				component.setComplete(message.exitCode, message.cancelled, {
					truncation: message.meta?.truncation,
				});
				const gutter = createToolGutter(this.ctx.ui, component);
				gutter.setDone(component.outcome);
				this.ctx.chatContainer.addChild(gutter);
				break;
			}
			case "hookMessage":
			case "custom": {
				if (message.customType === "async-user-input") {
					const details = message.details as { item?: AsyncQuestionItem; questionIds?: unknown[] } | undefined;
					if (details?.item && details.questionIds?.every(id => typeof id === "string"))
						this.#asyncQuestionBatches.set(details.item.id, {
							item: details.item,
							questionIds: details.questionIds as string[],
						});
				}
				if (message.display) {
					if (message.customType === INVENTORY_TRANSCRIPT) {
						const card = inventoryCard(message.details);
						if (!card) {
							if (typeof message.content === "string" && message.content) {
								const consoleLinks = inventoryMarkdownConsoleLinks(message.details);
								const markdownTheme = { ...getMarkdownTheme(), linkUrl: () => "" };
								const content = isInventoryMarkdown(message.details, message.content)
									? new Markdown(message.content, 1, 1, markdownTheme, undefined, {
											omitEmptyTableHeaders: true,
											trackTranscript: true,
											terminalLink: href =>
												consoleLinks.has(href) && this.ctx.settings.get("tui.hyperlinks") !== "off",
										})
									: new Text(message.content, 1, 1);
								this.ctx.chatContainer.addChild(createTextGutter(this.ctx.ui, content));
							}
							break;
						}
						const existing = this.ctx.chatContainer.children.find(
							child =>
								child instanceof GutterBlock &&
								child.child instanceof InventoryCardComponent &&
								child.child.card.id === card.id,
						);
						if (existing instanceof GutterBlock && existing.child instanceof InventoryCardComponent) {
							existing.child.card = card;
							this.ctx.chatContainer.removeChild(existing);
							this.ctx.chatContainer.addChild(existing);
						} else {
							this.ctx.chatContainer.addChild(createTextGutter(this.ctx.ui, new InventoryCardComponent(card)));
						}
						break;
					}

					if (
						(message.customType === AI_ASSISTANT_TRANSCRIPT_TYPE ||
							message.customType === LOCAL_IDENTITY_TRANSCRIPT ||
							message.customType.startsWith("async-result-")) &&
						typeof message.content === "string"
					) {
						this.ctx.chatContainer.addChild(createTextGutter(this.ctx.ui, new Text(message.content, 1, 1)));
						break;
					}
					if (message.customType === "async-user-input") {
						const details = message.details as { item?: AsyncQuestionItem } | undefined;
						if (details?.item) {
							this.ctx.chatContainer.addChild(
								createSystemGutter(this.ctx.ui, QuestionTranscriptComponent.pending(details.item)),
							);
							break;
						}
					}
					if (message.customType === "async-result") {
						const details = (
							message as CustomMessage<{
								jobId?: string;
								type?: "bash" | "task" | "certificate";
								certificate?: CertificateResult;
								label?: string;
								durationMs?: number;
							}>
						).details;
						if (details?.certificate) {
							const component = new ToolExecutionComponent(
								DOMAIN_CHALLENGE_TOOL,
								{},
								{},
								undefined,
								this.ctx.ui,
								this.ctx.sessionManager.getCwd(),
								details.jobId,
							);
							component.updateResult(
								{
									content: [{ type: "text", text: certificateReport(details.certificate) }],
									details: {
										summary: certificateSummary(details.certificate),
										certificate: details.certificate,
									},
									isError: false,
								},
								false,
							);
							component.setExpanded(this.ctx.toolOutputExpanded);
							this.ctx.chatContainer.addChild(createTextGutter(this.ctx.ui, component));
							break;
						}
						const jobId = details?.jobId ?? "unknown";
						const typeLabel = details?.type ? `[${details.type}]` : "[job]";
						const duration =
							typeof details?.durationMs === "number" ? formatDuration(details.durationMs) : undefined;
						const line = [
							theme.fg("success", `${theme.status.success} Background job completed`),
							theme.fg("dim", typeLabel),
							theme.fg("contentAccent", jobId),
							duration ? theme.fg("dim", `(${duration})`) : undefined,
						]
							.filter(Boolean)
							.join(" ");
						this.ctx.chatContainer.addChild(createSystemGutter(this.ctx.ui, new Text(line, 1, 0)));
						break;
					}
					if (message.customType === SKILL_PROMPT_MESSAGE_TYPE) {
						const component = new SkillMessageComponent(message as CustomMessage<SkillPromptDetails>);
						component.setExpanded(this.ctx.toolOutputExpanded);
						this.ctx.chatContainer.addChild(createTextGutter(this.ctx.ui, component));
						break;
					}
					if (message.customType === WAF_SIGNATURE_TITLE) {
						const component = new ToolExecutionComponent(
							WAF_SIGNATURE_TOOL_NAME,
							undefined,
							{},
							undefined,
							this.ctx.ui,
							this.ctx.sessionManager.getCwd(),
						);
						component.updateResult({
							content:
								typeof message.content === "string"
									? [{ type: "text", text: message.content }]
									: message.content,
							details: message.details,
						});
						component.setExpanded(this.ctx.toolOutputExpanded);
						const gutter = createToolGutter(this.ctx.ui, component);
						gutter.setDone("success");
						this.ctx.chatContainer.addChild(new Spacer(1));
						this.ctx.chatContainer.addChild(gutter);
						break;
					}
					const renderer = this.ctx.session.extensionRunner?.getMessageRenderer(message.customType);
					// Both HookMessage and CustomMessage have the same structure, cast for compatibility
					const component = new CustomMessageComponent(message as CustomMessage<unknown>, renderer);
					component.setExpanded(this.ctx.toolOutputExpanded);
					this.ctx.chatContainer.addChild(createTextGutter(this.ctx.ui, component));
				}
				break;
			}
			case "compactionSummary": {
				this.ctx.chatContainer.addChild(new Spacer(1));
				const component = new CompactionSummaryMessageComponent(message);
				component.setExpanded(this.ctx.toolOutputExpanded);
				this.ctx.chatContainer.addChild(createSystemGutter(this.ctx.ui, component));
				break;
			}
			case "branchSummary": {
				this.ctx.chatContainer.addChild(new Spacer(1));
				const component = new BranchSummaryMessageComponent(message);
				component.setExpanded(this.ctx.toolOutputExpanded);
				this.ctx.chatContainer.addChild(createSystemGutter(this.ctx.ui, component));
				break;
			}
			case "fileMention": {
				// Render compact file mention display
				for (const file of message.files) {
					let suffix: string;
					if (file.skippedReason === "tooLarge") {
						const size = typeof file.byteSize === "number" ? formatBytes(file.byteSize) : "unknown size";
						suffix = `(skipped: ${size})`;
					} else {
						suffix = file.image
							? "(image)"
							: file.lineCount === undefined
								? "(unknown lines)"
								: `(${file.lineCount} lines)`;
					}
					const text = `${theme.fg("dim", `${theme.tree.last} `)}${theme.fg("muted", "Read")} ${theme.fg(
						"chromeAccent",
						file.path,
					)} ${theme.fg("dim", suffix)}`;
					this.ctx.chatContainer.addChild(createTextGutter(this.ctx.ui, new Text(text, 0, 0)));
				}
				break;
			}
			case "user":
			case "developer": {
				const textContent = this.ctx.getUserMessageText(message);
				const images =
					message.role === "user" && Array.isArray(message.content)
						? message.content.filter((content): content is ImageContent => content.type === "image")
						: [];
				if (textContent || images.length) {
					const resolved =
						message.role === "user" ? asyncBatchRecap(textContent, this.#asyncQuestionBatches) : undefined;
					if (resolved) {
						const unseen = unseenAnswerRecap(resolved, this.#renderedAnswerIds);
						if (!unseen) break;
						this.ctx.chatContainer.addChild(createSystemGutter(this.ctx.ui, new AnswerRecapComponent(unseen)));
						break;
					}
					const isSynthetic = message.role === "developer" ? true : (message.synthetic ?? false);
					const userComponent = new UserMessageComponent(
						textContent,
						isSynthetic,
						images,
						message.timestamp,
						this.ctx.sessionManager
							? image => resolveRetainedImageSource(this.ctx.sessionManager, image)
							: undefined,
					);
					this.ctx.chatContainer.addChild(userComponent);
				}
				break;
			}
			case "assistant": {
				const assistantComponent = new AssistantMessageComponent(
					message,
					this.ctx.settings,
					createMarkdownMediaOptions(this.ctx.sessionManager, () => this.ctx.ui.requestRender()),
				);
				this.ctx.chatContainer.addChild(createTextGutter(this.ctx.ui, assistantComponent));
				break;
			}
			case "media": {
				const component = new MediaMessageComponent(message, this.ctx.sessionManager.getBlobStore(), this.ctx.ui, {
					autoplay: this.ctx.session.settings.get("media.autoplay"),
					reducedMotion: this.ctx.session.settings.get("media.reducedMotion"),
					fpsCap: this.ctx.session.settings.get("media.fpsCap"),
				});
				this.ctx.chatContainer.addChild(createTextGutter(this.ctx.ui, component));
				break;
			}
			case "toolResult": {
				// Tool results are rendered inline with tool calls, handled separately
				break;
			}
			default: {
				const _exhaustive: never = message;
			}
		}
	}

	/**
	 * Render session context to chat. Used for initial load and rebuild after compaction.
	 * @param sessionContext Session context to render
	 * @param options.updateFooter Update footer state
	 */
	renderSessionContext(sessionContext: SessionContext, options: { updateFooter?: boolean } = {}): void {
		this.ctx.optimisticUserMessageSignature = undefined;
		this.#asyncQuestionBatches.clear();
		this.#renderedAnswerIds.clear();
		for (const component of this.ctx.pendingTools.values()) component.stopAnimation?.();
		this.ctx.pendingTools.clear();

		if (options.updateFooter) {
			this.ctx.statusLine.invalidate();
			this.ctx.updateEditorBorderColor();
		}

		const toolGutters = new Map<string, ReturnType<typeof createTranscriptToolCard>>();
		const unmatchedCalls = new Set<string>();
		const deferredMessages: AgentMessage[] = [];
		const preparedToolTranscript = new PreparedToolTranscript();
		const recaps = readRecaps(this.ctx.sessionManager.getBranch());
		let recapIndex = 0;
		const addRecap = () => {
			const recap = recaps[recapIndex++];
			if (recap) this.ctx.chatContainer.addChild(new RecapMessageComponent(recap));
		};
		for (const message of sessionContext.messages) {
			if (message.role === "user") preparedToolTranscript.reset();
			while (recaps[recapIndex] && Date.parse(recaps[recapIndex]!.createdAt) <= message.timestamp) addRecap();
			// Defer compaction summaries so they render at the bottom (visible after scroll)
			if (message.role === "compactionSummary") {
				deferredMessages.push(message);
				continue;
			}
			// Assistant messages need special handling for tool calls
			if (message.role === "assistant") {
				if (preparedToolTranscript.onAssistantReply(message)) continue;
				this.ctx.addMessageToChat(message);
				const lastChild = this.ctx.chatContainer.children[this.ctx.chatContainer.children.length - 1];
				const unwrapped = lastChild instanceof GutterBlock ? lastChild.child : lastChild;
				const assistantComponent = unwrapped instanceof AssistantMessageComponent ? unwrapped : undefined;
				if (assistantComponent) {
					assistantComponent.setUsageInfo(message.usage);
				}
				const hasErrorStop = message.stopReason === "aborted" || message.stopReason === "error";
				const errorMessage = hasErrorStop
					? message.stopReason === "aborted"
						? (() => {
								const retryAttempt = this.ctx.session.retryAttempt;
								return retryAttempt > 0
									? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
									: "Operation aborted";
							})()
						: message.errorMessage || "Error"
					: null;

				// Render tool call components
				for (const content of message.content) {
					if (content.type !== "toolCall") {
						continue;
					}

					const toolGutter = createTranscriptToolCard(this.ctx, content.name, content.arguments, content.id);
					const component = toolGutter.child;
					toolGutters.set(content.id, toolGutter);

					if (hasErrorStop && errorMessage) {
						component.updateResult(
							{ content: [{ type: "text", text: errorMessage }], isError: true },
							false,
							content.id,
						);
						toolGutter.setDone("error");
					} else {
						// Tool result hasn't arrived yet — keep gutter active until completion
						this.ctx.pendingTools.set(content.id, component);
						unmatchedCalls.add(content.id);
					}
				}
			} else if (message.role === "toolResult") {
				// Compaction and older journals can retain the result without its call.
				const gutter =
					toolGutters.get(message.toolCallId) ??
					createTranscriptToolCard(this.ctx, message.toolName, undefined, message.toolCallId);
				preparedToolTranscript.onToolResult(message.toolName, message);
				const asyncState = (message.details as { async?: { state?: string } } | undefined)?.async?.state;
				const consoleLinks =
					message.toolName === "xcsh_api"
						? consoleCardLinks(
								this.ctx.sessionManager,
								this.ctx.sessionManager.getSessionId(),
								message.toolCallId,
								(message.details as { requestId?: string } | undefined)?.requestId,
							)
						: undefined;
				gutter.child.updateResult(message, asyncState === "running", message.toolCallId, consoleLinks);
				gutter.child.stopAnimation();
				gutter.setDone(asyncState === "running" ? undefined : message.isError ? "error" : "success");
				this.ctx.pendingTools.delete(message.toolCallId);
				toolGutters.set(message.toolCallId, gutter);
				unmatchedCalls.delete(message.toolCallId);
			} else {
				// All other messages use standard rendering
				this.ctx.addMessageToChat(message);
			}
		}

		// Render deferred messages (compaction summaries) at the bottom so they're visible
		for (const message of deferredMessages) {
			this.ctx.addMessageToChat(message);
		}

		while (recapIndex < recaps.length) addRecap();
		// Tool gutters without a matching result mean the session was
		// persisted with an unfinished tool — an aborted/errored turn.
		// Inject an error body so the component renders as failed (it has
		// no prior streamed content during a rebuild), and mark the
		// gutter error.
		for (const toolCallId of unmatchedCalls) {
			const gutter = toolGutters.get(toolCallId);
			gutter?.child.markIncomplete();
			gutter?.child.stopAnimation();
			gutter?.setDone("error");
			this.ctx.pendingTools.delete(toolCallId);
		}
		this.ctx.ui.requestRender();
	}

	renderInitialMessages(): void {
		// This path is used to rebuild the visible chat transcript (e.g. after custom/debug UI).
		// Clear existing rendered chat first to avoid duplicating the full session in the container.
		this.ctx.chatContainer.clear();
		this.ctx.pendingMessagesContainer.clear();
		this.ctx.pendingBashComponents = [];
		this.ctx.pendingPythonComponents = [];

		// Get aligned messages and entries from session context
		const context = this.ctx.session.buildDisplaySessionContext();
		this.ctx.renderSessionContext(context, {
			updateFooter: true,
		});

		// Show compaction info if session was compacted
		const allEntries = this.ctx.sessionManager.getEntries();
		let compactionCount = 0;
		for (const entry of allEntries) {
			if (entry.type === "compaction") {
				compactionCount++;
			}
		}
		if (compactionCount > 0) {
			const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
			this.ctx.showStatus(`Session compacted ${times}`);
		}
	}

	clearEditor(): void {
		if (this.ctx.isBackgrounded) {
			return;
		}
		this.ctx.editor.setText("");
		this.ctx.pendingImages = [];
		this.ctx.ui.requestRender();
	}

	showError(errorMessage: string, options?: { plugin?: boolean }): void {
		if (this.ctx.isBackgrounded) {
			process.stderr.write(`Error: ${errorMessage}\n`);
			return;
		}
		this.ctx.chatContainer.addChild(new Spacer(1));
		this.ctx.chatContainer.addChild(
			options?.plugin
				? new PluginLifecycleText(errorMessage, "error")
				: new Text(theme.fg("error", `Error: ${errorMessage}`), 1, 0),
		);
		this.ctx.ui.requestRender();
	}

	showWarning(warningMessage: string): void {
		if (this.ctx.isBackgrounded) {
			process.stderr.write(`Warning: ${warningMessage}\n`);
			return;
		}
		this.ctx.chatContainer.addChild(new Spacer(1));
		this.ctx.chatContainer.addChild(new Text(theme.fg("warning", `Warning: ${warningMessage}`), 1, 0));
		this.ctx.ui.requestRender();
	}

	updatePendingMessagesDisplay(): void {
		this.ctx.pendingMessagesContainer.clear();
		const queuedMessages = this.ctx.session.getQueuedMessages() as QueuedMessages;

		const steeringMessages: Array<{ message: string; label: string }> = [];
		for (const message of queuedMessages.steering) {
			steeringMessages.push({ message, label: "Steer" });
		}
		for (const entry of this.ctx.compactionQueuedMessages as CompactionQueuedMessage[]) {
			if (entry.mode === "steer") {
				steeringMessages.push({ message: entry.text, label: "Steer" });
			}
		}

		const followUpMessages: Array<{ message: string; label: string }> = [];
		for (const message of queuedMessages.followUp) {
			followUpMessages.push({ message, label: "Follow-up" });
		}
		for (const entry of this.ctx.compactionQueuedMessages as CompactionQueuedMessage[]) {
			if (entry.mode === "followUp") {
				followUpMessages.push({ message: entry.text, label: "Follow-up" });
			}
		}

		const allMessages = [...steeringMessages, ...followUpMessages];
		if (allMessages.length > 0) {
			this.ctx.pendingMessagesContainer.addChild(new Spacer(1));
			let hasEditableMessage = false;
			for (const entry of allMessages) {
				const recap = asyncBatchRecap(entry.message, this.#asyncQuestionBatches, "queued");
				if (recap) {
					this.ctx.pendingMessagesContainer.addChild(new AnswerRecapComponent(recap));
					continue;
				}
				hasEditableMessage = true;
				const queuedText = theme.fg("dim", `${entry.label}: ${entry.message}`);
				this.ctx.pendingMessagesContainer.addChild(new TruncatedText(queuedText, 1, 0));
			}
			if (hasEditableMessage) {
				const dequeueKey = this.ctx.keybindings.getDisplayString("app.message.dequeue");
				if (dequeueKey) {
					const hintText = theme.fg("dim", `${theme.tree.hook} ${dequeueKey} to edit`);
					this.ctx.pendingMessagesContainer.addChild(new TruncatedText(hintText, 1, 0));
				}
			}
		}
	}

	queueCompactionMessage(text: string, mode: "steer" | "followUp", historyCwd?: string): void {
		this.ctx.compactionQueuedMessages.push({ text, mode } as CompactionQueuedMessage);
		this.ctx.editor.addToHistory(text, historyCwd);
		this.ctx.editor.setText("");
		this.ctx.updatePendingMessagesDisplay();
		this.ctx.showStatus("Queued message for after compaction");
	}

	isKnownSlashCommand(text: string): boolean {
		if (!text.startsWith("/")) return false;
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		if (!commandName) return false;

		if (this.ctx.session.extensionRunner?.getCommand(commandName)) {
			return true;
		}

		for (const command of this.ctx.session.customCommands) {
			if (command.command.name === commandName) {
				return true;
			}
		}

		return this.ctx.fileSlashCommands.has(commandName);
	}

	async flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		if (this.ctx.compactionQueuedMessages.length === 0) {
			return;
		}

		const queuedMessages = [...(this.ctx.compactionQueuedMessages as CompactionQueuedMessage[])];
		this.ctx.compactionQueuedMessages = [] as CompactionQueuedMessage[];
		this.ctx.updatePendingMessagesDisplay();

		const restoreQueue = (error: unknown) => {
			this.ctx.session.clearQueue();
			this.ctx.compactionQueuedMessages = queuedMessages;
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.showError(
				`Failed to send queued message${queuedMessages.length > 1 ? "s" : ""}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		};

		try {
			if (options?.willRetry) {
				for (const message of queuedMessages) {
					if (this.ctx.isKnownSlashCommand(message.text)) {
						await this.ctx.session.prompt(message.text);
					} else if (message.mode === "followUp") {
						await this.ctx.session.followUp(message.text);
					} else {
						await this.ctx.session.steer(message.text);
					}
				}
				this.ctx.updatePendingMessagesDisplay();
				return;
			}

			let firstPromptIndex = -1;
			for (let i = 0; i < queuedMessages.length; i++) {
				if (!this.ctx.isKnownSlashCommand(queuedMessages[i].text)) {
					firstPromptIndex = i;
					break;
				}
			}
			if (firstPromptIndex === -1) {
				for (const message of queuedMessages) {
					await this.ctx.session.prompt(message.text);
				}
				return;
			}

			const preCommands = queuedMessages.slice(0, firstPromptIndex);
			const firstPrompt = queuedMessages[firstPromptIndex];
			const rest = queuedMessages.slice(firstPromptIndex + 1);

			for (const message of preCommands) {
				await this.ctx.session.prompt(message.text);
			}

			const promptPromise = this.ctx.session.prompt(firstPrompt.text).catch((error: unknown) => {
				restoreQueue(error);
			});

			for (const message of rest) {
				if (this.ctx.isKnownSlashCommand(message.text)) {
					await this.ctx.session.prompt(message.text);
				} else if (message.mode === "followUp") {
					await this.ctx.session.followUp(message.text);
				} else {
					await this.ctx.session.steer(message.text);
				}
			}
			this.ctx.updatePendingMessagesDisplay();
			void promptPromise;
		} catch (error) {
			restoreQueue(error);
		}
	}

	/** Move pending bash components from pending area to chat.
	 *  These commands have already completed (handleBashCommand/handlePythonCommand await execution)
	 *  so the gutter is immediately set to done. */
	flushPendingBashComponents(): void {
		for (const component of this.ctx.pendingBashComponents) {
			this.ctx.pendingMessagesContainer.removeChild(component);
			const gutter = createToolGutter(this.ctx.ui, component);
			gutter.setDone(component.outcome);
			this.ctx.chatContainer.addChild(gutter);
		}
		this.ctx.pendingBashComponents = [];
		for (const component of this.ctx.pendingPythonComponents) {
			this.ctx.pendingMessagesContainer.removeChild(component);
			const gutter = createToolGutter(this.ctx.ui, component);
			gutter.setDone(component.outcome);
			this.ctx.chatContainer.addChild(gutter);
		}
		this.ctx.pendingPythonComponents = [];
	}

	findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = projectDocumentationTranscript(this.ctx.session.messages);
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.role === "assistant") {
				return message as AssistantMessage;
			}
		}
		return undefined;
	}

	extractAssistantText(message: AssistantMessage): string {
		let text = "";
		for (const content of message.content) {
			if (content.type === "text") {
				text += content.text;
			}
		}
		return text.trim();
	}
}
