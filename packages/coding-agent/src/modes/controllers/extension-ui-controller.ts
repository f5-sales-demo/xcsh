import type { Component, OverlayHandle, TUI } from "@f5-sales-demo/pi-tui";
import { Container, Spacer, Text } from "@f5-sales-demo/pi-tui";
import { logger } from "@f5-sales-demo/pi-utils";
import { KeybindingsManager } from "../../config/keybindings";
import type {
	ExtensionActions,
	ExtensionCommandContextActions,
	ExtensionContextActions,
	ExtensionError,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionUiComponent,
	ExtensionWidgetContent,
	ExtensionWidgetOptions,
	TerminalInputHandler,
	UserPromptKind,
} from "../../extensibility/extensions";
import { HookEditorComponent } from "../../modes/components/hook-editor";
import { HookInputComponent } from "../../modes/components/hook-input";
import { HookSelectorComponent } from "../../modes/components/hook-selector";
import { getAvailableThemesWithPaths, getThemeByName, setTheme, type Theme, theme } from "../../modes/theme/theme";
import type { InteractiveModeContext } from "../../modes/types";
import { setSessionTerminalTitle, setTerminalTitle } from "../../utils/title-generator";
import { AsyncQuestionComponent } from "../components/async-question";
import { RequestUserInputComponent } from "../components/request-user-input";

const MAX_WIDGET_LINES = 10;

export class ExtensionUiController {
	#closeHookSelector?: () => void;
	#extensionTerminalInputUnsubscribers = new Set<() => void>();
	#hookWidgetsAbove = new Map<string, ExtensionUiComponent>();
	#hookWidgetsBelow = new Map<string, ExtensionUiComponent>();
	constructor(private ctx: InteractiveModeContext) {}

	/**
	 * Initialize the hook system with TUI-based UI context.
	 */
	initializeInteractionPresenters(): void {
		const drafts = new Map<string, { title: string; text: string }>();
		const presentations = new Set<Promise<string | undefined>>();
		const deadlines = new Map<string, number>();
		const owner = this.ctx.session.userInteractions;
		const discardedDrafts = new Set<string>();
		let timer: ReturnType<typeof setInterval> | undefined;
		const stopTimer = () => {
			if (timer) clearInterval(timer);
			timer = undefined;
			this.ctx.statusLine?.setHookStatus("async-questions", undefined);
			this.ctx.ui.requestRender();
		};
		owner.subscribe(event => {
			if (event.interaction.delivery !== "async") return;
			if (event.type === "opened" && !presentations.size) {
				deadlines.set(event.interaction.id, Date.now() + 30_000);
				if (!timer) {
					timer = setInterval(tick, 1000);
					timer.unref?.();
				}
			} else {
				deadlines.delete(event.interaction.id);
				if (event.reason === "answered") {
					discardedDrafts.add(event.interaction.id);
					drafts.delete(event.interaction.id);
				}
			}
			if (!deadlines.size) stopTimer();
		});
		this.ctx.session.addDisposeHook?.(stopTimer);
		const tick = () => {
			let countdown: number | undefined;
			for (const [id, deadline] of deadlines)
				if (Date.now() >= deadline) {
					deadlines.delete(id);
					drafts.delete(id);
					owner.skipAsyncLocal(id);
				}

			for (const deadline of deadlines.values()) {
				const seconds = Math.ceil((deadline - Date.now()) / 1000);
				if (seconds > 0 && seconds <= 20) countdown = Math.min(countdown ?? seconds, seconds);
			}
			if (countdown !== undefined) {
				this.ctx.statusLine?.setHookStatus(
					"async-questions",
					`Questions skip in ${countdown}s · /questions to answer`,
				);
				this.ctx.ui.requestRender();
			}
			if (!deadlines.size) stopTimer();
		};

		this.ctx.session.subscribe(async event => {
			if (event.type !== "agent_end") return;
			deadlines.clear();
			stopTimer();
			for (const request of this.ctx.session.userInteractions.pending()) {
				if (request.delivery === "async") this.ctx.session.userInteractions.skipAsyncLocal(request.id);
			}
			// Await the real editor lifecycle before appending recovered drafts.
			await Promise.allSettled([...presentations]);
			const recovered = [...drafts.values()]
				.filter(draft => draft.text.trim())
				.map(draft => `> ${draft.title.replace(/\n/g, "\n> ")}\n\n${draft.text}`);
			if (recovered.length)
				this.ctx.editor.setText([this.ctx.editor.getText(), ...recovered].filter(Boolean).join("\n\n"));
			drafts.clear();
			discardedDrafts.clear();
		});
		this.ctx.session.userInteractions.setAsyncPresenter(async (request, signal) => {
			deadlines.clear();
			stopTimer();
			const presentation = this.showHookCustom<string | undefined>(
				(tui, _theme, _keys, done) =>
					new AsyncQuestionComponent(
						tui,
						request.title,
						request.options,
						done,
						signal,
						drafts.get(request.id)?.text ?? "",
						text =>
							!discardedDrafts.has(request.id) &&
							drafts.set(request.id, {
								title: request.title,
								text,
							}),
						{
							skip: () => {
								discardedDrafts.add(request.id);
								drafts.delete(request.id);
								owner.skipAsyncLocal(request.id);
							},
							interrupt: () => {
								void this.ctx.session.abort();
							},
							navigate: forward => {
								const pending = owner.pendingAsyncLocal();
								const index = pending.findIndex(item => item.id === request.id);
								const next = pending[index + (forward ? 1 : -1)];
								if (next) owner.presentAsync(next.id);
							},
						},
					),
			);
			presentations.add(presentation);
			let answer: string | undefined;
			try {
				answer = await presentation;
			} finally {
				presentations.delete(presentation);
			}
			if (answer !== undefined || discardedDrafts.has(request.id)) drafts.delete(request.id);
			return answer;
		});
		this.ctx.session.userInteractions.setQuestionPresenter((questions, signal, request) =>
			this.showHookCustom(
				(tui, _theme, _keys, done) =>
					new RequestUserInputComponent(tui, questions, done, signal, request.isBlocking ?? true),
			),
		);
	}

	async initHooksAndCustomTools(): Promise<void> {
		this.initializeInteractionPresenters();
		// Create and set hook & tool UI context
		const uiContext: ExtensionUIContext = {
			select: (title, options, dialogOptions) => this.showHookSelector(title, options, dialogOptions),
			confirm: (title, message, dialogOptions) => this.showHookConfirm(title, message, dialogOptions),
			input: (title, placeholder, dialogOptions) => this.showHookInput(title, placeholder, dialogOptions),
			notify: (message, type) => this.showHookNotify(message, type),
			onTerminalInput: handler => this.addExtensionTerminalInputListener(handler),
			setStatus: (key, text) => this.setHookStatus(key, text),
			setWorkingMessage: message => this.ctx.setWorkingMessage(message),
			setWidget: (key, content, options) => this.setHookWidget(key, content, options),
			setTitle: title => setTerminalTitle(title),
			custom: (factory, options) => this.showHookCustom(factory, options),
			setEditorText: text => this.ctx.editor.setText(text),
			pasteToEditor: text => {
				this.ctx.editor.handleInput(`\x1b[200~${text}\x1b[201~`);
			},
			getEditorText: () => this.ctx.editor.getText(),
			editor: (title, prefill, dialogOptions, editorOptions) =>
				this.showHookEditor(title, prefill, dialogOptions, editorOptions),
			get theme() {
				return theme;
			},
			getAllThemes: async () => (await getAvailableThemesWithPaths()).map(t => ({ name: t.name, path: t.path })),
			getTheme: name => getThemeByName(name),
			setTheme: async themeArg => {
				if (typeof themeArg === "string") {
					return await setTheme(themeArg, true);
				}
				// Theme object passed directly - not supported in current implementation
				return Promise.resolve({ success: false, error: "Direct theme object not supported" });
			},
			setFooter: () => {},
			setHeader: () => {},
			setEditorComponent: () => {},
			getToolsExpanded: () => this.ctx.toolOutputExpanded,
			setToolsExpanded: expanded => this.ctx.setToolsExpanded(expanded),
		};
		this.ctx.setToolUIContext(uiContext, true);

		const extensionRunner = this.ctx.session.extensionRunner;
		if (!extensionRunner) {
			return; // No hooks loaded
		}

		const actions: ExtensionActions = {
			sendMessage: (message, options) => {
				const wasStreaming = this.ctx.session.isStreaming;
				this.ctx.session
					.sendCustomMessage(message, options)
					.then(() => {
						// For non-streaming cases with display=true, update UI
						// (streaming cases update via message_end event)
						if (!this.ctx.isBackgrounded && !wasStreaming && message.display) {
							this.ctx.rebuildChatFromMessages();
						}
					})
					.catch((err: unknown) => {
						this.ctx.showError(
							`Extension sendMessage failed: ${err instanceof Error ? err.message : String(err)}`,
						);
					});
			},
			sendUserMessage: (content, options) => {
				this.ctx.session.sendUserMessage(content, options).catch((err: unknown) => {
					this.ctx.showError(
						`Extension sendUserMessage failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				});
			},
			appendEntry: (customType, data) => {
				this.ctx.sessionManager.appendCustomEntry(customType, data);
			},
			setLabel: (targetId, label) => {
				this.ctx.sessionManager.appendLabelChange(targetId, label);
			},
			getActiveTools: () => this.ctx.session.getActiveToolNames(),
			getAllTools: () => this.ctx.session.getAllToolNames(),
			setActiveTools: toolNames => this.ctx.session.setActiveToolsByName(toolNames),
			setModel: async model => {
				const key = await this.ctx.session.modelRegistry.getApiKey(model);
				if (!key) return false;
				await this.ctx.session.setModel(model);
				return true;
			},
			getThinkingLevel: () => this.ctx.session.thinkingLevel,
			setThinkingLevel: level => this.ctx.session.setThinkingLevel(level),
			getCommands: () => [],
			getSessionName: () => this.ctx.sessionManager.getSessionName(),
			setSessionName: async name => {
				await this.ctx.sessionManager.setSessionName(name, "user");
				setSessionTerminalTitle(
					this.ctx.sessionManager.getSessionName(),
					this.ctx.sessionManager.getCwd(),
					this.ctx.sessionManager.titleSource,
				);
			},
		};
		const contextActions: ExtensionContextActions = {
			getModel: () => this.ctx.session.model,
			isIdle: () => !this.ctx.session.isStreaming,
			abort: () => this.ctx.session.abort(),
			hasPendingMessages: () => this.ctx.session.queuedMessageCount > 0,
			shutdown: () => {
				this.ctx.requestShutdown();
			},
			getContextUsage: () => this.ctx.session.getContextUsage(),
			compact: async instructionsOrOptions => {
				const instructions = typeof instructionsOrOptions === "string" ? instructionsOrOptions : undefined;
				const options =
					instructionsOrOptions && typeof instructionsOrOptions === "object" ? instructionsOrOptions : undefined;
				await this.ctx.session.compact(instructions, options);
			},
			getSystemPrompt: () => this.ctx.session.systemPrompt,
		};
		const commandActions: ExtensionCommandContextActions = {
			getContextUsage: () => this.ctx.session.getContextUsage(),
			waitForIdle: () => this.ctx.session.agent.waitForIdle(),
			reload: async () => {
				await this.ctx.session.reload();
				this.ctx.chatContainer.clear();
				this.ctx.renderInitialMessages();
				await this.ctx.reloadTodos();
				this.ctx.showStatus("Reloaded session");
			},
			newSession: async options => {
				// Stop any loading animation
				if (this.ctx.loadingAnimation) {
					this.ctx.loadingAnimation.stop();
					this.ctx.loadingAnimation = undefined;
				}
				this.ctx.statusContainer.clear();

				// Create new session
				this.clearExtensionTerminalInputListeners();
				this.clearHookWidgets();
				const success = await this.ctx.session.newSession({ parentSession: options?.parentSession });
				if (!success) {
					return { cancelled: true };
				}
				setSessionTerminalTitle(
					this.ctx.sessionManager.getSessionName(),
					this.ctx.sessionManager.getCwd(),
					this.ctx.sessionManager.titleSource,
				);

				// Call setup callback if provided
				if (options?.setup) {
					await options.setup(this.ctx.sessionManager);
				}

				// Reset and update status line
				this.ctx.statusLine.invalidate();
				this.ctx.statusLine.setSessionStartTime(Date.now());
				this.ctx.updateEditorTopBorder();
				this.ctx.ui.requestRender();

				// Clear UI state
				this.ctx.chatContainer.clear();
				this.ctx.pendingMessagesContainer.clear();
				this.ctx.compactionQueuedMessages = [];
				this.ctx.streamingComponent = undefined;
				this.ctx.streamingMessage = undefined;
				for (const component of this.ctx.pendingTools.values()) component.stopAnimation?.();
				this.ctx.pendingTools.clear();

				this.ctx.chatContainer.addChild(new Spacer(1));
				this.ctx.chatContainer.addChild(
					new Text(`${theme.fg("accent", `${theme.status.success} New session started`)}`, 1, 1),
				);
				await this.ctx.reloadTodos();
				this.ctx.ui.requestRender();

				return { cancelled: false };
			},
			branch: async entryId => {
				const result = await this.ctx.session.branch(entryId);
				if (result.cancelled) {
					return { cancelled: true };
				}

				// Update UI
				this.ctx.chatContainer.clear();
				this.ctx.renderInitialMessages();
				await this.ctx.reloadTodos();
				this.ctx.editor.setText(result.selectedText);
				this.ctx.showStatus("Branched to new session");

				return { cancelled: false };
			},
			navigateTree: async (targetId, options) => {
				const result = await this.ctx.session.navigateTree(targetId, { summarize: options?.summarize });
				if (result.cancelled) {
					return { cancelled: true };
				}

				// Update UI
				this.ctx.chatContainer.clear();
				this.ctx.renderInitialMessages();
				await this.ctx.reloadTodos();
				if (result.editorText && !this.ctx.editor.getText().trim()) {
					this.ctx.editor.setText(result.editorText);
				}
				this.ctx.showStatus("Navigated to selected point");

				return { cancelled: false };
			},
			compact: async instructionsOrOptions => {
				const instructions = typeof instructionsOrOptions === "string" ? instructionsOrOptions : undefined;
				const options =
					instructionsOrOptions && typeof instructionsOrOptions === "object" ? instructionsOrOptions : undefined;
				if (this.ctx.isBackgrounded) {
					await this.ctx.session.compact(instructions, options);
					return;
				}
				await this.ctx.executeCompaction(instructionsOrOptions, false);
			},
			switchSession: async sessionPath => {
				this.clearHookWidgets();
				const result = await this.ctx.session.switchSession(sessionPath);
				if (!result) {
					return { cancelled: true };
				}
				setSessionTerminalTitle(
					this.ctx.sessionManager.getSessionName(),
					this.ctx.sessionManager.getCwd(),
					this.ctx.sessionManager.titleSource,
				);
				this.ctx.chatContainer.clear();
				this.ctx.renderInitialMessages();
				await this.ctx.reloadTodos();
				return { cancelled: false };
			},
		};

		extensionRunner.initialize(actions, contextActions, commandActions, uiContext);

		// Subscribe to extension errors
		extensionRunner.onError((error: ExtensionError) => {
			this.showExtensionError(error.extensionPath, error.error);
		});

		// Emit session_start in the BACKGROUND so a slow hook (e.g. a plugin doing a
		// network/CLI check) can never block the TUI paint. The runner discards
		// session_start handler results, so nothing downstream depends on completion;
		// hooks that update the UI (widgets/status) render progressively as they finish.
		// Handler errors are still surfaced via the onError subscription above.
		void extensionRunner.emit({ type: "session_start" });
	}

	setHookWidget(key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions): void {
		const placement = options?.placement ?? "aboveEditor";
		this.#removeHookWidget(this.#hookWidgetsAbove, key);
		this.#removeHookWidget(this.#hookWidgetsBelow, key);

		if (content === undefined) {
			this.#rebuildHookWidgets();
			return;
		}

		const target = placement === "belowEditor" ? this.#hookWidgetsBelow : this.#hookWidgetsAbove;
		target.set(key, this.#createHookWidget(content));
		this.#rebuildHookWidgets();
	}

	#removeHookWidget(widgets: Map<string, ExtensionUiComponent>, key: string): void {
		const existing = widgets.get(key);
		existing?.dispose?.();
		widgets.delete(key);
	}

	#createHookWidget(content: ExtensionWidgetContent): ExtensionUiComponent {
		if (Array.isArray(content)) {
			const container = new Container();
			for (const line of content.slice(0, MAX_WIDGET_LINES)) {
				container.addChild(new Text(line, 1, 0));
			}
			if (content.length > MAX_WIDGET_LINES) {
				container.addChild(new Text(theme.fg("muted", "... (widget truncated)"), 1, 0));
			}
			return container;
		}
		if (content === undefined) {
			throw new Error("Widget content missing");
		}
		return content(this.ctx.ui, theme);
	}

	#rebuildHookWidgets(): void {
		this.#renderHookWidgetContainer(this.ctx.hookWidgetContainerAbove, this.#hookWidgetsAbove, true, true);
		this.#renderHookWidgetContainer(this.ctx.hookWidgetContainerBelow, this.#hookWidgetsBelow, false, false);
		this.ctx.ui.requestRender();
	}

	#renderHookWidgetContainer(
		container: Container,
		widgets: Map<string, ExtensionUiComponent>,
		spacerWhenEmpty: boolean,
		leadingSpacer: boolean,
	): void {
		container.clear();

		if (widgets.size === 0) {
			if (spacerWhenEmpty) {
				container.addChild(new Spacer(1));
			}
			return;
		}

		if (leadingSpacer) {
			container.addChild(new Spacer(1));
		}
		for (const widget of widgets.values()) {
			container.addChild(widget);
		}
	}

	initializeHookRunner(uiContext: ExtensionUIContext, _hasUI: boolean): void {
		const extensionRunner = this.ctx.session.extensionRunner;
		if (!extensionRunner) {
			return;
		}

		const actions: ExtensionActions = {
			sendMessage: (message, options) => {
				const wasStreaming = this.ctx.session.isStreaming;
				this.ctx.session
					.sendCustomMessage(message, options)
					.then(() => {
						// For non-streaming cases with display=true, update UI
						// (streaming cases update via message_end event)
						if (!this.ctx.isBackgrounded && !wasStreaming && message.display) {
							this.ctx.rebuildChatFromMessages();
						}
					})
					.catch((err: unknown) => {
						const errorText = `Extension sendMessage failed: ${err instanceof Error ? err.message : String(err)}`;
						if (this.ctx.isBackgrounded) {
							logger.error(errorText);
							return;
						}
						this.ctx.showError(errorText);
					});
			},
			sendUserMessage: (content, options) => {
				this.ctx.session.sendUserMessage(content, options).catch((err: unknown) => {
					this.ctx.showError(
						`Extension sendUserMessage failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				});
			},
			appendEntry: (customType, data) => {
				this.ctx.sessionManager.appendCustomEntry(customType, data);
			},
			setLabel: (targetId, label) => {
				this.ctx.sessionManager.appendLabelChange(targetId, label);
			},
			getActiveTools: () => this.ctx.session.getActiveToolNames(),
			getAllTools: () => this.ctx.session.getAllToolNames(),
			setActiveTools: toolNames => this.ctx.session.setActiveToolsByName(toolNames),
			setModel: async model => {
				const key = await this.ctx.session.modelRegistry.getApiKey(model);
				if (!key) return false;
				await this.ctx.session.setModel(model);
				return true;
			},
			getThinkingLevel: () => this.ctx.session.thinkingLevel,
			setThinkingLevel: (level, persist) => this.ctx.session.setThinkingLevel(level, persist),
			getCommands: () => [],
			getSessionName: () => this.ctx.sessionManager.getSessionName(),
			setSessionName: async name => {
				await this.ctx.sessionManager.setSessionName(name, "user");
				setSessionTerminalTitle(
					this.ctx.sessionManager.getSessionName(),
					this.ctx.sessionManager.getCwd(),
					this.ctx.sessionManager.titleSource,
				);
			},
		};
		const contextActions: ExtensionContextActions = {
			getModel: () => this.ctx.session.model,
			isIdle: () => !this.ctx.session.isStreaming,
			abort: () => this.ctx.session.abort(),
			hasPendingMessages: () => this.ctx.session.queuedMessageCount > 0,
			shutdown: () => {
				this.ctx.requestShutdown();
			},
			getContextUsage: () => this.ctx.session.getContextUsage(),
			compact: async instructionsOrOptions => {
				const instructions = typeof instructionsOrOptions === "string" ? instructionsOrOptions : undefined;
				const options =
					instructionsOrOptions && typeof instructionsOrOptions === "object" ? instructionsOrOptions : undefined;
				await this.ctx.session.compact(instructions, options);
			},
			getSystemPrompt: () => this.ctx.session.systemPrompt,
		};
		const commandActions: ExtensionCommandContextActions = {
			getContextUsage: () => this.ctx.session.getContextUsage(),
			waitForIdle: () => this.ctx.session.agent.waitForIdle(),
			reload: async () => {
				if (this.ctx.isBackgrounded) {
					return;
				}
				await this.ctx.session.reload();
				this.ctx.chatContainer.clear();
				this.ctx.renderInitialMessages();
				await this.ctx.reloadTodos();
				this.ctx.showStatus("Reloaded session");
			},
			newSession: async options => {
				if (this.ctx.isBackgrounded) {
					return { cancelled: true };
				}
				// Stop any loading animation
				if (this.ctx.loadingAnimation) {
					this.ctx.loadingAnimation.stop();
					this.ctx.loadingAnimation = undefined;
				}
				this.ctx.statusContainer.clear();

				// Create new session
				this.clearExtensionTerminalInputListeners();
				this.clearHookWidgets();
				const success = await this.ctx.session.newSession({ parentSession: options?.parentSession });
				if (!success) {
					return { cancelled: true };
				}

				// Call setup callback if provided
				if (options?.setup) {
					await options.setup(this.ctx.sessionManager);
				}

				// Clear UI state
				this.ctx.chatContainer.clear();
				this.ctx.pendingMessagesContainer.clear();
				this.ctx.compactionQueuedMessages = [];
				this.ctx.streamingComponent = undefined;
				this.ctx.streamingMessage = undefined;
				for (const component of this.ctx.pendingTools.values()) component.stopAnimation?.();
				this.ctx.pendingTools.clear();

				this.ctx.chatContainer.addChild(new Spacer(1));
				this.ctx.chatContainer.addChild(
					new Text(`${theme.fg("accent", `${theme.status.success} New session started`)}`, 1, 1),
				);
				await this.ctx.reloadTodos();
				this.ctx.ui.requestRender();

				return { cancelled: false };
			},
			branch: async entryId => {
				if (this.ctx.isBackgrounded) {
					return { cancelled: true };
				}
				const result = await this.ctx.session.branch(entryId);
				if (result.cancelled) {
					return { cancelled: true };
				}

				// Update UI
				this.ctx.chatContainer.clear();
				this.ctx.renderInitialMessages();
				await this.ctx.reloadTodos();
				this.ctx.editor.setText(result.selectedText);
				this.ctx.showStatus("Branched to new session");

				return { cancelled: false };
			},
			navigateTree: async (targetId, options) => {
				if (this.ctx.isBackgrounded) {
					return { cancelled: true };
				}
				const result = await this.ctx.session.navigateTree(targetId, { summarize: options?.summarize });
				if (result.cancelled) {
					return { cancelled: true };
				}

				// Update UI
				this.ctx.chatContainer.clear();
				this.ctx.renderInitialMessages();
				await this.ctx.reloadTodos();
				if (result.editorText && !this.ctx.editor.getText().trim()) {
					this.ctx.editor.setText(result.editorText);
				}
				this.ctx.showStatus("Navigated to selected point");

				return { cancelled: false };
			},
			compact: async instructionsOrOptions => {
				const instructions = typeof instructionsOrOptions === "string" ? instructionsOrOptions : undefined;
				const options =
					instructionsOrOptions && typeof instructionsOrOptions === "object" ? instructionsOrOptions : undefined;
				if (this.ctx.isBackgrounded) {
					await this.ctx.session.compact(instructions, options);
					return;
				}
				await this.ctx.executeCompaction(instructionsOrOptions, false);
			},
			switchSession: async sessionPath => {
				if (this.ctx.isBackgrounded) {
					return { cancelled: true };
				}
				this.clearHookWidgets();
				const result = await this.ctx.session.switchSession(sessionPath);
				if (!result) {
					return { cancelled: true };
				}
				this.ctx.chatContainer.clear();
				this.ctx.renderInitialMessages();
				await this.ctx.reloadTodos();
				return { cancelled: false };
			},
		};

		extensionRunner.initialize(actions, contextActions, commandActions, uiContext);
	}

	createBackgroundUiContext(): ExtensionUIContext {
		return {
			select: async (_title: string, _options: string[], _dialogOptions) => undefined,
			confirm: async (_title: string, _message: string, _dialogOptions) => false,
			input: async (_title: string, _placeholder?: string, _dialogOptions?: unknown) => undefined,
			notify: () => {},
			onTerminalInput: () => () => {},
			setStatus: () => {},
			setWorkingMessage: () => {},
			setWidget: () => {},
			setTitle: () => {},
			custom: async () => undefined as never,
			setEditorText: () => {},
			pasteToEditor: () => {},
			getEditorText: () => "",
			editor: async () => undefined,
			get theme() {
				return theme;
			},
			getAllThemes: () => Promise.resolve([]),
			getTheme: () => Promise.resolve(undefined),
			setTheme: () => Promise.resolve({ success: false, error: "Background mode" }),
			setFooter: () => {},
			setHeader: () => {},
			setEditorComponent: () => {},
			getToolsExpanded: () => false,
			setToolsExpanded: () => {},
		};
	}

	/**
	 * Emit session event to all extension tools.
	 */
	async emitCustomToolSessionEvent(
		reason: "start" | "switch" | "branch" | "tree" | "shutdown",
		previousSessionFile?: string,
	): Promise<void> {
		const event = { reason, previousSessionFile };
		const uiContext = this.ctx.session.extensionRunner?.getUIContext();
		if (!uiContext) {
			return;
		}
		for (const registeredTool of this.ctx.session.extensionRunner?.getAllRegisteredTools() ?? []) {
			if (registeredTool.definition.onSession) {
				try {
					await registeredTool.definition.onSession(event, {
						ui: uiContext,
						getContextUsage: () => this.ctx.session.getContextUsage(),
						compact: async instructionsOrOptions => {
							const instructions = typeof instructionsOrOptions === "string" ? instructionsOrOptions : undefined;
							const options =
								instructionsOrOptions && typeof instructionsOrOptions === "object"
									? instructionsOrOptions
									: undefined;
							await this.ctx.session.compact(instructions, options);
						},
						hasUI: !this.ctx.isBackgrounded,
						cwd: this.ctx.sessionManager.getCwd(),
						sessionManager: this.ctx.session.sessionManager,
						modelRegistry: this.ctx.session.modelRegistry,
						model: this.ctx.session.model,
						isIdle: () => !this.ctx.session.isStreaming,
						hasPendingMessages: () => this.ctx.session.queuedMessageCount > 0,
						hasQueuedMessages: () => this.ctx.session.queuedMessageCount > 0,
						abort: () => {
							this.ctx.session.abort();
						},
						shutdown: () => {
							this.ctx.requestShutdown();
						},
						getSystemPrompt: () => this.ctx.session.systemPrompt,
					});
				} catch (err) {
					this.showToolError(registeredTool.definition.name, err instanceof Error ? err.message : String(err));
				}
			}
		}
	}

	/**
	 * Show a tool error in the chat.
	 */
	showToolError(toolName: string, error: string): void {
		if (this.ctx.isBackgrounded) {
			logger.error(`Tool "${toolName}" error: ${error}`);
			return;
		}
		const errorText = new Text(theme.fg("error", `Tool "${toolName}" error: ${error}`), 1, 0);
		this.ctx.chatContainer.addChild(errorText);
		this.ctx.ui.requestRender();
	}

	/**
	 * Set hook status text in the footer.
	 */
	setHookStatus(key: string, text: string | undefined): void {
		if (this.ctx.isBackgrounded) {
			return;
		}
		this.ctx.statusLine.setHookStatus(key, text);
		this.ctx.ui.requestRender();
	}

	/**
	 * Show a selector for hooks.
	 */
	/**
	 * Notify extensions that an interactive prompt is awaiting the user
	 * (blocked / needs-attention) and, via the returned promise's settlement,
	 * when it resolves. Fire-and-forget: reporting must never disturb the prompt.
	 */
	#emitPromptSignal(type: "user_prompt_start" | "user_prompt_end", kind: UserPromptKind): void {
		this.ctx.session.notifyUserPrompt(type === "user_prompt_start" ? "start" : "end", kind);
	}

	showHookSelector(
		title: string,
		options: string[],
		dialogOptions?: ExtensionUIDialogOptions,
		promptKind: UserPromptKind = "select",
	): Promise<string | undefined> {
		return this.ctx.session.userInteractions.request(
			{ kind: "select", title, options, ...(promptKind === "confirm" ? { attentionReason: "approval" } : {}) },
			(signal, complete) =>
				this.#showHookSelector(title, options, { ...dialogOptions, signal }, promptKind, complete),
			dialogOptions?.signal,
		);
	}
	#showHookSelector(
		title: string,
		options: string[],
		dialogOptions?: ExtensionUIDialogOptions,
		promptKind: UserPromptKind = "select",
		complete?: (value: string | undefined) => void,
	): Promise<string | undefined> {
		if (this.ctx.hookSelector || dialogOptions?.signal?.aborted) return Promise.resolve(undefined);
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		let settled = false;
		let overlay: OverlayHandle | undefined;
		const onAbort = () => finish(undefined);
		const finish = (value: string | undefined) => {
			if (settled) return;
			settled = true;
			dialogOptions?.signal?.removeEventListener("abort", onAbort);
			component.dispose();
			overlay?.hide();
			if (this.ctx.hookSelector === component) {
				this.ctx.hookSelector = undefined;
				this.#closeHookSelector = undefined;
			}
			this.ctx.ui.requestRender();
			complete?.(value);
			resolve(value);
		};
		const maxVisible = Math.max(4, Math.min(15, this.ctx.ui.terminal.rows - 12));
		const component = new HookSelectorComponent(
			title,
			options,
			option => finish(option),
			() => finish(undefined),
			{
				onLeft: dialogOptions?.onLeft
					? () => {
							finish(undefined);
							dialogOptions.onLeft?.();
						}
					: undefined,
				onRight: dialogOptions?.onRight
					? () => {
							finish(undefined);
							dialogOptions.onRight?.();
						}
					: undefined,
				onExternalEditor: dialogOptions?.onExternalEditor
					? () => {
							finish(undefined);
							dialogOptions.onExternalEditor?.();
						}
					: undefined,
				helpText: dialogOptions?.helpText,
				initialIndex: dialogOptions?.initialIndex,
				timeout: dialogOptions?.timeout,
				onTimeout: dialogOptions?.onTimeout,
				tui: this.ctx.ui,
				outline: dialogOptions?.outline,
				maxVisible,
			},
		);
		this.ctx.hookSelector = component;
		this.#closeHookSelector = onAbort;
		try {
			overlay = this.ctx.ui.showOverlay(component, { fullscreen: true, mouseTracking: true });
		} catch (error) {
			finish(undefined);
			throw error;
		}
		this.#emitPromptSignal("user_prompt_start", promptKind);
		if (dialogOptions?.signal) {
			if (dialogOptions.signal.aborted) {
				onAbort();
			} else {
				dialogOptions.signal.addEventListener("abort", onAbort, { once: true });
			}
		}
		return promise.finally(() => this.#emitPromptSignal("user_prompt_end", promptKind));
	}
	/**
	 * Hide the hook selector.
	 */
	hideHookSelector(): void {
		this.#closeHookSelector?.();
	}

	/**
	 * Show a confirmation dialog for hooks.
	 */
	async showHookConfirm(title: string, message: string, dialogOptions?: ExtensionUIDialogOptions): Promise<boolean> {
		const result = await this.showHookSelector(`${title}\n${message}`, ["No", "Yes"], dialogOptions, "confirm");
		return result === "Yes";
	}

	/**
	 * Show a text input for hooks.
	 */
	showHookInput(
		title: string,
		placeholder?: string,
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return this.ctx.session.userInteractions.request(
			{ kind: "input", title },
			(signal, complete) => this.#showHookInput(title, placeholder, { ...dialogOptions, signal }, complete),
			dialogOptions?.signal,
		);
	}
	#showHookInput(
		title: string,
		placeholder?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		complete?: (value: string | undefined) => void,
	): Promise<string | undefined> {
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			this.hideHookInput();
			if (!settled) {
				settled = true;
				resolve(undefined);
			}
		};
		const finish = (value: string | undefined) => {
			if (settled) return;
			settled = true;
			dialogOptions?.signal?.removeEventListener("abort", onAbort);
			complete?.(value);
			resolve(value);
		};
		this.ctx.hookInput = new HookInputComponent(
			title,
			placeholder,
			value => {
				if (settled) return;
				this.hideHookInput();
				finish(value);
			},
			() => {
				if (settled) return;
				this.hideHookInput();
				finish(undefined);
			},
			{
				timeout: dialogOptions?.timeout,
				onTimeout: dialogOptions?.onTimeout,
				tui: this.ctx.ui,
			},
		);
		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(this.ctx.hookInput);
		this.ctx.ui.setFocus(this.ctx.hookInput);
		this.ctx.ui.requestRender();
		this.#emitPromptSignal("user_prompt_start", "input");
		if (dialogOptions?.signal) {
			if (dialogOptions.signal.aborted) {
				onAbort();
			} else {
				dialogOptions.signal.addEventListener("abort", onAbort, { once: true });
			}
		}
		return promise.finally(() => this.#emitPromptSignal("user_prompt_end", "input"));
	}

	/**
	 * Hide the hook input.
	 */
	hideHookInput(): void {
		this.ctx.hookInput?.dispose();
		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(this.ctx.editor);
		this.ctx.hookInput = undefined;
		this.ctx.ui.setFocus(this.ctx.editor);
		this.ctx.ui.requestRender();
	}

	/**
	 * Show a multi-line editor for hooks (with Ctrl+G support).
	 */
	showHookEditor(
		title: string,
		prefill?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		editorOptions?: { promptStyle?: boolean },
	): Promise<string | undefined> {
		return this.ctx.session.userInteractions.request(
			{ kind: "input", title },
			(signal, complete) =>
				this.#showHookEditor(title, prefill, { ...dialogOptions, signal }, editorOptions, complete),
			dialogOptions?.signal,
		);
	}
	#showHookEditor(
		title: string,
		prefill?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		editorOptions?: { promptStyle?: boolean },
		complete?: (value: string | undefined) => void,
	): Promise<string | undefined> {
		if (dialogOptions?.signal?.aborted) return Promise.resolve(undefined);
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			this.hideHookEditor();
			if (!settled) {
				settled = true;
				resolve(undefined);
			}
		};
		const finish = (value: string | undefined) => {
			if (settled) return;
			settled = true;
			dialogOptions?.signal?.removeEventListener("abort", onAbort);
			complete?.(value);
			resolve(value);
		};
		this.ctx.hookEditor = new HookEditorComponent(
			this.ctx.ui,
			title,
			prefill,
			value => {
				if (settled) return;
				this.hideHookEditor();
				finish(value);
			},
			() => {
				if (settled) return;
				this.hideHookEditor();
				finish(undefined);
			},
			editorOptions,
		);

		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(this.ctx.hookEditor);
		this.ctx.ui.setFocus(this.ctx.hookEditor);
		this.ctx.ui.requestRender();
		this.#emitPromptSignal("user_prompt_start", "input");
		if (dialogOptions?.signal) {
			if (dialogOptions.signal.aborted) {
				onAbort();
			} else {
				dialogOptions.signal.addEventListener("abort", onAbort, { once: true });
			}
		}
		return promise.finally(() => this.#emitPromptSignal("user_prompt_end", "input"));
	}

	/**
	 * Hide the hook editor.
	 */
	hideHookEditor(): void {
		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(this.ctx.editor);
		this.ctx.hookEditor = undefined;
		this.ctx.ui.setFocus(this.ctx.editor);
		this.ctx.ui.requestRender();
	}

	/**
	 * Show a notification for hooks.
	 */
	showHookNotify(message: string, type?: "info" | "warning" | "error"): void {
		if (type === "error") {
			this.ctx.showError(message);
		} else if (type === "warning") {
			this.ctx.showWarning(message);
		} else {
			this.ctx.showStatus(message);
		}
	}

	/**
	 * Show a custom component with keyboard focus.
	 */
	async showHookCustom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: { overlay?: boolean; fullscreen?: boolean },
	): Promise<T> {
		const savedText = this.ctx.editor.getText();
		const keybindings = KeybindingsManager.inMemory();

		const { promise, resolve, reject } = Promise.withResolvers<T>();
		let component: (Component & { dispose?(): void }) | undefined;
		let overlayHandle: OverlayHandle | undefined;
		let closed = false;
		let embedded = false;

		const settle = (outcome: { value: T } | { error: unknown }) => {
			if (closed) return;
			closed = true;
			// One failed cleanup must not strand an overlay or the command's promise.
			const attempt = (cleanup: () => void) => {
				try {
					cleanup();
				} catch (error) {
					if (!("error" in outcome)) outcome = { error };
				}
			};
			attempt(() => component?.dispose?.());
			attempt(() => overlayHandle?.hide());
			overlayHandle = undefined;
			if (embedded) {
				attempt(() => this.ctx.editorContainer.clear());
				attempt(() => this.ctx.editorContainer.addChild(this.ctx.editor));
				attempt(() => this.ctx.editor.setText(savedText));
			}
			if (component) attempt(() => this.ctx.ui.setFocus(this.ctx.editor));
			attempt(() => this.ctx.ui.requestRender());
			if ("error" in outcome) reject(outcome.error);
			else resolve(outcome.value);
		};
		const close = (result: T) => settle({ value: result });

		Promise.try(() => factory(this.ctx.ui, theme, keybindings, close))
			.then(c => {
				if (closed) {
					c.dispose?.();
					return;
				}
				component = c;
				if (options?.overlay) {
					overlayHandle = this.ctx.ui.showOverlay(
						component,
						options.fullscreen
							? { fullscreen: true }
							: {
									anchor: "bottom-center",
									width: "100%",
									maxHeight: "100%",
									margin: 0,
								},
					);
					this.ctx.ui.setFocus(component);
					this.ctx.ui.requestRender();
					return;
				}
				embedded = true;
				this.ctx.editorContainer.clear();
				this.ctx.editorContainer.addChild(component);
				this.ctx.ui.setFocus(component);
				this.ctx.ui.requestRender();
			})
			.catch(error => settle({ error }));
		return promise;
	}

	/**
	 * Show an extension error in the UI.
	 */
	addExtensionTerminalInputListener(handler: TerminalInputHandler): () => void {
		const unsubscribe = this.ctx.ui.addInputListener(handler);
		this.#extensionTerminalInputUnsubscribers.add(unsubscribe);
		return () => {
			unsubscribe();
			this.#extensionTerminalInputUnsubscribers.delete(unsubscribe);
		};
	}

	clearHookWidgets(): void {
		for (const widget of this.#hookWidgetsAbove.values()) {
			widget.dispose?.();
		}
		for (const widget of this.#hookWidgetsBelow.values()) {
			widget.dispose?.();
		}
		this.#hookWidgetsAbove.clear();
		this.#hookWidgetsBelow.clear();
		this.#rebuildHookWidgets();
	}

	clearExtensionTerminalInputListeners(): void {
		for (const unsubscribe of this.#extensionTerminalInputUnsubscribers) {
			unsubscribe();
		}
		this.#extensionTerminalInputUnsubscribers.clear();
	}

	showExtensionError(extensionPath: string, error: string): void {
		const errorText = new Text(theme.fg("error", `Extension "${extensionPath}" error: ${error}`), 1, 0);
		this.ctx.chatContainer.addChild(errorText);
		this.ctx.ui.requestRender();
	}
}
