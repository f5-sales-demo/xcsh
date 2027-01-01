import { INTENT_FIELD } from "@f5-sales-demo/pi-agent-core";
import type { AssistantMessage } from "@f5-sales-demo/pi-ai";
import { Loader, TERMINAL } from "@f5-sales-demo/pi-tui";
import { settings } from "../../config/settings";
import { createMarkdownMediaOptions } from "../../media/markdown-resolver";
import { AnswerRecapComponent } from "../../modes/components/answer-recap";
import { AssistantMessageComponent } from "../../modes/components/assistant-message";
import {
	createStreamingAssistantGutter,
	createSystemGutter,
	type GutterBlock,
} from "../../modes/components/gutter-block";
import { asyncBatchRecap, QuestionTranscriptComponent } from "../../modes/components/question-transcript";
import { RecapMessageComponent } from "../../modes/components/recap-message";
import { TodoReminderComponent } from "../../modes/components/todo-reminder";
import { createTranscriptToolCard, type ToolExecutionComponent } from "../../modes/components/tool-execution";
import { TtsrNotificationComponent } from "../../modes/components/ttsr-notification";
import { getSymbolTheme, theme } from "../../modes/theme/theme";
import type { InteractiveModeContext, TodoPhase } from "../../modes/types";
import { projectDocsReceipt } from "../../project-docs/authoring";
import { recordRoutingBenchmarkUi } from "../../routing/benchmark-trace";
import { TENANT_OVERVIEW_TOOL } from "../../routing/tenant-overview-intent";
import type { AgentSessionEvent } from "../../session/agent-session";
import { calculatePromptTokens } from "../../session/compaction/compaction";
import { unseenAnswerRecap } from "../../shared-interactions/answer-recap";
import { consoleCardLinks } from "../../tools/xcsh-api-console";
import { PROJECT_DOCS_TOOL } from "../../tools/xcsh-project-docs";
import { takeTenantOverviewPresentation } from "../../tools/xcsh-tenant-overview";
import { setSessionTerminalTitle, subscribeSessionTitle } from "../../utils/title-generator";
import { PreparedToolTranscript } from "../components/prepared-tool-transcript";

export class EventController {
	#terminalRecoveryErrors = new Set<string>();
	#recoveryId?: string;
	#recoveryHeader?: string;
	#fallbackId?: string;
	#activeExecutions = new Set<string>();
	#interactionFailures = new Set<string>();
	#lastThinkingCount = 0;
	#renderedCustomMessages = new Set<string>();
	#lastIntent: string | undefined = undefined;
	#preparedToolTranscript = new PreparedToolTranscript();
	#backgroundToolCallIds = new Set<string>();
	#completedToolCallIds = new Set<string>();
	#idleCompactionTimer?: NodeJS.Timeout;
	#backgroundCompletionPending = false;
	#pendingGutters = new Map<string, GutterBlock<ToolExecutionComponent>>();
	#renderedAnswerIds = new Set<string>();
	#answerComponents = new Map<string, { itemId?: string; component: AnswerRecapComponent }>();
	#asyncQuestionBatches = new Map<
		string,
		{ item: Extract<AgentSessionEvent, { type: "async_user_input" }>["item"]; questionIds: string[] }
	>();
	// streamingAssistantGutter is stored on ctx for cross-controller access (e.g. thinking toggle)
	constructor(private ctx: InteractiveModeContext) {}

	dispose(): void {
		this.#cancelIdleCompaction();
		for (const component of this.ctx.pendingTools?.values() ?? []) component.stopAnimation?.();
	}

	#addToolCall(name: string, args: unknown, id: string): ToolExecutionComponent {
		const gutter = createTranscriptToolCard(this.ctx, name, args, id);
		this.#pendingGutters.set(id, gutter);
		this.ctx.pendingTools.set(id, gutter.child);
		return gutter.child;
	}

	#updateWorkingMessageFromIntent(intent: string | undefined): void {
		const trimmed = intent?.trim();
		if (!trimmed || trimmed === this.#lastIntent) return;
		this.#lastIntent = trimmed;
		this.ctx.setWorkingMessage(`${trimmed} (${appInterruptHint()})`);
	}

	subscribeToAgent(): void {
		const unsubscribeTitle = subscribeSessionTitle(this.ctx.sessionManager, () => {
			setSessionTerminalTitle(
				this.ctx.sessionManager.getSessionName(),
				this.ctx.sessionManager.getCwd(),
				this.ctx.sessionManager.titleSource,
			);
			this.ctx.updateEditorBorderColor();
			this.ctx.ui.requestRender();
		});
		const unsubscribeAgent = this.ctx.session.subscribe(
			async (event: AgentSessionEvent) => {
				await this.handleEvent(event);
			},
			{ waitForTurnSettlement: true },
		);
		this.ctx.unsubscribe = () => {
			unsubscribeAgent();
			unsubscribeTitle();
		};
	}

	async handleEvent(event: AgentSessionEvent): Promise<void> {
		if (!this.ctx.isInitialized) {
			await this.ctx.init();
		}

		recordRoutingBenchmarkUi(event, this.ctx.session.thinkingLevel);
		this.ctx.statusLine.invalidate();
		this.ctx.updateEditorTopBorder();

		switch (event.type) {
			case "async_job_update":
				this.ctx.ui.requestRender();
				break;
			case "interaction": {
				const recap = event.event.presentation;
				if (!recap) break;
				const unseen = unseenAnswerRecap(recap, this.#renderedAnswerIds);
				if (!unseen) break;
				const component = new AnswerRecapComponent(
					unseen,
					event.event.presentationEvidence,
					this.ctx.toolOutputExpanded,
				);
				for (const row of unseen.rows)
					this.#answerComponents.set(row.id, {
						itemId: event.event.interaction.toolCallId,
						component,
					});
				this.ctx.chatContainer.addChild(createSystemGutter(this.ctx.ui, component));
				this.ctx.ui.requestRender();
				break;
			}
			case "interaction_reply_queued":
				if (event.questionId) this.#answerComponents.get(event.questionId)?.component.setDelivery("queued");
				this.ctx.updatePendingMessagesDisplay();
				this.ctx.ui.requestRender();
				break;
			case "interaction_error": {
				for (const answer of this.#answerComponents.values())
					if (answer.itemId === event.itemId) answer.component.setDelivery("failed");
				const identity = event.failureId ?? event.itemId;
				if (this.#interactionFailures.has(identity)) break;
				this.#interactionFailures.add(identity);
				this.ctx.showError(event.message);
				this.ctx.ui.requestRender();
				break;
			}
			case "recap_created":
				this.ctx.chatContainer.addChild(new RecapMessageComponent(event.recap));
				this.ctx.ui.requestRender();
				break;
			case "plan_resolved":
				this.ctx.syncPlanModeFromSession();
				if (event.freshContext) {
					this.ctx.resetObserverRegistry();
					this.ctx.renderInitialMessages();
				}
				break;
			case "interaction_snapshot":
				this.ctx.syncPlanModeFromSession();
				break;
			case "async_user_input":
				this.#asyncQuestionBatches.set(event.item.id, { item: event.item, questionIds: event.questionIds });
				this.ctx.chatContainer.addChild(
					createSystemGutter(this.ctx.ui, QuestionTranscriptComponent.pending(event.item)),
				);
				this.ctx.ui.requestRender();
				break;
			case "plan_available":
				this.ctx.offerPlanReview(event.plan.id);
				break;
			case "project_docs_preview":
				if (event.action === "open") void this.ctx.openProjectDocs?.(event.path);
				else this.ctx.closeProjectDocs?.();
				break;
			case "model_family_changed":
				this.ctx.statusLine.invalidate();
				this.ctx.ui.requestRender();
				break;
			case "turn_phase":
				this.ctx.statusLine.setTurnPhase(event.phase);
				this.ctx.ui.requestRender();
				break;

			case "agent_start":
				this.ctx.finishStartupGuidance?.();
				this.#preparedToolTranscript.reset();
				this.#terminalRecoveryErrors.clear();
				this.#completedToolCallIds.clear();
				this.#lastIntent = undefined;
				if (this.ctx.retryEscapeHandler) {
					this.ctx.editor.onEscape = this.ctx.retryEscapeHandler;
					this.ctx.retryEscapeHandler = undefined;
				}
				if (this.ctx.retryLoader) {
					this.ctx.retryLoader.stop();
					this.ctx.retryLoader = undefined;
					this.ctx.statusContainer.clear();
				}
				this.#cancelIdleCompaction();
				this.ctx.ensureLoadingAnimation();
				this.ctx.ui.requestRender();
				break;

			case "console_walkthrough_capture":
				if (event.href) this.ctx.openConsoleWalkthroughGallery?.(event.href);
				this.ctx.ui.requestRender();
				break;

			case "message_start":
				if (event.message.role === "hookMessage" || event.message.role === "custom") {
					const signature = `${event.message.role}:${event.message.customType}:${event.message.timestamp}`;
					if (this.#renderedCustomMessages.has(signature)) {
						break;
					}
					this.#renderedCustomMessages.add(signature);
					this.ctx.addMessageToChat(event.message);
					this.ctx.ui.requestRender();
				} else if (event.message.role === "user") {
					this.#preparedToolTranscript.reset();
					const textContent = this.ctx.getUserMessageText(event.message);
					const resolved = asyncBatchRecap(textContent, this.#asyncQuestionBatches);
					if (resolved) {
						for (const row of resolved.rows) this.#answerComponents.get(row.id)?.component.markBoundary();
						this.ctx.updatePendingMessagesDisplay();
					}
					const imageCount =
						typeof event.message.content === "string"
							? 0
							: event.message.content.filter(content => content.type === "image").length;
					const signature = `${textContent}\u0000${imageCount}`;

					this.ctx.acceptQueuedImageDrafts?.(event.message);
					if (this.ctx.optimisticUserMessageSignature === signature)
						this.ctx.markPendingSubmissionAccepted?.(event.message);
					if (this.ctx.optimisticUserMessageSignature !== signature) {
						if (resolved) {
							const unseen = unseenAnswerRecap(resolved, this.#renderedAnswerIds);
							if (!unseen) break;
							this.ctx.chatContainer.addChild(createSystemGutter(this.ctx.ui, new AnswerRecapComponent(unseen)));
						} else this.ctx.addMessageToChat(event.message);
					}
					this.ctx.optimisticUserMessageSignature = undefined;

					if (!event.message.synthetic && !resolved) {
						this.ctx.editor.setText("");
						this.ctx.updatePendingMessagesDisplay();
					}
					this.ctx.ui.requestRender();
				} else if (event.message.role === "fileMention") {
					this.ctx.addMessageToChat(event.message);
					this.ctx.ui.requestRender();
				} else if (event.message.role === "assistant") {
					if (this.#preparedToolTranscript.isDuplicate(event.message)) break;
					this.#lastThinkingCount = 0;
					this.ctx.streamingComponent = new AssistantMessageComponent(
						undefined,
						this.ctx.settings,
						createMarkdownMediaOptions(this.ctx.sessionManager, () => this.ctx.ui.requestRender()),
						href => this.ctx.sessionManager.browserScreenshotLinkLabel(href),
					);
					this.ctx.streamingMessage = event.message;
					this.ctx.streamingAssistantGutter = createStreamingAssistantGutter(
						this.ctx.ui,
						this.ctx.streamingComponent,
					);
					this.ctx.chatContainer.addChild(this.ctx.streamingAssistantGutter);
					this.ctx.streamingComponent.updateContent(this.ctx.streamingMessage, true);
					this.ctx.ui.requestRender();
				}
				break;

			case "message_update":
				if (this.ctx.streamingComponent && event.message.role === "assistant") {
					this.ctx.streamingMessage = event.message;
					this.ctx.streamingComponent.updateContent(this.ctx.streamingMessage, true);
					if (
						event.assistantMessageEvent.type === "text_end" &&
						event.assistantMessageEvent.phase === "commentary"
					) {
						this.ctx.streamingAssistantGutter?.setThinkingMode();
					}

					const thinkingCount = this.ctx.streamingMessage.content.filter(
						content => content.type === "thinking" && content.thinking.trim(),
					).length;
					if (thinkingCount > this.#lastThinkingCount) {
						this.#lastThinkingCount = thinkingCount;
						this.ctx.streamingAssistantGutter?.setThinkingMode();
					}

					for (const content of this.ctx.streamingMessage.content) {
						if (content.type !== "toolCall") continue;
						if (this.#completedToolCallIds.has(content.id)) continue;
						const renderArgs =
							"partialJson" in content
								? { ...content.arguments, __partialJson: content.partialJson }
								: content.arguments;
						const component = this.ctx.pendingTools.get(content.id);
						if (component) component.updateArgs(renderArgs, content.id);
						else this.#addToolCall(content.name, renderArgs, content.id);
					}

					// Update working message with intent from streamed tool arguments
					for (const content of this.ctx.streamingMessage.content) {
						if (content.type !== "toolCall") continue;
						const args = content.arguments;
						if (!args || typeof args !== "object" || !(INTENT_FIELD in args)) continue;
						this.#updateWorkingMessageFromIntent(args[INTENT_FIELD] as string | undefined);
					}

					this.ctx.ui.requestRender();
				}
				break;

			case "message_recovery": {
				const confirmedTools = new Set(event.message.content.filter(c => c.type === "toolCall").map(c => c.id));
				for (const [id] of this.ctx.pendingTools) {
					if (confirmedTools.has(id) || this.#activeExecutions.has(id)) continue;
					const gutter = this.#pendingGutters.get(id);
					this.ctx.pendingTools.get(id)?.stopAnimation?.();
					if (gutter) this.ctx.chatContainer.removeChild(gutter);
					this.#pendingGutters.delete(id);
					this.ctx.pendingTools.delete(id);
				}
				if (this.ctx.streamingComponent) {
					this.ctx.streamingComponent.updateContent(event.message);
					this.ctx.streamingAssistantGutter?.setDone();
					if (event.message.content.length === 0 && this.ctx.streamingAssistantGutter)
						this.ctx.chatContainer.removeChild(this.ctx.streamingAssistantGutter);
					this.ctx.streamingComponent = undefined;
					this.ctx.streamingMessage = undefined;
					this.ctx.streamingAssistantGutter = undefined;
				}
				this.ctx.ui.requestRender();
				break;
			}
			case "recovery_status": {
				const status = event.status;
				if (status.phase === "fallback") {
					if (this.#fallbackId !== status.id)
						this.ctx.showWarning(status.reason ?? "Falling back from WebSockets to HTTPS transport.");
					this.#fallbackId = status.id;
				} else if (status.phase === "waiting") {
					this.ctx.ensureLoadingAnimation();
					if (this.#recoveryId !== status.id) this.#recoveryHeader = this.ctx.loadingAnimation?.getMessage();
					this.#recoveryId = status.id;
					const header =
						status.layer === "connection"
							? "Reconnecting... waiting for network"
							: `Reconnecting... ${status.attempt}/${status.limit}`;
					const detail = status.layer === "connection" || !status.reason ? "" : ` — ${status.reason}`;
					this.ctx.setWorkingMessage(`${header}${detail}`);
				} else if (this.#recoveryId === status.id) {
					this.ctx.setWorkingMessage(this.#recoveryHeader);
					this.#recoveryId = undefined;
					this.#recoveryHeader = undefined;
				}
				this.ctx.ui.requestRender();
				break;
			}
			case "message_end":
				if (event.message.role === "assistant" && this.#preparedToolTranscript.onAssistantReply(event.message)) {
					if (this.ctx.streamingAssistantGutter)
						this.ctx.chatContainer.removeChild(this.ctx.streamingAssistantGutter);
					this.ctx.streamingAssistantGutter = undefined;
					this.ctx.streamingComponent = undefined;
					this.ctx.streamingMessage = undefined;
					this.ctx.statusLine.invalidate();
					this.ctx.updateEditorTopBorder();
					this.ctx.ui.requestRender();
					break;
				}
				if (event.message.role === "user") break;
				if (event.message.role === "assistant" && event.message.stopReason === "error") {
					const identity = event.message.recoveryId ?? String(event.message.timestamp);
					if (this.#terminalRecoveryErrors.has(identity)) break;
					this.#terminalRecoveryErrors.add(identity);
					if (!this.ctx.streamingComponent) {
						this.ctx.addMessageToChat(event.message);
						this.ctx.ui.requestRender();
						break;
					}
				}
				if (this.ctx.streamingComponent && event.message.role === "assistant") {
					this.ctx.streamingMessage = event.message;
					let errorMessage: string | undefined;
					if (this.ctx.streamingMessage.stopReason === "aborted" && !this.ctx.session.isTtsrAbortPending) {
						const retryAttempt = this.ctx.session.retryAttempt;
						errorMessage =
							retryAttempt > 0
								? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
								: "Operation aborted";
						this.ctx.streamingMessage.errorMessage = errorMessage;
					}
					if (this.ctx.session.isTtsrAbortPending && this.ctx.streamingMessage.stopReason === "aborted") {
						const msgWithoutAbort = { ...this.ctx.streamingMessage, stopReason: "stop" as const };
						this.ctx.streamingComponent.updateContent(msgWithoutAbort);
					} else {
						this.ctx.streamingComponent.updateContent(this.ctx.streamingMessage);
					}

					if (
						this.ctx.streamingMessage.stopReason !== "aborted" &&
						this.ctx.streamingMessage.stopReason !== "error"
					) {
						for (const [toolCallId, component] of this.ctx.pendingTools.entries()) {
							component.setArgsComplete(toolCallId);
						}
					}
					this.ctx.streamingComponent.setUsageInfo(event.message.usage);
					this.ctx.streamingAssistantGutter?.setDone();
					this.ctx.streamingAssistantGutter = undefined;
					this.ctx.streamingComponent = undefined;
					this.ctx.streamingMessage = undefined;
					this.ctx.statusLine.invalidate();
					this.ctx.updateEditorTopBorder();
				}
				this.ctx.ui.requestRender();
				break;

			case "tool_execution_start": {
				this.#activeExecutions.add(event.toolCallId);
				this.#updateWorkingMessageFromIntent(event.intent);
				const existing = this.ctx.pendingTools.get(event.toolCallId);
				if (existing) existing.updateArgs(event.args, event.toolCallId);
				const component = existing ?? this.#addToolCall(event.toolName, event.args, event.toolCallId);
				component.setArgsComplete(event.toolCallId);
				this.ctx.ui.requestRender();
				break;
			}

			case "tool_execution_update": {
				const component = this.ctx.pendingTools.get(event.toolCallId);
				if (component) {
					const asyncState = (event.partialResult.details as { async?: { state?: string } } | undefined)?.async
						?.state;
					const isFinalAsyncState = asyncState === "completed" || asyncState === "failed";
					const isWarning = (event as { isWarning?: boolean }).isWarning;
					component.updateResult(
						{ ...event.partialResult, isError: asyncState === "failed", isWarning },
						!isFinalAsyncState,
						event.toolCallId,
					);
					if (isFinalAsyncState) {
						this.#completedToolCallIds.add(event.toolCallId);
						this.#pendingGutters
							.get(event.toolCallId)
							?.setDone(asyncState === "failed" ? "error" : isWarning ? "warning" : "success");
						this.#pendingGutters.delete(event.toolCallId);
						this.ctx.pendingTools.delete(event.toolCallId);
						this.#backgroundToolCallIds.delete(event.toolCallId);
					}
					this.ctx.ui.requestRender();
				}
				break;
			}

			case "tool_execution_end": {
				this.#activeExecutions.delete(event.toolCallId);
				const result = { ...event.result, isError: event.isError, isWarning: event.isWarning };
				const asyncState = (result.details as { async?: { state?: string } } | undefined)?.async?.state;
				const isBackgroundRunning = asyncState === "running";
				if (this.#completedToolCallIds.has(event.toolCallId)) break;
				const component =
					this.ctx.pendingTools.get(event.toolCallId) ??
					this.#addToolCall(event.toolName, undefined, event.toolCallId);
				this.#preparedToolTranscript.onToolResult(event.toolName, result);
				const consoleLinks =
					event.toolName === "xcsh_api"
						? consoleCardLinks(
								this.ctx.sessionManager,
								this.ctx.sessionManager.getSessionId(),
								event.toolCallId,
								(result.details as { requestId?: string } | undefined)?.requestId,
							)
						: undefined;
				if (event.toolName === TENANT_OVERVIEW_TOOL && !event.isError && this.ctx.showTenantOverview) {
					const overview = takeTenantOverviewPresentation(result.details);
					if (overview) this.ctx.showTenantOverview(undefined, overview);
				}
				const docs =
					event.toolName === PROJECT_DOCS_TOOL && !event.isError && projectDocsReceipt(result.details)
						? result.details
						: undefined;
				const publication = docs ? this.ctx.openProjectDocs?.(docs.path) : undefined;
				if (publication) {
					component.updateResult(
						{ ...result, details: { ...docs, build: "Updating preview…" } },
						false,
						event.toolCallId,
					);
					void publication.then(status => {
						component.updateResult(
							{
								...result,
								details: {
									...docs,
									build: status.state === "published" ? "Preview ready" : (status.message ?? "Preview closed"),
								},
							},
							false,
							event.toolCallId,
						);
						this.ctx.ui.requestRender();
					});
				} else {
					component.updateResult(result, isBackgroundRunning, event.toolCallId, consoleLinks);
				}
				if (isBackgroundRunning) {
					this.#backgroundToolCallIds.add(event.toolCallId);
				} else {
					this.#completedToolCallIds.add(event.toolCallId);
					this.#pendingGutters
						.get(event.toolCallId)
						?.setDone(event.isError ? "error" : event.isWarning ? "warning" : "success");
					this.#pendingGutters.delete(event.toolCallId);
					this.ctx.pendingTools.delete(event.toolCallId);
					this.#backgroundToolCallIds.delete(event.toolCallId);
				}
				this.ctx.ui.requestRender();
				// Update todo display when todo_write tool completes
				if (event.toolName === "todo_write" && !event.isError) {
					const details = event.result.details as { phases?: TodoPhase[] } | undefined;
					if (details?.phases) {
						this.ctx.setTodos(details.phases);
					}
				} else if (event.toolName === "todo_write" && event.isError) {
					const textContent = event.result.content.find(
						(content: { type: string; text?: string }) => content.type === "text",
					)?.text;
					this.ctx.showWarning(
						`Todo update failed${textContent ? `: ${textContent}` : ". Progress may be stale until todo_write succeeds."}`,
					);
				}

				break;
			}

			case "agent_end":
				this.#preparedToolTranscript.reset();
				if (this.ctx.loadingAnimation) {
					this.ctx.loadingAnimation.stop();
					this.ctx.loadingAnimation = undefined;
					this.ctx.statusContainer.clear();
				}
				if (this.ctx.streamingComponent) {
					this.ctx.chatContainer.removeChild(this.ctx.streamingAssistantGutter ?? this.ctx.streamingComponent);
					this.ctx.streamingAssistantGutter?.dispose();
					this.ctx.streamingAssistantGutter = undefined;
					this.ctx.streamingComponent = undefined;
					this.ctx.streamingMessage = undefined;
				}
				for (const [id, component] of this.ctx.pendingTools) {
					if (this.#backgroundToolCallIds.has(id)) continue;
					component.stopAnimation?.();
					component.markIncomplete?.();
					this.#pendingGutters.get(id)?.setDone("error");
					this.#pendingGutters.delete(id);
					this.ctx.pendingTools.delete(id);
				}
				this.#backgroundToolCallIds = new Set(
					Array.from(this.#backgroundToolCallIds).filter(toolCallId => this.ctx.pendingTools.has(toolCallId)),
				);
				this.ctx.ui.requestRender();
				this.#scheduleIdleCompaction();
				this.sendCompletionNotification(event);
				break;

			case "auto_compaction_start": {
				this.#cancelIdleCompaction();
				this.ctx.autoCompactionEscapeHandler = this.ctx.editor.onEscape;
				this.ctx.editor.onEscape = () => {
					this.ctx.session.abortCompaction();
				};
				this.ctx.statusContainer.clear();
				const reasonText =
					event.reason === "overflow" ? "Context overflow detected, " : event.reason === "idle" ? "Idle " : "";
				const actionLabel = event.action === "handoff" ? "Auto-handoff" : "Auto context-full maintenance";
				this.ctx.autoCompactionLoader = new Loader(
					this.ctx.ui,
					spinner => theme.fg("spinnerAccent", spinner),
					text => theme.fg("muted", text),
					`${reasonText}${actionLabel}… (${appInterruptHint()})`,
					getSymbolTheme().spinnerFrames,
				);
				this.ctx.statusContainer.addChild(this.ctx.autoCompactionLoader);
				this.ctx.ui.requestRender();
				break;
			}

			case "auto_compaction_end": {
				this.#cancelIdleCompaction();
				if (this.ctx.autoCompactionEscapeHandler) {
					this.ctx.editor.onEscape = this.ctx.autoCompactionEscapeHandler;
					this.ctx.autoCompactionEscapeHandler = undefined;
				}
				if (this.ctx.autoCompactionLoader) {
					this.ctx.autoCompactionLoader.stop();
					this.ctx.autoCompactionLoader = undefined;
					this.ctx.statusContainer.clear();
				}
				const isHandoffAction = event.action === "handoff";
				if (event.aborted) {
					this.ctx.showStatus(
						isHandoffAction ? "Auto-handoff cancelled" : "Auto context-full maintenance cancelled",
					);
				} else if (event.result) {
					this.ctx.rebuildChatFromMessages();
					this.ctx.statusLine.invalidate();
					this.ctx.updateEditorTopBorder();
				} else if (event.errorMessage) {
					this.ctx.showWarning(event.errorMessage);
				} else if (isHandoffAction) {
					this.ctx.chatContainer.clear();
					this.ctx.rebuildChatFromMessages();
					this.ctx.statusLine.invalidate();
					this.ctx.updateEditorTopBorder();
					await this.ctx.reloadTodos();
					this.ctx.showStatus("Auto-handoff completed");
				} else if (event.skipped) {
					// Benign skip: no model selected, no candidate models available, or nothing
					// to compact yet. Not a failure — suppress the warning.
				} else {
					this.ctx.showWarning("Auto context-full maintenance failed; continuing without maintenance");
				}
				await this.ctx.flushCompactionQueue({ willRetry: event.willRetry });
				this.ctx.ui.requestRender();
				break;
			}

			case "auto_retry_start": {
				if (event.recoveryId) break;
				this.ctx.retryEscapeHandler = this.ctx.editor.onEscape;
				this.ctx.editor.onEscape = () => {
					this.ctx.session.abortRetry();
				};
				this.ctx.statusContainer.clear();
				const delaySeconds = Math.round(event.delayMs / 1000);
				this.ctx.retryLoader = new Loader(
					this.ctx.ui,
					spinner => theme.fg("warning", spinner),
					text => theme.fg("muted", text),
					`Retrying (${event.attempt}/${event.maxAttempts}) in ${delaySeconds}s… (${appInterruptHint()})`,
					getSymbolTheme().spinnerFrames,
				);
				this.ctx.statusContainer.addChild(this.ctx.retryLoader);
				this.ctx.ui.requestRender();
				break;
			}

			case "auto_retry_end": {
				if (event.recoveryId) break;
				if (this.ctx.retryEscapeHandler) {
					this.ctx.editor.onEscape = this.ctx.retryEscapeHandler;
					this.ctx.retryEscapeHandler = undefined;
				}
				if (this.ctx.retryLoader) {
					this.ctx.retryLoader.stop();
					this.ctx.retryLoader = undefined;
					this.ctx.statusContainer.clear();
				}
				if (!event.success) {
					this.ctx.showError(
						`Retry failed after ${event.attempt} attempts: ${event.finalError || "Unknown error"}`,
					);
				}
				this.ctx.ui.requestRender();
				break;
			}

			case "retry_fallback_applied": {
				this.ctx.showWarning(`Fallback: ${event.from} -> ${event.to}`);
				break;
			}

			case "retry_fallback_succeeded": {
				this.ctx.showStatus(`Fallback succeeded on ${event.model}`);
				break;
			}

			case "ttsr_triggered": {
				const component = new TtsrNotificationComponent(event.rules);
				component.setExpanded(this.ctx.toolOutputExpanded);
				this.ctx.chatContainer.addChild(createSystemGutter(this.ctx.ui, component));
				this.ctx.ui.requestRender();
				break;
			}

			case "todo_reminder": {
				if (settings.get("todo.verbose")) {
					const component = new TodoReminderComponent(event.todos, event.attempt, event.maxAttempts);
					this.ctx.chatContainer.addChild(createSystemGutter(this.ctx.ui, component));
					this.ctx.ui.requestRender();
				}
				break;
			}

			case "todo_auto_clear":
				await this.ctx.reloadTodos();
				break;
		}
	}

	#cancelIdleCompaction(): void {
		if (this.#idleCompactionTimer) {
			clearTimeout(this.#idleCompactionTimer);
			this.#idleCompactionTimer = undefined;
		}
	}

	#scheduleIdleCompaction(): void {
		this.#cancelIdleCompaction();
		// Don't schedule while compaction/handoff is already running — the agent_end from a
		// handoff agent turn still has the old session's bloated token counts, and scheduling
		// here would fire after the session resets, trying to handoff an empty session.
		if (this.ctx.session.isCompacting) return;

		const idleSettings = settings.getGroup("compaction");
		if (!idleSettings.idleEnabled) return;

		// Only if input is empty
		if (this.ctx.editor.getText().trim()) return;

		const threshold = idleSettings.idleThresholdTokens;
		if (threshold <= 0) return;
		if (this.#currentContextTokens() < threshold) return;

		const timeoutMs = Math.max(60, Math.min(3600, idleSettings.idleTimeoutSeconds)) * 1000;
		this.#idleCompactionTimer = setTimeout(() => {
			this.#idleCompactionTimer = undefined;
			// Re-check conditions before firing. Pruning may have run between arming
			// the timer and now, dropping usage back below the idle threshold.
			if (this.ctx.session.isStreaming) return;
			if (this.ctx.session.isCompacting) return;
			if (this.ctx.editor.getText().trim()) return;
			if (this.#currentContextTokens() < threshold) return;
			void this.ctx.session.runIdleCompaction();
		}, timeoutMs);
		this.#idleCompactionTimer.unref?.();
	}

	#currentContextTokens(): number {
		const lastAssistant = this.ctx.session.agent.state.messages
			.slice()
			.reverse()
			.find((m): m is AssistantMessage => m.role === "assistant" && m.stopReason !== "aborted");
		return lastAssistant?.usage ? calculatePromptTokens(lastAssistant.usage) : 0;
	}

	sendCompletionNotification(event?: Extract<AgentSessionEvent, { type: "agent_end" }>): void {
		if (this.ctx.isBackgrounded === false) return;
		// A direct POSIX shell stops a detached job that writes even a bell to
		// its controlling terminal. Herdr has an out-of-band notification path;
		// plain shell backgrounding must finish without terminal output.
		if (process.env.HERDR_ENV !== "1") return;
		const notify = settings.get("completion.notify");
		if (notify === "off") return;
		const title = this.ctx.sessionManager.getSessionName();
		const lastAssistant = event?.messages.findLast(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		const failed = lastAssistant?.stopReason === "error";
		TERMINAL.sendNotification({
			title: title || "xcsh",
			body: failed ? "Stopped with error" : "Complete",
			type: failed ? "error" : "completion",
		});
	}

	async handleBackgroundEvent(event: AgentSessionEvent): Promise<void> {
		if (event.type !== "agent_end") return;
		this.beginBackgroundCompletionTracking(event);
	}

	beginBackgroundCompletionTracking(event?: Extract<AgentSessionEvent, { type: "agent_end" }>): void {
		if (this.#backgroundCompletionPending) return;
		this.#backgroundCompletionPending = true;
		// Return from the agent_end listener before waiting: the agent loop must
		// finish its own streaming/prompt bookkeeping for waitForIdle to settle.
		void Bun.sleep(0)
			.then(async () => {
				await this.ctx.session.waitForIdle();
				if (this.ctx.session.queuedMessageCount > 0) return;
				// Agent idle precedes the outer prompt() finally block. Yield until
				// its in-flight counter clears before disposing the session.
				while (this.ctx.session.isStreaming) await Bun.sleep(1);
				if (this.ctx.session.queuedMessageCount > 0) return;
				this.sendCompletionNotification(event);
				await this.ctx.shutdown();
			})
			.catch(async () => {
				await this.ctx.shutdown();
			})
			.finally(() => {
				this.#backgroundCompletionPending = false;
			});
	}
}

import { appInterruptHint } from "../utils/keybinding-matchers";
