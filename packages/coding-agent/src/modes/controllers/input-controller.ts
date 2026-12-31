import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { OpenAIResponseMedia } from "@f5-sales-demo/pi-ai";
import { isAbliterationRoute } from "@f5-sales-demo/pi-ai/providers/abliteration";
import {
	supportsOpenAIResponseMedia,
	validateOpenAIResponseMedia,
} from "@f5-sales-demo/pi-ai/providers/openai-response-media";
import { type AutocompleteProvider, ChordDispatcher, type KeyId, type SlashCommand } from "@f5-sales-demo/pi-tui";
import { inspectionImages } from "@f5-sales-demo/pi-tui/components/image";
import { parseKey } from "@f5-sales-demo/pi-tui/keys";
import { settings } from "../../config/settings";
import { createPromptActionAutocompleteProvider } from "../../modes/prompt-action-autocomplete";
import type { InteractiveModeContext, SubmittedUserInput } from "../../modes/types";
import { reviewClipboardAction } from "../../modes/utils/clipboard-action";
import { appInterruptHint } from "../../modes/utils/keybinding-matchers";
import { admitAIAssistantQuestion } from "../../services/ai-assistant-admission";
import { parseSignatureIntent } from "../../services/waf-signatures";
import type { AgentSessionEvent } from "../../session/agent-session";
import { SKILL_PROMPT_MESSAGE_TYPE, type SkillPromptDetails } from "../../session/messages";
import { SlashCommandUsage } from "../../session/slash-command-usage";
import { executeBuiltinSlashCommand, isBuiltinSlashCommand } from "../../slash-commands/builtin-registry";
import { runSignatureCommand } from "../../slash-commands/signatures";
import { resolveReadPath, resolveToCwd } from "../../tools/path-utils";
import { WAF_SIGNATURE_TOOL_NAME } from "../../tools/waf-signatures";
import { readImageFromClipboard } from "../../utils/clipboard";
import { getEditorCommand, openInEditor } from "../../utils/external-editor";
import { ensureSupportedImageInput, loadImageInput } from "../../utils/image-loading";
import { resizeImage } from "../../utils/image-resize";
import { detachStandardStreamsForBackground } from "../background-terminal";
import { shouldHideThinkingBlock } from "../components/assistant-message";
import type { PreparedImageDraft } from "../components/image-draft";
import { attachmentsOnlyDraft, type ImageDraftSnapshot, mergeImageDrafts } from "../components/image-draft";
import { filePathsFromPaste, imagePathsFromPaste } from "../components/image-file-input";
import { ImageInspector, type InspectableImage } from "../components/image-inspector";
import { InspectorFiles } from "../components/image-inspector-files";
import { resolveRetainedImageSource } from "../components/image-source-records";
import { TranscriptViewport } from "../components/transcript-viewport";

let clipboardRead: ReturnType<typeof readImageFromClipboard> | undefined;

interface Expandable {
	setExpanded(expanded: boolean): void;
}

function isExpandable(obj: unknown): obj is Expandable {
	return typeof obj === "object" && obj !== null && "setExpanded" in obj && typeof obj.setExpanded === "function";
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

export class InputController {
	#dispatcher: ChordDispatcher | null = null;
	#slashUsage = new SlashCommandUsage();
	#ephemeralSlashUsage = new SlashCommandUsage();
	#registeredSlashCommands = new Set<string>();
	#mediaDraft = new Map<string, { filename: string; owner: string }>();
	#nextMedia = 0;

	#slashCommandHistory() {
		return this.ctx.sessionManager?.isPersisted?.() === false
			? { usage: this.#ephemeralSlashUsage, storage: undefined }
			: { usage: this.#slashUsage, storage: this.ctx.historyStorage };
	}

	#recordSlashCommand(name: string): void {
		const { usage, storage } = this.#slashCommandHistory();
		usage.record(name, storage);
	}

	constructor(private ctx: InteractiveModeContext) {}

	/**
	 * Rebuild the chord dispatcher from the current keybindings + settings.
	 * Called from setupKeyHandlers so a subsequent keybindings reload / settings
	 * change can re-init without leaking the previous pending-timer.
	 *
	 * The dispatcher callbacks drive the status-line chord-pending indicator.
	 * Optional-chaining is deliberate: Task 11 adds setChordPending/clearChordPending
	 * on StatusLineComponent, so this wiring stays safe before Task 11 lands.
	 */
	#initChordDispatcher(): void {
		this.#dispatcher?.dispose();
		this.#dispatcher = null;
		// Feature-detect the context: partial mocks in tests may omit these methods.
		// Production always satisfies both interfaces (see config/keybindings.ts,
		// config/settings.ts), so the no-op branch here only protects test fakes.
		const getBindings = this.ctx.keybindings?.getChordBindings?.bind(this.ctx.keybindings);
		const getTimeout = this.ctx.settings?.getChordTimeoutMs?.bind(this.ctx.settings);
		if (!getBindings || !getTimeout) return;
		const bindings = getBindings();
		const timeoutMs = getTimeout();
		// Optional-chaining on methods that Task 11 adds to StatusLineComponent.
		// Typed loosely so Task 10 can ship before Task 11 wires the methods.
		const statusLine = this.ctx.statusLine as
			| {
					setChordPending?: (leader: string) => void;
					clearChordPending?: () => void;
			  }
			| undefined;
		this.#dispatcher = new ChordDispatcher(bindings, timeoutMs, {
			onPending: leader => statusLine?.setChordPending?.(leader),
			onCleared: () => statusLine?.clearChordPending?.(),
		});
	}

	/**
	 * Dispose of the chord dispatcher (clears any pending chord timer).
	 * Exposed for tests and for the outer controller lifecycle.
	 */
	dispose(): void {
		this.#dispatcher?.dispose();
		this.#dispatcher = null;
	}

	/**
	 * Exposed for tests: returns the current dispatcher instance (or null if
	 * setupKeyHandlers has not been called yet).
	 */
	getChordDispatcher(): ChordDispatcher | null {
		return this.#dispatcher;
	}

	handleSidePaneChord(
		data: string,
		enabled: (action: string) => boolean,
		dispatch: (action: string) => void,
	): boolean {
		const key = parseKey(data) as KeyId | undefined;
		if (!key || !this.#dispatcher) return false;
		const result = this.#dispatcher.feedKey(key, enabled);
		if (result.kind === "dispatched") dispatch(result.action);
		return result.kind !== "passthrough";
	}

	setupKeyHandlers(): void {
		this.#initChordDispatcher();
		this.ctx.editor.setActionKeys("app.interrupt", this.ctx.keybindings.getKeys("app.interrupt"));
		this.ctx.editor.shouldBypassAutocompleteOnEscape = () =>
			Boolean(
				this.ctx.loadingAnimation ||
					this.ctx.hasActiveBtw() ||
					this.ctx.session.isStreaming ||
					this.ctx.session.isCompacting ||
					this.ctx.session.isGeneratingHandoff ||
					this.ctx.session.isBashRunning ||
					this.ctx.session.isPythonRunning ||
					this.ctx.autoCompactionLoader ||
					this.ctx.retryLoader ||
					this.ctx.autoCompactionEscapeHandler ||
					this.ctx.retryEscapeHandler,
			);
		this.ctx.editor.onEscape = () => {
			if (this.ctx.hasActiveBtw() && this.ctx.handleBtwInterrupt()) {
				return;
			}
			if (this.ctx.loadingAnimation) {
				if (this.ctx.cancelPendingSubmission()) {
					return;
				}
				this.restoreQueuedMessagesToEditor({ abort: true });
			} else if (this.ctx.session.isBashRunning) {
				this.ctx.session.abortBash();
			} else if (this.ctx.isBashMode) {
				this.ctx.editor.setText("");
				this.ctx.isBashMode = false;
				this.ctx.updateEditorBorderColor();
			} else if (this.ctx.session.isPythonRunning) {
				this.ctx.session.abortPython();
			} else if (this.ctx.isPythonMode) {
				this.ctx.editor.setText("");
				this.ctx.isPythonMode = false;
				this.ctx.updateEditorBorderColor();
			} else if (this.ctx.session.isStreaming) {
				void this.ctx.session.abort("user_interrupt");
			} else this.handleCtrlC();
		};
		this.ctx.editor.onNavigateBack = () => {
			if (this.ctx.hasActiveBtw() && this.ctx.handleBtwEscape()) return;
			if (this.ctx.session.isClockWaiting) {
				void this.ctx.session.abort("user_interrupt");
				return;
			}
			if (this.ctx.editor.shouldBypassAutocompleteOnEscape?.()) return;
			if (!this.ctx.editor.getText().trim()) {
				// Double-Escape navigation is independent of execution interruption.
				const action = settings.get("doubleEscapeAction");
				if (action !== "none") {
					const now = Date.now();
					if (now - this.ctx.lastEscapeTime < 500) {
						if (action === "tree") {
							this.ctx.showTreeSelector();
						} else {
							this.ctx.showUserMessageSelector();
						}
						this.ctx.lastEscapeTime = 0;
					} else {
						this.ctx.lastEscapeTime = now;
					}
				}
			}
		};

		this.ctx.editor.setActionKeys("app.clear", this.ctx.keybindings.getKeys("app.clear"));
		this.ctx.editor.onClear = () => this.handleCtrlC();
		this.ctx.editor.setActionKeys("app.exit", this.ctx.keybindings.getKeys("app.exit"));
		this.ctx.editor.onExit = () => this.handleCtrlD();
		this.ctx.editor.setActionKeys("app.suspend", this.ctx.keybindings.getKeys("app.suspend"));
		this.ctx.editor.onSuspend = () => this.handleCtrlZ();
		this.ctx.editor.setActionKeys("app.thinking.cycle", this.ctx.keybindings.getKeys("app.thinking.cycle"));
		this.ctx.editor.onCycleThinkingLevel = () => this.cycleThinkingLevel();
		this.ctx.editor.onCyclePlanMode = () => {
			if (
				this.ctx.session.isStreaming ||
				this.ctx.session.isCompacting ||
				this.ctx.session.isGeneratingHandoff ||
				this.ctx.session.isBashRunning ||
				this.ctx.session.isPythonRunning ||
				this.ctx.loadingAnimation ||
				this.ctx.autoCompactionLoader ||
				this.ctx.retryLoader ||
				this.ctx.hasActiveBtw()
			)
				return;
			void this.ctx.togglePlanMode().catch(error => this.ctx.showError(String(error)));
		};
		this.ctx.editor.setActionKeys("app.model.cycleForward", this.ctx.keybindings.getKeys("app.model.cycleForward"));
		this.ctx.editor.onCycleModelForward = () => this.ctx.showModelSelector();
		this.ctx.editor.setActionKeys("app.model.cycleBackward", this.ctx.keybindings.getKeys("app.model.cycleBackward"));
		this.ctx.editor.onCycleModelBackward = () => this.ctx.showModelSelector();
		this.ctx.editor.setActionKeys(
			"app.model.selectTemporary",
			this.ctx.keybindings.getKeys("app.model.selectTemporary"),
		);
		this.ctx.editor.onSelectModelTemporary = () => this.ctx.showModelSelector();

		// Global debug handler on TUI (works regardless of focus)
		this.ctx.ui.onDebug = () => this.ctx.showDebugSelector();
		this.ctx.editor.setActionKeys("app.model.select", this.ctx.keybindings.getKeys("app.model.select"));
		this.ctx.editor.onSelectModel = () => this.ctx.showModelSelector();
		this.ctx.editor.setActionKeys("app.history.search", this.ctx.keybindings.getKeys("app.history.search"));
		this.ctx.editor.onHistorySearch = () => this.ctx.showHistorySearch();
		this.ctx.editor.setActionKeys("app.thinking.toggle", this.ctx.keybindings.getKeys("app.thinking.toggle"));
		this.ctx.editor.onToggleThinking = () => this.ctx.toggleThinkingBlockVisibility();
		this.ctx.editor.setActionKeys("app.editor.external", this.ctx.keybindings.getKeys("app.editor.external"));
		this.ctx.editor.onExternalEditor = () => void this.openExternalEditor();
		this.ctx.editor.onShowHotkeys = () => this.ctx.handleHotkeysCommand();
		this.ctx.editor.setActionKeys(
			"app.clipboard.pasteImage",
			this.ctx.keybindings.getKeys("app.clipboard.pasteImage"),
		);
		this.ctx.editor.onPasteImage = () => this.handleImagePaste();
		this.ctx.editor.onPaste = text => this.#handleMediaPathPaste(text) || this.handleImagePathPaste(text);
		this.ctx.editor.setActionKeys("app.images.inspect", this.ctx.keybindings.getKeys("app.images.inspect"));
		this.ctx.editor.onInspectImages = () => this.showImageInspector();
		this.ctx.editor.setActionKeys(
			"app.clipboard.copyPrompt",
			this.ctx.keybindings.getKeys("app.clipboard.copyPrompt"),
		);
		this.ctx.editor.onCopyPrompt = () => this.handleCopyPrompt();
		this.ctx.editor.setActionKeys("app.tools.expand", this.ctx.keybindings.getKeys("app.tools.expand"));
		this.ctx.editor.onExpandTools = () => this.toggleToolOutputExpansion();
		this.ctx.editor.setActionKeys("app.message.dequeue", this.ctx.keybindings.getKeys("app.message.dequeue"));
		this.ctx.editor.setActionKeys("app.question.next", this.ctx.keybindings.getKeys("app.question.next"));
		this.ctx.editor.onDequeue = () => this.handleDequeue();

		this.ctx.editor.clearCustomKeyHandlers();
		// Wire up extension shortcuts
		this.registerExtensionShortcuts();

		for (const key of this.ctx.keybindings.getKeys("app.session.new")) {
			this.ctx.editor.setCustomKeyHandler(key, () => this.ctx.handleClearCommand());
		}
		for (const key of this.ctx.keybindings.getKeys("app.session.tree")) {
			this.ctx.editor.setCustomKeyHandler(key, () => this.ctx.showTreeSelector());
		}
		for (const key of this.ctx.keybindings.getKeys("app.session.fork")) {
			this.ctx.editor.setCustomKeyHandler(key, () => this.ctx.showUserMessageSelector());
		}
		for (const key of this.ctx.keybindings.getKeys("app.session.resume")) {
			this.ctx.editor.setCustomKeyHandler(key, () => this.ctx.showSessionSelector());
		}
		for (const key of this.ctx.keybindings.getKeys("app.message.followUp")) {
			this.ctx.editor.setCustomKeyHandler(key, () => void this.handleFollowUp());
		}
		for (const key of this.ctx.keybindings.getKeys("app.stt.toggle")) {
			this.ctx.editor.setCustomKeyHandler(key, () => void this.ctx.handleSTTToggle());
		}
		for (const key of this.ctx.keybindings.getKeys("app.clipboard.copyLine")) {
			this.ctx.editor.setCustomKeyHandler(key, () => this.handleCopyCurrentLine());
		}
		for (const key of this.ctx.keybindings.getKeys("app.session.observe")) {
			this.ctx.editor.setCustomKeyHandler(key, () => this.ctx.showSessionObserver());
		}

		this.ctx.editor.onChange = (text: string) => {
			this.ctx.imageDraft?.synchronize();
			const wasBashMode = this.ctx.isBashMode;
			const wasPythonMode = this.ctx.isPythonMode;
			const trimmed = text.trimStart();
			this.ctx.isBashMode = text.trimStart().startsWith("!");
			this.ctx.isPythonMode = trimmed.startsWith("$") && !trimmed.startsWith("${");
			if (wasBashMode !== this.ctx.isBashMode || wasPythonMode !== this.ctx.isPythonMode) {
				this.ctx.updateEditorBorderColor();
			}
		};
	}

	#rejectUnknownSlashCommand(text: string): boolean {
		const token = text.split(/\s+/, 1)[0];
		if (!/^\/[a-z0-9_-]+(?::[a-z0-9_-]*)*$/i.test(token) || isBuiltinSlashCommand(text)) return false;

		// These dispatchers separate the exact name from arguments at a space.
		const name = text.slice(1).split(" ", 1)[0];
		if (
			this.#registeredSlashCommands.has(name) ||
			this.ctx.skillCommands?.has(name) ||
			this.ctx.fileSlashCommands?.has(name) ||
			this.ctx.session.extensionRunner?.getCommand?.(name) ||
			this.ctx.session.promptTemplates?.some(template => template.name === name) ||
			existsSync(token) ||
			(token !== text && existsSync(text))
		)
			return false;

		this.ctx.showWarning("Unknown slash command. Type / to see available commands.");
		return true;
	}

	setupEditorSubmitHandler(): void {
		this.ctx.editor.onSubmit = async (text: string) => {
			const historyCwd = this.ctx.editor.historyScope?.cwd;
			const submittedSession = this.ctx.sessionManager?.getSessionId?.();
			const snapshot = this.ctx.imageDraft
				? (this.ctx.editor.takeSubmittedSnapshot() ?? this.ctx.editor.getSnapshot())
				: undefined;
			const submittedText = text;
			let prepared: PreparedImageDraft | undefined;
			let queuedInput: SubmittedUserInput | undefined;
			let originalDraft: ImageDraftSnapshot | undefined;
			try {
				if (snapshot && this.ctx.imageDraft) originalDraft = this.ctx.imageDraft.snapshot(snapshot);
				text = text.trim();
				if (this.#rejectUnknownSlashCommand(text)) {
					if (originalDraft?.attachments.length) await this.restoreImageDraft(attachmentsOnlyDraft(originalDraft));
					return;
				}
				const userTaskText = text;
				const assistantInput =
					admitAIAssistantQuestion(userTaskText, {
						attachments: !!(originalDraft?.attachments.length || this.ctx.pendingImages.length),
					}).kind !== "other";
				const media = [...this.#mediaDraft].filter(
					([label, draft]) => draft.owner === submittedSession && text.includes(label),
				);
				if (media.length && (this.ctx.session.isStreaming || this.ctx.session.isCompacting || /^[!/$]/.test(text)))
					throw new Error("Send media attachments in a model message when the session is idle.");

				// Empty submit while streaming with queued messages: flush queues immediately
				if (
					!text &&
					!originalDraft?.attachments.length &&
					this.ctx.session.isStreaming &&
					this.ctx.session.queuedMessageCount > 0
				) {
					// Abort current stream and let queued messages be processed
					await this.ctx.session.abort();
					return;
				}

				if (!text && !originalDraft?.attachments.length) return;
				if (this.ctx.chatContainer instanceof TranscriptViewport) {
					this.ctx.chatContainer.leaveTenantOverviewPosition();
				}

				// Continue shortcuts: "." or "c" sends empty message (agent continues, no visible message)
				if (!originalDraft?.attachments.length && (text === "." || text === "c")) {
					const block = this.ctx.getModelPromptBlock();
					if (block) {
						this.ctx.ui.requestRender();
						if (originalDraft) await this.restoreImageDraft(originalDraft);
						else this.ctx.editor.setText(submittedText);
						return;
					}
					if (this.ctx.onInputCallback) {
						if (!originalDraft) this.ctx.editor.setText("");
						this.ctx.pendingImages = [];
						this.ctx.onInputCallback({ text: "", cancelled: false, started: true });
					}
					return;
				}
				// Handle built-in slash commands
				const slashResult = await executeBuiltinSlashCommand(text, {
					ctx: this.ctx,
					onAccepted: name => this.#recordSlashCommand(name),
					submittedDraft: originalDraft,
					historyCwd,
					handleBackgroundCommand: () => this.handleBackgroundCommand(),
				});
				if (slashResult === true) {
					if (
						originalDraft?.attachments.length &&
						this.ctx.imageDraft &&
						this.ctx.sessionManager?.getSessionId?.() === submittedSession &&
						!originalDraft.attachments.every(attachment =>
							this.ctx.editor.getSnapshot().elements.some(element => element.id === attachment.id),
						)
					) {
						await this.ctx.imageDraft.settled();
						this.ctx.imageDraft.restore(
							mergeImageDrafts(attachmentsOnlyDraft(originalDraft), this.ctx.imageDraft.snapshot()),
						);
					}
					return;
				}
				if (typeof slashResult === "string") {
					// Command handled but returned remaining text to use as prompt
					text = slashResult;
				}

				if (originalDraft && this.ctx.imageDraft)
					prepared = await this.ctx.imageDraft.prepareSnapshot(originalDraft);
				const runner = this.ctx.session.extensionRunner;
				let inputImages =
					prepared?.images ?? (this.ctx.pendingImages.length > 0 ? [...this.ctx.pendingImages] : undefined);

				if (!assistantInput && runner?.hasHandlers("input")) {
					const result = await runner.emitInput(text, inputImages, "interactive");
					if (result?.handled) {
						if (!originalDraft) this.ctx.editor.setText("");
						this.ctx.pendingImages = [];
						return;
					}
					if (result?.text !== undefined) {
						text = result.text.trim();
					}
					if (result?.images !== undefined) {
						inputImages = result.images;
					}
				}

				if (!text && !inputImages?.length) return;
				const signatureRequest =
					!inputImages?.length && !this.ctx.session.isStreaming && parseSignatureIntent(text);
				if (signatureRequest && this.ctx.session.getActiveToolNames().includes(WAF_SIGNATURE_TOOL_NAME)) {
					await runSignatureCommand(this.ctx, text, signatureRequest, historyCwd);
					return;
				}

				if (prepared?.draft.attachments.length && /^(?:!|\$|\/skill:)/.test(text)) {
					await this.restoreImageDraft(prepared.draft);
					this.ctx.showStatus("Send image attachments with a model message");
					return;
				}

				// Handle skill commands (/skill:name [args])
				if (text.startsWith("/skill:")) {
					const spaceIndex = text.indexOf(" ");
					const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
					const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();
					const skillPath = this.ctx.skillCommands?.get(commandName);
					if (skillPath) {
						const block = this.ctx.getModelPromptBlock();
						if (block) {
							this.ctx.ui.requestRender();
							if (originalDraft) await this.restoreImageDraft(originalDraft);
							else this.ctx.editor.setText(submittedText);
							return;
						}
						this.#recordSlashCommand(commandName);
						this.ctx.editor.addToHistory(text, historyCwd);
						if (!originalDraft) this.ctx.editor.setText("");
						try {
							const content = await Bun.file(skillPath).text();
							const body = content.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
							const metaLines = [`Skill: ${skillPath}`];
							if (args) {
								metaLines.push(`User: ${args}`);
							}
							const message = `${body}\n\n---\n\n${metaLines.join("\n")}`;
							const skillName = commandName.slice("skill:".length);
							const details: SkillPromptDetails = {
								name: skillName || commandName,
								path: skillPath,
								args: args || undefined,
								lineCount: body ? body.split("\n").length : 0,
							};
							await this.ctx.session.promptCustomMessage(
								{
									customType: SKILL_PROMPT_MESSAGE_TYPE,
									content: message,
									display: true,
									details,
									attribution: "user",
								},
								{ streamingBehavior: "followUp" },
							);
						} catch (err) {
							this.ctx.showError(`Failed to load skill: ${err instanceof Error ? err.message : String(err)}`);
						}
						return;
					}
				}

				// Handle bash command (! for normal, !! for excluded from context)
				if (text.startsWith("!")) {
					const isExcluded = text.startsWith("!!");
					const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
					if (command) {
						if (this.ctx.session.isBashRunning) {
							this.ctx.showWarning(`A bash command is already running. ${appInterruptHint()}.`);
							if (prepared) await this.restoreImageDraft(prepared.draft);
							else this.ctx.editor.setText(text);
							return;
						}
						this.ctx.editor.addToHistory(text, historyCwd);
						await this.ctx.handleBashCommand(command, isExcluded);
						this.ctx.isBashMode = false;
						this.ctx.updateEditorBorderColor();
						return;
					}
				}

				// Handle python command ($ for normal, $$ for excluded from context)
				if (text.startsWith("$")) {
					const isExcluded = text.startsWith("$$");
					const code = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
					if (code) {
						if (this.ctx.session.isPythonRunning) {
							this.ctx.showWarning(`A Python execution is already running. ${appInterruptHint()}.`);
							if (prepared) await this.restoreImageDraft(prepared.draft);
							else this.ctx.editor.setText(text);
							return;
						}
						this.ctx.editor.addToHistory(text, historyCwd);
						await this.ctx.handlePythonCommand(code, isExcluded);
						this.ctx.isPythonMode = false;
						this.ctx.updateEditorBorderColor();
						return;
					}
				}

				const slashName = slashResult === false && text.startsWith("/") ? text.slice(1).split(/\s+/, 1)[0] : "";
				const registeredSlash = this.#registeredSlashCommands.has(slashName) ? slashName : undefined;
				const extensionCommand = slashName && runner?.getCommand?.(slashName);
				const localIdentity =
					!inputImages?.length && !media.length && this.ctx.session.canAnswerIdentityLocally?.(text);
				const block = extensionCommand || localIdentity ? undefined : this.ctx.getModelPromptBlock();
				if (
					block &&
					!assistantInput &&
					!media.length &&
					!inputImages?.length &&
					text === userTaskText &&
					(await this.ctx.session.tryLocalSupportList?.(text, submittedText.trim()))
				) {
					this.ctx.editor.addToHistory(text, historyCwd);
					if (!originalDraft) this.ctx.editor.setText("");
					this.ctx.flushPendingBashComponents();
					return;
				}
				if (block) {
					this.ctx.session.endAIAssistantCarryover();
					this.ctx.ui.requestRender();
					if (originalDraft) await this.restoreImageDraft(originalDraft);
					else this.ctx.editor.setText(submittedText);
					return;
				}

				// Queue input during compaction
				if (this.ctx.session.isCompacting) {
					if (inputImages?.length) {
						this.ctx.showStatus("Compaction in progress. Retry after it completes to send images.");
						if (prepared) await this.restoreImageDraft(prepared.draft);
						return;
					}
					if (registeredSlash) this.#recordSlashCommand(registeredSlash);
					this.ctx.queueCompactionMessage(text, "steer", historyCwd);
					return;
				}

				// If streaming, use prompt() with steer behavior
				// This handles extension commands (execute immediately), prompt template expansion, and queueing
				if (this.ctx.session.isStreaming) {
					if (registeredSlash) this.#recordSlashCommand(registeredSlash);
					this.ctx.editor.addToHistory(text, historyCwd);
					if (!originalDraft) this.ctx.editor.setText("");
					const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
					this.ctx.pendingImages = [];
					queuedInput = {
						text,
						images,
						draft: prepared?.draft,
						imageModels: prepared?.imageModels,
						cancelled: false,
						started: true,
					};
					this.ctx.registerQueuedImageDraft?.(queuedInput);
					await this.ctx.session.prompt(text, { streamingBehavior: "steer", images, userTaskText });
					this.ctx.updatePendingMessagesDisplay();
					this.ctx.ui.requestRender();
					return;
				}

				// Normal message submission
				// First, move any pending bash components to chat
				this.ctx.flushPendingBashComponents();

				if (this.ctx.onInputCallback) {
					if (registeredSlash) this.#recordSlashCommand(registeredSlash);
					// Include any pending images from clipboard paste
					const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
					this.ctx.pendingImages = [];

					// Render user message immediately, then let session events catch up
					const responseMedia = media.length ? await this.#readMediaDraft(media) : undefined;
					if (this.ctx.sessionManager?.getSessionId?.() !== submittedSession) return;
					const submission = this.ctx.startPendingSubmission({
						text,
						...(text !== userTaskText ? { userTaskText } : {}),
						images,
						...(responseMedia ? { responseMedia } : {}),
						...(prepared ? { draft: prepared.draft, imageModels: prepared.imageModels } : {}),
					});

					this.ctx.onInputCallback?.(submission);
					for (const [label] of media) this.#mediaDraft.delete(label);
				}
				this.ctx.editor.addToHistory(text, historyCwd);
			} catch (error) {
				if (queuedInput) this.ctx.removeQueuedImageDraft?.(queuedInput);
				if (prepared && !queuedInput?.accepted) {
					await this.ctx.imageDraft?.settled();
					this.ctx.imageDraft?.restore(mergeImageDrafts(prepared.draft, this.ctx.imageDraft.snapshot()));
				} else if (originalDraft && this.ctx.imageDraft && !queuedInput?.accepted) {
					await this.ctx.imageDraft.settled();
					this.ctx.imageDraft.restore(mergeImageDrafts(originalDraft, this.ctx.imageDraft.snapshot()));
				} else if (snapshot && !queuedInput?.accepted) this.ctx.editor.restoreSnapshot(snapshot);
				this.ctx.showError(error instanceof Error ? error.message : "Could not submit image draft");
			}
		};
	}

	handleCtrlC(): void {
		const now = Date.now();
		if (now - this.ctx.lastSigintTime < 500) {
			void this.ctx.shutdown();
		} else {
			this.ctx.clearEditor();
			this.ctx.lastSigintTime = now;
		}
	}

	handleCtrlD(): void {
		// Only called when editor is empty (enforced by CustomEditor)
		void this.ctx.shutdown();
	}

	handleCtrlZ(): void {
		if (process.platform === "win32") {
			this.ctx.showStatus("Suspend (Ctrl+Z) is not supported on this platform");
			return;
		}
		const onResume = (): void => {
			this.ctx.ui.start();
			this.ctx.ui.requestRender(true);
		};
		process.once("SIGCONT", onResume);

		this.ctx.ui.stop();
		try {
			// SIGSTOP cannot be caught by brush/tokio's SIGTSTP listener. Targeting
			// self also leaves persistent child transports alive across suspension.
			process.kill(process.pid, "SIGSTOP");
		} catch (error) {
			process.removeListener("SIGCONT", onResume);
			this.ctx.ui.start();
			this.ctx.ui.requestRender(true);
			this.ctx.showError(`Failed to suspend: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	handleDequeue(): void {
		const restored = this.restoreQueuedMessagesToEditor();
		if (restored === 0) {
			this.ctx.showStatus("No queued messages to restore");
		} else {
			this.ctx.showStatus(`Restored ${restored} queued message${restored > 1 ? "s" : ""} to editor`);
		}
	}

	private async restoreImageDraft(draft: ImageDraftSnapshot): Promise<void> {
		if (!this.ctx.imageDraft) return;
		await this.ctx.imageDraft.settled();
		this.ctx.imageDraft.restore(mergeImageDrafts(draft, this.ctx.imageDraft.snapshot()));
	}

	/** Send editor text as a follow-up message (queued behind current stream). */
	async handleFollowUp(): Promise<void> {
		if (this.ctx.editor.disableSubmit) return;
		const snapshot = this.ctx.imageDraft ? this.ctx.editor.getSnapshot() : undefined;
		const text = snapshot ? this.ctx.editor.getSubmissionText(snapshot) : this.ctx.editor.getExpandedText().trim();
		if (this.#rejectUnknownSlashCommand(text)) return;
		const name = text.startsWith("/") ? text.slice(1).split(" ", 1)[0] : "";
		if (
			isBuiltinSlashCommand(text) ||
			this.ctx.skillCommands?.has(name) ||
			(this.ctx.imageDraft && !this.ctx.session.isStreaming)
		) {
			return this.ctx.editor.submit();
		}
		const historyCwd = this.ctx.editor.historyScope?.cwd;
		const block = this.ctx.getModelPromptBlock();
		if (block) {
			this.ctx.ui.requestRender();
			return;
		}
		if (!snapshot || !this.ctx.imageDraft) {
			if (!text) return;
			if (this.ctx.session.isCompacting) {
				this.ctx.queueCompactionMessage(text, "followUp", historyCwd);
				return;
			}
			this.ctx.editor.addToHistory(text, historyCwd);
			this.ctx.editor.setText("");
			await this.ctx.session.prompt(
				text,
				this.ctx.session.isStreaming ? { streamingBehavior: "followUp" } : undefined,
			);
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.ui.requestRender();
			return;
		}
		if (!text && !snapshot.elements.length) return;
		if (this.ctx.session.isCompacting) {
			if (snapshot.elements.length) {
				this.ctx.showStatus("Retry after compaction to send images");
				return;
			}
			this.ctx.queueCompactionMessage(text, "followUp", historyCwd);
			return;
		}
		let prepared: PreparedImageDraft | undefined;
		let queued: SubmittedUserInput | undefined;
		const original = this.ctx.imageDraft.snapshot(snapshot);
		try {
			const preparation = this.ctx.imageDraft?.prepare(snapshot);
			this.ctx.editor.setText("");
			prepared = await preparation;
			queued = {
				text,
				images: prepared?.images,
				draft: prepared?.draft,
				imageModels: prepared?.imageModels,
				cancelled: false,
				started: true,
			};
			this.ctx.registerQueuedImageDraft?.(queued);
			await this.ctx.session.prompt(text, { streamingBehavior: "followUp", images: prepared?.images });
			this.ctx.editor.addToHistory(text, historyCwd);
			this.ctx.updatePendingMessagesDisplay();
		} catch (error) {
			if (queued) this.ctx.removeQueuedImageDraft?.(queued);
			if (prepared && !queued?.accepted && this.ctx.imageDraft) {
				await this.ctx.imageDraft.settled();
				this.ctx.imageDraft.restore(mergeImageDrafts(prepared.draft, this.ctx.imageDraft.snapshot()));
			} else if (!queued?.accepted) {
				await this.ctx.imageDraft.settled();
				this.ctx.imageDraft.restore(mergeImageDrafts(original, this.ctx.imageDraft.snapshot()));
			}
			this.ctx.showError(error instanceof Error ? error.message : "Could not queue image draft");
		}
		this.ctx.ui.requestRender();
	}

	restoreQueuedMessagesToEditor(options?: { abort?: boolean; currentText?: string }): number {
		if (this.ctx.editor.disableSubmit) {
			this.ctx.showStatus("Wait for the image read before restoring queued messages");
			return 0;
		}
		const { steering, followUp } = this.ctx.session.clearQueue({ keepQuestionReplies: true });
		const allQueued = [...steering, ...followUp];
		if (allQueued.length === 0) {
			this.ctx.updatePendingMessagesDisplay();
			if (options?.abort) {
				this.ctx.session.abort("user_interrupt");
			}
			return 0;
		}
		const queuedText = allQueued.join("\n\n");
		const currentText = options?.currentText ?? this.ctx.editor.getText();
		const combinedText = [queuedText, currentText].filter(t => t.trim()).join("\n\n");
		const imageDrafts = this.ctx.takeQueuedImageDrafts?.() ?? [];
		if (imageDrafts.length && this.ctx.imageDraft) {
			const unused = [...imageDrafts];
			const queuedDrafts = allQueued.map(text => {
				const index = unused.findIndex(draft => this.ctx.editor.getSubmissionText(draft.editor) === text);
				if (index >= 0) return unused.splice(index, 1)[0]!;
				const lines = text.split("\n");
				return {
					version: 1 as const,
					editor: { text, elements: [], cursor: { line: lines.length - 1, col: lines.at(-1)!.length } },
					attachments: [],
					sources: {},
				};
			});
			let restored = this.ctx.imageDraft.snapshot();
			for (const draft of [...queuedDrafts, ...unused].reverse()) restored = mergeImageDrafts(draft, restored);
			this.ctx.imageDraft.restore(restored);
		} else this.ctx.editor.setText(combinedText);
		this.ctx.updatePendingMessagesDisplay();
		if (options?.abort) {
			this.ctx.session.abort("user_interrupt");
		}
		return allQueued.length;
	}

	handleBackgroundCommand(): void {
		if (this.ctx.isBackgrounded) {
			this.ctx.showStatus("Background mode already enabled");
			return;
		}
		if (!this.ctx.session.isStreaming && this.ctx.session.queuedMessageCount === 0) {
			this.ctx.showWarning("Agent is idle; nothing to background");
			return;
		}
		if (!this.ctx.prepareBtwForBackground()) return;
		const sessionId = this.ctx.sessionManager.getSessionId();
		const sessionName = (this.ctx.sessionManager.getSessionName() ?? "").trim();
		const sessionLabel = sessionName ? `${sessionName} (${sessionId})` : sessionId;
		const queuedCount = this.ctx.session.queuedMessageCount;
		const runningJobs = this.ctx.session.getAsyncJobSnapshot()?.running.length ?? 0;
		const continuingWork = [
			this.ctx.session.isStreaming ? "the active response" : undefined,
			queuedCount > 0 ? `${queuedCount} queued prompt${queuedCount === 1 ? "" : "s"}` : undefined,
			runningJobs > 0 ? `${runningJobs} async tool job${runningJobs === 1 ? "" : "s"}` : undefined,
		].filter((value): value is string => value !== undefined);

		this.ctx.isBackgrounded = true;
		const backgroundUiContext = this.ctx.createBackgroundUiContext();

		// Background mode disables interactive UI so tools like ask fail fast.
		this.ctx.setToolUIContext(backgroundUiContext, false);
		this.ctx.initializeHookRunner(backgroundUiContext, false);

		if (this.ctx.loadingAnimation) {
			this.ctx.loadingAnimation.stop();
			this.ctx.loadingAnimation = undefined;
		}
		if (this.ctx.autoCompactionLoader) {
			this.ctx.autoCompactionLoader.stop();
			this.ctx.autoCompactionLoader = undefined;
		}
		if (this.ctx.retryLoader) {
			this.ctx.retryLoader.stop();
			this.ctx.retryLoader = undefined;
		}
		this.ctx.statusContainer.clear();
		this.ctx.statusLine.dispose();

		if (this.ctx.unsubscribe) {
			this.ctx.unsubscribe();
		}
		this.ctx.unsubscribe = this.ctx.session.subscribe(async (event: AgentSessionEvent) => {
			await this.ctx.handleBackgroundEvent(event);
		});
		// Close the race where agent_end occurred while the slash command was
		// replacing the foreground subscriber but prompt persistence is still
		// settling and isStreaming therefore remains true.
		this.ctx.beginBackgroundCompletionTracking();

		// Backgrounding keeps the current process to preserve in-flight agent state.
		if (this.ctx.isInitialized) {
			this.ctx.ui.stop();
			this.ctx.isInitialized = false;
		}

		process.stdout.write(
			`Background transfer started for session ${sessionLabel}. ${continuingWork.join(
				", ",
			)} will continue in this process; nothing was cancelled.\n`,
		);

		if (process.platform === "win32" || !process.stdout.isTTY) {
			process.stdout.write(
				"POSIX job control is unavailable; xcsh is continuing headlessly in the foreground until the current work settles.\n",
			);
			return;
		}
		process.stdout.write(
			"Shell controls: run `bg` to continue headlessly, or `fg` to wait for completion. Reopen this session to return; use `/jobs` to inspect async tool jobs.\n",
		);
		// The shell will make its own process group foreground again after this
		// process stops. Detach before suspension so model settlement and runtime
		// cleanup cannot read from or restore that controlling terminal after `bg`.
		try {
			detachStandardStreamsForBackground();
		} catch (error) {
			process.stdout.write(
				`Could not detach from the controlling terminal; xcsh will continue headlessly in the foreground until work settles: ${error instanceof Error ? error.message : String(error)}\n`,
			);
			return;
		}
		process.kill(0, "SIGTSTP");
	}

	showImageInspector(): void {
		const images: InspectableImage[] = (this.ctx.imageDraft?.getInspectionImages() ?? []).map(entry => ({
			id: entry.id,
			key: `draft:${entry.id}`,
			label: entry.label,
			data: entry.image.data,
			mimeType: entry.image.mimeType,
			remove: entry.remove,
		}));
		const keys = new Set(images.map(image => image.key));
		for (const image of inspectionImages()) {
			const key = image.key ?? `render:${image.id}`;
			if (keys.has(key)) continue;
			keys.add(key);
			images.push({ ...image, id: String(image.id), key });
		}
		if (!images.length) {
			this.ctx.showStatus("No images to inspect");
			return;
		}
		const files = new InspectorFiles();
		let overlay: ReturnType<typeof this.ctx.ui.showOverlay>;
		const inspector = new ImageInspector(images, {
			rows: () => this.ctx.ui.terminal.rows,
			changed: () => this.ctx.ui.requestRender(),
			done: () => overlay.hide(),
			external: image => files.open(image),
			closed: () => {
				void files.close().catch(error => this.ctx.showError(String(error)));
			},
			resolve: image => this.resolveImageSource(image),
		});
		overlay = this.ctx.ui.showOverlay(inspector, { fullscreen: true, mouseTracking: true });
	}

	private async resolveImageSource(image: InspectableImage): Promise<InspectableImage> {
		return resolveRetainedImageSource(this.ctx.sessionManager, image);
	}

	handleImagePathPaste(text: string): boolean {
		const draft = this.ctx.imageDraft;
		if (!draft) return false;
		const cwd = this.ctx.sessionManager.getCwd();
		const paths = imagePathsFromPaste(text, cwd);
		if (!paths.length) return false;
		for (const filename of paths)
			void draft.attach(async () => {
				const loaded = await loadImageInput({ path: filename, cwd, autoResize: false });
				return loaded ? { type: "image", data: loaded.data, mimeType: loaded.mimeType } : null;
			});
		return true;
	}

	#handleMediaPathPaste(text: string): boolean {
		const cwd = this.ctx.sessionManager.getCwd();
		const paths = filePathsFromPaste(text, cwd, /\.(?:wav|mp3|mp4)$/i);
		if (!paths.length) return false;
		if (!supportsOpenAIResponseMedia(this.ctx.session.model)) {
			this.ctx.showStatus("Switch to GPT-6.3 Astra on the OpenAI API to attach WAV, MP3, or MP4.");
			return true;
		}
		const owner = this.ctx.sessionManager.getSessionId();
		const existing = this.ctx.editor.getText();
		for (const [label, draft] of this.#mediaDraft)
			if (draft.owner !== owner || !existing.includes(label)) this.#mediaDraft.delete(label);
		if (paths.length + this.#mediaDraft.size > 4) {
			this.ctx.showStatus("Attach up to four media files per message.");
			return true;
		}
		for (const filename of paths) {
			const basename = path
				.basename(filename)
				.replace(/[^\p{L}\p{N}. _-]/gu, "_")
				.slice(0, 80);
			const video = path.extname(filename).toLowerCase() === ".mp4";
			const label = `[${video ? "Video" : "Audio"} #${++this.#nextMedia}: ${basename}]`;
			this.#mediaDraft.set(label, { filename: resolveReadPath(filename, cwd), owner });
			this.ctx.editor.insertText(video ? `${label} [Uploads on Send. Client tools disabled.] ` : `${label} `);
		}
		this.ctx.ui.requestRender();
		return true;
	}

	async #readMediaDraft(media: Array<[string, { filename: string }]>): Promise<OpenAIResponseMedia[]> {
		if (media.length && !supportsOpenAIResponseMedia(this.ctx.session.model))
			throw new Error("Switch to GPT-6.3 Astra on the OpenAI API to send these attachments.");
		const attachments: OpenAIResponseMedia[] = [];
		for (const [label, { filename }] of media) {
			const suffix = path.extname(filename).toLowerCase();
			const type = suffix === ".mp4" ? "video/mp4" : suffix === ".wav" ? "audio/wav" : "audio/mpeg";
			const limit = (suffix === ".mp4" ? 48 : 12) * 1024 * 1024;
			const input = await fs.open(filename, "r").catch(() => {
				throw new Error(`${label} is unavailable`);
			});
			try {
				const stat = await input.stat();
				if (!stat.isFile() || stat.size <= 0 || stat.size > limit)
					throw new Error(`${label} has an unsupported file size`);
				const bytes = Buffer.alloc(stat.size + 1);
				const { bytesRead } = await input.read({ buffer: bytes, position: 0 });
				if (bytesRead !== stat.size) throw new Error(`${label} changed while reading`);
				attachments.push({
					label,
					file: new File([bytes.subarray(0, bytesRead)], `attachment${suffix}`, { type }),
				});
			} finally {
				await input.close();
			}
		}
		validateOpenAIResponseMedia(attachments);
		return attachments;
	}

	async handleImagePaste(): Promise<boolean> {
		if (this.ctx.imageDraft) {
			if (clipboardRead) {
				this.ctx.showStatus("Clipboard image read is already in progress");
				return false;
			}
			return this.ctx.imageDraft.attach(
				async () => {
					const reading = readImageFromClipboard();
					clipboardRead = reading;
					void reading
						.finally(() => {
							if (clipboardRead === reading) clipboardRead = undefined;
						})
						.catch(() => {});
					const image = await reading;
					if (!image) return null;
					return { type: "image", data: image.data.toBase64(), mimeType: image.mimeType };
				},
				image => this.saveImageToDisk(image.data, this.ctx.sessionManager.getCwd(), image.mimeType).then(() => {}),
			);
		}
		try {
			const image = await readImageFromClipboard();
			if (image) {
				const base64Data = image.data.toBase64();
				let imageData = await ensureSupportedImageInput({
					type: "image",
					data: base64Data,
					mimeType: image.mimeType,
				});
				if (!imageData) {
					this.ctx.showStatus(`Unsupported clipboard image format: ${image.mimeType}`);
					return false;
				}
				if (settings.get("images.autoResize")) {
					try {
						const resized = await resizeImage({
							type: "image",
							data: imageData.data,
							mimeType: imageData.mimeType,
						});
						imageData = { type: "image", data: resized.data, mimeType: resized.mimeType };
					} catch {
						// Keep the normalized image when resize fails.
					}
				}

				this.ctx.pendingImages.push({
					type: "image",
					data: imageData.data,
					mimeType: imageData.mimeType,
				});

				const imageNum = this.ctx.pendingImages.length;
				let placeholder = `[Image #${imageNum}]`;

				const cwd = this.ctx.sessionManager.getCwd();
				const savedPath = await this.saveImageToDisk(imageData.data, cwd);
				if (savedPath) {
					const relativePath = path.relative(cwd, savedPath);
					placeholder = `[Image #${imageNum}] (./${relativePath})`;
				}

				this.ctx.editor.insertText(`${placeholder} `);
				this.ctx.ui.requestRender();
				return true;
			}
			// No image in clipboard - show hint
			this.ctx.showStatus("No image in clipboard (use terminal paste for text)");
			return false;
		} catch {
			this.ctx.showStatus("Failed to read clipboard");
			return false;
		}
	}

	private async saveImageToDisk(base64Data: string, cwd: string, mimeType = "image/png"): Promise<string | null> {
		try {
			const pasteDir = settings.get("images.pasteDir");
			if (!pasteDir) return null;
			const resolvedDir = resolveToCwd(pasteDir, cwd);
			await fs.mkdir(resolvedDir, { recursive: true });

			const now = new Date();
			const pad = (n: number) => String(n).padStart(2, "0");
			const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

			const extension =
				(
					{ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" } as Record<
						string,
						string
					>
				)[mimeType] ?? "img";
			let filename = `clipboard-${timestamp}.${extension}`;
			let filePath = path.join(resolvedDir, filename);

			let counter = 2;
			while (await fileExists(filePath)) {
				filename = `clipboard-${timestamp}-${counter}.${extension}`;
				filePath = path.join(resolvedDir, filename);
				counter++;
			}

			const buffer = Buffer.from(base64Data, "base64");
			await fs.writeFile(filePath, buffer);
			return filePath;
		} catch {
			return null;
		}
	}

	createAutocompleteProvider(commands: SlashCommand[], basePath: string): AutocompleteProvider {
		this.#registeredSlashCommands = new Set(
			commands.filter(command => !command.caseInsensitive).map(command => command.name),
		);
		return createPromptActionAutocompleteProvider({
			commands,
			basePath,
			slashOptions: {
				getUsage: () => {
					const { usage, storage } = this.#slashCommandHistory();
					return usage.counts(storage);
				},
				submitUnmatchedSlashNames: true,
			},
			keybindings: this.ctx.keybindings,
			copyCurrentLine: () => this.handleCopyCurrentLine(),
			copyPrompt: () => this.handleCopyPrompt(),
			undo: prefix => this.ctx.editor.undoPastTransientText(prefix),
			moveCursorToMessageEnd: () => this.ctx.editor.moveToMessageEnd(),
			moveCursorToMessageStart: () => this.ctx.editor.moveToMessageStart(),
			moveCursorToLineStart: () => this.ctx.editor.moveToLineStart(),
			moveCursorToLineEnd: () => this.ctx.editor.moveToLineEnd(),
		});
	}

	/** Review and copy the current editor line to the system clipboard. */
	async handleCopyCurrentLine(): Promise<void> {
		const { line } = this.ctx.editor.getCursor();
		const text = this.ctx.editor.getLines()[line] || "";
		if (!text) {
			this.ctx.showStatus("Nothing to copy");
			return;
		}
		const editor = this.ctx.editor;
		const sessionId = this.ctx.sessionManager.getSessionId();
		await reviewClipboardAction(this.ctx, {
			title: "editor line copy",
			identity: `editor:${sessionId}:line:${line}`,
			label: `Editor line ${line + 1}`,
			success: `Editor line ${line + 1} copied to the local clipboard.`,
			reopen: "Use the copy-line shortcut again to review the current line.",
			current: () => this.ctx.editor === editor && this.ctx.sessionManager.getSessionId() === sessionId,
			resolveText: () => editor.getLines()[line] || undefined,
		});
	}

	/** Review and copy current prompt text to the system clipboard. */
	async handleCopyPrompt(): Promise<void> {
		const text = this.ctx.editor.getText();
		if (!text) {
			this.ctx.showStatus("Nothing to copy");
			return;
		}
		const editor = this.ctx.editor;
		const sessionId = this.ctx.sessionManager.getSessionId();
		await reviewClipboardAction(this.ctx, {
			title: "editor prompt copy",
			identity: `editor:${sessionId}:prompt`,
			label: "Editor prompt",
			success: "Editor prompt copied to the local clipboard.",
			reopen: "Use the copy-prompt shortcut again to review the current draft.",
			current: () => this.ctx.editor === editor && this.ctx.sessionManager.getSessionId() === sessionId,
			resolveText: () => editor.getText() || undefined,
		});
	}

	cycleThinkingLevel(): void {
		const newLevel = this.ctx.session.cycleThinkingLevel();
		if (newLevel === undefined) {
			this.ctx.showStatus("Current model does not support thinking");
		} else {
			this.ctx.statusLine.invalidate();
			this.ctx.updateEditorBorderColor();
		}
	}

	toggleToolOutputExpansion(): void {
		this.setToolsExpanded(!this.ctx.toolOutputExpanded);
	}

	setToolsExpanded(expanded: boolean): void {
		this.ctx.toolOutputExpanded = expanded;
		for (const child of this.ctx.chatContainer.children) {
			if (isExpandable(child)) {
				child.setExpanded(expanded);
			}
		}
		this.ctx.ui.requestRender();
	}

	toggleThinkingBlockVisibility(): void {
		const { settings, session, chatContainer } = this.ctx;
		const provider = session.model?.provider;
		const hide = !shouldHideThinkingBlock(settings, provider);
		const abliteration = provider !== undefined && isAbliterationRoute(provider);
		if (abliteration) {
			settings.set("display.abliterationThinkingBlocks", hide ? "hide" : "show");
		} else {
			settings.set("hideThinkingBlock", hide);
		}
		chatContainer.invalidate();
		this.ctx.showStatus(
			`${abliteration ? "Abliteration thinking blocks" : "Thinking blocks"}: ${hide ? "hidden" : "visible"}`,
		);
	}

	#getEditorTerminalPath(): string | null {
		if (process.platform === "win32") {
			return null;
		}
		return "/dev/tty";
	}

	async #openEditorTerminalHandle(): Promise<fs.FileHandle | null> {
		const terminalPath = this.#getEditorTerminalPath();
		if (!terminalPath) {
			return null;
		}
		try {
			return await fs.open(terminalPath, "r+");
		} catch {
			return null;
		}
	}

	async openExternalEditor(): Promise<void> {
		const editorCmd = getEditorCommand();
		if (!editorCmd) {
			this.ctx.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			return;
		}

		const currentText = this.ctx.editor.getText();

		let ttyHandle: fs.FileHandle | null = null;
		try {
			ttyHandle = await this.#openEditorTerminalHandle();
			this.ctx.ui.stop();

			const stdio: [number | "inherit", number | "inherit", number | "inherit"] = ttyHandle
				? [ttyHandle.fd, ttyHandle.fd, ttyHandle.fd]
				: ["inherit", "inherit", "inherit"];

			const result = await openInEditor(editorCmd, currentText, { extension: ".xcsh.md", stdio });
			if (result !== null) {
				this.ctx.editor.setText(result);
			}
		} catch (error) {
			this.ctx.showWarning(
				`Failed to open external editor: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			if (ttyHandle) {
				await ttyHandle.close();
			}

			this.ctx.ui.start();
			this.ctx.ui.requestRender();
		}
	}

	registerExtensionShortcuts(): void {
		const runner = this.ctx.session.extensionRunner;
		if (!runner) return;

		const shortcuts = runner.getShortcuts();
		for (const [keyId, shortcut] of shortcuts) {
			this.ctx.editor.setCustomKeyHandler(keyId, () => {
				const ctx = runner.createCommandContext();
				try {
					shortcut.handler(ctx);
				} catch (err) {
					runner.emitError({
						extensionPath: shortcut.extensionPath,
						event: "shortcut",
						error: err instanceof Error ? err.message : String(err),
						stack: err instanceof Error ? err.stack : undefined,
					});
				}
			});
		}
	}
}
