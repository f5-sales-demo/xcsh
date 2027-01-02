import * as os from "node:os";
import type { Agent, AgentMessage } from "@f5-sales-demo/pi-agent-core";
import type { AssistantMessage, ImageContent, Message, UsageReport } from "@f5-sales-demo/pi-ai";
import type { Component } from "@f5-sales-demo/pi-tui";
import {
	Container,
	forwardsTerminalCopyShortcut,
	Loader,
	ProcessTerminal,
	Spacer,
	Text,
	TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { isKeyRelease, isKeyRepeat, matchesKey, parseKey } from "@f5-sales-demo/pi-tui/keys";
import { hsvToRgb, logger, normalizePathForComparison, pathIsWithin, postmortem } from "@f5-sales-demo/pi-utils";
import chalk from "chalk";
import { KeybindingsManager } from "../config/keybindings";
import { type Settings, settings } from "../config/settings";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetContent,
	ExtensionWidgetOptions,
} from "../extensibility/extensions";
import { discoverAndLoadExtensions } from "../extensibility/extensions";
import type { CompactOptions } from "../extensibility/extensions/types";
import {
	type FileSlashCommand,
	getBuiltinSlashCommandDiscoveryCandidates,
	loadSlashCommands,
} from "../extensibility/slash-commands";
import type { RegionalEdgeMapRequest } from "../map/regional-edge-data";
import { createRegionalEdgePanel } from "../map/regional-edge-panel";
import { startSessionBridge } from "../remote-control/bridge";
import { MODEL_FAMILIES } from "../routing/model-families";
import { MAP_TOOL_NAME } from "../routing/regional-edge-intent";
import { inventoryQueryForOptions, namedInventoryQuery } from "../services/console-inventory";
import { captureNextContextExecution } from "../services/context-execution";
import { activateInteractiveStartupContext, validateInteractiveStartupContext } from "../services/directory-context";
import { StatuspageClient } from "../services/statuspage/statuspage";
import { type PublicIpInventory, TenantOverview, type VirtualSiteReference } from "../services/tenant-overview";
import { ADMIN_PUBLIC_IP_ROUTE } from "../services/tenant-overview-paths";
import type { TenantContextSelection } from "../services/tenant-session";
import { generateVirtualSiteDescription } from "../services/virtual-site-description";
import { ContextService, type TokenValidationResult } from "../services/xcsh-context";
import { XCSH_API_TOKEN, XCSH_API_URL } from "../services/xcsh-env";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import { HistoryStorage } from "../session/history-storage";
import type { NewSessionOptions, SessionContext, SessionManager } from "../session/session-manager";
import type { PlanAction } from "../shared-interactions/conversation-plan";
import { reviewInteractivePluginInstall } from "../slash-commands/builtin-registry";
import { parseInventoryPath } from "../slash-commands/inventory-navigation";
import { openSupportTranscriptTicket } from "../slash-commands/support";
import { profileMark } from "../startup-profile";
import { STTController, type SttState } from "../stt";
import { kPrepareSupportList } from "../tools/xcsh-support";
import { applyHyperlinkSetting } from "../tui/hyperlink";
import { copyToClipboardWithDelivery } from "../utils/clipboard";
import type { EventBus } from "../utils/event-bus";
import type { OpenHttpUrlResult } from "../utils/open";
import { popTerminalTitle, pushTerminalTitle, setSessionTerminalTitle } from "../utils/title-generator";
import { type ArtifactConversation, ArtifactReader } from "./components/artifact-reader";
import type { AssistantMessageComponent } from "./components/assistant-message";
import { backgroundJobsLine } from "./components/background-jobs";
import type { BashExecutionComponent } from "./components/bash-execution";
import { statusNoticeDocument } from "./components/cloudstatus-card";
import { CommandCenter } from "./components/command-center";
import type { ContextProfileList } from "./components/context-profile-list";
import { CustomEditor } from "./components/custom-editor";
import type { GutterBlock } from "./components/gutter-block";
import type { HookEditorComponent } from "./components/hook-editor";
import type { HookInputComponent } from "./components/hook-input";
import type { HookSelectorComponent } from "./components/hook-selector";
import { attachmentsOnlyDraft, ImageDraft, type ImageDraftSnapshot, mergeImageDrafts } from "./components/image-draft";
import {
	imageHash,
	submittedImageDisplaySources,
	submittedImageSourceRecords,
} from "./components/image-source-records";
import { InventoryCardComponent } from "./components/inventory-card";
import { PlanReviewComponent } from "./components/plan-review";
import { ProjectDocsPane } from "./components/project-docs-pane";
import type { PythonExecutionComponent } from "./components/python-execution";
import { matchesSelectorKey } from "./components/selector-frame";

import {
	modelPromptBlock,
	renderModelSetup,
	StartupContextGuidance,
	StartupGuidance,
	StartupModelBanner,
	type StartupModelState,
} from "./components/startup-context";
import { loadStartupReadme } from "./components/startup-readme";
import { StatusLineComponent } from "./components/status-line";
import { TenantOverviewComponent } from "./components/tenant-overview";
import type { ToolExecutionHandle } from "./components/tool-execution";
import { TranscriptViewport } from "./components/transcript-viewport";
import { WelcomeComponent } from "./components/welcome";
import { hasActiveLlmProvider } from "./components/welcome-checks";
import { BtwController } from "./controllers/btw-controller";
import { CommandController } from "./controllers/command-controller";
import { EventController } from "./controllers/event-controller";
import { ExtensionUiController } from "./controllers/extension-ui-controller";
import { InputController } from "./controllers/input-controller";
import { NamespaceController } from "./controllers/namespace-controller";
import { SelectorController } from "./controllers/selector-controller";
import { SSHCommandController } from "./controllers/ssh-command-controller";
import { TenantSelectionController } from "./controllers/tenant-selection-controller";
import { OAuthManualInputManager } from "./oauth-manual-input";
import { SessionObserverRegistry } from "./session-observer-registry";
import { createSessionTeardown, type SessionTeardown, settleWorkBeforeExit } from "./session-teardown";
import {
	inferSlashCommandScope,
	resolveSlashCommandDiscovery,
	type SlashCommandDiscoveryCandidate,
} from "./slash-command-discovery";
import { suppressTerminalRestoreForBackgroundShutdown } from "./terminal-restore";
import { setMermaidRenderCallback } from "./theme/mermaid-cache";
import type { Theme } from "./theme/theme";
import { getEditorTheme, getSymbolTheme, onTerminalAppearanceChange, onThemeChange, theme } from "./theme/theme";
import type { CompactionQueuedMessage, InteractiveModeContext, SubmittedUserInput, TodoItem, TodoPhase } from "./types";
import { appInterruptHint } from "./utils/keybinding-matchers";
import { UiHelpers } from "./utils/ui-helpers";

const EDITOR_MAX_HEIGHT_MIN = 6;
const EDITOR_MAX_HEIGHT_MAX = 18;
const EDITOR_RESERVED_ROWS = 12;

const EDITOR_FALLBACK_ROWS = 24;

type PendingPlanReview = { id: string; state: "deferred" | "opening" | "open" };

/** Options for creating an InteractiveMode instance (for future API use) */
export interface InteractiveModeOptions {
	/** Providers that were migrated during startup */
	migratedProviders?: string[];
	/** Warning message if model fallback occurred */
	modelFallbackMessage?: string;
	/** Initial message to send */
	initialMessage?: string;
	/** Initial images to include with the message */
	initialImages?: ImageContent[];
	/** Additional initial messages to queue */
	initialMessages?: string[];
}

export class InteractiveMode implements InteractiveModeContext {
	session: AgentSession;
	sessionManager: SessionManager;
	settings: Settings;
	keybindings: KeybindingsManager;
	agent: Agent;
	historyStorage?: HistoryStorage;

	ui: TUI;
	chatContainer: TranscriptViewport;
	#artifactReader: ArtifactReader;
	#commandCenter: CommandCenter;
	#commandCenterInventoryPending = false;
	#projectDocs: ProjectDocsPane;
	#clearTenantOverview?: () => void;
	pendingMessagesContainer: Container;
	statusContainer: Container;
	todoContainer: Container;
	btwContainer: Container;
	editor: CustomEditor;
	editorContainer: Container;
	hookWidgetContainerAbove: Container;
	hookWidgetContainerBelow: Container;
	statusLine: StatusLineComponent;

	isInitialized = false;
	isBackgrounded = false;
	isBashMode = false;
	toolOutputExpanded = false;
	todoExpanded = false;
	planModeEnabled = false;
	planModePaused = false;
	todoPhases: TodoPhase[] = [];
	pendingImages: ImageContent[] = [];
	imageDraft: ImageDraft;
	compactionQueuedMessages: CompactionQueuedMessage[] = [];
	pendingTools = new Map<string, ToolExecutionHandle>();
	pendingBashComponents: BashExecutionComponent[] = [];
	bashComponent: BashExecutionComponent | undefined = undefined;
	pendingPythonComponents: PythonExecutionComponent[] = [];
	pythonComponent: PythonExecutionComponent | undefined = undefined;
	isPythonMode = false;
	streamingComponent: AssistantMessageComponent | undefined = undefined;
	streamingAssistantGutter: GutterBlock<AssistantMessageComponent> | undefined = undefined;
	streamingMessage: AssistantMessage | undefined = undefined;
	loadingAnimation: Loader | undefined = undefined;
	autoCompactionLoader: Loader | undefined = undefined;
	retryLoader: Loader | undefined = undefined;
	#pendingWorkingMessage: string | undefined;
	readonly #defaultWorkingMessage = `Working… (${appInterruptHint()})`;
	autoCompactionEscapeHandler?: () => void;
	retryEscapeHandler?: () => void;
	unsubscribe?: () => void;
	#unsubscribeTheme?: () => void;
	onInputCallback?: (input: SubmittedUserInput) => void;
	optimisticUserMessageSignature: string | undefined = undefined;
	#pendingSubmittedInput: SubmittedUserInput | undefined;
	#queuedImageDrafts: SubmittedUserInput[] = [];
	#imageOwners = new WeakMap<SubmittedUserInput, string>();
	#imageSourceInputs = new WeakMap<SubmittedUserInput, Promise<void>>();
	#imageSourceWrites = new Set<Promise<void>>();
	#draftPersistence: Promise<void> = Promise.resolve();
	lastSigintTime = 0;
	lastEscapeTime = 0;
	shutdownRequested = false;
	#isShuttingDown = false;
	#showExitFeedback = false;
	hookSelector: HookSelectorComponent | undefined = undefined;
	hookInput: HookInputComponent | undefined = undefined;
	hookEditor: HookEditorComponent | undefined = undefined;
	lastStatusSpacer: Spacer | undefined = undefined;
	lastStatusText: Text | undefined = undefined;
	fileSlashCommands: Set<string> = new Set();
	skillCommands: Map<string, string> = new Map();
	oauthManualInput: OAuthManualInputManager = new OAuthManualInputManager();

	#pendingSlashCommands: SlashCommandDiscoveryCandidate[] = [];
	#cleanupUnsubscribe?: () => void;
	#signalTeardown?: SessionTeardown;
	readonly #version: string;
	#planModeHasEntered = false;
	#pendingPlanReview?: PendingPlanReview;
	#planTransition: Promise<void> = Promise.resolve();
	lspServers?: import("../tools").LspStartupServerInfo[];
	readonly #toolUiContextSetter: (uiContext: ExtensionUIContext, hasUI: boolean) => void;

	readonly #btwController: BtwController;
	readonly #commandController: CommandController;
	readonly #eventController: EventController;
	#stopRemoteBridge?: () => void;
	readonly #extensionUiController: ExtensionUiController;
	readonly #inputController: InputController;
	readonly #selectorController: SelectorController;
	readonly #uiHelpers: UiHelpers;
	#sttController: STTController | undefined;
	#voiceAnimationInterval: NodeJS.Timeout | undefined;
	#voiceHue = 0;
	#voicePreviousShowHardwareCursor: boolean | null = null;
	#voicePreviousUseTerminalCursor: boolean | null = null;
	#resizeHandler?: () => void;
	#observerRegistry: SessionObserverRegistry;
	#eventBus?: EventBus;
	#eventBusUnsubscribers: Array<() => void> = [];
	#acceptingInput = false;
	#startupInputReady?: Promise<void>;
	#modelSetupInProgress = false;
	#requireFreshEnter = false;
	#startupSubmitNotice?: Text;
	#startupGuidance?: StartupGuidance;

	constructor(
		session: AgentSession,
		version: string,
		setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void = () => {},
		lspServers?: import("../tools").LspStartupServerInfo[],
		eventBus?: EventBus,
		readonly switchTenantContext?: (selection: TenantContextSelection) => Promise<void>,
	) {
		this.session = session;
		session.setPluginInstallReviewer((manager, request) => reviewInteractivePluginInstall(this, manager, request));
		this.sessionManager = session.sessionManager;
		this.settings = session.settings;
		this.keybindings = KeybindingsManager.inMemory();
		this.agent = session.agent;
		this.#version = version;
		this.#toolUiContextSetter = setToolUIContext;
		this.lspServers = lspServers;
		this.#eventBus = eventBus;
		if (eventBus) {
			this.#eventBusUnsubscribers.push(
				eventBus.on("cwd:changed", () => {
					this.#projectDocs?.preview.refresh();
					this.ui.requestRender();
				}),
			);
		}

		this.ui = new TUI(new ProcessTerminal(), settings.get("showHardwareCursor"));
		applyHyperlinkSetting();
		this.ui.setClearOnShrink(settings.get("clearOnShrink"));
		setMermaidRenderCallback(() => this.ui.requestRender());
		let supportConversation: ReturnType<typeof openSupportTranscriptTicket>;
		let supportConversationKey: string | undefined;
		this.chatContainer = new TranscriptViewport(
			() => this.session.sessionId,
			() => this.keybindings.getKeys("app.tools.expand").join("/"),
			{
				copyOnRelease: !forwardsTerminalCopyShortcut(),
				copy: copyToClipboardWithDelivery,
				openLink: url => {
					this.#artifactReader.open(url);
				},
				openStatusNotice: ({ id, title }) => {
					const label = title.replace(/^F5 Distributed Cloud(?::|\s+[–—-])\s*/i, "");
					this.#artifactReader.openMarkdown(`cloudstatus:${id}`, label, async signal =>
						statusNoticeDocument(await new StatuspageClient().relatedNotice(id, signal)),
					);
				},
				openResource: target => this.#artifactReader.openResource(target),
				openSupportTicket: selection => {
					const key = `${selection.tenant}:${selection.item.caseId}`;
					if (supportConversationKey === key && supportConversation?.visible()) {
						supportConversation.focus();
						return true;
					}
					supportConversation?.close();
					const view = openSupportTranscriptTicket(this, selection, {
						onClose: () => {
							if (supportConversation === view) {
								supportConversation = undefined;
								supportConversationKey = undefined;
							}
						},
					});
					supportConversation = view;
					supportConversationKey = view ? key : undefined;
					return !!supportConversation;
				},
				requestRender: () => this.ui.requestRender(),
			},
		);
		this.pendingMessagesContainer = new Container();
		this.statusContainer = new Container();
		this.todoContainer = new Container();
		this.btwContainer = new Container();
		this.editor = new CustomEditor(getEditorTheme());
		const isSshSession = Boolean(Bun.env.SSH_CONNECTION || Bun.env.SSH_CLIENT || Bun.env.SSH_TTY);
		this.#artifactReader = new ArtifactReader({
			scope: () => ({
				owner: this.sessionManager,
				id: this.sessionManager.getSessionId(),
				cwd: this.sessionManager.getCwd(),
			}),
			readScreenshots: runId => this.sessionManager.browserScreenshotsForRun(runId),
			screenshotCaption: record => this.sessionManager.browserScreenshotCaption(record),
			screenshotOverlay: {
				rows: () => this.ui.terminal.rows,
				show: component => {
					const overlay = this.ui.showOverlay(component, { fullscreen: true, mouseTracking: true });
					return () => overlay.hide();
				},
			},
			readArtifact: (id, session, limit) => this.sessionManager.readToolOutputArtifact(id, session, limit),
			resourceScope: () => this.session.getInventoryResourceScope(),
			supportsResource: target => this.session.supportsInventoryResource(target),
			readResource: (target, signal) => this.session.readInventoryResource(target, signal),
			openWeb: url => void this.#commandController.handlePaintedLink(url),
			openConsole: isSshSession
				? undefined
				: async url => {
						const result = await this.#commandController.openHttpUrl(url);
						if (!result.ok) this.showError(`Could not open Console link: ${result.error}`);
					},
			terminalConsoleLinks: () => isSshSession && this.settings.get("tui.hyperlinks") !== "off",
			openDesktop: (file, reveal, current) =>
				void this.#commandController.handleArtifactDesktop(file, reveal, current),
			showImages: () => this.settings.get("terminal.showImages"),
			focus: reader => (reader ? this.ui.setFocus(this.#artifactReader) : this.ui.focusOverlayOr(this.editor)),
			copyOnRelease: !forwardsTerminalCopyShortcut(),
			copy: copyToClipboardWithDelivery,
			requestRender: () => this.ui.requestRender(),
		});
		this.ui.setInlineSidePane(this.#artifactReader, this.editor);
		this.#projectDocs = new ProjectDocsPane({
			cwd: () => this.sessionManager.getCwd(),
			showStatus: message => this.showStatus(message),
			showImages: () => this.settings.get("terminal.showImages"),
			requestRender: () => this.ui.requestRender(),
			focus: active => this.ui.focusOverlayOr(active ? this.#projectDocs : this.editor),
			openExternal: url => void this.#commandController.handlePaintedLink(url),
		});
		this.ui.setInlineTopPane(this.#projectDocs);
		this.#commandCenter = new CommandCenter({
			focus: focused => this.ui.focusOverlayOr(focused ? this.#commandCenter : this.editor),
			docs: {
				available: () => this.#projectDocs.preview.available,
				active: () => this.#projectDocs.preview.active,
				scope: () => this.sessionManager.getCwd(),
				current: () => this.#projectDocs.currentPage,
				navigation: () => this.#projectDocs.navigation,
				open: (page, focus) => this.#projectDocs.openNavigationPage(page, focus),
				close: () => this.#projectDocs.close(),
			},
			requestRender: () => this.ui.requestRender(),
			openInventory: args => void this.#showCommandCenterInventory(args),
		});
		this.ui.setInlineSidePane(this.#commandCenter, this.editor, "left");

		this.imageDraft = new ImageDraft(this.editor, {
			autoResize: () => this.settings.get("images.autoResize"),
			showImages: () => this.settings.get("terminal.showImages"),
			changed: () => {
				this.pendingImages = this.imageDraft?.getImages() ?? [];
				this.ui.requestRender();
			},
			status: message => this.showStatus(message),
		});
		this.editor.setUseTerminalCursor(this.ui.getShowHardwareCursor());
		this.editor.setAutocompleteMaxVisible(settings.get("autocompleteMaxVisible"));
		this.editor.onAutocompleteCancel = () => {
			this.ui.requestRender(true);
		};
		this.editor.onAutocompleteUpdate = () => {
			this.ui.requestRender();
		};
		this.#syncEditorMaxHeight();
		this.editor.setHistoryScope(normalizePathForComparison(this.sessionManager.getCwd()));
		try {
			this.historyStorage = HistoryStorage.open();
			this.editor.setHistoryStorage(this.historyStorage);
		} catch (error) {
			logger.warn("History storage unavailable", { error: String(error) });
		}
		this.hookWidgetContainerAbove = new Container();
		this.hookWidgetContainerBelow = new Container();
		this.editorContainer = new Container();
		this.editorContainer.addChild(this.editor);
		this.statusLine = new StatusLineComponent(session);
		this.statusLine.setAutoCompactEnabled(session.autoCompactionEnabled);
		this.#resizeHandler = () => {
			this.#syncEditorMaxHeight();
			this.updateEditorTopBorder();
		};
		process.stdout.on("resize", this.#resizeHandler);

		const builtinCommands = getBuiltinSlashCommandDiscoveryCandidates(
			TenantSelectionController.for(this),
			NamespaceController.for(this),
			() => this.session.contextService?.getStatus(),
			() => Boolean(this.session.extensionRunner?.getCommand("chrome-diagnostics")),
			() => this.session.hasAuthenticatedXcContext(),
		);
		const builtinCommandNames = new Set(builtinCommands.map(c => c.name));
		const extensionCommands: SlashCommandDiscoveryCandidate[] = (
			this.session.extensionRunner?.getRegisteredCommandEntries(builtinCommandNames) ?? []
		).map(entry => ({
			name: entry.command.name,
			description: entry.command.description ?? "Extension command",
			getArgumentCompletions: entry.command.getArgumentCompletions,
			discovery: {
				behavior: "execution",
				provenance: entry.extensionLabel
					? `extension ${entry.extensionLabel} (${entry.extensionPath})`
					: `extension ${entry.extensionPath}`,
				scope: inferSlashCommandScope(entry.extensionPath, this.sessionManager.getCwd(), os.homedir()),
			},
		}));

		// Convert custom commands (TypeScript) to SlashCommand format
		const customCommands: SlashCommandDiscoveryCandidate[] = this.session.customCommands.map(loaded => {
			return {
				name: loaded.command.name,
				description: loaded.command.description,
				discovery: {
					behavior: "execution",
					provenance: `TypeScript command ${loaded.resolvedPath}`,
					scope: loaded.source === "bundled" ? "native" : loaded.source,
				},
			};
		});

		// Build skill commands from session.skills (if enabled)
		const skillCommandList: SlashCommandDiscoveryCandidate[] = [];
		if (settings.get("skills.enableSkillCommands")) {
			for (const skill of this.session.skills) {
				const commandName = `skill:${skill.name}`;
				this.skillCommands.set(commandName, skill.filePath);
				skillCommandList.push({
					name: commandName,
					description: skill.description,
					discovery: {
						behavior: "prompt expansion",
						provenance: `skill ${skill._source?.providerName ?? skill.source} (${skill.filePath})`,
						scope:
							skill._source?.level ??
							inferSlashCommandScope(skill.filePath, this.sessionManager.getCwd(), os.homedir()),
					},
				});
			}
		}

		// Add the session's discovered file commands when the editor is initialized.
		this.#pendingSlashCommands = [...builtinCommands, ...extensionCommands, ...customCommands, ...skillCommandList];

		this.#uiHelpers = new UiHelpers(this);
		this.#btwController = new BtwController(this);
		this.#extensionUiController = new ExtensionUiController(this);
		this.#eventController = new EventController(this);
		this.#commandController = new CommandController(this);
		this.#selectorController = new SelectorController(this);
		this.#inputController = new InputController(this);
		this.#observerRegistry = new SessionObserverRegistry();
	}

	#stopCloudstatus?: () => void;

	async init(startupContext?: StartupContextGuidance, inputReady?: Promise<void>): Promise<void> {
		if (this.isInitialized) return;

		this.#startupInputReady = inputReady;
		profileMark("init: start");
		this.#projectDocs.preview.start();
		logger.time("InteractiveMode.init:keybindings");
		this.keybindings = KeybindingsManager.create();

		this.#signalTeardown = createSessionTeardown({
			getDraftText: () => this.editor.getText(),
			beginDispose: () => this.session.beginDispose(),
			saveDraft: async () => {
				await this.#draftPersistence;
				await this.imageDraft.settled();
				await Promise.allSettled([...this.#imageSourceWrites]);
				let draft = this.imageDraft.snapshot();
				for (const input of [...this.#queuedImageDrafts].reverse())
					if (input.draft) draft = mergeImageDrafts(input.draft, draft);
				await this.sessionManager.saveDraftSnapshot(draft);
			},
			disposeSession: async () => {
				await Promise.all([this.#projectDocs.preview.dispose(), this.session.dispose()]);
			},
		});
		this.#cleanupUnsubscribe = postmortem.register("session-teardown", () => this.#signalTeardown!());

		this.#setSlashCommandState(this.session.slashCommands, this.sessionManager.getCwd());
		TenantSelectionController.for(this).refreshAvailability();
		const namespaces = NamespaceController.for(this);
		namespaces.refresh();
		profileMark("init: slash command state ready");

		const startupQuiet = settings.get("startup.quiet");
		const startup = this.chatContainer.startup;
		const readme = await loadStartupReadme(this.sessionManager.getCwd(), startupQuiet);

		for (const warning of this.session.configWarnings) {
			startup.addChild(new Text(theme.fg("warning", `Warning: ${warning}`), 1, 0));
			startup.addChild(new Spacer(1));
		}

		const modelState = () => this.#startupBannerState();
		this.#startupGuidance = new StartupGuidance(
			() => (this.editor.focused ? modelState() : undefined),
			startupContext,
			startupQuiet ? undefined : () => namespaces.guidance,
		);
		if (this.session.messages.some(message => message.role === "assistant")) this.finishStartupGuidance();
		if (!startupQuiet) {
			startup.addChild(new Spacer(1));
			startup.addChild(new WelcomeComponent(this.#version));
			startup.addChild(
				new StartupModelBanner(() => (this.#selectorController.modelSelectorOpen ? undefined : modelState())),
			);
			startup.addChild(this.#startupGuidance);
			startup.addChild(new Spacer(1));
			if (readme) {
				startup.addChild(readme);
				startup.addChild(new Spacer(1));
			}
		}

		this.ui.addChild(this.chatContainer);
		this.ui.setInlineViewport(
			this.chatContainer,
			() =>
				(this.editor.focused ||
					this.#artifactReader.focused ||
					this.#commandCenter.focused ||
					this.#projectDocs.focused) &&
				this.#composerOwnsInput(),
		);
		const focusChangingKeys = new Set<string>();
		this.ui.addInputListener(data => {
			if (this.#showExitFeedback) return { consume: true };
			const release = isKeyRelease(data);
			const repeat = isKeyRepeat(data);
			// parseKey omits releases. Recover the key only to retire a focus change.
			const key = parseKey(release ? data.replace(/:3(?=[u~ABCDHF]$)/u, ":1") : data);
			if (key && focusChangingKeys.has(key)) {
				if (!repeat) focusChangingKeys.delete(key);
				if (release || repeat) return { consume: true };
			}
			if (release || !this.#composerOwnsInput()) return;
			const reader = this.#artifactReader;
			const center = this.#commandCenter;
			const docs = this.#projectDocs;
			const overlay = this.ui.hasOverlay();
			if (
				(overlay && !reader.focused) ||
				(!this.editor.focused && !reader.focused && !center.focused && !docs.focused)
			)
				return;

			const fromCenter = center.focused && !overlay;
			const readerAvailable = reader.available();
			const changeFocus = (action: () => void) => {
				if (key) focusChangingKeys.add(key);
				action();
			};
			if (
				!repeat &&
				this.#inputController.handleSidePaneChord(
					data,
					action =>
						(action === "app.commandCenter.open" && !overlay) ||
						(action === "app.artifacts.composer" && (fromCenter || docs.focused)) ||
						(action === "app.docs.close" && docs.preview.active && !overlay) ||
						(action === "app.artifacts.resize" && docs.focused) ||
						(readerAvailable && action.startsWith("app.artifacts.")),
					action => {
						if (action === "app.commandCenter.open") changeFocus(() => center.open());
						else if (action === "app.artifacts.composer" && (fromCenter || docs.focused)) {
							changeFocus(() => this.ui.focusOverlayOr(this.editor));
						} else if (action === "app.docs.close") changeFocus(() => docs.close());
						else if (action === "app.artifacts.resize" && docs.focused) docs.beginResize();
						else reader.action(action);
					},
				)
			) {
				this.ui.requestRender();
				return { consume: true };
			}
			if (fromCenter) {
				if (!key) return;
				if (!repeat && key === "tab" && docs.preview.active) {
					changeFocus(() => this.ui.focusOverlayOr(docs));
					this.ui.requestRender();
					return { consume: true };
				}

				const close = matchesSelectorKey(data, "cancel");
				if (!repeat && (close || (key === "right" && !center.docsSelected))) {
					changeFocus(() => (close ? center.close() : this.ui.focusOverlayOr(this.editor)));
				} else {
					center.handleInput(data);
					if (!center.focused && key) focusChangingKeys.add(key);
				}
				this.ui.requestRender();
				return { consume: true };
			}
			if (docs.focused && !overlay) return;
			if (reader.focused) return;
			const keys = this.keybindings;
			const viewport = this.chatContainer;
			const composerEmpty = !this.editor.getText() && !this.pendingImages.length && !this.#modelSetupInProgress;
			let handled = matchesKey(data, "escape") && this.editor.clearMouseSelection();
			handled ||= viewport.handleSelectionKey(data);
			handled ||=
				viewport.handleLinkKey(data) || (keys.matches(data, "app.transcript.links") && viewport.focusLink());
			if (!handled && keys.matches(data, "app.transcript.find")) {
				viewport.openFind();
				handled = true;
			}
			handled ||=
				viewport.handleModeKey(data) ||
				(keys.matches(data, "app.transcript.select") && viewport.startSelection()) ||
				(keys.matches(data, "app.transcript.browse") && viewport.openBrowser()) ||
				(keys.matches(data, "app.transcript.copy") && viewport.openCopy()) ||
				(keys.matches(data, "app.transcript.activity") && viewport.focusActivity()) ||
				(keys.matches(data, "app.tools.expand") && viewport.toggleFocused()) ||
				viewport.navigate(data, composerEmpty);
			if (!handled && !repeat && composerEmpty && key === "left") {
				changeFocus(() => center.open());
				handled = true;
			}
			if (!handled) return;
			this.ui.requestRender();
			return { consume: true };
		});
		this.ui.addChild(this.pendingMessagesContainer);
		this.ui.addChild(this.statusContainer);
		this.ui.addChild(this.todoContainer);
		this.ui.addChild(this.btwContainer);
		this.ui.addChild(this.statusLine); // Only renders hook statuses (main status in editor border)
		this.ui.addChild(this.hookWidgetContainerAbove);
		this.ui.addChild({
			invalidate() {},
			render: width => (this.editor.focused ? this.#renderComposerModelSetup(width) : []),
		});
		this.ui.addChild(this.imageDraft);
		this.ui.addChild({
			invalidate() {},
			render: width => {
				if (!this.editor.focused) return [];
				const running = this.session.getAsyncJobSnapshot({ recentLimit: 0 })?.running ?? [];
				const line = backgroundJobsLine(running, width - 2);
				return line ? [` ${theme.fg("muted", line)}`] : [];
			},
		});
		this.ui.addChild(this.editorContainer);
		this.ui.addChild(this.hookWidgetContainerBelow);
		this.ui.setFocus(this.editor);

		this.#inputController.setupKeyHandlers();
		this.#inputController.setupEditorSubmitHandler();
		this.editor.onInput = data => !this.editor.inlineQuestion && this.#handleModelSetupInput(data);
		this.editor.onSubmitAttempt = () => {
			if (!this.#startupSubmitNotice) {
				this.#startupSubmitNotice = new Text(
					theme.fg("muted", "Startup is in progress. Press Enter when ready."),
					1,
					0,
				);
				this.statusContainer.addChild(this.#startupSubmitNotice);
				this.ui.requestRender();
			}
			return false;
		};

		// Wire observer registry to EventBus
		if (this.#eventBus) {
			this.#observerRegistry.subscribeToEventBus(this.#eventBus);
		}
		this.#observerRegistry.setMainSession(this.sessionManager.getSessionFile() ?? undefined);
		this.#observerRegistry.onChange(() => {
			this.statusLine.setSubagentCount(this.#observerRegistry.getActiveSubagentCount());
			this.ui.requestRender();
		});

		// Load initial todos
		await this.#loadTodoList();
		profileMark("init: loadTodoList done");

		if (this.editor.getText().length === 0) {
			try {
				const draft = await this.sessionManager.readDraftSnapshot();
				if (draft && this.editor.getText().length === 0) {
					this.imageDraft.restore(draft);
				}
			} catch (error) {
				logger.warn("Failed to restore session draft", {
					error: String(error),
				});
			}
		}

		if (ContextService.initialized) {
			const onAuthStatusChange = () => {
				this.updateEditorTopBorder();
				this.ui.requestRender();
			};
			const service = ContextService.instance;
			let activeGeneration = service.getStatus().activationGeneration;
			const onContextChange = () => {
				const generation = service.getStatus().activationGeneration;
				if (generation !== activeGeneration) {
					activeGeneration = generation;
					TenantSelectionController.for(this).refreshAvailability();
				}
				if (service.activeTarget) this.#startupGuidance?.retireContext();
				namespaces.refresh();
			};
			service.onAuthStatusChange(onAuthStatusChange);
			service.onContextChange(onContextChange);
			this.session.addDisposeHook(() => {
				service.offAuthStatusChange(onAuthStatusChange);
				service.offContextChange(onContextChange);
			});
		}

		// Start the UI
		const clearScreen = settings.get("startup.clearScreen");
		this.ui.start(clearScreen);
		profileMark("init: ui.start done");
		pushTerminalTitle();
		setSessionTerminalTitle(this.sessionManager.getSessionName(), this.sessionManager.getCwd());
		this.#syncEditorMaxHeight();
		this.isInitialized = true;
		if (this.settings.getStorage()) {
			const { startCloudstatusWatcher } = await import("../slash-commands/cloud-status");
			this.#stopCloudstatus = startCloudstatusWatcher(this);
		}

		// Initialize hooks with TUI-based UI context
		await this.initHooksAndCustomTools();
		profileMark("init: initHooksAndCustomTools done");

		// Restore mode from session (e.g. plan mode on resume)
		await this.#restoreModeFromSession();
		profileMark("init: restoreModeFromSession done");

		// Subscribe to agent events
		this.#subscribeToAgent();

		// Set up theme file watcher
		this.#unsubscribeTheme = onThemeChange(() => {
			this.ui.invalidate();
			this.updateEditorBorderColor();
			this.ui.requestRender();
		});

		// Subscribe to terminal dark/light appearance changes.
		// The terminal queries background color via OSC 11 at startup and on
		// Mode 2031 notifications, computing luminance to detect dark/light.
		this.ui.terminal.onAppearanceChange(mode => {
			onTerminalAppearanceChange(mode);
		});
		this.ui.terminal.onFocusChange?.(focused => this.session.setTerminalFocused(focused));

		// Set up git branch watcher
		this.statusLine.watchBranch(() => {
			this.updateEditorTopBorder();
			this.ui.requestRender();
		});

		this.statusLine.onStatusChanged(() => {
			this.updateEditorTopBorder();
			this.ui.requestRender();
		});

		if (this.#eventBus) {
			this.statusLine.watchCwd(this.#eventBus);
		}

		// Initial top border update
		this.updateEditorTopBorder();
	}

	#startupBannerState(): StartupModelState {
		const { family, familyDiscovering, familyProblem, familyAction } = this.session.getModelPickerStatus();
		if (family) {
			const { name, connection } = MODEL_FAMILIES[family];
			return { state: "ready", familyLabel: name, connection };
		}
		if (familyDiscovering) return { state: "discovering" };
		if (familyProblem) return { state: "recover", problem: familyProblem, action: familyAction ?? "/model" };
		return { state: "connect" };
	}

	#modelSetupAction(): "discovering" | "/model" | undefined {
		const { family, familyDiscovering, familyAction } = this.session.getModelPickerStatus();
		if (family) return;
		return familyDiscovering ? "discovering" : familyAction;
	}

	#canComposeSupportList(): boolean {
		const support = this.session.getPreparedTool("xcsh_support");
		return (
			!!support && kPrepareSupportList in support && this.session.contextService?.getStatus().isConfigured === true
		);
	}

	#renderComposerModelSetup(width: number): string[] {
		const action = this.#modelSetupAction();
		if (action === "discovering") return renderModelSetup(width, { state: "discovering" });
		if (this.#modelSetupInProgress) return wrapTextWithAnsi(theme.fg("muted", "Checking model setup…"), width);
		if (!action || !this.editor.getText().trim() || this.#canComposeSupportList()) return [];
		return wrapTextWithAnsi(
			theme.fg("muted", "Model setup required · Enter to reopen setup · Ctrl+D to quit"),
			width,
		);
	}

	#composerOwnsInput(): boolean {
		return !this.editor.inlineQuestion && !this.editor.isShowingAutocomplete();
	}

	#handleModelSetupInput(data: string): boolean {
		const enter = matchesKey(data, "enter");
		const action = this.#modelSetupAction();
		if (action || this.#modelSetupInProgress) {
			if (!this.#modelSetupInProgress && action !== "discovering" && !matchesKey(data, "ctrl+d")) {
				const draft = this.editor.getText().trimStart();
				const startsCommand =
					matchesKey(data, "/") ||
					data
						.replace(/^\x1b\[200~/u, "")
						.trimStart()
						.startsWith("/");
				const slash = draft.startsWith("/") || (!draft && startsCommand);
				if (slash || (this.#canComposeSupportList() && (!enter || draft))) return enter && isKeyRepeat(data);
			}
			this.#requireFreshEnter = true;
			if (this.editor.isHandlingPaste(data) || isKeyRelease(data) || isKeyRepeat(data)) return true;
			if (matchesKey(data, "ctrl+d")) this.handleCtrlD();
			else if (enter) this.#openModelSetup();
			return true;
		}
		if (enter && this.#requireFreshEnter) {
			if (isKeyRepeat(data)) return true;
			if (!isKeyRelease(data)) this.#requireFreshEnter = false;
		}
		return false;
	}

	#openModelSetup(): void {
		const action = this.#modelSetupAction();
		if (
			!action ||
			action === "discovering" ||
			!this.#acceptingInput ||
			!this.isInitialized ||
			this.session.isDisposing ||
			this.#modelSetupInProgress ||
			this.#selectorController.modelSelectorOpen ||
			!this.editor.focused ||
			this.ui.hasOverlay()
		)
			return;
		this.#modelSetupInProgress = true;
		this.#requireFreshEnter = true;
		const finish = () => {
			this.#modelSetupInProgress = false;
			this.ui.requestRender();
		};
		void this.#selectorController.showModelSetup(finish).catch(error => {
			finish();
			if (!this.session.isDisposing) this.showError(String(error));
		});
	}

	async #finishStartupModelSetup(): Promise<void> {
		await this.#startupInputReady;
		const { session } = this;
		if (!this.isInitialized || session.isDisposing) return;
		const action = this.#modelSetupAction();
		if (action === "discovering") await session.initializeModelFamily();
		else if (!action) await (session.startupModelReady ?? session.modelRegistry.awaitBackgroundRefresh());
		if (!this.isInitialized || session.isDisposing) return;
		this.#openModelSetup();
		this.ui.requestRender();
	}

	getModelPromptBlock(): string | undefined {
		return modelPromptBlock(this.#startupBannerState());
	}

	finishStartupGuidance(): void {
		this.#startupGuidance?.finishStartup();
	}

	watchStartupContextValidation(validation: Promise<TokenValidationResult> | undefined): void {
		if (!validation) return;
		const service = ContextService.instance;
		const generation = service.getStatus().activationGeneration;
		void validation.then(() => {
			if (this.session.isDisposing || service.getStatus().activationGeneration !== generation) return;
			this.updateEditorTopBorder();
			this.ui.requestRender();
		});
	}

	async restoreStartupContext(): Promise<void> {
		if (!ContextService.initialized) return;
		const service = ContextService.instance;
		const cwd = this.sessionManager.getCwd();
		let unavailableProfile: string | undefined;
		const restored = await activateInteractiveStartupContext(service, cwd, {
			restored: this.sessionManager.buildSessionContext(),
			onUnavailable: name => {
				unavailableProfile = name;
			},
		});
		this.#startupGuidance?.setContext(
			StartupContextGuidance.create(service, { unavailable: !restored, unavailableProfile }),
		);
		this.watchStartupContextValidation(
			validateInteractiveStartupContext(service, undefined, () => this.session.isDisposing),
		);
		this.updateEditorTopBorder();
		await this.session.refreshBaseSystemPrompt();
		NamespaceController.for(this).refresh();
		if (this.session.messages.some(message => message.role === "assistant")) this.finishStartupGuidance();
		this.ui.requestRender();
	}

	/** Reload slash commands and autocomplete for the provided working directory. */
	async refreshSlashCommandState(
		cwd?: string,
		options?: { reloadExtensions?: boolean; requiredPluginPath?: string },
	): Promise<void> {
		const basePath = cwd ?? this.sessionManager.getCwd();
		const runner = this.session.extensionRunner;
		let pluginReloadError: string | undefined;
		if (options?.reloadExtensions && runner) {
			const result = await discoverAndLoadExtensions(
				[],
				basePath,
				undefined,
				[],
				undefined,
				runner.getExtensionOwners(),
			);
			await runner.reloadExtensions(result.extensions, result.runtime);
			await this.session.refreshExtensionTools();
			for (const error of result.errors) {
				logger.warn("Plugin extension reload skipped an extension", error);
				if (options.requiredPluginPath && pathIsWithin(options.requiredPluginPath, error.path))
					pluginReloadError ??= error.error;
			}
		}
		const fileCommands = await loadSlashCommands({ cwd: basePath });
		this.session.setSlashCommands(fileCommands);
		this.#setSlashCommandState(fileCommands, basePath);
		if (pluginReloadError) throw new Error(pluginReloadError);
	}

	#setSlashCommandState(fileCommands: readonly FileSlashCommand[], basePath: string): void {
		this.fileSlashCommands = new Set(fileCommands.map(cmd => cmd.name));
		const fileSlashCommands: SlashCommandDiscoveryCandidate[] = fileCommands.map(cmd => ({
			name: cmd.name,
			description: cmd.description,
			discovery: {
				behavior: "prompt expansion",
				provenance: cmd._source
					? `${cmd._source.providerName} prompt (${cmd._source.path})`
					: `prompt ${cmd.source}`,
				scope: cmd._source?.level ?? "path",
				shadowed: cmd.shadowedSources,
			},
		}));
		const commands = resolveSlashCommandDiscovery([...this.#pendingSlashCommands, ...fileSlashCommands]);
		const autocompleteProvider = this.#inputController.createAutocompleteProvider(commands, basePath);
		this.editor.setAutocompleteProvider(autocompleteProvider);
	}

	async getUserInput(): Promise<SubmittedUserInput> {
		const { promise, resolve } = Promise.withResolvers<SubmittedUserInput>();
		this.onInputCallback = input => {
			this.onInputCallback = undefined;
			resolve(input);
		};
		if (!this.#acceptingInput) {
			this.#acceptingInput = true;
			this.editor.onSubmitAttempt = undefined;
			if (this.#startupSubmitNotice) {
				this.statusContainer.removeChild(this.#startupSubmitNotice);
				this.#startupSubmitNotice = undefined;
				this.ui.requestRender();
			}
			// Herdr announces idle from session_start. The input callback is already installed.
			void this.session.extensionRunner?.emit({ type: "session_start" });
			void this.#finishStartupModelSetup().catch(error => {
				if (!this.session.isDisposing) this.showError(String(error));
			});
		}
		return promise;
	}

	startPendingSubmission(input: {
		text: string;
		userTaskText?: string;
		images?: ImageContent[];
		responseMedia?: SubmittedUserInput["responseMedia"];
		draft?: ImageDraftSnapshot;
		imageModels?: Record<string, string>;
	}): SubmittedUserInput {
		const submission: SubmittedUserInput = {
			text: input.text,
			...(input.userTaskText !== undefined ? { userTaskText: input.userTaskText } : {}),
			images: input.images,
			responseMedia: input.responseMedia,
			draft: input.draft,
			imageModels: input.imageModels,
			cancelled: false,
			started: false,
			inspectionTimestamp: Date.now(),
		};
		this.#pendingSubmittedInput = submission;
		this.#imageOwners.set(submission, this.sessionManager.getSessionId());
		this.optimisticUserMessageSignature = `${submission.text}\u0000${submission.images?.length ?? 0}`;
		this.addMessageToChat({
			role: "user",
			content: [{ type: "text", text: submission.text }, ...submittedImageDisplaySources(submission)],
			attribution: "user",
			timestamp: submission.inspectionTimestamp!,
		});
		if (!input.draft) this.editor.setText("");
		this.ensureLoadingAnimation();
		this.ui.requestRender();
		return submission;
	}

	cancelPendingSubmission(): boolean {
		const submission = this.#pendingSubmittedInput;
		if (!submission || submission.started) {
			return false;
		}

		submission.cancelled = true;
		this.#pendingSubmittedInput = undefined;
		this.optimisticUserMessageSignature = undefined;
		this.#pendingWorkingMessage = undefined;
		if (this.loadingAnimation) {
			this.loadingAnimation.stop();
			this.loadingAnimation = undefined;
			this.statusContainer.clear();
		}
		this.pendingImages = submission.images ? [...submission.images] : [];
		this.rebuildChatFromMessages();
		if (submission.draft) void this.restoreFailedSubmission(submission);
		else this.editor.setText(submission.text);
		this.updateEditorBorderColor();
		this.ui.requestRender();
		return true;
	}

	markPendingSubmissionStarted(input: SubmittedUserInput): boolean {
		if (this.#pendingSubmittedInput !== input || input.cancelled) {
			return false;
		}
		input.started = true;
		return true;
	}

	#saveRemainingDraft(): void {
		const manager = this.sessionManager;
		const owner = manager.getSessionId();
		const save = this.#draftPersistence.then(async () => {
			await this.imageDraft.settled();
			if (this.sessionManager !== manager || manager.getSessionId() !== owner) return;
			let draft = this.imageDraft.snapshot();
			for (const input of [...this.#queuedImageDrafts].reverse())
				if (!input.accepted && input.draft) draft = mergeImageDrafts(input.draft, draft);
			await manager.saveDraftSnapshot(draft);
		});
		this.#draftPersistence = save.catch(error => this.showError(String(error)));
	}

	markPendingSubmissionAccepted(message?: Message): void {
		if (this.#pendingSubmittedInput) {
			this.#pendingSubmittedInput.accepted = true;
			this.#pendingSubmittedInput.acceptedTimestamp = message?.timestamp;
			this.#saveRemainingDraft();
			void this.saveSubmittedImageSources(this.#pendingSubmittedInput).catch(error => this.showError(String(error)));
		}
	}

	async restoreFailedSubmission(input: SubmittedUserInput): Promise<void> {
		if (!input.accepted && input.draft) {
			await this.imageDraft.settled();
			this.imageDraft.restore(mergeImageDrafts(input.draft, this.imageDraft.snapshot()));
			this.optimisticUserMessageSignature = undefined;
			this.rebuildChatFromMessages();
			this.ui.requestRender();
		}
	}

	registerQueuedImageDraft(input: SubmittedUserInput): void {
		if (!input.draft?.attachments.length) return;
		this.#imageOwners.set(input, this.sessionManager.getSessionId());
		this.#queuedImageDrafts.push(input);
	}

	removeQueuedImageDraft(input: SubmittedUserInput): void {
		this.#queuedImageDrafts = this.#queuedImageDrafts.filter(entry => entry !== input);
	}

	takeQueuedImageDrafts(): ImageDraftSnapshot[] {
		const drafts = this.#queuedImageDrafts.filter(input => !input.accepted).map(input => input.draft!);
		this.#queuedImageDrafts = [];
		return drafts;
	}

	acceptQueuedImageDrafts(message: Message): void {
		let accepted = false;
		if (message.role !== "user" || typeof message.content === "string") return;
		const remaining = message.content
			.filter((part): part is ImageContent => part.type === "image")
			.map((image, index) => ({ hash: imageHash(image), index }));
		for (const input of [...this.#queuedImageDrafts]) {
			if (this.#imageOwners.get(input) !== this.sessionManager.getSessionId()) continue;
			const hashes = (input.images ?? []).map(imageHash);
			const available = [...remaining];
			const indices: number[] = [];
			if (
				!hashes.length ||
				!hashes.every(hash => {
					const index = available.findIndex(image => image.hash === hash);
					if (index < 0) return false;
					indices.push(available.splice(index, 1)[0]!.index);
					return true;
				})
			)
				continue;
			input.accepted = true;
			accepted = true;
			input.acceptedTimestamp = message.timestamp;
			input.acceptedImageIndices = indices;
			this.removeQueuedImageDraft(input);
			for (const index of indices)
				remaining.splice(
					remaining.findIndex(image => image.index === index),
					1,
				);
			void this.saveSubmittedImageSources(input).catch(error => this.showError(String(error)));
		}
		if (accepted) this.#saveRemainingDraft();
	}

	async saveSubmittedImageSources(input: SubmittedUserInput): Promise<void> {
		if (!input.accepted || !input.draft?.attachments.length) return;
		const existing = this.#imageSourceInputs.get(input);
		if (existing) return existing;
		const owner = this.#imageOwners.get(input) ?? this.sessionManager.getSessionId();
		if (owner !== this.sessionManager.getSessionId()) throw new Error("Image source session changed");
		const draft = input.draft;
		const records = submittedImageSourceRecords(input);
		if (!records.length) return;
		const sources: Record<string, ImageContent> = {};
		for (const attachment of draft.attachments)
			if (records.some(record => record.id === attachment.id))
				sources[attachment.source] = draft.sources[attachment.source]!;
		const write = this.sessionManager.recordImageSources(records, sources, {
			messageTimestamp: input.acceptedTimestamp,
			optimisticTimestamp: input.inspectionTimestamp,
		});
		this.#imageSourceInputs.set(input, write);
		this.#imageSourceWrites.add(write);
		void write.then(
			() => this.#imageSourceWrites.delete(write),
			() => {
				this.#imageSourceWrites.delete(write);
				this.#imageSourceInputs.delete(input);
			},
		);
		await write;
	}

	finishPendingSubmission(input: SubmittedUserInput): void {
		if (this.#pendingSubmittedInput === input) {
			this.#pendingSubmittedInput = undefined;
			this.#pendingWorkingMessage = undefined;
			if (this.loadingAnimation) {
				this.loadingAnimation.stop();
				this.loadingAnimation = undefined;
				this.statusContainer.clear();
			}
		}
	}

	#computeEditorMaxHeight(): number {
		const rows = this.ui.terminal.rows;
		const terminalRows = Number.isFinite(rows) && rows > 0 ? rows : EDITOR_FALLBACK_ROWS;
		const maxHeight = terminalRows - EDITOR_RESERVED_ROWS;
		return Math.max(EDITOR_MAX_HEIGHT_MIN, Math.min(EDITOR_MAX_HEIGHT_MAX, maxHeight));
	}

	#syncEditorMaxHeight(): void {
		this.editor.setMaxHeight(this.#computeEditorMaxHeight());
		this.editor.setViewportRows(this.ui.terminal.rows);
	}

	updateEditorBorderColor(): void {
		if (this.isBashMode) {
			this.editor.borderColor = theme.getBashModeBorderColor();
		} else if (this.isPythonMode) {
			this.editor.borderColor = theme.getPythonModeBorderColor();
		} else {
			this.editor.borderColor = (str: string) => theme.fg("border", str);
		}
		this.updateEditorTopBorder();
		this.ui.requestRender();
	}

	updateEditorTopBorder(): void {
		if (this.#showExitFeedback) {
			const content = theme.fg("text", " Exiting… ");
			this.editor.setTopBorder({ content, width: visibleWidth(content) });
			return;
		}
		let availableWidth = this.editor.getTopBorderAvailableWidth(this.ui.terminal.columns);
		let topBorder = this.statusLine.getTopBorder(availableWidth);
		this.editor.setTopBorder(width => {
			if (width !== availableWidth) {
				availableWidth = width;
				topBorder = this.statusLine.getTopBorder(width);
			}
			return topBorder;
		});
	}

	rebuildChatFromMessages(): void {
		this.chatContainer.clear();
		const context = this.session.buildDisplaySessionContext();
		this.renderSessionContext(context);
	}

	#formatTodoLine(todo: TodoItem, prefix: string): string {
		const checkbox = theme.checkbox;
		switch (todo.status) {
			case "completed":
				return theme.fg("success", `${prefix}${checkbox.checked} ${chalk.strikethrough(todo.content)}`);
			case "in_progress": {
				const main = theme.fg("contentAccent", `${prefix}${checkbox.unchecked} ${todo.content}`);
				if (!todo.details) return main;
				const detailLines = todo.details.split("\n").map(line => theme.fg("dim", `${prefix}  ${line}`));
				return [main, ...detailLines].join("\n");
			}
			case "abandoned":
				return theme.fg("error", `${prefix}${checkbox.unchecked} ${chalk.strikethrough(todo.content)}`);
			default:
				return theme.fg("dim", `${prefix}${checkbox.unchecked} ${todo.content}`);
		}
	}

	#getActivePhase(phases: TodoPhase[]): TodoPhase | undefined {
		const nonEmpty = phases.filter(phase => phase.tasks.length > 0);
		const active = nonEmpty.find(phase =>
			phase.tasks.some(task => task.status === "pending" || task.status === "in_progress"),
		);
		return active ?? nonEmpty[nonEmpty.length - 1];
	}

	#renderTodoList(): void {
		this.todoContainer.clear();
		if (!settings.get("todo.verbose")) {
			return;
		}
		const phases = this.todoPhases.filter(phase => phase.tasks.length > 0);
		if (phases.length === 0) {
			return;
		}

		const indent = "  ";
		const hook = theme.tree.hook;
		const lines = ["", indent + theme.bold(theme.fg("contentAccent", "Todos"))];

		if (!this.todoExpanded) {
			const activePhase = this.#getActivePhase(phases);
			if (!activePhase) return;
			lines.push(`${indent}${theme.fg("contentAccent", `${hook} ${activePhase.name}`)}`);
			const visibleTasks = activePhase.tasks.slice(0, 5);
			visibleTasks.forEach((todo, index) => {
				const prefix = `${indent}${index === 0 ? hook : " "} `;
				lines.push(this.#formatTodoLine(todo, prefix));
			});
			if (visibleTasks.length < activePhase.tasks.length) {
				const remaining = activePhase.tasks.length - visibleTasks.length;
				lines.push(theme.fg("muted", `${indent}  ${hook} +${remaining} more`));
			}
			this.todoContainer.addChild(new Text(lines.join("\n"), 1, 0));
			return;
		}

		for (const phase of phases) {
			lines.push(`${indent}${theme.fg("contentAccent", `${hook} ${phase.name}`)}`);
			phase.tasks.forEach((todo, index) => {
				const prefix = `${indent}${index === 0 ? hook : " "} `;
				lines.push(this.#formatTodoLine(todo, prefix));
			});
		}

		this.todoContainer.addChild(new Text(lines.join("\n"), 1, 0));
	}

	async #loadTodoList(): Promise<void> {
		this.todoPhases = this.session.getTodoPhases();
		this.#renderTodoList();
	}

	#updatePlanModeStatus(): void {
		const status =
			this.planModeEnabled || this.planModePaused
				? {
						enabled: this.planModeEnabled,
						paused: this.planModePaused,
						reviewDeferred: this.#pendingPlanReview?.state === "deferred",
					}
				: undefined;
		this.statusLine.setPlanModeStatus(status);
		this.updateEditorTopBorder();
		this.ui.requestRender();
	}

	async #applyPlanModeModel(): Promise<void> {
		try {
			await this.session.applyPlanModeModel();
		} catch (error) {
			this.showWarning(`Failed to switch to plan model: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	syncPlanModeFromSession(): void {
		const mode = this.sessionManager.buildSessionContext().mode;
		this.planModeEnabled = mode === "plan";
		this.planModePaused = mode === "plan_paused";
		if (this.#pendingPlanReview && !this.session.isPlanReviewAvailable(this.#pendingPlanReview.id))
			this.#pendingPlanReview = undefined;
		this.#planModeHasEntered = this.sessionManager
			.getBranch()
			.some(entry => entry.type === "mode_change" && entry.mode === "plan");
		this.#updatePlanModeStatus();
	}

	#canShowPlanReview(): boolean {
		return (
			this.editorContainer.children.length === 1 &&
			this.editorContainer.children[0] === this.editor &&
			this.editor.focused &&
			!this.editor.inlineQuestion &&
			!this.editor.isShowingAutocomplete() &&
			!this.ui.hasOverlay() &&
			!this.editor.getText().trim() &&
			!this.pendingImages.length &&
			!this.compactionQueuedMessages.length &&
			!(this.#pendingSubmittedInput && !this.#pendingSubmittedInput.accepted)
		);
	}

	offerPlanReview(planId: string): boolean {
		if (!this.session.isPlanReviewAvailable(planId)) return false;
		if (this.#pendingPlanReview?.id === planId && this.#pendingPlanReview.state !== "deferred") return true;
		const review: PendingPlanReview = {
			id: planId,
			state: this.#canShowPlanReview() ? "opening" : "deferred",
		};
		this.#pendingPlanReview = review;
		this.#updatePlanModeStatus();
		if (review.state === "deferred") return false;

		void this.#extensionUiController
			.showHookCustom<PlanAction | undefined>(
				(tui, _theme, _keys, done) => {
					const context = this.session.getContextUsage();
					const unsubscribe = this.session.subscribe(event => {
						if ((event.type === "plan_resolved" && event.planId === planId) || event.type === "agent_start")
							done(undefined);
					});
					return new PlanReviewComponent(tui, context, done, unsubscribe);
				},
				{
					beforeMount: done => {
						const available = this.session.isPlanReviewAvailable(planId);
						if (this.#pendingPlanReview === review) {
							if (!available) this.#pendingPlanReview = undefined;
							else review.state = this.#canShowPlanReview() ? "open" : "deferred";
							this.#updatePlanModeStatus();
						}
						if (review.state !== "open") done(undefined);
					},
				},
			)
			.then(async action => {
				if (review.state !== "open") return;
				if (this.#pendingPlanReview === review) this.#pendingPlanReview = undefined;
				if (action) await this.session.decidePlan(planId, action);
				else this.session.dismissPlanReview(planId);
			})
			.catch(error => {
				if (this.#pendingPlanReview === review) {
					review.state = "deferred";
					this.syncPlanModeFromSession();
				}
				this.showError(String(error));
			});
		return true;
	}

	async #restoreModeFromSession(): Promise<void> {
		this.syncPlanModeFromSession();
		if (this.planModeEnabled) await this.#applyPlanModeModel();
	}

	async #enterPlanMode(options?: { preserveModel?: boolean }): Promise<void> {
		if (this.session.getPlanModeState()?.enabled) return;

		await this.session.setPlanModeState({
			enabled: true,
			workflow: "parallel",
			reentry: this.#planModeHasEntered,
		});
		if (this.session.isStreaming) await this.session.sendPlanModeContext({ deliverAs: "steer" });
		if (!options?.preserveModel) await this.#applyPlanModeModel();
		this.sessionManager.appendModeChange("plan");
		this.syncPlanModeFromSession();
	}

	async #exitPlanMode(): Promise<void> {
		if (!this.session.getPlanModeState()?.enabled && !this.planModePaused) return;
		await this.session.leavePlanMode();
		this.syncPlanModeFromSession();
	}

	#enqueuePlanTransition(operation: () => Promise<void>): Promise<void> {
		const transition = this.#planTransition.then(operation);
		this.#planTransition = transition.catch(() => undefined);
		return transition;
	}

	async handlePlanModeCommand(initialPrompt?: string): Promise<void> {
		const warnIfBusy = () => {
			if (!this.session.isStreaming && !this.session.isSessionChanging) return false;
			this.showWarning("Wait for the current turn to finish before using /plan.");
			return true;
		};
		if (warnIfBusy()) return;
		await this.#enqueuePlanTransition(async () => {
			if (warnIfBusy()) return;
			if (!initialPrompt?.trim() && this.#pendingPlanReview && this.offerPlanReview(this.#pendingPlanReview.id))
				return;
			await this.#enterPlanMode();
			if (initialPrompt?.trim()) await this.session.prompt(initialPrompt);
		});
	}

	async togglePlanMode(): Promise<void> {
		await this.#enqueuePlanTransition(async () => {
			if (this.session.isStreaming || this.session.isSessionChanging) return;
			if (this.session.getPlanModeState()?.enabled) await this.#exitPlanMode();
			else await this.#enterPlanMode();
		});
	}

	getRemoteCollaborationMode(): "plan" | "default" {
		return this.planModeEnabled ? "plan" : "default";
	}

	async setRemoteCollaborationMode(mode: "plan" | "default"): Promise<void> {
		await this.#enqueuePlanTransition(async () => {
			if (mode === "plan") await this.#enterPlanMode({ preserveModel: true });
			else await this.#exitPlanMode();
		});
	}

	async #showCommandCenterInventory(args: string): Promise<void> {
		if (this.#commandCenterInventoryPending || this.session.isDisposing) return;
		if (this.session.isStreaming) return this.showWarning("Wait for the current turn to finish.");
		const selection = parseInventoryPath(args);
		if (!selection?.route) return this.showError("The Command Center inventory route is unavailable.");
		const sessionId = this.sessionManager.getSessionId();
		this.#commandCenterInventoryPending = true;
		try {
			this.ui.focusOverlayOr(this.editor);
			this.chatContainer.follow();
			await this.session.showInventory(inventoryQueryForOptions(selection.route, selection));
		} catch {
			if (!this.session.isDisposing && this.sessionManager.getSessionId() === sessionId)
				this.showError("Unable to open the inventory.");
		} finally {
			this.#commandCenterInventoryPending = false;
		}
	}

	openProjectDocs(page?: string) {
		if (!page) {
			this.#projectDocs.open();
			return;
		}
		return this.#projectDocs.preview.present(page);
	}

	closeProjectDocs(): void {
		this.#projectDocs.close();
	}

	showTenantOverview(selectedSite?: VirtualSiteReference, loaded?: TenantOverview): void {
		const service = ContextService.initialized ? ContextService.instance : undefined;
		const activation = service?.getStatus();
		if (!service || activation?.credentialSource !== "context") {
			this.showStatus("Choose an F5 XC profile with /login first.");
			return;
		}
		const execution = captureNextContextExecution(this.settings);
		if (
			execution.authority !== "context" ||
			!execution.environment[XCSH_API_URL] ||
			!execution.environment[XCSH_API_TOKEN]
		) {
			this.showStatus("Tenant Overview is unavailable for the active profile.");
			return;
		}
		this.#clearTenantOverview?.();
		const generation = activation.activationGeneration;
		const sessionId = this.sessionManager.getSessionId();
		const controller = new AbortController();
		const overview = loaded ?? new TenantOverview(execution, controller.signal);
		const details = new TenantOverviewComponent(
			overview,
			() => this.settings.get("terminal.showImages"),
			activation.activeContextSelector,
		);
		const siteAction = (site: VirtualSiteReference, inventory?: PublicIpInventory) => {
			const label = `Virtual site ${site.namespace}/${site.name}`;
			return {
				column: "virtualSite",
				label,
				open: () => {
					if (!current()) return;
					const actions = new Map<string, () => void>();
					const previewId = crypto.randomUUID();
					const mode = execution.delegatedTenant ? "managed_support" : "direct";
					const linkReference = (kind: string, namespace: string, name: string) => {
						if (!namedInventoryQuery(kind, namespace, name, mode)) return;
						const href = `xcsh-inventory:${previewId}/${kind}/${namespace}/${name}`;
						if (!actions.has(href)) {
							const args = `get ${kind} ${namespace}/${name}`;
							actions.set(href, () => {
								void import("../slash-commands/inventory")
									.then(async ({ handleInventoryCommand }) => {
										if (!current()) return;
										this.chatContainer.follow();
										await handleInventoryCommand(args, this, controller.signal);
									})
									.catch(() => {
										if (current()) this.showError("Unable to open the named inventory resource.");
									});
							});
						}
						return href;
					};
					this.#artifactReader.openPreview(
						label,
						label,
						(signal, publish) =>
							overview.readSite(site, inventory, AbortSignal.any([signal, controller.signal]), {
								publish,
								linkReference,
								generate: (facts, signal) => generateVirtualSiteDescription(this.session, facts, signal),
							}),
						{ format: "markdown", actions },
					);
				},
			};
		};
		const publicIps = new InventoryCardComponent(
			{
				id: crypto.randomUUID(),
				version: 1,
				title: "Public IP Addresses",
				link: overview.consoleLinks.publicIps,
				breadcrumbs: [],
				scope: overview.tenant,
				tenant: overview.tenant,
				query: { namespace: "", routeId: ADMIN_PUBLIC_IP_ROUTE, columns: [], filters: {} },
				rows: [],
				matched: 0,
				examined: 0,
				unclassified: 0,
				incomplete: false,
				state: "coverage",
				note: "Loading",
			},
			{
				resourceLinks: false,
				rowAction: index => {
					const inventory = publicIpInventory;
					const site = inventory?.sites[index];
					return site && siteAction(site, inventory);
				},
			},
		);
		let publicIpInventory: PublicIpInventory | undefined;
		const current = () =>
			!controller.signal.aborted &&
			this.sessionManager.getSessionId() === sessionId &&
			service.getStatus().activationGeneration === generation;
		const onContextChange = () => {
			if (!current()) this.#clearTenantOverview?.();
		};
		this.#clearTenantOverview = () => {
			this.#clearTenantOverview = undefined;
			service.offContextChange(onContextChange);
			controller.abort();
			details.dispose();
			this.#artifactReader.closePreviews();
			this.chatContainer.removeChild(details);
			this.chatContainer.removeChild(publicIps);
		};
		service.onContextChange(onContextChange);
		if (selectedSite) siteAction(selectedSite).open();
		this.chatContainer.addChild(details);
		this.chatContainer.addChild(publicIps);
		this.chatContainer.showFrom(details, 1);
		this.ui.requestRender();
		void overview.tenantId().then(id => {
			if (!current()) return;
			details.tenantId = id;
			details.identityLoading = false;
			this.ui.requestRender();
		});
		overview.load(update => {
			if (!current()) return;
			details.update(update);
			if (update.section === "publicIps") {
				if ("value" in update.result) {
					publicIps.card = update.result.value.card;
					publicIpInventory = update.result.value;
				} else publicIps.card = { ...publicIps.card, note: update.result.status };
			}
			this.ui.requestRender();
		});
	}

	async openRegionalEdgeMap(request: RegionalEdgeMapRequest): Promise<void> {
		if (!this.session.getPreparedTool(MAP_TOOL_NAME)) {
			this.showError("Map is unavailable in this session.");
			return;
		}
		try {
			await this.showHookCustom<void>((_ui, _theme, _keys, done) => createRegionalEdgePanel(this, request, done), {
				overlay: true,
				fullscreen: true,
			});
		} catch (error) {
			this.showError(error instanceof Error ? error.message : "Could not open the Regional Edge map.");
		}
	}

	stop(): void {
		this.#unsubscribeTheme?.();
		this.#unsubscribeTheme = undefined;
		this.#stopCloudstatus?.();
		this.#stopCloudstatus = undefined;
		this.#clearTenantOverview?.();
		this.#artifactReader.reset();
		void this.#projectDocs.preview
			.dispose()
			.catch(error => logger.warn("Docs preview cleanup failed", { error: String(error) }));
		this.#inputController.dispose();
		TenantSelectionController.for(this).dispose();
		NamespaceController.for(this).dispose();
		this.#stopRemoteBridge?.();
		this.#stopRemoteBridge = undefined;
		if (this.loadingAnimation) {
			this.loadingAnimation.stop();
			this.loadingAnimation = undefined;
		}
		this.#cleanupMicAnimation();
		if (this.#sttController) {
			this.#sttController.dispose();
			this.#sttController = undefined;
		}
		this.#extensionUiController.clearExtensionTerminalInputListeners();
		this.#extensionUiController.clearHookWidgets();
		for (const unsubscribe of this.#eventBusUnsubscribers) {
			unsubscribe();
		}
		this.#eventBusUnsubscribers = [];
		this.#observerRegistry.dispose();
		this.#eventController.dispose();
		this.statusLine.dispose();
		this.historyStorage?.close();
		this.historyStorage = undefined;
		if (this.#resizeHandler) {
			process.stdout.removeListener("resize", this.#resizeHandler);
			this.#resizeHandler = undefined;
		}
		if (this.unsubscribe) {
			this.unsubscribe();
		}
		if (this.#cleanupUnsubscribe) {
			this.#cleanupUnsubscribe();
		}
		if (this.isInitialized) {
			this.ui.stop();
			this.isInitialized = false;
		}
	}

	/** Defer teardown outside the requesting extension callback, including while idle. */
	requestShutdown(): void {
		if (this.shutdownRequested || this.#isShuttingDown) return;
		this.shutdownRequested = true;
		setImmediate(() => {
			void this.checkShutdownRequested().catch(error => {
				logger.error("Interactive extension shutdown failed", { error: String(error) });
			});
		});
	}

	async shutdown(exit?: { submittedDraft?: ImageDraftSnapshot }): Promise<void> {
		if (this.#isShuttingDown) return;
		this.#isShuttingDown = true;
		this.editor.onSubmitAttempt = () => false;
		const wasBackgrounded = this.isBackgrounded;

		if (exit && !wasBackgrounded && this.isInitialized) {
			this.#showExitFeedback = true;
			this.updateEditorTopBorder();
			this.ui.requestRender();
			// TUI renders on the next tick. Write the frame before starting teardown.
			await new Promise<void>(resolve => process.nextTick(resolve));
		}

		this.#btwController.dispose();

		// A POSIX shell stops background process groups that write terminal
		// control sequences. Background mode already restored/stopped the TUI
		// and cleared its submitted command before SIGTSTP. Dispose the session
		// directly, then finish headlessly instead of entering foreground-only
		// draft, drain, title, and prompt restoration paths.
		if (wasBackgrounded) {
			this.session.beginDispose();
			await this.session.dispose();
			this.stop();
			suppressTerminalRestoreForBackgroundShutdown();
			await postmortem.quit(0);
			return;
		}

		let exitSummary = "";
		let failure: string | undefined;
		try {
			const prepare = exit
				? async () => {
						await settleWorkBeforeExit(this.session);
						if (exit.submittedDraft?.attachments.length) {
							await this.imageDraft.settled();
							this.imageDraft.restore(
								mergeImageDrafts(attachmentsOnlyDraft(exit.submittedDraft), this.imageDraft.snapshot()),
							);
						}
						if (this.sessionManager.hasConversation()) await this.sessionManager.ensureOnDisk();
					}
				: undefined;
			await (this.#signalTeardown?.(prepare) ?? this.session.dispose());
			if (exit) {
				const { getSessionExitSummary } = await import("../cli/session-resume");
				exitSummary = await getSessionExitSummary(this.sessionManager);
			}
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}

		try {
			if (this.isInitialized) {
				if (this.loadingAnimation) {
					this.loadingAnimation.stop();
					this.loadingAnimation = undefined;
				}
				this.statusContainer.clear();
				this.editor.setText("");
				this.ui.requestRender();
			}

			// Let the last render finish and drain in-flight Kitty key release events.
			await new Promise(resolve => process.nextTick(resolve));
			await this.ui.terminal.drainInput(1000);
		} finally {
			popTerminalTitle();
			this.stop();
		}

		// Complete terminal and process cleanup before writing the shell-visible summary.
		if (exit) await postmortem.cleanup();
		// Erase the editor frame before returning to the shell.
		process.stderr.write(exit ? "\x1b[3A\x1b[0J" : "\x1b[3A\x1b[0J\x1b[32m❯\x1b[0m\n");
		if (failure !== undefined) {
			await new Promise<void>(resolve => {
				process.stderr.write(`Failed to save session during shutdown: ${failure}\n`, () => resolve());
			});
		} else if (exitSummary) {
			process.stdout.write(`${exitSummary}\n`);
		}
		await postmortem.quit(failure === undefined ? 0 : 1);
	}

	async checkShutdownRequested(): Promise<void> {
		if (!this.shutdownRequested) return;
		await this.shutdown();
	}

	// Extension UI integration
	setToolUIContext(uiContext: ExtensionUIContext, hasUI: boolean): void {
		this.#toolUiContextSetter(uiContext, hasUI);
	}

	initializeHookRunner(uiContext: ExtensionUIContext, hasUI: boolean): void {
		this.#extensionUiController.initializeHookRunner(uiContext, hasUI);
	}

	createBackgroundUiContext(): ExtensionUIContext {
		return this.#extensionUiController.createBackgroundUiContext();
	}

	// Event handling
	async handleBackgroundEvent(event: AgentSessionEvent): Promise<void> {
		await this.#eventController.handleBackgroundEvent(event);
	}

	beginBackgroundCompletionTracking(): void {
		this.#eventController.beginBackgroundCompletionTracking();
	}

	// UI helpers
	showContextProfileList(list: ContextProfileList): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(list);
		this.ui.requestRender();
	}

	showStatus(message: string, options?: { dim?: boolean; plugin?: boolean }): void {
		this.#uiHelpers.showStatus(message, options);
	}

	showError(message: string, options?: { plugin?: boolean }): void {
		this.#pendingSubmittedInput = undefined;
		this.optimisticUserMessageSignature = undefined;
		this.#pendingWorkingMessage = undefined;
		if (this.loadingAnimation) {
			this.loadingAnimation.stop();
			this.loadingAnimation = undefined;
			this.statusContainer.clear();
		}
		this.#uiHelpers.showError(message, options);
	}

	showWarning(message: string): void {
		this.#uiHelpers.showWarning(message);
	}

	hasActiveLlmProvider(model = this.session.model): boolean {
		if (model && this.session.modelRegistry.getProviderAccessState(model.provider).status === "reauth-required")
			return false;
		return hasActiveLlmProvider(model, this.session.modelRegistry.authStorage, this.session.modelRegistry);
	}

	ensureLoadingAnimation(): void {
		if (!this.loadingAnimation) {
			this.statusContainer.clear();
			this.loadingAnimation = new Loader(
				this.ui,
				spinner => theme.fg("spinnerAccent", spinner),
				text => theme.fg("muted", text),
				this.#defaultWorkingMessage,
				getSymbolTheme().spinnerFrames,
			);
			this.statusContainer.addChild(this.loadingAnimation);
		}

		this.applyPendingWorkingMessage();
	}

	setWorkingMessage(message?: string): void {
		if (message === undefined) {
			this.#pendingWorkingMessage = undefined;
			if (this.loadingAnimation) {
				this.loadingAnimation.setMessage(this.#defaultWorkingMessage);
			}
			return;
		}

		if (this.loadingAnimation) {
			this.loadingAnimation.setMessage(message);
			return;
		}

		this.#pendingWorkingMessage = message;
	}

	applyPendingWorkingMessage(): void {
		if (this.#pendingWorkingMessage === undefined) {
			return;
		}

		const message = this.#pendingWorkingMessage;
		this.#pendingWorkingMessage = undefined;
		this.setWorkingMessage(message);
	}

	clearEditor(): void {
		this.#uiHelpers.clearEditor();
	}

	updatePendingMessagesDisplay(): void {
		this.#uiHelpers.updatePendingMessagesDisplay();
	}

	queueCompactionMessage(text: string, mode: "steer" | "followUp", historyCwd?: string): void {
		this.#uiHelpers.queueCompactionMessage(text, mode, historyCwd);
	}

	flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		return this.#uiHelpers.flushCompactionQueue(options);
	}

	flushPendingBashComponents(): void {
		this.#uiHelpers.flushPendingBashComponents();
	}

	isKnownSlashCommand(text: string): boolean {
		return this.#uiHelpers.isKnownSlashCommand(text);
	}

	addMessageToChat(message: AgentMessage): void {
		this.#uiHelpers.addMessageToChat(message);
	}

	renderSessionContext(sessionContext: SessionContext, options?: { updateFooter?: boolean }): void {
		this.#uiHelpers.renderSessionContext(sessionContext, options);
	}

	renderInitialMessages(): void {
		this.#uiHelpers.renderInitialMessages();
	}

	getUserMessageText(message: Message): string {
		return this.#uiHelpers.getUserMessageText(message);
	}

	findLastAssistantMessage(): AssistantMessage | undefined {
		return this.#uiHelpers.findLastAssistantMessage();
	}

	extractAssistantText(message: AssistantMessage): string {
		return this.#uiHelpers.extractAssistantText(message);
	}

	// Command handling
	handleExportCommand(args: string): Promise<void> {
		return this.#commandController.handleExportCommand(args);
	}

	handleDumpCommand() {
		return this.#commandController.handleDumpCommand();
	}

	handleDebugTranscriptCommand(): Promise<void> {
		return this.#commandController.handleDebugTranscriptCommand();
	}

	handleShareCommand(): Promise<void> {
		return this.#commandController.handleShareCommand();
	}

	handleCopyCommand(sub?: string) {
		return this.#commandController.handleCopyCommand(sub);
	}

	handleOpenCommand(args?: string): Promise<void> {
		return this.#commandController.handleOpenCommand(args);
	}

	handleMediaCommand(text: string): void {
		this.#commandController.handleMediaCommand(text);
	}

	handleSessionCommand(): Promise<void> {
		return this.#commandController.handleSessionCommand();
	}

	handleJobsCommand(terminalsOnly?: boolean): Promise<void> {
		return this.#commandController.handleJobsCommand(terminalsOnly);
	}

	handleUsageCommand(reports?: UsageReport[] | null): Promise<void> {
		return this.#commandController.handleUsageCommand(reports);
	}

	async handleChangelogCommand(showFull = false): Promise<void> {
		await this.#commandController.handleChangelogCommand(showFull);
	}

	handleHotkeysCommand(): Promise<void> {
		return this.#commandController.handleHotkeysCommand();
	}

	handleToolsCommand(): Promise<void> {
		return this.#commandController.handleToolsCommand();
	}

	handleClearCommand(
		options?: NewSessionOptions,
		createSession?: (options?: NewSessionOptions) => Promise<boolean>,
	): Promise<void> {
		this.#btwController.dispose();
		this.#extensionUiController.clearExtensionTerminalInputListeners();
		return this.#commandController.handleClearCommand(options, createSession);
	}

	handleForkCommand(): Promise<void> {
		this.#btwController.dispose();
		return this.#commandController.handleForkCommand();
	}

	handleMoveCommand(targetPath: string): Promise<void> {
		return this.#commandController.handleMoveCommand(targetPath);
	}

	handleRenameCommand(title: string): Promise<void> {
		return this.#commandController.handleRenameCommand(title);
	}

	handleMemoryCommand(text: string): Promise<void> {
		return this.#commandController.handleMemoryCommand(text);
	}

	async handleSTTToggle(): Promise<void> {
		if (!settings.get("stt.enabled")) {
			this.showWarning("Speech-to-text is disabled. Enable it in settings: stt.enabled");
			return;
		}
		if (!this.#sttController) {
			this.#sttController = new STTController();
		}
		await this.#sttController.toggle(this.editor, {
			showWarning: (msg: string) => this.showWarning(msg),
			showStatus: (msg: string) => this.showStatus(msg),
			onStateChange: (state: SttState) => {
				if (state === "recording") {
					this.#voicePreviousShowHardwareCursor = this.ui.getShowHardwareCursor();
					this.#voicePreviousUseTerminalCursor = this.editor.getUseTerminalCursor();
					this.ui.setShowHardwareCursor(false);
					this.editor.setUseTerminalCursor(false);
					this.#startMicAnimation();
				} else if (state === "transcribing") {
					this.#stopMicAnimation();
					this.#setMicCursor({ r: 200, g: 200, b: 200 });
				} else {
					this.#cleanupMicAnimation();
				}
				this.updateEditorTopBorder();
				this.ui.requestRender();
			},
		});
	}

	#setMicCursor(color: { r: number; g: number; b: number }): void {
		this.editor.cursorOverride = `\x1b[38;2;${color.r};${color.g};${color.b}m${theme.icon.mic}\x1b[0m`;
		// Theme symbols can be wide (for example, 🎤), so measure the rendered override.
		this.editor.cursorOverrideWidth = visibleWidth(this.editor.cursorOverride);
	}

	#updateMicIcon(): void {
		const { r, g, b } = hsvToRgb({ h: this.#voiceHue, s: 0.9, v: 1.0 });
		this.#setMicCursor({ r, g, b });
	}

	#startMicAnimation(): void {
		if (this.#voiceAnimationInterval) return;
		this.#voiceHue = 0;
		this.#updateMicIcon();
		this.#voiceAnimationInterval = setInterval(() => {
			this.#voiceHue = (this.#voiceHue + 8) % 360;
			this.#updateMicIcon();
			this.ui.requestRender();
		}, 60);
	}

	#stopMicAnimation(): void {
		if (this.#voiceAnimationInterval) {
			clearInterval(this.#voiceAnimationInterval);
			this.#voiceAnimationInterval = undefined;
		}
	}

	#cleanupMicAnimation(): void {
		if (this.#voiceAnimationInterval) {
			clearInterval(this.#voiceAnimationInterval);
			this.#voiceAnimationInterval = undefined;
		}
		this.editor.cursorOverride = undefined;
		this.editor.cursorOverrideWidth = undefined;
		if (this.#voicePreviousShowHardwareCursor !== null) {
			this.ui.setShowHardwareCursor(this.#voicePreviousShowHardwareCursor);
			this.#voicePreviousShowHardwareCursor = null;
		}
		if (this.#voicePreviousUseTerminalCursor !== null) {
			this.editor.setUseTerminalCursor(this.#voicePreviousUseTerminalCursor);
			this.#voicePreviousUseTerminalCursor = null;
		}
	}

	showDebugSelector(): void {
		this.#selectorController.showDebugSelector();
	}

	showSessionObserver(): void {
		const sessions = this.#observerRegistry.getSessions();
		if (sessions.length <= 1) {
			this.showStatus("No active subagent sessions");
			return;
		}
		this.#selectorController.showSessionObserver(this.#observerRegistry);
	}

	resetObserverRegistry(): void {
		this.#observerRegistry.resetSessions();
		this.#observerRegistry.setMainSession(this.sessionManager.getSessionFile() ?? undefined);
	}

	async refreshWelcomeAfterLogin(): Promise<void> {
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
	}

	handleBashCommand(command: string, excludeFromContext?: boolean): Promise<void> {
		return this.#commandController.handleBashCommand(command, excludeFromContext);
	}

	handlePythonCommand(code: string, excludeFromContext?: boolean): Promise<void> {
		return this.#commandController.handlePythonCommand(code, excludeFromContext);
	}

	async handleSSHCommand(text: string): Promise<void> {
		const controller = new SSHCommandController(this);
		await controller.handle(text);
	}

	handleCompactCommand(customInstructions?: string): Promise<void> {
		return this.#commandController.handleCompactCommand(customInstructions);
	}

	handleHandoffCommand(customInstructions?: string): Promise<void> {
		return this.#commandController.handleHandoffCommand(customInstructions);
	}

	executeCompaction(customInstructionsOrOptions?: string | CompactOptions, isAuto?: boolean): Promise<void> {
		return this.#commandController.executeCompaction(customInstructionsOrOptions, isAuto);
	}

	openInBrowser(urlOrPath: string): void {
		this.#commandController.openInBrowser(urlOrPath);
	}

	openHttpUrl(url: string): Promise<OpenHttpUrlResult> {
		return this.#commandController.openHttpUrl(url);
	}

	// Selector handling
	showSettingsSelector(): void {
		this.#selectorController.showSettingsSelector();
	}

	showTranscriptCopy(): boolean {
		const opened = this.chatContainer.openCopy();
		if (opened) this.ui.requestRender();
		return opened;
	}

	showCopySelector(): void {
		this.#selectorController.showCopySelector();
	}

	showHistorySearch(): void {
		this.#selectorController.showHistorySearch();
	}

	showExtensionsDashboard(): void {
		void this.#selectorController.showExtensionsDashboard();
	}

	showAgentsDashboard(): void {
		void this.#selectorController.showAgentsDashboard();
	}

	showModelSelector(): void {
		this.#selectorController.showModelSelector();
	}

	showPluginDashboard(initialTab?: "installed" | "all"): void {
		void this.#selectorController.showPluginDashboard(initialTab);
	}

	showUserMessageSelector(): void {
		this.#selectorController.showUserMessageSelector();
	}

	showTreeSelector(): void {
		this.#selectorController.showTreeSelector();
	}

	showSessionSelector(): void {
		this.#selectorController.showSessionSelector();
	}

	handleResumeSession(sessionPath: string): Promise<void> {
		this.#btwController.dispose();
		this.resetObserverRegistry();
		return this.#selectorController.handleResumeSession(sessionPath);
	}

	handleSessionDeleteCommand(): Promise<void> {
		return this.#selectorController.handleSessionDeleteCommand();
	}

	async handleModelCommand(args: string): Promise<void> {
		try {
			await this.#selectorController.handleModelCommand(args);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	showHookConfirm(title: string, message: string): Promise<boolean> {
		return this.#extensionUiController.showHookConfirm(title, message);
	}

	// Input handling
	handleCtrlC(): void {
		this.#inputController.handleCtrlC();
	}

	handleCtrlD(): void {
		this.#inputController.handleCtrlD();
	}

	handleCtrlZ(): void {
		this.#inputController.handleCtrlZ();
	}

	handleDequeue(): void {
		this.#inputController.handleDequeue();
	}

	handleBackgroundCommand(): void {
		this.#inputController.handleBackgroundCommand();
	}

	handleImagePaste(): Promise<boolean> {
		return this.#inputController.handleImagePaste();
	}

	handleBtwCommand(question: string): Promise<void> {
		return this.#btwController.start(question);
	}

	hasActiveBtw(): boolean {
		return this.#btwController.hasActiveRequest();
	}

	handleBtwEscape(): boolean {
		return this.#btwController.handleEscape();
	}

	handleBtwInterrupt(): boolean {
		return this.#btwController.handleInterrupt();
	}

	prepareBtwForBackground(): boolean {
		return this.#btwController.prepareForBackground();
	}

	cycleThinkingLevel(): void {
		this.#inputController.cycleThinkingLevel();
	}

	toggleToolOutputExpansion(): void {
		this.#inputController.toggleToolOutputExpansion();
	}

	setToolsExpanded(expanded: boolean): void {
		this.#inputController.setToolsExpanded(expanded);
	}

	toggleThinkingBlockVisibility(): void {
		this.#inputController.toggleThinkingBlockVisibility();
	}

	toggleTodoExpansion(): void {
		this.todoExpanded = !this.todoExpanded;
		this.#renderTodoList();
		this.ui.requestRender();
	}

	setTodos(todos: TodoItem[] | TodoPhase[]): void {
		if (todos.length > 0 && "tasks" in todos[0]) {
			this.todoPhases = todos as TodoPhase[];
		} else {
			this.todoPhases = [
				{
					id: "default",
					name: "Todos",
					tasks: todos as TodoItem[],
				},
			];
		}
		this.#renderTodoList();
		this.ui.requestRender();
	}

	async reloadTodos(): Promise<void> {
		await this.#loadTodoList();
		this.ui.requestRender();
	}

	openExternalEditor(): void {
		this.#inputController.openExternalEditor();
	}

	registerExtensionShortcuts(): void {
		this.#inputController.registerExtensionShortcuts();
	}

	// Hook UI methods
	initHooksAndCustomTools(): Promise<void> {
		return this.#extensionUiController.initHooksAndCustomTools();
	}

	emitCustomToolSessionEvent(
		reason: "start" | "switch" | "branch" | "tree" | "shutdown",
		previousSessionFile?: string,
	): Promise<void> {
		return this.#extensionUiController.emitCustomToolSessionEvent(reason, previousSessionFile);
	}

	setHookWidget(key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions): void {
		this.#extensionUiController.setHookWidget(key, content, options);
	}

	setHookStatus(key: string, text: string | undefined): void {
		this.#extensionUiController.setHookStatus(key, text);
	}

	showHookSelector(
		title: string,
		options: string[],
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return this.#extensionUiController.showHookSelector(title, options, dialogOptions);
	}

	hideHookSelector(): void {
		this.#extensionUiController.hideHookSelector();
	}

	showHookInput(
		title: string,
		placeholder?: string,
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return this.#extensionUiController.showHookInput(title, placeholder, dialogOptions);
	}

	hideHookInput(): void {
		this.#extensionUiController.hideHookInput();
	}

	showHookEditor(
		title: string,
		prefill?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		editorOptions?: { promptStyle?: boolean },
	): Promise<string | undefined> {
		return this.#extensionUiController.showHookEditor(title, prefill, dialogOptions, editorOptions);
	}

	hideHookEditor(): void {
		this.#extensionUiController.hideHookEditor();
	}

	showHookNotify(message: string, type?: "info" | "warning" | "error"): void {
		this.#extensionUiController.showHookNotify(message, type);
	}

	showHookCustom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: { overlay?: boolean; fullscreen?: boolean; showInlineSidePane?: () => boolean },
	): Promise<T> {
		return this.#extensionUiController.showHookCustom(factory, options);
	}

	openConsoleWalkthroughGallery(href: string): void {
		this.#artifactReader.open(href, undefined, false);
	}

	openArtifactConversation(label: string, content: ArtifactConversation, onClose: () => void) {
		return this.#artifactReader.openConversation(label, content, onClose);
	}

	showExtensionError(extensionPath: string, error: string): void {
		this.#extensionUiController.showExtensionError(extensionPath, error);
	}

	showToolError(toolName: string, error: string): void {
		this.#extensionUiController.showToolError(toolName, error);
	}

	#subscribeToAgent(): void {
		this.#eventController.subscribeToAgent();
		this.#stopRemoteBridge ??= startSessionBridge(this.session, undefined, undefined, {
			getCollaborationMode: () => this.getRemoteCollaborationMode(),
			setCollaborationMode: mode => this.setRemoteCollaborationMode(mode),
			setModelFamily: async (family, validate) => {
				await this.session.setModelFamily(family, validate);
				this.statusLine.invalidate();
				this.updateEditorBorderColor();
				this.ui.requestRender();
			},
		});
	}
}
