import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import type { AssistantMessage, ImageContent, Message, UsageReport } from "@f5-sales-demo/pi-ai";
import type { Component, Container, Loader, Spacer, Text, TUI } from "@f5-sales-demo/pi-tui";
import type { KeybindingsManager } from "../config/keybindings";
import type { Settings } from "../config/settings";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetContent,
	ExtensionWidgetOptions,
} from "../extensibility/extensions";
import type { CompactOptions } from "../extensibility/extensions/types";
import type { RegionalEdgeMapRequest } from "../map/regional-edge-data";
import type { TenantOverview, VirtualSiteReference } from "../services/tenant-overview";
import type { TenantContextSelection } from "../services/tenant-session";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import type { HistoryStorage } from "../session/history-storage";
import type { NewSessionOptions, SessionContext, SessionManager } from "../session/session-manager";
import type { LspStartupServerInfo } from "../tools";
import type { OpenHttpUrlResult } from "../utils/open";
import type { ArtifactConversation, ArtifactConversationHandle } from "./components/artifact-reader";
import type { AssistantMessageComponent } from "./components/assistant-message";
import type { BashExecutionComponent } from "./components/bash-execution";
import type { ContextProfileList } from "./components/context-profile-list";
import type { CustomEditor } from "./components/custom-editor";
import type { GutterBlock } from "./components/gutter-block";
import type { HookEditorComponent } from "./components/hook-editor";
import type { HookInputComponent } from "./components/hook-input";
import type { HookSelectorComponent } from "./components/hook-selector";
import type { PythonExecutionComponent } from "./components/python-execution";
import type { StatusLineComponent } from "./components/status-line";
import type { ToolExecutionHandle } from "./components/tool-execution";
import type { OAuthManualInputManager } from "./oauth-manual-input";
import type { Theme } from "./theme/theme";

export type CompactionQueuedMessage = {
	text: string;
	mode: "steer" | "followUp";
};

export type SubmittedUserInput = {
	text: string;
	userTaskText?: string;
	images?: ImageContent[];
	responseMedia?: readonly import("@f5-sales-demo/pi-ai").OpenAIResponseMedia[];
	draft?: import("./components/image-draft").ImageDraftSnapshot;
	imageModels?: Record<string, string>;
	accepted?: boolean;
	inspectionTimestamp?: number;
	acceptedTimestamp?: number;
	acceptedImageIndices?: number[];
	cancelled: boolean;
	started: boolean;
};

export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";

export type TodoItem = {
	id: string;
	content: string;
	status: TodoStatus;
	details?: string;
};

export type TodoPhase = {
	id: string;
	name: string;
	tasks: TodoItem[];
};

export interface InteractiveModeContext {
	// UI access
	ui: TUI;
	chatContainer: Container;
	pendingMessagesContainer: Container;
	statusContainer: Container;
	todoContainer: Container;
	btwContainer: Container;
	editor: CustomEditor;
	editorContainer: Container;
	hookWidgetContainerAbove: Container;
	hookWidgetContainerBelow: Container;
	statusLine: StatusLineComponent;

	// Session access
	session: AgentSession;
	sessionManager: SessionManager;
	settings: Settings;
	keybindings: KeybindingsManager;
	agent: AgentSession["agent"];
	historyStorage?: HistoryStorage;
	lspServers?: LspStartupServerInfo[];
	switchTenantContext?: (selection: TenantContextSelection) => Promise<void>;
	openProjectDocs?(page?: string): Promise<import("../project-docs/preview").DocsBuildStatus> | undefined;
	closeProjectDocs?(): void;
	showTenantOverview?(site?: VirtualSiteReference, loaded?: TenantOverview): void;

	// State
	isInitialized: boolean;
	isBackgrounded: boolean;
	isBashMode: boolean;
	toolOutputExpanded: boolean;
	todoExpanded: boolean;
	planModeEnabled: boolean;
	syncPlanModeFromSession(): void;
	offerPlanReview(planId: string): boolean;
	setRemoteCollaborationMode(mode: "plan" | "default"): Promise<void>;
	pendingImages: ImageContent[];
	imageDraft?: import("./components/image-draft").ImageDraft;
	compactionQueuedMessages: CompactionQueuedMessage[];
	pendingTools: Map<string, ToolExecutionHandle>;
	pendingBashComponents: BashExecutionComponent[];
	bashComponent: BashExecutionComponent | undefined;
	pendingPythonComponents: PythonExecutionComponent[];
	pythonComponent: PythonExecutionComponent | undefined;
	isPythonMode: boolean;
	streamingComponent: AssistantMessageComponent | undefined;
	streamingAssistantGutter: GutterBlock<AssistantMessageComponent> | undefined;
	streamingMessage: AssistantMessage | undefined;
	loadingAnimation: Loader | undefined;
	autoCompactionLoader: Loader | undefined;
	retryLoader: Loader | undefined;
	autoCompactionEscapeHandler?: () => void;
	retryEscapeHandler?: () => void;
	unsubscribe?: () => void;
	onInputCallback?: (input: SubmittedUserInput) => void;
	optimisticUserMessageSignature: string | undefined;
	lastSigintTime: number;
	lastEscapeTime: number;
	shutdownRequested: boolean;
	hookSelector: HookSelectorComponent | undefined;
	hookInput: HookInputComponent | undefined;
	hookEditor: HookEditorComponent | undefined;
	lastStatusSpacer: Spacer | undefined;
	lastStatusText: Text | undefined;
	fileSlashCommands: Set<string>;
	skillCommands: Map<string, string>;
	oauthManualInput: OAuthManualInputManager;
	todoPhases: TodoPhase[];

	// Lifecycle
	init(): Promise<void>;
	requestShutdown(): void;
	shutdown(exit?: { submittedDraft?: import("./components/image-draft").ImageDraftSnapshot }): Promise<void>;
	checkShutdownRequested(): Promise<void>;

	openRegionalEdgeMap(request: RegionalEdgeMapRequest): Promise<void>;

	// Extension UI integration
	setToolUIContext(uiContext: ExtensionUIContext, hasUI: boolean): void;
	initializeHookRunner(uiContext: ExtensionUIContext, hasUI: boolean): void;
	createBackgroundUiContext(): ExtensionUIContext;

	// Event handling
	handleBackgroundEvent(event: AgentSessionEvent): Promise<void>;
	beginBackgroundCompletionTracking(): void;

	// UI helpers
	showContextProfileList(list: ContextProfileList): void;
	showStatus(message: string, options?: { dim?: boolean; plugin?: boolean }): void;
	showError(message: string, options?: { plugin?: boolean }): void;
	showWarning(message: string): void;
	/** Instant, local check for whether a usable LLM provider is configured (no network). */
	hasActiveLlmProvider(): boolean;
	getModelPromptBlock(): string | undefined;
	finishStartupGuidance(): void;
	clearEditor(): void;
	updatePendingMessagesDisplay(): void;
	queueCompactionMessage(text: string, mode: "steer" | "followUp", historyCwd?: string): void;
	flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void>;
	flushPendingBashComponents(): void;
	setWorkingMessage(message?: string): void;
	applyPendingWorkingMessage(): void;
	ensureLoadingAnimation(): void;
	startPendingSubmission(input: {
		text: string;
		userTaskText?: string;
		images?: ImageContent[];
		responseMedia?: readonly import("@f5-sales-demo/pi-ai").OpenAIResponseMedia[];
		draft?: import("./components/image-draft").ImageDraftSnapshot;
		imageModels?: Record<string, string>;
	}): SubmittedUserInput;
	markPendingSubmissionAccepted?(message?: Message): void;
	registerQueuedImageDraft?(input: SubmittedUserInput): void;
	removeQueuedImageDraft?(input: SubmittedUserInput): void;
	takeQueuedImageDrafts?(): import("./components/image-draft").ImageDraftSnapshot[];
	acceptQueuedImageDrafts?(message: Message): void;
	saveSubmittedImageSources?(input: SubmittedUserInput): Promise<void>;
	cancelPendingSubmission(): boolean;
	markPendingSubmissionStarted(input: SubmittedUserInput): boolean;
	finishPendingSubmission(input: SubmittedUserInput): void;
	isKnownSlashCommand(text: string): boolean;
	addMessageToChat(message: AgentMessage): void;
	renderSessionContext(sessionContext: SessionContext, options?: { updateFooter?: boolean }): void;
	renderInitialMessages(): void;
	getUserMessageText(message: Message): string;
	findLastAssistantMessage(): AssistantMessage | undefined;
	extractAssistantText(message: AssistantMessage): string;
	updateEditorTopBorder(): void;
	updateEditorBorderColor(): void;
	rebuildChatFromMessages(): void;
	setTodos(todos: TodoItem[] | TodoPhase[]): void;
	reloadTodos(): Promise<void>;
	toggleTodoExpansion(): void;

	// Command handling
	handleExportCommand(args: string): Promise<void>;
	handleShareCommand(): Promise<void>;
	handleCopyCommand(sub?: string): Promise<void>;
	handleOpenCommand(args?: string): Promise<void>;
	handleMediaCommand(text: string): void;
	handleSessionCommand(): Promise<void>;
	handleJobsCommand(terminalsOnly?: boolean): Promise<void>;
	handleUsageCommand(reports?: UsageReport[] | null): Promise<void>;
	handleChangelogCommand(showFull?: boolean): Promise<void>;
	handleHotkeysCommand(): Promise<void>;
	handleToolsCommand(): Promise<void>;
	handleDumpCommand(): Promise<void>;
	handleDebugTranscriptCommand(): Promise<void>;
	handleClearCommand(
		options?: NewSessionOptions,
		createSession?: (options?: NewSessionOptions) => Promise<boolean>,
	): Promise<void>;
	handleForkCommand(): Promise<void>;
	handleBashCommand(command: string, excludeFromContext?: boolean): Promise<void>;
	handlePythonCommand(code: string, excludeFromContext?: boolean): Promise<void>;
	handleSSHCommand(text: string): Promise<void>;
	handleCompactCommand(customInstructions?: string): Promise<void>;
	handleHandoffCommand(customInstructions?: string): Promise<void>;
	handleMoveCommand(targetPath: string): Promise<void>;
	handleRenameCommand(title: string): Promise<void>;
	handleMemoryCommand(text: string): Promise<void>;
	handleSTTToggle(): Promise<void>;
	executeCompaction(customInstructionsOrOptions?: string | CompactOptions, isAuto?: boolean): Promise<void>;
	openInBrowser(urlOrPath: string): void;
	openHttpUrl(url: string): Promise<OpenHttpUrlResult>;
	refreshSlashCommandState(
		cwd?: string,
		options?: { reloadExtensions?: boolean; requiredPluginPath?: string },
	): Promise<void>;

	// Selector handling
	showSettingsSelector(): void;
	showTranscriptCopy(): boolean;
	showCopySelector(): void;
	showHistorySearch(): void;
	showExtensionsDashboard(): void;
	showAgentsDashboard(): void;
	showModelSelector(): void;
	showPluginDashboard(initialTab?: "installed" | "all"): void;
	showUserMessageSelector(): void;
	showTreeSelector(): void;
	showSessionSelector(): void;
	handleResumeSession(sessionPath: string): Promise<void>;
	restoreStartupContext(): Promise<void>;
	handleSessionDeleteCommand(): Promise<void>;
	handleModelCommand(args: string): Promise<void>;
	showHookConfirm(title: string, message: string): Promise<boolean>;
	showDebugSelector(): void;
	showSessionObserver(): void;
	resetObserverRegistry(): void;
	refreshWelcomeAfterLogin(): Promise<void>;

	// Input handling
	handleCtrlC(): void;
	handleCtrlD(): void;
	handleCtrlZ(): void;
	handleDequeue(): void;
	handleBackgroundCommand(): void;
	handleImagePaste(): Promise<boolean>;
	handleBtwCommand(question: string): Promise<void>;
	hasActiveBtw(): boolean;
	handleBtwEscape(): boolean;
	handleBtwInterrupt(): boolean;
	prepareBtwForBackground(): boolean;
	cycleThinkingLevel(): void;
	toggleToolOutputExpansion(): void;
	setToolsExpanded(expanded: boolean): void;
	toggleThinkingBlockVisibility(): void;
	openExternalEditor(): void;
	registerExtensionShortcuts(): void;
	handlePlanModeCommand(initialPrompt?: string): Promise<void>;
	togglePlanMode(): Promise<void>;

	// Hook UI methods
	initHooksAndCustomTools(): Promise<void>;
	emitCustomToolSessionEvent(
		reason: "start" | "switch" | "branch" | "tree" | "shutdown",
		previousSessionFile?: string,
	): Promise<void>;
	setHookWidget(key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions): void;
	setHookStatus(key: string, text: string | undefined): void;
	showHookSelector(
		title: string,
		options: string[],
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<string | undefined>;
	hideHookSelector(): void;
	showHookInput(
		title: string,
		placeholder?: string,
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<string | undefined>;
	hideHookInput(): void;
	showHookEditor(
		title: string,
		prefill?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		editorOptions?: { promptStyle?: boolean },
	): Promise<string | undefined>;
	hideHookEditor(): void;
	showHookNotify(message: string, type?: "info" | "warning" | "error"): void;
	showHookCustom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: { overlay?: boolean; fullscreen?: boolean; showInlineSidePane?: () => boolean },
	): Promise<T>;
	openConsoleWalkthroughGallery?(href: string): void;
	openArtifactConversation(
		label: string,
		content: ArtifactConversation,
		onClose: () => void,
	): ArtifactConversationHandle;
	showExtensionError(extensionPath: string, error: string): void;
	showToolError(toolName: string, error: string): void;
}
