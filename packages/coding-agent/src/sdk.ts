import * as os from "node:os";
import * as path from "node:path";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentTool,
	INTENT_FIELD,
	type ThinkingLevel,
} from "@f5-sales-demo/pi-agent-core";
import { type Message, type Model, streamSimple } from "@f5-sales-demo/pi-ai";
import {
	getOpenAICodexTransportDetails,
	prewarmOpenAICodexResponses,
} from "@f5-sales-demo/pi-ai/providers/openai-codex-responses";
import type { Component } from "@f5-sales-demo/pi-tui";
import {
	$flag,
	getAgentDbPath,
	getAgentDir,
	getLocale,
	getLocaleDisplayName,
	getProjectDir,
	logger,
	pathIsWithin,
	postmortem,
	prompt,
	Snowflake,
} from "@f5-sales-demo/pi-utils";
import { AsyncJobManager, isBackgroundJobSupportEnabled } from "./async";
import { getBundledRules } from "./bundled-rules";
import { loadCapability } from "./capability";
import { type Rule, ruleCapability } from "./capability/rule";
import { ModelRegistry } from "./config/model-registry";
import {
	expandRoleAlias,
	findProviderDefaultModel,
	formatModelString,
	getAutomaticModelProvider,
	getDefaultModelRefreshProvider,
	parseModelString,
	resolveCliModel,
	resolveModelRoleValue,
	resolveModelScope,
} from "./config/model-resolver";
import { loadPromptTemplates as loadPromptTemplatesInternal, type PromptTemplate } from "./config/prompt-templates";
import { Settings, type SkillsSettings } from "./config/settings";
import { ContextProfileCollector } from "./context/profile";
import { CursorExecHandlers } from "./cursor";
import { createCustomToolContext } from "./extensibility/custom-tools/context";
import { ProfileBuilder } from "./person-profile/builder";
import { type MachineProfileService, machineProfileService } from "./person-profile/machine-profile";
import { type PersonProfileService, personProfileService } from "./person-profile/service";
import { recordRoutingBenchmark } from "./routing/benchmark-trace";
import { isPinnedAnsibleGuide, projectOrdinaryAnsibleGuide } from "./routing/holmes-reads";
import { isModelFamilyId, type ModelFamilyId } from "./routing/model-families";
import { supportQuotaClauses } from "./routing/support-quota-clauses";
import { VERTEX_FAMILY_ID, VERTEX_FAMILY_PROVIDER } from "./routing/vertex-family-access";
import { isRemoteAsk, registerRemotePermissionSettingsAlias } from "./sandbox/remote-permissions";
import { cloudstatusLocationAnswer } from "./services/cloudstatus/location";
import {
	assertCurrentConversationContext,
	captureNextContextExecution,
	connectedAccountForExecution,
	currentContextExecution,
	registerContextExecutionSettingsAlias,
} from "./services/context-execution";
import { quotaCategories, quotaDecision, quotaReportFromToolResult } from "./services/tenant-quota-report";
import { updateTenantQuotaScope } from "./services/tenant-quotas";
import { asyncQuestionsSupported } from "./tools/question-eligibility";
import "./discovery";
import { resolveConfigValue } from "./config/resolve-config-value";
import { initializeWithSettings } from "./discovery";
import { getXcshPluginCacheGeneration, listXcshPluginRoots } from "./discovery/helpers";
import { TtsrManager } from "./export/ttsr";
import {
	type CustomCommandsLoadResult,
	loadCustomCommands as loadCustomCommandsInternal,
} from "./extensibility/custom-commands";
import { discoverAndLoadCustomTools } from "./extensibility/custom-tools";
import type { CustomTool, CustomToolContext, CustomToolSessionEvent } from "./extensibility/custom-tools/types";
import { CustomToolAdapter } from "./extensibility/custom-tools/wrapper";
import {
	discoverAndLoadExtensions,
	type ExtensionContext,
	type ExtensionFactory,
	ExtensionRunner,
	ExtensionToolWrapper,
	type ExtensionUIContext,
	type LoadExtensionsResult,
	loadExtensionFromFactory,
	loadExtensions,
	type ToolDefinition,
	wrapRegisteredTools,
} from "./extensibility/extensions";
import { loadSkills as loadSkillsInternal, type Skill, type SkillWarning } from "./extensibility/skills";
import { type FileSlashCommand, loadSlashCommands as loadSlashCommandsInternal } from "./extensibility/slash-commands";
import {
	AgentProtocolHandler,
	ArtifactProtocolHandler,
	InternalDocsProtocolHandler,
	InternalUrlRouter,
	JobsProtocolHandler,
	LocalProtocolHandler,
	MemoryProtocolHandler,
	RuleProtocolHandler,
	SkillProtocolHandler,
} from "./internal-urls";
import { createLiveCwdGetter } from "./internal-urls/fleet-resolve";
import { disposeAllKernelSessions, disposeKernelSessionsByOwner } from "./ipy/executor";
import { buildMemoryToolDeveloperInstructions, getMemoryRoot, startMemoryStartupTask } from "./memories";
import asyncResultTemplate from "./prompts/tools/async-result.md" with { type: "text" };
import quotaAssessmentPrompt from "./prompts/tools/quota-assessment.md" with { type: "text" };
import { authenticatedClassificationContext } from "./routing/context-admission";
import { publicNativeTool } from "./routing/context-tool-discovery";
import { containmentStatus } from "./sandbox/containment";
import { evaluateToolCall } from "./sandbox/enforce";
import { resolveSessionFence, type SessionFenceExtras } from "./sandbox/session-fence";
import {
	builtinCredentialSecretEntries,
	collectEnvSecrets,
	deobfuscateSessionContext,
	loadSecrets,
	obfuscateMessages,
	obfuscateProviderContext,
	SECRET_ENV_PATTERNS,
	type SecretEntry,
	SecretObfuscator,
} from "./secrets";
import { createContextEnv } from "./services/context-env";
import { sameTenantSessionBinding } from "./services/tenant-session-binding";
import {
	createTenantReadPathResolver,
	createTenantWritePathResolver,
	loadTenantInstructions,
	tenantSiblingDirectories,
} from "./services/tenant-workspace";
import type { TlsAuditReport } from "./services/tls-audit";
import { renderPreparedTlsAuditAnswer } from "./services/tls-audit-summary";
import { isLoadBalancerInventoryResult } from "./services/tls-audit-target";
import { buildActiveModelSnapshot, type ModelResolutionSource } from "./session/active-model";
import { AgentSession } from "./session/agent-session";
import { AuthStorage } from "./session/auth-storage";
import { BACKGROUND_WATCH_OUTCOME_MARKER, convertToLlm } from "./session/messages";
import { SessionManager } from "./session/session-manager";
import { closeAllConnections } from "./ssh/connection-manager";
import { unmountAll } from "./ssh/sshfs-mount";
import { profileMark } from "./startup-profile";
import {
	assertPreparedSystemPromptCwd,
	buildSystemPrompt as buildSystemPromptInternal,
	buildSystemPromptToolMetadata,
	loadProjectContextFiles as loadContextFilesInternal,
	type PreparedSystemPromptInputs,
	prepareSystemPromptInputs,
	renderSystemPrompt,
} from "./system-prompt";
import { AgentOutputManager } from "./task/output-manager";
import { parseThinkingLevel, resolveThinkingLevelForModel, toReasoningEffort } from "./thinking";
import {
	BashTool,
	BUILTIN_TOOLS,
	createTools,
	EditTool,
	FindTool,
	GrepTool,
	HIDDEN_TOOLS,
	type LspStartupServerInfo,
	loadSshTool,
	PythonTool,
	ReadTool,
	ResolveTool,
	renderSearchToolBm25Description,
	setPreferredImageProvider,
	type Tool,
	type ToolSession,
	WriteTool,
} from "./tools";
import { wrapAsyncTool } from "./tools/async-tool";
import { certificateWorkflow } from "./tools/certificate-workflow";
import { ToolContextStore } from "./tools/context";
import { collectDiscoverableTools } from "./tools/discoverable-tool-metadata";
import { getGeminiImageTools } from "./tools/gemini-image";
import { wrapToolWithMetaNotice } from "./tools/output-meta";
import { queueResolveHandler } from "./tools/resolve";
import { XcshApiTool } from "./tools/xcsh-api";
import { EventBus } from "./utils/event-bus";
import { buildNamedToolChoice } from "./utils/tool-choice";

// Types
interface AgentSessionBootstrapOptions {
	modelFamily?: ModelFamilyId;
	/** Allow certificate jobs to deliver completion turns in a persistent session. */
	enableCertificateJobs?: boolean;
	/** Trusted embedding/test override; never selected by the model, cwd, provider or transport. */
	personProfileService?: PersonProfileService;
	machineProfileService?: MachineProfileService;
	/** Enable application-owned automatic discovery. CLI sessions enable this; embedders own this lifecycle choice. */
	profileDiscovery?: boolean;
	/** Resolves after the interactive editor has rendered and installed its submit callback. */
	inputReady?: Promise<void>;
	/** Original CLI selector, including automatic families and explicitly qualified cold catalogs. */
	startupModelSelector?: string;
	/** CLI scope patterns whose models were absent from the local registry. */
	startupScopePatterns?: string[];
	/** The model scope explicitly requested by the CLI, even if discovery yields no matches. */
	launchModelScope?: readonly string[];
	/** Working directory for project-local discovery. Default: getProjectDir() */
	cwd?: string;
	/** Global config directory. Default: ~/.omp/agent */
	agentDir?: string;
	/** Named F5 XC login profile to bind explicitly for this session. */
	contextName?: string;
	/** Startup context policy for an interactive terminal launch. */
	interactiveStartup?: "fresh" | "restore";
	/** Use the saved standalone default when no explicit selection or session binding applies. */
	useDefaultContext?: boolean;
	/** Context runtime already staged by a CLI tenant workspace or browser worker. */
	contextService?: import("./services/xcsh-context").ContextService;
	/** Manager-provided tenant binding. Default: XCSH_SESSION_TENANT. */
	sessionTenant?: string;
	/** Spawns to allow. Default: "*" */
	spawns?: string;

	/** Auth storage for credentials. Default: discoverAuthStorage(agentDir) */
	authStorage?: AuthStorage;
	/** Model registry. Default: discoverModels(authStorage, agentDir) */
	modelRegistry?: ModelRegistry;

	/** Model to use. Default: from settings, else first available */
	model?: Model;
	/** Raw model pattern string (e.g. from --model CLI flag) to resolve after extensions load.
	 * Used when model lookup is deferred because extension-provided models aren't registered yet. */
	modelPattern?: string;
	/** How `model` was chosen, reported by xcsh://about. Default: "config". */
	modelResolutionSource?: ModelResolutionSource;
	/** Thinking selector. Default: from settings, else unset */
	thinkingLevel?: ThinkingLevel;
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;

	/** System prompt. String replaces default, function receives default and returns final. */
	systemPrompt?: string | ((defaultPrompt: string) => string);
	/** Optional provider-facing session identifier for prompt caches and sticky auth selection.
	 * Keeps persisted session files isolated while reusing provider-side caches. */
	providerSessionId?: string;

	/** Custom tools to register (in addition to built-in tools). Accepts both CustomTool and ToolDefinition. */
	customTools?: (CustomTool | ToolDefinition)[];
	/** Inline extensions (merged with discovery). */
	extensions?: ExtensionFactory[];
	/** Additional extension paths to load (merged with discovery). */
	additionalExtensionPaths?: string[];
	/** Disable extension discovery (explicit paths still load). */
	disableExtensionDiscovery?: boolean;
	/**
	 * Bundled extensions to load even when discovery is disabled (e.g.
	 * `["sandbox-guard"]`). Lets a headless session keep the CLI's filesystem
	 * safety net without paying for full discovery.
	 */
	bundledExtensions?: string[];
	/**
	 * Pre-loaded extensions (skips file discovery).
	 * @internal Used by CLI when extensions are loaded early to parse custom flags.
	 */
	preloadedExtensions?: LoadExtensionsResult;

	/** Shared event bus for tool/extension communication. Default: creates new bus. */
	eventBus?: EventBus;

	/** Skills. Default: discovered from multiple locations */
	skills?: Skill[];
	/** Rules. Default: discovered from multiple locations */
	rules?: Rule[];
	/** Context files (XCSH.md content). Default: discovered walking up from cwd */
	contextFiles?: Array<{ path: string; content: string }>;
	/** Prompt templates. Default: discovered from cwd/.omp/prompts/ + agentDir/prompts/ */
	promptTemplates?: PromptTemplate[];
	/** File-based slash commands. Default: discovered from commands/ directories */
	slashCommands?: FileSlashCommand[];

	/** Enable LSP integration (tool, formatting, diagnostics, warmup). Default: true */
	enableLsp?: boolean;
	/** Skip Python kernel availability check and prelude warmup */
	skipPythonPreflight?: boolean;
	/** Force Python prelude warmup even when test env would normally skip it */
	forcePythonWarmup?: boolean;

	/** Tool names explicitly requested (enables disabled-by-default tools) */
	toolNames?: string[];
	/** Tool names removed before the initial prompt and tool selection are constructed. */
	excludedToolNames?: string[];
	/** Immutable workspace prompt inputs shared by a parent session. */
	preparedSystemPromptInputs?: PreparedSystemPromptInputs;

	/** Output schema for structured completion (subagents) */
	outputSchema?: unknown;
	/** Whether to include the submit_result tool by default */
	requireSubmitResultTool?: boolean;
	/** Task recursion depth (for subagent sessions). Default: 0 */
	taskDepth?: number;
	/** Parent task ID prefix for nested artifact naming (e.g., "6-Extensions") */
	parentTaskPrefix?: string;

	/** Session manager. Default: session stored under the configured agentDir sessions root */
	sessionManager?: SessionManager;

	/** Settings instance. Default: Settings.init({ cwd, agentDir }) */
	settings?: Settings;
	/** Environment values scanned for automatic secret masking. Default: process.env. */
	secretEnvironment?: Readonly<Record<string, string | undefined>>;

	/** Whether UI is available (enables interactive tools like ask). Default: false */
	hasUI?: boolean;

	/** Opaque fuzzy-search database handle (fork-specific). */
	searchDb?: unknown;
}

/** Result from createAgentSession */
export type CreateAgentSessionOptions = Omit<
	AgentSessionBootstrapOptions,
	| "model"
	| "modelPattern"
	| "scopedModels"
	| "startupModelSelector"
	| "startupScopePatterns"
	| "launchModelScope"
	| "modelResolutionSource"
>;

export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Extensions result (loaded extensions + runtime) */
	extensionsResult: LoadExtensionsResult;
	/** Update tool UI context (interactive mode) */
	setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	/** Warning if session was restored with a different model than saved */
	modelFallbackMessage?: string;
	/** A previously selected startup target could not be restored. */
	startupContextUnavailable?: boolean;
	startupUnavailableProfile?: string;
	startupContextValidation?: Promise<import("./services/xcsh-context").TokenValidationResult>;
	/** LSP servers detected for startup; warmup may continue in the background */
	lspServers?: LspStartupServerInfo[];
	/** Shared event bus for tool/extension communication */
	eventBus: EventBus;
}

// Re-exports

export type { PromptTemplate } from "./config/prompt-templates";
export { Settings, type SkillsSettings } from "./config/settings";
export type { CustomCommand, CustomCommandFactory } from "./extensibility/custom-commands/types";
export type { CustomTool, CustomToolFactory } from "./extensibility/custom-tools/types";
export type * from "./extensibility/extensions";
export type { Skill } from "./extensibility/skills";
export type { FileSlashCommand } from "./extensibility/slash-commands";
export type { Tool } from "./tools";

export {
	// Individual tool classes (for custom usage)
	BashTool,
	// Tool classes and factories
	BUILTIN_TOOLS,
	createTools,
	EditTool,
	FindTool,
	GrepTool,
	HIDDEN_TOOLS,
	loadSshTool,
	PythonTool,
	ReadTool,
	ResolveTool,
	type ToolSession,
	WriteTool,
};

// Helper Functions

function getDefaultAgentDir(): string {
	return getAgentDir();
}

// Discovery Functions

/**
 * Create an AuthStorage instance with fallback support.
 * Reads from primary path first, then falls back to legacy paths (.pi, .codex).
 */
export async function discoverAuthStorage(agentDir: string = getDefaultAgentDir()): Promise<AuthStorage> {
	const dbPath = getAgentDbPath(agentDir);
	logger.debug("discoverAuthStorage", { agentDir, dbPath });

	const storage = await AuthStorage.create(dbPath, { configValueResolver: resolveConfigValue });
	await storage.reload();
	return storage;
}

/**
 * Discover extensions from cwd.
 */
export async function discoverExtensions(cwd?: string): Promise<LoadExtensionsResult> {
	const resolvedCwd = cwd ?? getProjectDir();

	return discoverAndLoadExtensions([], resolvedCwd);
}

/**
 * Discover skills from cwd and agentDir.
 */
export async function discoverSkills(
	cwd?: string,
	_agentDir?: string,
	settings?: SkillsSettings,
): Promise<{ skills: Skill[]; warnings: SkillWarning[] }> {
	return await loadSkillsInternal({
		...settings,
		cwd: cwd ?? getProjectDir(),
	});
}

/**
 * Discover context files (XCSH.md) walking up from cwd.
 * Returns files sorted by depth (farther from cwd first, so closer files appear last/more prominent).
 */
export async function discoverContextFiles(
	cwd?: string,
	_agentDir?: string,
): Promise<Array<{ path: string; content: string; depth?: number }>> {
	return await loadContextFilesInternal({
		cwd: cwd ?? getProjectDir(),
	});
}

/**
 * Discover prompt templates from cwd and agentDir.
 */
export async function discoverPromptTemplates(cwd?: string, agentDir?: string): Promise<PromptTemplate[]> {
	return await loadPromptTemplatesInternal({
		cwd: cwd ?? getProjectDir(),
		agentDir: agentDir ?? getDefaultAgentDir(),
	});
}

/**
 * Discover file-based slash commands from commands/ directories.
 */
export async function discoverSlashCommands(cwd?: string): Promise<FileSlashCommand[]> {
	return loadSlashCommandsInternal({ cwd: cwd ?? getProjectDir() });
}

/**
 * Discover custom commands (TypeScript slash commands) from cwd and agentDir.
 */
export async function discoverCustomTSCommands(cwd?: string, agentDir?: string): Promise<CustomCommandsLoadResult> {
	const resolvedCwd = cwd ?? getProjectDir();
	const resolvedAgentDir = agentDir ?? getDefaultAgentDir();

	return loadCustomCommandsInternal({
		cwd: resolvedCwd,
		agentDir: resolvedAgentDir,
	});
}

// API Key Helpers

// System Prompt

export interface BuildSystemPromptOptions {
	tools?: Tool[];
	skills?: Skill[];
	contextFiles?: Array<{ path: string; content: string }>;
	cwd?: string;
	appendPrompt?: string;
	repeatToolDescriptions?: boolean;
}

/**
 * Build the default system prompt.
 */
export async function buildSystemPrompt(options: BuildSystemPromptOptions = {}): Promise<string> {
	return await buildSystemPromptInternal({
		cwd: options.cwd,
		skills: options.skills,
		contextFiles: options.contextFiles,
		appendSystemPrompt: options.appendPrompt,
		repeatToolDescriptions: options.repeatToolDescriptions,
	});
}

// Internal Helpers

function isCustomTool(tool: CustomTool | ToolDefinition): tool is CustomTool {
	// To distinguish, we mark converted tools with a hidden symbol property.
	// If the tool doesn't have this marker, it's a CustomTool that needs conversion.
	return !(tool as any).__isToolDefinition;
}

const TOOL_DEFINITION_MARKER = Symbol("__isToolDefinition");

let sshCleanupRegistered = false;

async function cleanupSshResources(): Promise<void> {
	const results = await Promise.allSettled([closeAllConnections(), unmountAll()]);
	for (const result of results) {
		if (result.status === "rejected") {
			logger.warn("SSH cleanup failed", { error: String(result.reason) });
		}
	}
}

function registerSshCleanup(): void {
	if (sshCleanupRegistered) return;
	sshCleanupRegistered = true;
	postmortem.register("ssh-cleanup", cleanupSshResources);
}

let pythonCleanupRegistered = false;

function registerPythonCleanup(): void {
	if (pythonCleanupRegistered) return;
	pythonCleanupRegistered = true;
	postmortem.register("python-cleanup", disposeAllKernelSessions);
}

function customToolToDefinition(tool: CustomTool): ToolDefinition {
	const definition: ToolDefinition & { [TOOL_DEFINITION_MARKER]: true } = {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		get parameters() {
			return tool.parameters;
		},
		async: tool.async,
		constrainedSampling: tool.constrainedSampling,
		hidden: tool.hidden,
		deferrable: tool.deferrable,
		execute: (toolCallId, params, signal, onUpdate, ctx) =>
			tool.execute(toolCallId, params, onUpdate, createCustomToolContext(ctx), signal),
		onSession: tool.onSession ? (event, ctx) => tool.onSession?.(event, createCustomToolContext(ctx)) : undefined,
		renderCall: tool.renderCall,
		renderResult: tool.renderResult
			? (result, options, theme): Component => {
					const component = tool.renderResult?.(
						result,
						{ expanded: options.expanded, isPartial: options.isPartial, spinnerFrame: options.spinnerFrame },
						theme,
					);
					// Return empty component if undefined to match Component type requirement
					return component ?? ({ render: () => [] } as unknown as Component);
				}
			: undefined,
		[TOOL_DEFINITION_MARKER]: true,
	};
	return definition;
}

function createCustomToolsExtension(tools: CustomTool[]): ExtensionFactory {
	return api => {
		for (const tool of tools) {
			api.registerTool(customToolToDefinition(tool));
		}

		const runOnSession = async (event: CustomToolSessionEvent, ctx: ExtensionContext) => {
			for (const tool of tools) {
				if (!tool.onSession) continue;
				try {
					await tool.onSession(event, createCustomToolContext(ctx));
				} catch (err) {
					logger.warn("Custom tool onSession error", { tool: tool.name, error: String(err) });
				}
			}
		};

		api.on("session_start", async (_event, ctx) =>
			runOnSession({ reason: "start", previousSessionFile: undefined }, ctx),
		);
		api.on("session_switch", async (event, ctx) =>
			runOnSession({ reason: "switch", previousSessionFile: event.previousSessionFile }, ctx),
		);
		api.on("session_branch", async (event, ctx) =>
			runOnSession({ reason: "branch", previousSessionFile: event.previousSessionFile }, ctx),
		);
		api.on("session_tree", async (_event, ctx) =>
			runOnSession({ reason: "tree", previousSessionFile: undefined }, ctx),
		);
		api.on("session_shutdown", async (_event, ctx) =>
			runOnSession({ reason: "shutdown", previousSessionFile: undefined }, ctx),
		);
		api.on("auto_compaction_start", async (event, ctx) =>
			runOnSession({ reason: "auto_compaction_start", trigger: event.reason, action: event.action }, ctx),
		);
		api.on("auto_compaction_end", async (event, ctx) =>
			runOnSession(
				{
					reason: "auto_compaction_end",
					action: event.action,
					result: event.result,
					aborted: event.aborted,
					willRetry: event.willRetry,
					errorMessage: event.errorMessage,
				},
				ctx,
			),
		);
		api.on("auto_retry_start", async (event, ctx) =>
			runOnSession(
				{
					reason: "auto_retry_start",
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					delayMs: event.delayMs,
					errorMessage: event.errorMessage,
				},
				ctx,
			),
		);
		api.on("auto_retry_end", async (event, ctx) =>
			runOnSession(
				{
					reason: "auto_retry_end",
					success: event.success,
					attempt: event.attempt,
					finalError: event.finalError,
				},
				ctx,
			),
		);
		api.on("ttsr_triggered", async (event, ctx) =>
			runOnSession({ reason: "ttsr_triggered", rules: event.rules }, ctx),
		);
		api.on("todo_reminder", async (event, ctx) =>
			runOnSession(
				{
					reason: "todo_reminder",
					todos: event.todos,
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
				},
				ctx,
			),
		);
	};
}

// Factory

/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With an explicit family
 * const { session } = await createAgentSession({ modelFamily: "litellm/anthropic" });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control
 * const { session } = await createAgentSession({
 *   modelFamily: "openai-codex/openai",
 *   systemPrompt: 'You are helpful.',
 *   toolNames: ["read", "grep"],
 *   skills: [],
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
const clockToolNames = ["clock_sleep", "clock_curr_time"] as const;

export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	for (const key of [
		"model",
		"modelPattern",
		"scopedModels",
		"startupModelSelector",
		"startupScopePatterns",
		"launchModelScope",
	]) {
		if (Object.hasOwn(options, key) && (options as Record<string, unknown>)[key] !== undefined)
			throw new Error("Select a registered model family with modelFamily.");
	}
	if (options.modelFamily !== undefined && !isModelFamilyId(options.modelFamily))
		throw new Error("Select a registered model family with modelFamily.");
	return createAgentSessionInternal(options, true);
}

/** @internal Isolated transport fixtures may supply a synthetic model in Bun tests. */
export async function createAgentSessionFixture(
	options: AgentSessionBootstrapOptions = {},
): Promise<CreateAgentSessionResult> {
	if (process.env.NODE_ENV !== "test")
		throw new Error("Synthetic model injection is available only to test fixtures.");
	return createAgentSessionInternal(options, false);
}

async function createAgentSessionInternal(
	options: AgentSessionBootstrapOptions,
	familyOnly: boolean,
): Promise<CreateAgentSessionResult> {
	const workspace = options.sessionManager?.tenantWorkspace;
	const assertWorkspaceContext = workspace
		? async () => {
				if (
					!sameTenantSessionBinding(workspace.binding, options.contextService?.getStatus().activeContextBinding)
				) {
					throw new Error("The selected XC login profile does not own this tenant session.");
				}
			}
		: undefined;
	if (workspace) {
		await assertWorkspaceContext!();
		options = {
			...options,
			cwd: workspace.cwd,
			preparedSystemPromptInputs: undefined,
			systemPrompt: undefined,
			profileDiscovery: false,
			providerSessionId: undefined,
		};
	}
	const preparePromptInputs: typeof prepareSystemPromptInputs = (promptOptions, dependencies) =>
		prepareSystemPromptInputs(
			promptOptions,
			workspace
				? {
						resolvePromptInput: async text => text,
						loadSystemPromptFiles: async signal =>
							(await loadTenantInstructions(workspace, ["SYSTEM.md"], signal))[0]?.content ?? null,
						loadProjectContextFiles: signal =>
							loadTenantInstructions(workspace, ["AGENTS.md", "XCSH.md", ".xcsh/AGENTS.md"], signal),
						buildAgentsMdSearch: async () => ({ scopePath: ".", limit: 0, pattern: "", files: [] }),
						loadPluginSummaries: async () => ({ summaries: [], cacheStatus: "completed" }),
						resolveStartFolder: async () => ({ kind: "plain" }),
					}
				: dependencies,
		);

	const cwd = options.cwd ?? getProjectDir();
	if (options.preparedSystemPromptInputs) {
		assertPreparedSystemPromptCwd(options.preparedSystemPromptInputs, cwd);
	}
	const operatorAgentDir = options.agentDir ?? getDefaultAgentDir();
	const agentDir = workspace?.stateDir ?? operatorAgentDir;
	const eventBus = options.eventBus ?? new EventBus();

	registerSshCleanup();
	registerPythonCleanup();

	const settings =
		options.settings ??
		(workspace || options.contextService
			? Settings.instance
			: await logger.time("settings", Settings.open, { cwd, agentDir }));

	// Use provided or create AuthStorage and ModelRegistry
	const authStorage =
		options.authStorage ?? (await logger.time("discoverModels", discoverAuthStorage, operatorAgentDir));
	const modelRegistry =
		options.modelRegistry ??
		new ModelRegistry(authStorage, undefined, {
			getProviderOrder: () => settings.get("modelProviderOrder"),
			getVertexProject: () => settings.inspectScopes("providers.vertexProject").userValue,
			supportedModelsOnly: familyOnly,
			getOpenAIContextTier: () => settings.get("providers.openaiContextTier"),
			getLiteLLMContextTier: () => settings.get("providers.litellmContextTier"),
		});

	const configuredContextLoadingMode = settings.get("context.loadingMode");
	const contextLoadingMode = configuredContextLoadingMode;
	logger.time("initializeWithSettings");
	initializeWithSettings(settings);
	const defaultRole = settings.getModelRole("default");
	const skillsSettings = settings.getGroup("skills");
	const disabledExtensionIds = settings.get("disabledExtensions") ?? [];
	// Initialize provider preferences from settings

	const imageProvider = settings.get("providers.image");
	if (imageProvider === "auto" || imageProvider === "gemini" || imageProvider === "openrouter") {
		setPreferredImageProvider(imageProvider);
	}

	const sessionManager =
		options.sessionManager ??
		logger.time("sessionManager", () => SessionManager.create(cwd, undefined, undefined, agentDir));
	const initialSessionManagerCwd = sessionManager.getCwd();
	const getEffectivePromptCwd = (): string => {
		const managerCwd = sessionManager.getCwd();
		return path.resolve(managerCwd) === path.resolve(initialSessionManagerCwd) ? cwd : managerCwd;
	};
	const providerSessionId = options.providerSessionId ?? sessionManager.getSessionId();
	let session!: AgentSession;
	const storedSessionContext = logger.time("loadSessionContext", () => sessionManager.buildSessionContext());

	const { ContextService } = await import("./services/xcsh-context");
	const contextServiceRef = options.contextService ?? ContextService.forSettings(settings);
	let startupContextUnavailable = false;
	let startupUnavailableProfile: string | undefined;
	let startupContextValidation: CreateAgentSessionResult["startupContextValidation"];
	let standalone = false;
	try {
		const svc = contextServiceRef;
		const { activateTenantContext, shouldRunSessionContextBootstrap } = await import(
			"./services/session-context-binding"
		);
		if (!workspace && svc.requiresContextSelection) {
			startupContextUnavailable = true;
		} else if (
			!workspace &&
			!currentContextExecution() &&
			shouldRunSessionContextBootstrap({ XCSH_WORKER_SPARE: process.env.XCSH_WORKER_SPARE })
		) {
			const bound = storedSessionContext.activeContextName;
			const tenantKey = options.sessionTenant ?? process.env.XCSH_SESSION_TENANT;
			const explicit = options.contextName;
			if (options.interactiveStartup && (explicit || !tenantKey)) {
				const { activateInteractiveStartupContext, validateInteractiveStartupContext } = await import(
					"./services/directory-context"
				);
				const restored = options.interactiveStartup === "restore" ? storedSessionContext : undefined;
				const { latestTenantSelection, rememberTenantSelection } = await import("./services/tenant-session");
				const remembered =
					!explicit && !restored && sessionManager.isPersisted()
						? latestTenantSelection(cwd, operatorAgentDir)
						: undefined;
				startupContextUnavailable = !(await activateInteractiveStartupContext(svc, cwd, {
					explicit,
					restored,
					remembered,
					onUnavailable: name => {
						startupUnavailableProfile = name;
					},
				}));
				if (explicit && sessionManager.isPersisted()) {
					const status = svc.getStatus();
					if (svc.activeTarget && status.activeContextUrl) {
						try {
							rememberTenantSelection(cwd, operatorAgentDir, {
								target: svc.activeTarget,
								origin: status.activeContextUrl,
								scope: { kind: "operating" },
							});
						} catch {
							logger.warn("Could not remember the applied tenant selection");
						}
					}
				}
				startupContextValidation = validateInteractiveStartupContext(
					svc,
					options.inputReady,
					() => session?.isDisposing === true,
				);
			} else if (explicit) {
				await svc.activate(explicit, undefined, cwd);
				await svc.validateToken();
			} else if (tenantKey) {
				const activated = await activateTenantContext(tenantKey, bound, storedSessionContext, cwd, svc);
				if (bound && !activated) throw new Error("Saved context cannot be restored. Select a profile explicitly.");
			} else if (bound) {
				const { target, ...identity } = svc.restoreSavedTarget({
					name: bound,
					owner: storedSessionContext.activeContextBinding,
					route: storedSessionContext.activeContextRoute,
				});
				await svc.activate(
					target,
					{ ...identity, restore: { namespace: storedSessionContext.activeContextNamespace } },
					cwd,
				);
				await svc.validateToken();
			} else if (options.useDefaultContext) {
				standalone = true;
				if (await svc.activateSavedSelection(cwd)) await svc.validateToken();
			}
		}
	} catch (error) {
		if (options.contextName || storedSessionContext.activeContextName || standalone) {
			contextServiceRef.clearRestoredContext(true);
			throw error;
		} else if (contextServiceRef) {
			logger.warn("xcsh: session context bootstrap could not fully activate", { error: String(error) });
		}
	}

	profileMark("session: context restored");
	// Load and create secret obfuscator early so resumed session state and prompt warnings
	// reflect actual loaded secrets, not just the setting toggle.
	// Env-based secrets are always collected (hardcoded masking — no opt-in required).
	// File-based secrets (secrets.yml) remain opt-in behind the secrets.enabled setting.
	let obfuscator: SecretObfuscator | undefined;
	{
		// The selected startup context is already applied.
		const contextSensitiveValues = contextServiceRef.getSensitiveContextValues();
		// Scan both process.env AND bash.environment (context-injected values)
		// for env vars matching sensitive name patterns.
		const bashEnv = (settings.get("bash.environment") ?? {}) as Record<string, string>;
		const envEntries = collectEnvSecrets({
			environment: options.secretEnvironment,
			additionalEnv: bashEnv,
			additionalValues: contextSensitiveValues,
		});
		let fileEntries: SecretEntry[] = [];
		if (settings.get("secrets.enabled")) {
			fileEntries = await logger.time("loadSecrets", loadSecrets, cwd, agentDir);
		}
		// File entries MUST come first to preserve placeholder index stability
		// for resumed sessions that persisted #HASH# tokens from secrets.yml.
		const builtinEntries = settings.get("secrets.enabled") ? builtinCredentialSecretEntries() : [];
		const allEntries = [...fileEntries, ...envEntries, ...builtinEntries];
		if (allEntries.length > 0) {
			obfuscator = new SecretObfuscator(allEntries);
		}
	}
	const secretsEnabled = obfuscator?.hasSecrets() === true;

	const existingSession = deobfuscateSessionContext(storedSessionContext, obfuscator);

	const existingBranch = logger.time("getSessionBranch", () => sessionManager.getBranch());
	const hasExistingSession = existingBranch.length > 0;
	const hasThinkingEntry = existingBranch.some(entry => entry.type === "thinking_level_change");
	const hasServiceTierEntry = existingBranch.some(entry => entry.type === "service_tier_change");

	const hasExplicitModel = options.model !== undefined || options.modelPattern !== undefined;
	const modelMatchPreferences = {
		usageOrder: settings.getStorage()?.getModelUsageOrder(),
	};

	let model = options.model;
	let modelFallbackMessage: string | undefined;
	// If session has data, try to restore model from it.
	// Skip restore when an explicit model was requested.
	const defaultModelStr = familyOnly ? undefined : existingSession.models.default;
	const roleOrSelector = familyOnly
		? undefined
		: (options.startupModelSelector ??
			options.modelPattern ??
			(options.model ? undefined : (hasExistingSession && defaultModelStr) || defaultRole));
	const selector = roleOrSelector && expandRoleAlias(roleOrSelector, settings);
	const automaticProvider = getAutomaticModelProvider(selector);
	const parsedSelector = selector ? parseModelString(selector) : undefined;
	const selectedProvider = parsedSelector?.provider ?? options.model?.provider;
	const codexId = selectedProvider === "openai-codex" ? (parsedSelector?.id ?? options.model?.id) : undefined;
	const cachedCodex = codexId ? modelRegistry.getCachedCodexModel(codexId) : undefined;
	const refreshProvider =
		getDefaultModelRefreshProvider(selector, modelRegistry) ??
		(selectedProvider === "kiro" && parsedSelector && !modelRegistry.find(selectedProvider, parsedSelector.id)
			? selectedProvider
			: codexId && !cachedCodex
				? "openai-codex"
				: undefined);
	const scopedModels = [...(options.scopedModels ?? [])];
	const refreshStartupModel = async (current = () => true): Promise<Model | undefined> => {
		if (refreshProvider === "kiro" || (refreshProvider === "openai-codex" && !getAutomaticModelProvider(selector)))
			await modelRegistry.refreshProvider(refreshProvider, "online-if-uncached");
		else if (refreshProvider) await modelRegistry.refreshAutomaticModelCatalog(refreshProvider);
		if (!current()) return undefined;
		if (options.startupScopePatterns) {
			const resolved = await resolveModelScope(options.startupScopePatterns, modelRegistry, modelMatchPreferences);
			if (!current()) return undefined;
			scopedModels.splice(0, scopedModels.length, ...resolved);
			return resolved.find(entry => entry.model.provider === refreshProvider)?.model;
		}
		const candidates = modelRegistry
			.getAvailable()
			.filter(
				candidate =>
					candidate.provider === refreshProvider &&
					(!options.scopedModels?.length ||
						options.scopedModels.some(
							scoped => scoped.model.provider === candidate.provider && scoped.model.id === candidate.id,
						)),
			);
		if (!selector) return candidates.find(candidate => candidate.id === options.model?.id);
		return resolveModelRoleValue(selector, candidates, {
			allowChatOnly: hasExplicitModel || (hasExistingSession && !!defaultModelStr),
			settings,
			matchPreferences: modelMatchPreferences,
			modelRegistry,
		}).model;
	};
	if (refreshProvider && !options.inputReady) model = (await refreshStartupModel()) ?? model;
	if (!hasExplicitModel && !model && hasExistingSession && defaultModelStr) {
		await logger.time("restoreSessionModel", async () => {
			const parsedModel = parseModelString(defaultModelStr);
			if (parsedModel) {
				const restoredModel = modelRegistry.find(parsedModel.provider, parsedModel.id);
				if (restoredModel && modelRegistry.isModelAvailable(restoredModel)) {
					model = restoredModel;
				}
			}
			if (!model) {
				modelFallbackMessage = `Could not restore model ${defaultModelStr}`;
			}
		});
	}

	const defaultRoleSpec = familyOnly
		? { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false, warning: undefined }
		: logger.time("resolveDefaultModelRole", () =>
				resolveModelRoleValue(settings.getModelRole("default"), modelRegistry.getAvailable(), {
					settings,
					matchPreferences: modelMatchPreferences,
					modelRegistry,
				}),
			);
	// If still no model, try settings default.
	// Skip settings fallback when an explicit model was requested.
	if (
		!hasExplicitModel &&
		!model &&
		!(options.inputReady && refreshProvider && defaultModelStr) &&
		defaultRoleSpec.model
	) {
		const settingsDefaultModel = defaultRoleSpec.model;
		logger.time("resolveSettingsDefaultModel", () => {
			// defaultRoleSpec.model already comes from modelRegistry.getAvailable(),
			// so re-validating auth here just repeats the expensive lookup path.
			model = settingsDefaultModel;
		});
	}

	if (model && cachedCodex && model.provider === "openai-codex" && model.id === cachedCodex.id) {
		model = {
			...model,
			experimentalSupportedTools: cachedCodex.experimentalSupportedTools,
			modelMessages: cachedCodex.modelMessages,
		};
	}
	const taskDepth = options.taskDepth ?? 0;
	let thinkingLevel = options.thinkingLevel;

	// If session has data and includes a thinking entry, restore it
	if (thinkingLevel === undefined && hasExistingSession && hasThinkingEntry) {
		thinkingLevel = parseThinkingLevel(existingSession.thinkingLevel);
	}

	if (thinkingLevel === undefined && !hasExplicitModel && !hasThinkingEntry && defaultRoleSpec.explicitThinkingLevel) {
		thinkingLevel = defaultRoleSpec.thinkingLevel;
	}

	// Fall back to settings default
	if (thinkingLevel === undefined) {
		thinkingLevel = settings.get("defaultThinkingLevel");
	}
	const requestedThinkingLevel = thinkingLevel;
	if (model) {
		const resolvedModel = model;
		thinkingLevel = logger.time("resolveThinkingLevelForModel", () =>
			resolveThinkingLevelForModel(resolvedModel, thinkingLevel),
		);
	}
	const toolSettings = new Proxy(settings, {
		get(target, property) {
			if (property === "get") {
				return (path: Parameters<typeof settings.get>[0]) =>
					path === "context.loadingMode" ? contextLoadingMode : settings.get(path);
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	registerContextExecutionSettingsAlias(toolSettings, settings);
	registerRemotePermissionSettingsAlias(toolSettings, settings);

	let preparedSystemPromptInputs =
		options.preparedSystemPromptInputs ??
		(await logger.time("prepareSystemPromptInputs", preparePromptInputs, {
			cwd,
			customPrompt: typeof options.systemPrompt === "string" ? options.systemPrompt : undefined,
			skills: options.skills,
			contextFiles: workspace ? undefined : options.contextFiles,
			skillsSettings,
			disabledExtensions: disabledExtensionIds,
		}));
	const skills: Skill[] = [...preparedSystemPromptInputs.skills];
	const skillWarnings: SkillWarning[] = [...preparedSystemPromptInputs.skillWarnings];

	// Rules, including conditional streaming rules, belong to the effective workspace.
	const ttsrManager = new TtsrManager(settings.getGroup("ttsr"));
	const rulebookRules: Rule[] = [];
	const alwaysApplyRules: Rule[] = [];
	let rulesCwd = path.resolve(cwd);
	const loadWorkspaceRules = async (currentCwd: string, injectedRules: string[]): Promise<void> => {
		const rulesResult =
			options.rules !== undefined && path.resolve(currentCwd) === path.resolve(cwd)
				? { items: options.rules }
				: await loadCapability<Rule>(ruleCapability.id, { cwd: currentCwd });
		ttsrManager.clearRules();
		rulebookRules.splice(0);
		alwaysApplyRules.splice(0);
		for (const rule of rulesResult.items) {
			const isTtsrRule = rule.condition && rule.condition.length > 0 ? ttsrManager.addRule(rule) : false;
			if (isTtsrRule) continue;
			if (rule.alwaysApply === true) {
				alwaysApplyRules.push(rule);
				continue;
			}
			if (rule.description) rulebookRules.push(rule);
		}
		ttsrManager.restoreInjected(injectedRules);
		rulesCwd = path.resolve(currentCwd);
	};
	await logger.time("discoverTtsrRules", () => loadWorkspaceRules(cwd, existingSession.injectedTtsrRules));

	const contextFiles = [...preparedSystemPromptInputs.contextFiles];

	let agent: Agent;
	let hasSession = false;
	// LSP is opt-in: a language server initialized against a very large workspace
	// (e.g. terraform-ls on a multi-repo tree) can stream unbounded output that is
	// buffered without limit and exhausts process memory (OOM). `lsp.enabled` is
	// the master switch — it gates the startup warmup and write/edit diagnostics.
	const enableLsp = options.enableLsp ?? settings.get("lsp.enabled") ?? false;
	const backgroundJobsEnabled = isBackgroundJobSupportEnabled(settings);
	const asyncMaxJobs = Math.min(100, Math.max(1, settings.get("async.maxJobs") ?? 100));
	const ASYNC_INLINE_RESULT_MAX_CHARS = 12_000;
	const ASYNC_PREVIEW_MAX_CHARS = 4_000;
	const formatAsyncResultForFollowUp = async (result: string): Promise<string> => {
		if (result.length <= ASYNC_INLINE_RESULT_MAX_CHARS) {
			return result;
		}

		const preview = `${result.slice(0, ASYNC_PREVIEW_MAX_CHARS)}\n\n[Output truncated. Showing first ${ASYNC_PREVIEW_MAX_CHARS.toLocaleString()} characters.]`;
		try {
			const { path: artifactPath, id: artifactId } = await sessionManager.allocateArtifactPath("async");
			if (artifactPath && artifactId) {
				await Bun.write(artifactPath, result);
				return `${preview}\nFull output: artifact://${artifactId}`;
			}
		} catch (error) {
			logger.warn("Failed to persist async follow-up artifact", {
				error: error instanceof Error ? error.message : String(error),
			});
		}

		return preview;
	};
	const certificateJobsEnabled = options.enableCertificateJobs ?? sessionManager.isPersisted();
	const asyncJobManager =
		backgroundJobsEnabled || certificateJobsEnabled
			? new AsyncJobManager({
					maxRunningJobs: asyncMaxJobs,
					getOwnerId: () => session?.sessionId,
					onJobCancelled: job => session?.recordCancelledAsyncJob(job),
					onJobProgress: (jobId, details) => session?.reportAsyncJobProgress(jobId, details),
					onJobChanged: job => session?.reportAsyncJobProgress(job.id),
					onJobComplete: async (jobId, result, job) => {
						if (!session) return;
						if (job?.type === "telemetry" || job?.type === "terminal") {
							const text = job.type === "telemetry" ? `${job.id} · ${result}` : result;
							await session.recordBackgroundOutcome(job, text);
							return;
						}
						if (asyncJobManager!.isDeliverySuppressed(jobId)) return;
						const formattedResult = await formatAsyncResultForFollowUp(result);
						if (asyncJobManager!.isDeliverySuppressed(jobId)) return;

						const message = prompt.render(asyncResultTemplate, { jobId, result: formattedResult });
						const durationMs = job ? Math.max(0, Date.now() - job.startTime) : undefined;
						await session.sendCustomMessage(
							{
								customType: "async-result",
								content: message,
								display: true,
								attribution: "agent",
								details: {
									jobId,
									type: job?.type,
									label: job?.label,
									durationMs,
									execution: job?.resultDetails?.execution,
									certificate: job?.resultDetails?.certificate,
								},
							},
							{ deliverAs: "followUp", triggerTurn: true },
						);
					},
				})
			: undefined;

	const pythonKernelOwnerId = `agent-session:${Snowflake.next()}`;

	try {
		const getActiveModelString = (): string | undefined => {
			const activeModel = agent?.state.model;
			if (activeModel) return formatModelString(activeModel);
			if (model) return formatModelString(model);
			return undefined;
		};
		const profileService = options.personProfileService ?? personProfileService;
		const deviceService = options.machineProfileService ?? machineProfileService;
		const getTenantFilesystemFence = workspace
			? (extras: SessionFenceExtras = {}) =>
					resolveSessionFence(workspace.cwd, toolSettings, {
						...extras,
						tenantSiblingRoots: tenantSiblingDirectories(workspace),
					})
			: undefined;
		const toolSession: ToolSession = {
			getModel: () => agent?.state.model ?? model,
			getThinkingLevel: () => session?.thinkingLevel ?? thinkingLevel,
			waitForSteering: signal => agent.waitForSteering(signal),
			getUserInteractions: () => session.userInteractions,
			getInteractionIdentity: itemId => session.getInteractionIdentity(itemId),
			publishAsyncQuestions: (itemId, questions, questionIds) =>
				session.publishAsyncQuestions(itemId, questions, questionIds),
			deliverAsyncAnswer: (itemId, questionId, answer) => session.deliverAsyncAnswer(itemId, questionId, answer),
			reportInteractionFailure: (itemId, error) => session.reportInteractionFailure(itemId, error),
			personProfileService: profileService,
			machineProfileService: deviceService,
			cwd,
			getTenantFilesystemFence,
			resolveTenantReadPath:
				workspace &&
				createTenantReadPathResolver(
					workspace,
					operatorAgentDir,
					options.contextService && path.dirname(options.contextService.loginProfilesDir),
				),
			hasUI: options.hasUI ?? false,
			enableLsp,
			get hasEditTool() {
				const requestedToolNames = options.toolNames
					? [...new Set(options.toolNames.map(name => name.toLowerCase()))]
					: undefined;
				return !requestedToolNames || requestedToolNames.includes("edit");
			},
			skipPythonPreflight: options.skipPythonPreflight,
			forcePythonWarmup: options.forcePythonWarmup,
			contextFiles,
			skills,
			get preparedSystemPromptInputs() {
				return preparedSystemPromptInputs;
			},
			eventBus,
			outputSchema: options.outputSchema,
			requireSubmitResultTool: options.requireSubmitResultTool,
			taskDepth: options.taskDepth ?? 0,
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getSessionManager: () => sessionManager,
			getActiveHumanQuestion: () => session.getActiveHumanQuestion(),
			previewLoadBalancer: (callId, signal) => session.previewLoadBalancer(callId, signal),
			showInventory: (query, execution, signal, toolCallId) =>
				session.showInventoryFromTool(query, execution, signal, toolCallId),
			getActiveHumanInput: () => session.getActiveHumanInput(),
			getSupportSynopsisInputBudget: () => session.getSupportSynopsisInputBudget(),
			requestSupportSynopsis: (input, signal) => session.requestSupportSynopsis(input, signal),
			resolveSupportModel: async () => {
				const model = session.model;
				if (!model) return;
				if (familyOnly || (options.hasUI && taskDepth === 0)) return session.authorizeFamilyRequest(model);
				const apiKey = await modelRegistry.getApiKey(model, session.sessionId);
				if (apiKey && model === session.model) return { model, apiKey };
			},
			getActiveTlsEvidenceMode: () => session.getActiveTlsEvidenceMode(),
			getActiveAIAssistantAdmission: () => session.getActiveAIAssistantAdmission(),
			mediaBlobStore: sessionManager.getBlobStore(),
			appendMediaMessage: message => {
				agent.appendMessage(message);
				sessionManager.appendMessage(message);
			},
			getPythonKernelOwnerId: () => pythonKernelOwnerId,
			assertPythonExecutionAllowed: () => session?.assertPythonExecutionAllowed(),
			trackPythonExecution: (execution, abortController) =>
				session ? session.trackPythonExecution(execution, abortController) : execution,
			getSessionId: () => sessionManager.getSessionId?.() ?? null,
			getSessionSpawns: () => options.spawns ?? "*",
			getModelString: () => (hasExplicitModel && model ? formatModelString(model) : undefined),
			getActiveModelString,
			getModelFamily: () => session?.modelFamily,
			getFamilyVisionModel: familyOnly ? () => session?.getFamilyVisionModel() : undefined,
			authorizeModel: familyOnly ? model => session.authorizeFamilyRequest(model) : undefined,
			getPlanModeState: () => session.getPlanModeState(),
			getCompactContext: () => session.formatCompactContext(),
			getTodoPhases: () => session.getTodoPhases(),
			setTodoPhases: phases => session.setTodoPhases(phases),
			getActiveTools: () => session.getActiveToolNames(),
			getToolDefinition: name => session.getModelToolDefinition(name),
			getDiscoverableTools: () => session.getDiscoverableTools(),
			getDiscoverableToolSearchIndex: () => session.getDiscoverableToolSearchIndex(),
			activateDiscoveredTools: toolNames => session.activateDiscoveredTools(toolNames),
			getCheckpointState: () => session.getCheckpointState(),
			setCheckpointState: state => session.setCheckpointState(state ?? undefined),
			getToolChoiceQueue: () => session.toolChoiceQueue,
			buildToolChoice: name => {
				const m = session.model;
				return m ? buildNamedToolChoice(name, m) : undefined;
			},
			steer: msg =>
				session.agent.steer({
					role: "custom",
					customType: msg.customType,
					content: msg.content,
					display: false,
					details: msg.details,
					attribution: "agent",
					timestamp: Date.now(),
				}),
			peekQueueInvoker: () => session.peekQueueInvoker(),
			allocateOutputArtifact: async toolType => {
				try {
					return await sessionManager.allocateArtifactPath(toolType);
				} catch {
					return {};
				}
			},
			get obfuscator() {
				return obfuscator;
			},
			settings: toolSettings,
			getConnectedAccount: () => connectedAccountForExecution(settings),
			getContextService: async () => contextServiceRef,
			authStorage,
			modelRegistry,
			asyncJobManager: backgroundJobsEnabled ? asyncJobManager : undefined,
			certificateJobManager: certificateJobsEnabled ? asyncJobManager : undefined,
		};

		// Initialize the internal URL router for built-in protocols.
		const internalRouter = new InternalUrlRouter();
		const getArtifactsDir = () => sessionManager.getArtifactsDir();
		internalRouter.register(new AgentProtocolHandler({ getArtifactsDir }));
		internalRouter.register(
			new ArtifactProtocolHandler({
				getArtifactsDir,
				getSessionId: () => sessionManager.getSessionId(),
				readArtifact: async id => {
					const sessionId = sessionManager.getSessionId();
					await assertWorkspaceContext?.();
					const text = await sessionManager.readToolOutputArtifact(id, sessionId);
					await assertWorkspaceContext?.();
					return sessionId === sessionManager.getSessionId() ? text : undefined;
				},
			}),
		);
		internalRouter.register(
			new MemoryProtocolHandler({
				getMemoryRoot: () => getMemoryRoot(agentDir, sessionManager.getCwd()),
			}),
		);
		internalRouter.register(
			new LocalProtocolHandler({
				getArtifactsDir,
				getSessionId: () => sessionManager.getSessionId(),
			}),
		);
		internalRouter.register(
			new SkillProtocolHandler({
				getSkills: () => skills,
			}),
		);
		internalRouter.register(
			new RuleProtocolHandler({
				getRules: () => [...getBundledRules(), ...rulebookRules, ...alwaysApplyRules],
			}),
		);
		const identityResources = new InternalDocsProtocolHandler({
			personProfileService: profileService,
			machineProfileService: deviceService,
			getContextStatus: () => {
				try {
					return contextServiceRef.getStatus() ?? null;
				} catch {
					// ContextService.instance throws if not initialized; ignore.
					return null;
				}
			},
			// Read live rather than captured, for the same reason as the model: `--no-sandbox` and
			// `sandbox.enabled` are per-session, so the answer must reflect this session (#2554).
			getContainment: () => {
				const fence = getTenantFilesystemFence?.() ?? resolveSessionFence(process.cwd(), settings);
				return containmentStatus(fence !== undefined, process.platform, undefined, fence);
			},
			// Read live rather than captured: `session.model` is a read-through to agent state, so a
			// mid-session Ctrl+P switch shows up on the next xcsh://about read (#2459).
			getActiveModel: () =>
				buildActiveModelSnapshot({
					model: session?.model,
					resolutionSource: session?.modelResolutionSource ?? "config",
					roles: {
						smol: settings.getModelRole("smol"),
						slow: settings.getModelRole("slow"),
						plan: settings.getModelRole("plan"),
					},
				}),
			getPluginRoots: () => listXcshPluginRoots(os.homedir(), cwd).then(r => r.roots),
			// Classification follows explicit session relocation events, not command-local `cd` and not the
			// process cwd. Model bash calls reset to this session root on every invocation (#2724).
			fleetDeps: { cwd: createLiveCwdGetter(cwd, eventBus) },
		});
		internalRouter.register(identityResources);
		internalRouter.register(new JobsProtocolHandler({ getAsyncJobManager: () => asyncJobManager }));
		toolSession.internalRouter = internalRouter;
		toolSession.getArtifactsDir = getArtifactsDir;
		toolSession.agentOutputManager = new AgentOutputManager(
			getArtifactsDir,
			options.parentTaskPrefix ? { parentPrefix: options.parentTaskPrefix } : undefined,
		);

		// Create built-in tools (already wrapped with meta notice formatting)
		const builtinTools =
			options.toolNames?.length === 0
				? []
				: await logger.time("createAllTools", createTools, toolSession, options.toolNames);
		const xcshApi = builtinTools.find(tool => tool instanceof XcshApiTool);

		profileMark("session: built-in tools registered");
		const customTools: CustomTool[] = [];

		// This is a bundled capability, so an explicit tool scope must govern it just
		// like createTools() governs the built-ins. In particular, --no-tools passes
		// an empty list and must not expose generate_image merely because credentials exist.
		const imageToolRequested =
			options.toolNames === undefined || options.toolNames.some(name => name.toLowerCase() === "generate_image");
		if (imageToolRequested) {
			const geminiImageTools = await logger.time("getGeminiImageTools", getGeminiImageTools);
			if (geminiImageTools.length > 0) {
				customTools.push(...(geminiImageTools as unknown as CustomTool[]));
			}
		}

		// Discover and load custom tools from .omp/tools/, .xcsh/tools/, etc.
		const builtInToolNames = builtinTools.map(t => t.name);
		const discoveredCustomTools = await logger.time(
			"discoverAndLoadCustomTools",
			discoverAndLoadCustomTools,
			[],
			cwd,
			builtInToolNames,
			action => queueResolveHandler(toolSession, action),
		);
		for (const { path, error } of discoveredCustomTools.errors) {
			logger.error("Custom tool load failed", { path, error });
		}
		if (discoveredCustomTools.tools.length > 0) {
			customTools.push(...discoveredCustomTools.tools.map(loaded => loaded.tool));
		}

		const inlineExtensions: ExtensionFactory[] = options.extensions ? [...options.extensions] : [];
		if (customTools.length > 0) {
			inlineExtensions.push(createCustomToolsExtension(customTools));
		}

		// Load extensions (discovers from standard locations + configured paths)
		let extensionsResult: LoadExtensionsResult;
		if (options.preloadedExtensions) {
			extensionsResult = options.preloadedExtensions;
		} else if (options.disableExtensionDiscovery) {
			const configuredPaths = options.additionalExtensionPaths ?? [];
			extensionsResult = await logger.time(
				"loadExtensions",
				loadExtensions,
				configuredPaths,
				cwd,
				eventBus,
				options.bundledExtensions ?? [],
			);
			for (const { path, error } of extensionsResult.errors) {
				logger.error("Failed to load extension", { path, error });
			}
		} else {
			// Merge CLI extension paths with settings extension paths
			const configuredPaths = [
				path.join(agentDir, "extensions"),
				...(options.additionalExtensionPaths ?? []),
				...(settings.get("extensions") ?? []),
			];
			const disabledExtensionIds = settings.get("disabledExtensions") ?? [];
			extensionsResult = await logger.time(
				"discoverAndLoadExtensions",
				discoverAndLoadExtensions,
				configuredPaths,
				cwd,
				eventBus,
				disabledExtensionIds,
			);
			for (const { path, error } of extensionsResult.errors) {
				logger.error("Failed to load extension", { path, error });
			}
		}

		// Load inline extensions from factories
		if (inlineExtensions.length > 0) {
			for (let i = 0; i < inlineExtensions.length; i++) {
				const factory = inlineExtensions[i];
				const loaded = await loadExtensionFromFactory(
					factory,
					cwd,
					eventBus,
					extensionsResult.runtime,
					`<inline-${i}>`,
				);
				extensionsResult.extensions.push(loaded);
			}
		}

		// Process provider registrations queued during extension loading.
		// This must happen before the runner is created so that models registered by
		// extensions are available for model selection on session resume / fallback.
		const activeExtensionSources = extensionsResult.extensions.map(extension => extension.path);
		modelRegistry.syncExtensionSources(activeExtensionSources);
		for (const sourceId of new Set(activeExtensionSources)) {
			modelRegistry.clearSourceRegistrations(sourceId);
		}
		if (extensionsResult.runtime.pendingProviderRegistrations.length > 0) {
			for (const { name, config, sourceId } of extensionsResult.runtime.pendingProviderRegistrations) {
				try {
					modelRegistry.registerProvider(name, config, sourceId);
				} catch (error) {
					if (!familyOnly) throw error;
					logger.warn("Could not register model provider", { provider: name, error: String(error) });
				}
			}
			extensionsResult.runtime.pendingProviderRegistrations = [];
		}

		// A saved model may also arrive through extensions or background discovery.
		// Do not leave an early settings fallback selected when it becomes available.
		if (!hasExplicitModel && hasExistingSession && defaultModelStr) {
			const parsedModel = parseModelString(defaultModelStr);
			if (parsedModel && (model?.provider !== parsedModel.provider || model?.id !== parsedModel.id)) {
				const restoredModel = modelRegistry.find(parsedModel.provider, parsedModel.id);
				if (restoredModel && modelRegistry.isModelAvailable(restoredModel)) {
					model = restoredModel;
					modelFallbackMessage = undefined;
					thinkingLevel = resolveThinkingLevelForModel(model, requestedThinkingLevel);
				}
			}
		}

		// Resolve deferred --model pattern now that extension models are registered.
		if (!model && options.modelPattern) {
			const matchPreferences = {
				usageOrder: settings.getStorage()?.getModelUsageOrder(),
			};
			const resolved = resolveCliModel({
				cliModel: options.modelPattern,
				modelRegistry,
				preferences: matchPreferences,
			});
			if (resolved.model) {
				model = resolved.model;
				modelFallbackMessage = undefined;
			} else {
				modelFallbackMessage = resolved.error ?? `Model "${options.modelPattern}" not found`;
			}
		}

		// Fall back to first available model with a valid API key.
		// Skip fallback if the user explicitly requested a model via --model that wasn't found.
		if (!familyOnly && !model && !options.modelPattern && !(options.inputReady && refreshProvider)) {
			// Scope automatic selection to providers the user has actually configured
			// in models.yml. This keeps a stray credential for an unconfigured provider
			// (e.g. an expired AWS_PROFILE that makes Bedrock look "authenticated") from
			// ever being selected, and stops us probing the entire bundled catalog. A
			// fresh install (nothing configured) falls straight through to /model guidance
			// instead of walking legacy catalog entries the proxy can't serve.
			const configuredProviders = modelRegistry.getConfiguredProviderIds();
			// A configured automatic role is restricted to its provider and model family.
			const scopedAutomaticProvider =
				automaticProvider &&
				(configuredProviders.has(automaticProvider) || modelRegistry.authStorage.hasAuth(automaticProvider));
			const candidates = scopedAutomaticProvider
				? []
				: modelRegistry
						.getAll()
						.filter(
							candidate =>
								configuredProviders.has(candidate.provider) && candidate.litellmAudit?.capability !== "chat",
						);
			const defaults = new Set(
				[...configuredProviders].map(provider => findProviderDefaultModel(provider, candidates, modelRegistry)),
			);
			const isProviderDefault = (candidate: Model): boolean => defaults.has(candidate);
			const orderedCandidates = [
				...candidates.filter(isProviderDefault),
				...candidates.filter(candidate => !isProviderDefault(candidate)),
			];
			for (const candidate of orderedCandidates) {
				if (modelRegistry.isModelAvailable(candidate)) {
					model = candidate;
					break;
				}
			}
			if (model) {
				if (modelFallbackMessage) {
					modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
				}
			} else {
				modelFallbackMessage ??=
					defaultRoleSpec.warning ??
					"No models available. Open /model in an interactive session to connect a provider.";
			}
		}

		// Discover custom commands (TypeScript slash commands)
		const customCommandsResult: CustomCommandsLoadResult = options.disableExtensionDiscovery
			? { commands: [], errors: [] }
			: await logger.time("discoverCustomCommands", loadCustomCommandsInternal, { cwd, agentDir });
		if (!options.disableExtensionDiscovery) {
			for (const { path, error } of customCommandsResult.errors) {
				logger.error("Failed to load custom command", { path, error });
			}
		}

		let extensionRunner: ExtensionRunner | undefined;
		if (extensionsResult.extensions.length > 0 || !options.disableExtensionDiscovery) {
			extensionRunner = new ExtensionRunner(
				extensionsResult.extensions,
				extensionsResult.runtime,
				cwd,
				sessionManager,
				modelRegistry,
				settings,
			);
		}

		const getSessionContext = () => ({
			sessionManager,
			modelRegistry,
			model: agent.state.model,
			authorizeModel: familyOnly ? (model: Model) => session.authorizeFamilyRequest(model) : undefined,
			thinkingLevel: session?.thinkingLevel ?? thinkingLevel,
			isIdle: () => !session.isStreaming,
			hasQueuedMessages: () => session.queuedMessageCount > 0,
			abort: () => {
				session.abort();
			},
			settings,
		});
		const toolContextStore = new ToolContextStore(getSessionContext);

		const registeredTools = extensionRunner?.getAllRegisteredTools() ?? [];
		let wrappedExtensionTools: Tool[];

		if (extensionRunner) {
			// With extension runner: convert CustomTools to ToolDefinitions and wrap all together
			const allCustomTools = [
				...registeredTools,
				...(options.customTools?.map(tool => {
					const definition = isCustomTool(tool) ? customToolToDefinition(tool) : tool;
					return { definition, extensionPath: "<sdk>" };
				}) ?? []),
			];
			wrappedExtensionTools = wrapRegisteredTools(allCustomTools, extensionRunner);
		} else {
			// Without extension runner: wrap CustomTools directly with CustomToolAdapter
			// ToolDefinition items require ExtensionContext and cannot be used without a runner
			const customToolContext = (): CustomToolContext => ({
				sessionManager,
				modelRegistry,
				model: agent?.state.model,
				authorizeModel: familyOnly ? model => session.authorizeFamilyRequest(model) : undefined,
				thinkingLevel: session?.thinkingLevel ?? thinkingLevel,
				isIdle: () => !session?.isStreaming,
				hasQueuedMessages: () => (session?.queuedMessageCount ?? 0) > 0,
				abort: () => session?.abort(),
				settings,
			});
			wrappedExtensionTools = (options.customTools ?? [])
				.filter(isCustomTool)
				.map(tool => CustomToolAdapter.wrap(tool, customToolContext));
		}

		// All built-in tools are active (conditional tools like git/ask return null from factory if disabled)
		const resolveTenantWritePath =
			workspace && createTenantWritePathResolver(workspace, toolSession.resolveTenantReadPath!);
		const toolRegistry = new Map<string, Tool>();
		const registerTool = (tool: Tool) => {
			if (workspace) {
				const execute: typeof tool.execute = async (id, params, ...rest) => {
					await assertWorkspaceContext!();
					let input = params;
					if (tool.name === "write") {
						const file = params.path;
						if (typeof file !== "string" || file.includes("::") || file.includes("://")) {
							throw new Error(
								"Provide a filesystem path for Write in the active tenant workspace or an allowed named location.",
							);
						}
						input = { ...params, path: resolveTenantWritePath!(file) };
					}
					const fence = getTenantFilesystemFence!();
					if (fence) {
						const decision = evaluateToolCall({ toolName: tool.name, input, cwd: workspace.cwd, fence });
						if (decision.block) {
							const blockedPath = decision.path;
							if (blockedPath && fence.deny.some(root => pathIsWithin(root, blockedPath))) {
								throw new Error("The path is in a sibling directory outside the active tenant workspace.");
							}
							throw new Error(decision.reason);
						}
					}
					return tool.execute(id, input, ...rest);
				};
				toolRegistry.set(
					tool.name,
					new Proxy(tool, {
						get(target, property) {
							return property === "execute" ? execute : Reflect.get(target, property, target);
						},
					}),
				);
			} else {
				toolRegistry.set(tool.name, tool);
			}
		};
		for (const tool of builtinTools) registerTool(tool);
		for (const tool of wrappedExtensionTools) registerTool(wrapAsyncTool(tool, toolSession));
		if (extensionRunner) {
			for (const tool of toolRegistry.values()) {
				toolRegistry.set(tool.name, new ExtensionToolWrapper(tool, extensionRunner));
			}
		}
		if (model?.provider === "cursor") {
			toolRegistry.delete("edit");
		}
		for (const excludedToolName of options.excludedToolNames ?? []) {
			toolRegistry.delete(excludedToolName.toLowerCase());
		}

		const hasDeferrableTools = Array.from(toolRegistry.values()).some(tool => tool.deferrable === true);
		if (!hasDeferrableTools) {
			toolRegistry.delete("resolve");
		} else if (!toolRegistry.has("resolve")) {
			const resolveTool = await logger.time("createTools:resolve:session", HIDDEN_TOOLS.resolve, toolSession);
			if (resolveTool) {
				toolRegistry.set(resolveTool.name, wrapToolWithMetaNotice(resolveTool));
			}
		}

		let cursorEventEmitter: ((event: AgentEvent) => void) | undefined;
		const cursorExecHandlers = new CursorExecHandlers({
			cwd,
			tools: toolRegistry,
			getToolContext: () => toolContextStore.getContext(),
			emitEvent: event => cursorEventEmitter?.(event),
		});

		const repeatToolDescriptions = settings.get("repeatToolDescriptions");
		const contextProfileCollector = new ContextProfileCollector(contextLoadingMode);
		const eagerTasks = settings.get("task.eager");
		const intentField = settings.get("tools.intentTracing") || $flag("PI_INTENT_TRACING") ? INTENT_FIELD : undefined;
		let hasRenderedSystemPrompt = false;
		const prepareCurrentSystemPromptInputs = async (): Promise<PreparedSystemPromptInputs> => {
			const currentCwd = getEffectivePromptCwd();
			const relocated = path.resolve(preparedSystemPromptInputs.cwd) !== path.resolve(currentCwd);
			preparedSystemPromptInputs = await preparePromptInputs({
				cwd: currentCwd,
				customPrompt: typeof options.systemPrompt === "string" ? options.systemPrompt : undefined,
				skills: relocated ? undefined : options.skills,
				contextFiles: workspace || relocated ? undefined : options.contextFiles,
				skillsSettings: settings.getGroup("skills"),
				disabledExtensions: settings.get("disabledExtensions") ?? [],
			});
			skills.splice(0, skills.length, ...preparedSystemPromptInputs.skills);
			skillWarnings.splice(0, skillWarnings.length, ...preparedSystemPromptInputs.skillWarnings);
			contextFiles.splice(0, contextFiles.length, ...preparedSystemPromptInputs.contextFiles);
			return preparedSystemPromptInputs;
		};
		const extensionToolNames = new Set(wrappedExtensionTools.map(tool => tool.name));
		const rebuildSystemPrompt = async (toolNames: string[], tools: Map<string, AgentTool>): Promise<string> => {
			toolContextStore.setToolNames(toolNames);
			const contextReady = authenticatedClassificationContext(
				contextServiceRef.getStatus(),
				captureNextContextExecution(settings),
			);
			const promptTools = buildSystemPromptToolMetadata(tools);
			if (!contextReady) {
				for (const [name, tool] of tools) {
					const available = session
						? session.getModelToolDefinition(name, contextReady)
						: extensionToolNames.has(name)
							? tool
							: publicNativeTool(tool);
					if (!available) promptTools.delete(name);
					else if (available !== tool)
						promptTools.set(name, { label: tool.label, description: available.description });
				}
				toolNames = toolNames.filter(name => promptTools.has(name));
			}
			const discoverableTools = session
				? session.getDiscoverableTools(contextReady)
				: collectDiscoverableTools(tools.values()).filter(tool => {
						if (["search_tool_bm25", "resolve"].includes(tool.name) || !promptTools.has(tool.name)) return false;
						if (tool.name === "request_user_input_async")
							return (
								asyncQuestionsSupported(model, taskDepth) &&
								(options.toolNames === undefined || options.toolNames.includes(tool.name))
							);
						if (tool.name === "request_user_input")
							return (
								taskDepth === 0 &&
								(existingSession.mode === "plan" || settings.get("interactions.waitingInDefault")) &&
								(options.toolNames === undefined || options.toolNames.includes(tool.name))
							);
						return true;
					});
			const discovery = promptTools.get("search_tool_bm25");
			if (discovery) discovery.description = renderSearchToolBm25Description(discoverableTools);
			const currentCwd = getEffectivePromptCwd();
			if (rulesCwd !== path.resolve(currentCwd)) {
				await loadWorkspaceRules(currentCwd, sessionManager.buildSessionContext().injectedTtsrRules);
			}

			const memoryInstructions = await buildMemoryToolDeveloperInstructions(
				agentDir,
				settings,
				currentCwd,
				workspace ? "inline" : "read",
			);

			// Resolve F5 XC login profile for the prompt. Read fresh each rebuild so tool-triggered
			// rebuilds reflect the most recent /login activate. Mid-session context changes without a
			// tool change are handled via custom_message injection in the onContextChange listener.
			let contextForPrompt:
				| {
						tenant: string;
						namespace: string;
						credentialSource: string;
						authStatus: string;
						apiUrl?: string;
						envVars?: Record<string, string>;
				  }
				| undefined;
			try {
				const selectedStatus = contextServiceRef.getStatus();
				const admitted = currentContextExecution();
				const status = admitted
					? {
							...selectedStatus,
							isConfigured: Boolean(admitted.environment.XCSH_API_URL && admitted.environment.XCSH_API_TOKEN),
							activeContextTenant: admitted.environment.XCSH_TENANT,
							activeContextNamespace: admitted.environment.XCSH_NAMESPACE,
							activeContextUrl: admitted.environment.XCSH_API_URL,
							activeManagedTenant: admitted.delegatedTenant?.routeName,
							credentialSource: admitted.authority,
							authStatus: "unknown",
						}
					: selectedStatus;
				// The LLM needs to anchor on tenant + namespace regardless of whether credentials
				// come from a named context or from XCSH_API_URL/XCSH_API_TOKEN env vars. For the
				// env-only path, activeContextName is null but activeContextTenant (derived from
				// XCSH_API_URL) is still set and credentialSource is "environment". Guard on
				// tenant, not name, so env-backed deployments also get the prompt anchor.
				if (status?.isConfigured && status.activeContextTenant) {
					contextForPrompt = {
						tenant: status.activeManagedTenant
							? `${status.activeContextTenant} → ${status.activeManagedTenant}`
							: status.activeContextTenant,
						namespace: status.activeContextNamespace ?? "default",
						credentialSource: status.credentialSource,
						authStatus: status.authStatus,
						apiUrl: admitted?.environment.XCSH_API_URL ?? selectedStatus?.activeContextUrl ?? undefined,
					};
					const sensitiveKeys = admitted
						? new Set(admitted.sensitiveKeys)
						: contextServiceRef.getActiveSensitiveKeys();
					const ctxEnv = createContextEnv(settings, sensitiveKeys?.size ? { sensitiveKeys } : undefined);
					const envVars = ctxEnv.getNonSensitiveVars();
					if (Object.keys(envVars).length > 0) {
						contextForPrompt.envVars = envVars;
					}
				}
			} catch {
				// ContextService not available or not initialized — leave contextForPrompt undefined.
			}

			let contextSkillDirs: string[] | undefined;
			let contextIncludeSkills: string[] | undefined;
			let contextExcludeSkills: string[] | undefined;
			try {
				{
					const skillConfig = contextServiceRef.getActiveContextSkillConfig();
					if (skillConfig.skillDirs.length > 0) contextSkillDirs = skillConfig.skillDirs;
					if (skillConfig.includeSkills.length > 0) contextIncludeSkills = skillConfig.includeSkills;
					if (skillConfig.excludeSkills.length > 0) contextExcludeSkills = skillConfig.excludeSkills;
				}
			} catch {
				// ContextService not available — leave undefined.
			}

			const appendPrompt: string | undefined = memoryInstructions ?? undefined;
			const currentLocale = getLocale();
			const localeName = currentLocale !== "en" ? getLocaleDisplayName(currentLocale) : undefined;
			const localeForPrompt = localeName ? { code: currentLocale, name: localeName } : undefined;

			let prepared = preparedSystemPromptInputs;
			if (!prepared) prepared = await prepareCurrentSystemPromptInputs();
			if (
				hasRenderedSystemPrompt &&
				(path.resolve(prepared.cwd) !== path.resolve(currentCwd) ||
					prepared.pluginCacheGeneration !== getXcshPluginCacheGeneration())
			) {
				prepared = await prepareCurrentSystemPromptInputs();
			}
			hasRenderedSystemPrompt = true;
			const defaultPrompt = renderSystemPrompt(prepared, {
				loadingMode: contextLoadingMode,
				tenantWorkspace: Boolean(workspace),
				onProfileComponents: components => contextProfileCollector.setAttributedComponents(components),
				cwd: currentCwd,
				tools: promptTools,
				toolNames,
				rules: rulebookRules,
				alwaysApplyRules,
				skillsSettings: settings.getGroup("skills"),
				resolvedCustomPrompt: undefined,
				resolvedAppendPrompt: appendPrompt,
				repeatToolDescriptions,
				intentField,
				eagerTasks,
				secretsEnabled,
				context: contextForPrompt,
				locale: localeForPrompt,
				contextSkillDirs,
				contextIncludeSkills,
				contextExcludeSkills,
				transformPrompt: typeof options.systemPrompt === "function" ? options.systemPrompt : undefined,
			});

			if (options.systemPrompt === undefined || typeof options.systemPrompt === "function") {
				return defaultPrompt;
			}
			return renderSystemPrompt(prepared, {
				loadingMode: contextLoadingMode,
				tenantWorkspace: Boolean(workspace),
				onProfileComponents: components => contextProfileCollector.setAttributedComponents(components),
				cwd: currentCwd,
				tools: promptTools,
				toolNames,
				rules: rulebookRules,
				alwaysApplyRules,
				skillsSettings: settings.getGroup("skills"),
				resolvedCustomPrompt: prepared.resolvedCustomPrompt,
				resolvedAppendPrompt: appendPrompt,
				repeatToolDescriptions,
				intentField,
				eagerTasks,
				secretsEnabled,
				context: contextForPrompt,
				locale: localeForPrompt,
				contextSkillDirs,
				contextIncludeSkills,
				contextExcludeSkills,
			});
		};

		const toolNamesFromRegistry = Array.from(toolRegistry.keys());
		const requestedToolNames =
			(options.toolNames ? [...new Set(options.toolNames.map(name => name.toLowerCase()))] : undefined) ??
			toolNamesFromRegistry;
		const normalizedRequested = requestedToolNames.filter(name => toolRegistry.has(name));
		const progressiveLoading = contextLoadingMode === "progressive";
		const defaultInactiveToolNames = new Set(
			registeredTools.filter(tool => tool.definition.defaultInactive).map(tool => tool.definition.name),
		);
		const requestedActiveToolNames = normalizedRequested;
		const progressiveCoreToolNames = [
			"read",
			"grep",
			"find",
			"bash",
			"write_stdin",
			...clockToolNames,
			"python",
			"edit",
			"write",
			"xcsh_api",
			"xcsh_login",
			"xcsh_tenant-overview",
			"xcsh_quotas",
			"xcsh_cloudstatus",
			"xcsh_map",
			"xcsh_console",
			"xcsh_docs",
			"tls_audit",
			"waf_signatures",
			"search_tool_bm25",
			"request_user_input_async",
		];
		const eagerRequestedActiveToolNames = requestedActiveToolNames;
		const eagerToolNames = eagerRequestedActiveToolNames.filter(name => !defaultInactiveToolNames.has(name));
		const initialRequestedActiveToolNames = options.toolNames
			? requestedActiveToolNames
			: progressiveLoading
				? progressiveCoreToolNames.filter(name => toolRegistry.has(name))
				: eagerToolNames;
		const restoredProgressiveToolNames = existingSession.hasPersistedToolSelection
			? [
					...progressiveCoreToolNames.filter(name => toolRegistry.has(name)),
					...(existingSession.selectedToolNames ?? []).filter(name => toolRegistry.has(name)),
				]
			: [...initialRequestedActiveToolNames];
		const initialToolNames =
			progressiveLoading && options.toolNames === undefined
				? [...new Set(restoredProgressiveToolNames)]
				: [...initialRequestedActiveToolNames];
		// Without an explicit scope, custom and default-active extension tools join the
		// built-ins. When toolNames is present, it is authoritative for every tool source.
		const alwaysInclude: string[] =
			options.toolNames === undefined && !progressiveLoading
				? [
						...(options.customTools?.map(t => (isCustomTool(t) ? t.name : t.name)) ?? []),
						...registeredTools.filter(t => !t.definition.defaultInactive).map(t => t.definition.name),
					]
				: [];
		for (const name of alwaysInclude) {
			if (toolRegistry.has(name) && !initialToolNames.includes(name)) {
				initialToolNames.push(name);
			}
		}
		for (const name of alwaysInclude) {
			if (toolRegistry.has(name) && !eagerToolNames.includes(name)) eagerToolNames.push(name);
		}

		for (let index = initialToolNames.length - 1; index >= 0; index--) {
			const name = initialToolNames[index];
			if (
				(name === "request_user_input_async" && !asyncQuestionsSupported(model, taskDepth)) ||
				(name === "request_user_input" &&
					existingSession.mode !== "plan" &&
					!settings.get("interactions.waitingInDefault"))
			)
				initialToolNames.splice(index, 1);
		}
		const systemPrompt = await logger.time("buildSystemPrompt", rebuildSystemPrompt, initialToolNames, toolRegistry);

		profileMark("session: system prompt built");
		const promptTemplates =
			options.promptTemplates ??
			(await logger.time("discoverPromptTemplates", discoverPromptTemplates, cwd, agentDir));
		toolSession.promptTemplates = promptTemplates;

		const slashCommands =
			options.slashCommands ?? (await logger.time("discoverSlashCommands", discoverSlashCommands, cwd));

		// Create convertToLlm wrapper that filters images if blockImages is enabled (defense-in-depth)
		const convertToLlmWithBlockImages = (messages: AgentMessage[]): Message[] => {
			const converted = convertToLlm(messages);
			// Check setting dynamically so mid-session changes take effect
			if (!settings.get("images.blockImages")) {
				return converted;
			}
			// Filter out ImageContent from all messages, replacing with text placeholder
			return converted.map(msg => {
				if (msg.role === "user" || msg.role === "toolResult") {
					const content = msg.content;
					if (Array.isArray(content)) {
						const hasImages = content.some(c => c.type === "image");
						if (hasImages) {
							const filteredContent = content
								.map(c =>
									c.type === "image" ? { type: "text" as const, text: "Image reading is disabled." } : c,
								)
								.filter((c, i, arr) => {
									// Dedupe consecutive "Image reading is disabled." texts
									if (!(c.type === "text" && c.text === "Image reading is disabled." && i > 0)) return true;
									const prev = arr[i - 1];
									return !(prev.type === "text" && prev.text === "Image reading is disabled.");
								});
							return { ...msg, content: filteredContent };
						}
					}
				}
				return msg;
			});
		};

		// Final convertToLlm: chain block-images filter with secret obfuscation
		const convertToLlmFinal = (messages: AgentMessage[]): Message[] => {
			const converted = convertToLlmWithBlockImages(session?.projectHolmesIntentContext(messages) ?? messages);
			if (!obfuscator?.hasSecrets()) return converted;
			return obfuscateMessages(obfuscator, converted);
		};
		const transformContext = extensionRunner
			? async (messages: AgentMessage[], _signal?: AbortSignal) => {
					const context = await extensionRunner.emitContext(messages);
					return await projectOrdinaryAnsibleGuide(context, () =>
						isPinnedAnsibleGuide(extensionRunner.getAllRegisteredTools()),
					);
				}
			: undefined;
		const watchOutcomeTrace = process.env.XCSH_BACKGROUND_OUTCOME_TRACE;
		const onPayload =
			extensionRunner || watchOutcomeTrace
				? async (payload: unknown, _model?: Model) => {
						const replacement = await extensionRunner?.emitBeforeProviderRequest(payload);
						assertCurrentConversationContext();
						if (watchOutcomeTrace) {
							const serialized = JSON.stringify(replacement ?? payload);
							const count = serialized ? serialized.split(BACKGROUND_WATCH_OUTCOME_MARKER).length - 1 : 0;
							recordRoutingBenchmark({ type: "background_outcome_payload", count }, watchOutcomeTrace);
						}
						return replacement;
					}
				: undefined;

		const setToolUIContext = (uiContext: ExtensionUIContext, hasUI: boolean) => {
			toolContextStore.setUIContext(uiContext, hasUI);
		};

		const initialTools = initialToolNames
			.map(name => toolRegistry.get(name))
			.filter((tool): tool is AgentTool => tool !== undefined);
		contextProfileCollector.setPrompt(systemPrompt, initialTools);
		contextProfileCollector.setDeferredTools(
			Array.from(toolRegistry.values()).filter(tool => !initialToolNames.includes(tool.name)),
		);

		const openaiWebsocketSetting = settings.get("providers.openaiWebsockets") ?? "off";
		const preferOpenAICodexWebsockets =
			openaiWebsocketSetting === "on" ? true : openaiWebsocketSetting === "off" ? false : undefined;
		const serviceTierSetting = settings.get("serviceTier");

		const initialServiceTier = hasServiceTierEntry
			? existingSession.serviceTier
			: serviceTierSetting === "none"
				? undefined
				: serviceTierSetting;

		agent = new Agent({
			initialState: {
				systemPrompt,
				model,
				thinkingLevel: toReasoningEffort(thinkingLevel),
				tools: initialTools,
			},
			convertToLlm: convertToLlmFinal,
			onPayload,
			onFinalPayload: (payload, payloadModel) => {
				if (payloadModel) contextProfileCollector.captureProviderPayload(payload, payloadModel);
			},
			sessionId: providerSessionId,
			transformContext,
			steeringMode: settings.get("steeringMode") ?? "one-at-a-time",
			followUpMode: settings.get("followUpMode") ?? "one-at-a-time",
			interruptMode: settings.get("interruptMode") ?? "wait",
			thinkingBudgets: settings.getGroup("thinkingBudgets"),
			temperature: settings.get("temperature") >= 0 ? settings.get("temperature") : undefined,
			topP: settings.get("topP") >= 0 ? settings.get("topP") : undefined,
			topK: settings.get("topK") >= 0 ? settings.get("topK") : undefined,
			minP: settings.get("minP") >= 0 ? settings.get("minP") : undefined,
			presencePenalty: settings.get("presencePenalty") >= 0 ? settings.get("presencePenalty") : undefined,
			repetitionPenalty: settings.get("repetitionPenalty") >= 0 ? settings.get("repetitionPenalty") : undefined,
			serviceTier: initialServiceTier,
			preferWebsockets: preferOpenAICodexWebsockets,
			getToolContext: tc => toolContextStore.getContext(tc),
			getApiKey: async provider => {
				if (provider === VERTEX_FAMILY_PROVIDER && session?.modelFamily === VERTEX_FAMILY_ID && session.model)
					return (await session.authorizeFamilyRequest(session.model)).apiKey;
				// Use the provider-facing session id for sticky credential selection so cache keys
				// and provider auth affinity stay aligned across fresh benchmark sessions.
				const key = await modelRegistry.getApiKeyForProvider(provider, providerSessionId);
				if (!key) {
					throw new Error(`No API key found for provider "${provider}"`);
				}
				return key;
			},
			streamFn: async (requestModel, context, requestOptions) => {
				let vertexProject: string | undefined;
				if (familyOnly || session?.modelFamily) {
					if (!session) throw new Error("Select a qualified model family before starting a request.");
					const authorized = await session.authorizeFamilyAnswerRequest(requestModel, context.messages);
					requestOptions?.signal?.throwIfAborted();
					requestModel = authorized.model;
					vertexProject = authorized.project;
					requestOptions = {
						...requestOptions,
						apiKey: authorized.apiKey,
						reasoning: authorized.planEffort ?? requestOptions?.reasoning,
					};
				}
				if (
					workspace &&
					!sameTenantSessionBinding(workspace.binding, contextServiceRef.getStatus().activeContextBinding)
				) {
					throw new Error("The selected XC login profile does not own this tenant session.");
				}
				requestOptions?.signal?.throwIfAborted();
				assertCurrentConversationContext();
				session?.assertModelToolChoiceAvailable(requestOptions?.toolChoice);
				context = session?.projectModelToolDiscovery(context) ?? context;
				const outcomes = session?.takeBackgroundOutcomes();
				const providerContext = obfuscateProviderContext(
					obfuscator,
					outcomes?.length
						? {
								...context,
								messages: [
									...context.messages,
									{
										role: "user",
										synthetic: true,
										attribution: "agent",
										timestamp: Date.now(),
										content: [
											{
												type: "text",
												text: `${BACKGROUND_WATCH_OUTCOME_MARKER} Use these observations as reference for the current request.\n\n${outcomes.join("\n\n")}`,
											},
										],
									},
								],
							}
						: context,
				);
				return streamSimple(
					requestModel,
					providerContext,
					vertexProject ? { ...requestOptions, project: vertexProject, location: "global" } : requestOptions,
				);
			},
			cursorExecHandlers: workspace ? undefined : cursorExecHandlers,
			transformToolCallArguments: (args, toolName) => {
				let result = args;
				const maxTimeout = settings.get("tools.maxTimeout");
				if (maxTimeout > 0 && typeof result.timeout === "number") {
					result = { ...result, timeout: Math.min(result.timeout, maxTimeout) };
				}
				if (obfuscator?.hasSecrets()) {
					result = obfuscator.deobfuscateObject(result);
				}
				session?.assertClassificationDispatch(toolName, result);
				return result;
			},
			intentTracing: !!intentField,
			getToolChoice: () => session?.nextToolChoice(),
			getPreparedToolCall: () => session?.toolChoiceQueue.peekPreparedToolCall(),
			getPreparedTool: name => session?.getPreparedTool(name),
			renderPreparedAnswer: (result, clientPrepared) => {
				if (result.toolName === "xcsh_api") {
					const review = xcshApi?.renderMutationReview(result);
					if (review) return review;
				}
				if (result.toolName === "xcsh_quotas") {
					if (supportQuotaClauses(session?.getActiveHumanQuestion() ?? "")) return;
					const report = quotaReportFromToolResult(result);
					if (
						report?.usage.status === 200 &&
						quotaCategories(report).some(category => !report.missingCategories?.includes(category))
					) {
						const decision = quotaDecision(report);
						return {
							instructions: prompt.render(quotaAssessmentPrompt, { capacityVerdict: decision.join(" · ") }),
						};
					}
					return result.content[0]?.type === "text" ? result.content[0].text : undefined;
				}
				if (!clientPrepared) return;
				if (result.toolName === "xcsh_cloudstatus") {
					const location = cloudstatusLocationAnswer(result.details);
					if (location) return location;
				}
				if (
					result.toolName === "xcsh_cloudstatus" &&
					result.details &&
					typeof result.details === "object" &&
					"type" in result.details &&
					result.details.type === "cloudstatus-briefing"
				)
					return result.content[0]?.type === "text" ? result.content[0].text : undefined;
				if (
					result.toolName === "xc_configuration_guidance" ||
					(result.toolName === "xcsh_api" && isLoadBalancerInventoryResult(result.details))
				)
					return result.content[0]?.type === "text" ? result.content[0].text : undefined;
				if (result.toolName !== "tls_audit") return;
				const report = result.details as TlsAuditReport | undefined;
				if (report?.schemaVersion === 1 && report.inventory && result.content[0]?.type === "text")
					return result.content[0].text;
				if (report?.schemaVersion === 1 && Array.isArray(report.live) && Array.isArray(report.findings))
					return renderPreparedTlsAuditAnswer(report);
			},
		});

		cursorEventEmitter = event => agent.emitExternalEvent(event);

		// Restore messages if session has existing data
		if (hasExistingSession) {
			agent.replaceMessages(existingSession.messages);
			// A launch override is the selected work model even if the user exits
			// before it produces an assistant message that could infer the choice.
			if (hasExplicitModel && model && `${model.provider}/${model.id}` !== defaultModelStr) {
				sessionManager.appendModelChange(`${model.provider}/${model.id}`);
			}
		} else {
			// Save initial model and thinking level for new sessions so they can be restored on resume
			if (model) {
				sessionManager.appendModelChange(`${model.provider}/${model.id}`);
			}
			sessionManager.appendThinkingLevelChange(thinkingLevel);
		}
		// Persist the applied startup selection on new sessions and explicit overrides.
		try {
			const status = contextServiceRef.getStatus();
			if ((!hasExistingSession || options.contextName) && status?.activeContextName && status.activeContextTenant) {
				sessionManager.appendContextChange(
					status.activeContextName,
					status.activeContextTenant,
					status.activeContextNamespace ?? "default",
					status.activeContextRestoreIdentity ?? status.activeContextUrl ?? undefined,
					status.activeContextBinding && {
						owner: status.activeContextBinding,
						managedRoute: status.activeManagedTenant,
					},
				);
			}
		} catch {
			// ContextService is optional for SDK consumers.
		}

		session = new AgentSession({
			contextService: contextServiceRef,
			identityResources,
			personProfileService: profileService,
			cancelXcshRead: xcshApi?.cancelRead.bind(xcshApi),
			cancelXcshMutationReview: xcshApi?.cancelMutationReview.bind(xcshApi),
			taskDepth,
			questionToolNames: options.toolNames,
			allowedToolNames: options.toolNames,
			excludedToolNames: options.excludedToolNames,
			customToolNames: options.customTools?.map(tool => tool.name),
			agent,
			thinkingLevel,
			modelResolutionSource: options.modelResolutionSource,
			sessionManager,
			settings,
			pythonKernelOwnerId,
			scopedModels,
			launchModelScope: options.launchModelScope,
			allowSavedModelFamily: familyOnly || (!hasExplicitModel && !options.startupScopePatterns && taskDepth === 0),
			requireModelFamily: familyOnly || (options.hasUI && taskDepth === 0),
			explicitModel: hasExplicitModel,
			hasExistingSession,
			promptTemplates,
			slashCommands,
			extensionRunner,
			customCommands: customCommandsResult.commands,
			skills,
			skillWarnings,
			skillsSettings: settings.getGroup("skills"),
			modelRegistry,

			contextProfileCollector,
			toolRegistry,
			transformContext,
			onPayload,
			convertToLlm: convertToLlmFinal,
			rebuildSystemPrompt,
			ttsrManager,
			obfuscator,
			asyncJobManager,
		});
		hasSession = true;

		// Register the context-change listener now that the session exists. Registering here
		// (atomically with addDisposeHook below) means a failed createAgentSession leaves no
		// leaked listener, and the listener closes over a fully-constructed session.
		//
		// The listener fires on every #applyToSettings call in ContextService (activate,
		// setNamespace, setEnvVars, unsetEnvVars, loadActive). It serves two roles:
		//   1. Refresh the secret obfuscator when context env/token changes.
		//   2. Notify the LLM when context the prompt block mirrors (name OR namespace)
		//      changes — settings-only events (env var mutations) do not emit the notice.
		//
		// Wrapped in try so that tests and SDK consumers that never initialize ContextService
		// don't trip on .instance throwing. In those paths we skip listener registration
		// entirely — there's no context to track.
		try {
			const service = contextServiceRef;

			// Track both name and namespace — they both appear in the system-prompt anchor block
			// and both affect F5 XC operation targeting, so either changing is an LLM-visible event.
			// Seed from current state so re-activating the same context, or firing for env-only
			// mutations, does not produce a spurious "Context switched" directive.
			const seedStatus = service.getStatus();
			let lastEmittedContext: { name: string; namespace: string; origin: string | null } | undefined =
				seedStatus.activeContextName && seedStatus.activeContextTenant
					? {
							name: seedStatus.activeContextName,
							origin: seedStatus.activeContextRestoreIdentity ?? seedStatus.activeContextUrl,
							namespace: seedStatus.activeContextNamespace ?? "default",
						}
					: undefined;

			const listener: Parameters<typeof service.onContextChange>[0] = (ctx, restored) => {
				certificateWorkflow(toolSession).scopeChanged();
				updateTenantQuotaScope(captureNextContextExecution(settings), session.sessionManager);
				// Role 1: obfuscator refresh on credential change.
				const newValues: string[] = ctx ? [ctx.apiToken] : [];
				if (ctx?.sensitiveKeys && ctx.env) {
					for (const key of ctx.sensitiveKeys) {
						const v = ctx.env[key];
						if (v) newValues.push(v);
					}
				}
				const bashEnv = (settings.get("bash.environment") ?? {}) as Record<string, string>;
				for (const [name, value] of Object.entries(bashEnv)) {
					if (value && SECRET_ENV_PATTERNS.test(name)) newValues.push(value);
				}
				if (obfuscator) {
					obfuscator.addPlainSecrets(newValues);
				} else {
					// Obfuscator was undefined at session start (no secrets detected).
					// Create one now so late context activations are still masked.
					const entries: SecretEntry[] = newValues
						.filter(v => v.length > 0)
						.map(v => ({ type: "plain" as const, content: v, mode: "obfuscate" as const }));
					if (entries.length > 0) {
						obfuscator = new SecretObfuscator(entries);
					}
				}

				// Role 2: notify the LLM when name OR namespace changes. Read
				// ContextService.getStatus() gives the effective applied context consistently
				// with session-start emission and future execution admission.
				try {
					const currentStatus = service.getStatus();
					const currentName = currentStatus?.activeContextName ?? undefined;
					const currentTenant = currentStatus?.activeContextTenant ?? undefined;
					const currentOrigin =
						currentStatus?.activeContextRestoreIdentity ?? currentStatus?.activeContextUrl ?? null;
					if (restored) {
						lastEmittedContext =
							currentName && currentTenant
								? {
										name: currentName,
										origin: currentOrigin,
										namespace: currentStatus.activeContextNamespace ?? "default",
									}
								: undefined;
						return;
					}
					if (!currentName || !currentTenant) {
						if (lastEmittedContext && !session.isStreaming && !session.isRetrying)
							void session.refreshBaseSystemPrompt();
						lastEmittedContext = undefined;
						return;
					}
					const currentNamespace = currentStatus.activeContextNamespace ?? "default";

					const changed =
						!lastEmittedContext ||
						currentName !== lastEmittedContext.name ||
						currentOrigin !== lastEmittedContext.origin ||
						currentNamespace !== lastEmittedContext.namespace;
					if (!changed) return;

					// Append the login_change entry for replay/resume state reconstruction.
					sessionManager.appendContextChange(
						currentName,
						currentTenant,
						currentNamespace,
						currentOrigin ?? undefined,
						currentStatus.activeContextBinding && {
							owner: currentStatus.activeContextBinding,
							managedRoute: currentStatus.activeManagedTenant,
						},
					);

					// Push a custom_message into BOTH agent.state.messages AND the session log so
					// the LLM sees the directive on its next turn. sendCustomMessage handles
					// streaming vs non-streaming correctly (queues via steer/followUp/nextTurn
					// when a turn is in flight).
					const nameChanged = !lastEmittedContext || currentName !== lastEmittedContext.name;
					const selectionChanged = nameChanged || currentOrigin !== lastEmittedContext?.origin;
					const prefix = selectionChanged
						? currentStatus.activeContextScope
							? `[Context switched to ${currentStatus.activeContextScope}]`
							: "[F5 XC login profile switched]"
						: `[F5 XC namespace changed to ${currentNamespace}]`;
					void session.sendCustomMessage(
						{
							customType: "login_change_notice",
							content:
								`${prefix} Tenant: ${currentTenant}` +
								(currentStatus.activeManagedTenant ? ` → ${currentStatus.activeManagedTenant}` : "") +
								", " +
								`namespace: ${currentNamespace}. Target this tenant and namespace ` +
								`for subsequent F5 XC operations.`,
							display: true,
							attribution: "agent",
						},
						{ deliverAs: "nextTurn" },
					);
					lastEmittedContext = {
						name: currentName,
						namespace: currentNamespace,
						origin: currentOrigin,
					};
					if (!session.isStreaming && !session.isRetrying) void session.refreshBaseSystemPrompt();
					// Namespace selection is local. Keep cached authentication and notify the
					// agent without initiating validation/discovery against the tenant.
					if (!selectionChanged) return;
					// Role 3: background-validate credentials after context switch so the
					// LLM knows whether the new context is usable. Fire-and-forget — do
					// not block the context change notification.
					void (async () => {
						try {
							const activationGeneration = service.getStatus().activationGeneration;
							const { status: authStatus, latencyMs } = await service.validateToken({
								timeoutMs: 5000,
							});
							if (session.isDisposing || service.getStatus().activationGeneration !== activationGeneration)
								return;
							const qualifier =
								authStatus === "connected"
									? `connected${latencyMs ? ` (${latencyMs}ms)` : ""}`
									: authStatus === "auth_error"
										? "credential error -- token may be invalid or expired"
										: "unreachable -- network error or tenant offline";
							void session.sendCustomMessage(
								{
									customType: "context_validation_result",
									content: `[Auth status: ${authStatus}] Credentials for ${currentTenant}: ${qualifier}.`,
									display: true,
									attribution: "agent",
								},
								{ deliverAs: "nextTurn" },
							);
						} catch {
							// Validation failed (e.g., no credentials configured) -- skip silently.
						}
					})();
				} catch {
					// ContextService.instance throws if not initialized; skip.
				}
			};

			if (!options.contextService) session.addDisposeHook(() => service.stopRevalidation());
			service.onContextChange(listener);
			session.addDisposeHook(() => service.offContextChange(listener));
			const authListener = (prev: string, current: string) => {
				if (prev === current || !service.activeTarget) return;
				const isDegradation = current === "auth_error" || current === "offline";
				if (!isDegradation && prev === "unknown") return;
				const content = isDegradation
					? `[Auth status: ${prev} → ${current}] F5 XC credentials may be stale. Run /login validate to check.`
					: `[Auth status: ${current}] F5 XC credentials are valid again.`;
				void session.sendCustomMessage({
					customType: "auth_status_change",
					content,
					display: true,
					attribution: "agent",
				});
			};
			service.onAuthStatusChange(authListener);
			session.addDisposeHook(() => service.offAuthStatusChange(authListener));
			const tokenHealthListener = (_prev: string, current: string) => {
				if (current === "expiring") {
					void session.sendCustomMessage({
						customType: "token_health_change",
						content: "[Token expiring] F5 XC API token expires soon. Run /login create to rotate.",
						display: true,
						attribution: "agent",
					});
				} else if (current === "expired") {
					void session.sendCustomMessage({
						customType: "token_health_change",
						content: "[Token expired] F5 XC API token has expired. Run /login create to replace it.",
						display: true,
						attribution: "agent",
					});
				}
			};
			service.onTokenHealthChange(tokenHealthListener);
			session.addDisposeHook(() => service.offTokenHealthChange(tokenHealthListener));
		} catch {
			// ContextService not initialized — skip listener registration entirely.
			// Tests and SDK consumers that don't use contexts won't reach this branch.
		}

		if (options.modelFamily !== undefined && options.modelFamily !== session.committedModelFamily) {
			await session.setModelFamily(options.modelFamily);
		} else if (options.modelFamily === undefined && options.hasUI && taskDepth === 0 && options.inputReady) {
			void options.inputReady.then(() => session.initializeModelFamily());
		} else {
			await session.initializeModelFamily();
		}
		const familyStatus = session.getModelPickerStatus();
		if (options.modelFamily !== undefined && session.modelFamily !== options.modelFamily)
			throw new Error(familyStatus.familyProblem ?? "The requested model family could not be restored.");
		if (familyStatus.familyProblem) modelFallbackMessage = familyStatus.familyProblem;
		else if (familyStatus.family || options.hasUI) modelFallbackMessage = undefined;
		if (
			!familyOnly &&
			!options.hasUI &&
			options.inputReady &&
			refreshProvider &&
			!familyStatus.family &&
			!familyStatus.familyProblem
		) {
			const startupThinkingLevel =
				options.thinkingLevel ??
				(hasThinkingEntry ? requestedThinkingLevel : (parsedSelector?.thinkingLevel ?? requestedThinkingLevel));
			session.prepareStartupModel(options.inputReady, refreshStartupModel, startupThinkingLevel);
		}

		const startBackgroundWork = () => {
			if (session.isDisposing || (familyOnly && !session.modelFamily)) return;
			if (session.model?.api === "openai-codex-responses") {
				const codexModel = session.model;
				const codexTransport = getOpenAICodexTransportDetails(codexModel, {
					sessionId: providerSessionId,
					baseUrl: codexModel.baseUrl,
					preferWebsockets: preferOpenAICodexWebsockets,
					providerSessionState: session.providerSessionState,
				});
				if (codexTransport.websocketPreferred) {
					void (async () => {
						try {
							const codexPrewarmApiKey = familyOnly
								? (await session.authorizeFamilyRequest(codexModel)).apiKey
								: await modelRegistry.getApiKey(codexModel, providerSessionId);
							if (!codexPrewarmApiKey || session.isDisposing || session.model !== codexModel) return;
							await logger.time("prewarmOpenAICodexResponses", prewarmOpenAICodexResponses, codexModel, {
								apiKey: codexPrewarmApiKey,
								sessionId: providerSessionId,
								preferWebsockets: preferOpenAICodexWebsockets,
								providerSessionState: session.providerSessionState,
							});
						} catch (error) {
							const errorMessage = error instanceof Error ? error.message : String(error);
							logger.debug("Codex websocket prewarm failed", {
								error: errorMessage,
								provider: codexModel.provider,
								model: codexModel.id,
							});
						}
					})();
				}
			}

			logger.time("startMemoryStartupTask", () =>
				startMemoryStartupTask({
					session,
					settings,
					modelRegistry,
					agentDir,
					taskDepth,
				}),
			);

			logger.time("createAgentSession:return");
		};
		const startProfileDiscovery = () => {
			if (!options.profileDiscovery || session.isDisposing || workspace || taskDepth > 0) return;
			let restoringPlan = sessionManager.buildSessionContext().mode === "plan";
			const builder = new ProfileBuilder(
				profileService,
				deviceService,
				() => {
					const plan = session.getPlanModeState();
					if (restoringPlan && (plan || sessionManager.buildSessionContext().mode !== "plan"))
						restoringPlan = false;
					return (
						!restoringPlan &&
						!session.isDisposing &&
						!session.isSessionChanging &&
						!plan?.enabled &&
						!isRemoteAsk(settings)
					);
				},
				() => logger.warn("Background profile discovery unavailable"),
			);
			builder.start();
			session.addBeforeDisposeHook(() => builder.dispose());
		};
		if (options.inputReady) {
			void options.inputReady.then(startProfileDiscovery, () => {});
		} else {
			queueMicrotask(startProfileDiscovery);
		}

		if (options.inputReady)
			void options.inputReady
				.then(startBackgroundWork)
				.catch(error => logger.warn("Startup maintenance failed", { error: String(error) }));
		else startBackgroundWork();
		return {
			session,
			extensionsResult,
			setToolUIContext,
			modelFallbackMessage,
			startupContextUnavailable,
			startupUnavailableProfile,
			startupContextValidation,
			eventBus,
		};
	} catch (error) {
		try {
			if (hasSession) {
				await session.dispose();
			} else {
				await disposeKernelSessionsByOwner(pythonKernelOwnerId);
			}
		} catch (cleanupError) {
			logger.warn("Failed to clean up createAgentSession resources after startup error", {
				error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
			});
		}
		throw error;
	}
}
