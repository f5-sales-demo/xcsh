import type { AgentTool } from "@f5-sales-demo/pi-agent-core";
import type { Tool as ModelTool, ToolChoice } from "@f5-sales-demo/pi-ai";
import { logger } from "@f5-sales-demo/pi-utils";
import type { AsyncJobManager } from "../async";
import type { PromptTemplate } from "../config/prompt-templates";
import type { Settings } from "../config/settings";
import { EditTool } from "../edit";
import type { Skill } from "../extensibility/skills";
import type { InternalUrlRouter } from "../internal-urls";
import { LspTool } from "../lsp";
import type { PlanModeState } from "../plan-mode/state";
import { TENANT_OVERVIEW_TOOL } from "../routing/tenant-overview-intent";
import type { CustomMessage } from "../session/messages";
import type { ToolChoiceQueue } from "../session/tool-choice-queue";
import { TaskTool } from "../task";
import type { AgentOutputManager } from "../task/output-manager";
import type { EventBus } from "../utils/event-bus";
import { SearchTool } from "../web/search";
import { AstEditTool } from "./ast-edit";
import { AstGrepTool } from "./ast-grep";
import { wrapAsyncTool } from "./async-tool";
import { BashTool } from "./bash";
import { BrowserTool } from "./browser";
import { CalculatorTool } from "./calculator";
import { CancelJobTool } from "./cancel-job";
import { CatalogWorkflowRunnerTool } from "./catalog-workflow-runner";
import { type CheckpointState, CheckpointTool, RewindTool } from "./checkpoint";
import { ClassifyTool } from "./classify";
import { ClockCurrTimeTool, ClockSleepTool } from "./clock";
import { DebugTool } from "./debug";
import type { DiscoverableTool, DiscoverableToolSearchIndex } from "./discoverable-tool-metadata";
import { DisplayMediaTool } from "./display-media";
import { DomainChallengePendingTool } from "./domain-challenge-pending";
import { FindTool } from "./find";
import { GetPageContextTool } from "./get-page-context";
import { GrepTool } from "./grep";
import { InspectImageTool } from "./inspect-image";
import { MachineProfileTool } from "./machine-profile";
import { NotebookTool } from "./notebook";
import { wrapToolWithMetaNotice } from "./output-meta";
import { PersonProfileTool } from "./person-profile";
import { PollTool } from "./poll-tool";
import { getPythonModeFromEnv, PythonTool } from "./python";
import { ReadTool } from "./read";
import { RenderMapTool } from "./render-map";
import { RenderMermaidTool } from "./render-mermaid";
import { createReportToolIssueTool, isAutoQaEnabled } from "./report-tool-issue";
import { RequestUserInputAsyncTool, RequestUserInputTool } from "./request-user-input";
import { ResolveTool } from "./resolve";
import { WriteStdinTool } from "./resumable-terminal";
import { reportFindingTool } from "./review";
import { SearchToolBm25Tool } from "./search-tool-bm25";
import { SetPresentationProfileTool } from "./set-presentation-profile";
import { loadSshTool } from "./ssh";
import { SubmitResultTool } from "./submit-result";
import { TlsAuditTool } from "./tls-audit";
import { type TodoPhase, TodoWriteTool } from "./todo-write";
import { WafSignaturesTool } from "./waf-signatures";
import { WriteTool } from "./write";
import { XcConfigurationGuidanceTool } from "./xc-configuration-guidance";
import { XcshAIAssistantTool } from "./xcsh-ai-assistant";
import { XcshApiTool } from "./xcsh-api";
import { XcshBlindfoldTool } from "./xcsh-blindfold";
import { XcshCloudstatusTool } from "./xcsh-cloudstatus";
import { XcshConsoleTool } from "./xcsh-console";
import { XcshContextTool } from "./xcsh-context";
import { XcshDocsTool } from "./xcsh-docs";
import { XcshIamTool } from "./xcsh-iam";
import { XcshMapTool } from "./xcsh-map";
import { XcshSupportTool } from "./xcsh-support";
import { XcshTenantOverviewTool } from "./xcsh-tenant-overview";
import { XcshTenantQuotasTool } from "./xcsh-tenant-quotas";

export * from "../edit";
export * from "../lsp";
export * from "../session/streaming-output";
export * from "../task";
export * from "../web/search";
export * from "./ast-edit";
export * from "./ast-grep";
export * from "./bash";
export * from "./browser";
export * from "./calculator";
export * from "./cancel-job";
export * from "./catalog-workflow-runner";
export * from "./checkpoint";
export * from "./classify";
export * from "./debug";
export * from "./display-media";
export * from "./find";
export * from "./gemini-image";
export * from "./grep";
export * from "./inspect-image";
export * from "./notebook";
export * from "./poll-tool";
export * from "./python";
export * from "./read";
export * from "./render-map";
export * from "./render-mermaid";
export * from "./report-tool-issue";
export * from "./request-user-input";
export * from "./request-user-input";
export * from "./resolve";
export * from "./review";
export * from "./search-tool-bm25";
export * from "./ssh";
export * from "./submit-result";
export * from "./todo-write";
export * from "./vim";
export * from "./write";

/** Tool type (AgentTool from pi-ai) */
export type Tool = AgentTool<any, any, any>;

export type ContextFileEntry = {
	path: string;
	content: string;
	depth?: number;
};

export type { DiscoverableTool } from "./discoverable-tool-metadata";

/** Session context for tool factories */
export type ActiveHumanInput = Readonly<{ text: string; timestamp: number }>;

export interface ToolSession {
	getModel?: () => import("@f5-sales-demo/pi-ai").Model | undefined;
	resolveSupportModel?: () => Promise<
		{ model: import("@f5-sales-demo/pi-ai").Model; apiKey: string; project?: string } | undefined
	>;
	getSupportSynopsisInputBudget?: () => number;
	requestSupportSynopsis?: (
		input: import("../services/xcsh-support-synopsis").SupportSynopsisInput,
		signal: AbortSignal,
	) => Promise<string | undefined>;
	getThinkingLevel?: () => string | undefined;
	getUserInteractions?: () => import("../session/user-interactions").UserInteractions;
	getInteractionIdentity?: (itemId: string) => import("../session/user-interactions").InteractionIdentity;
	publishAsyncQuestions?: (
		itemId: string,
		questions: import("../shared-interactions/contract").AsyncInputQuestion[],
		questionIds: string[],
	) => void;
	deliverAsyncAnswer?: (itemId: string, questionId: string, answer: string) => Promise<void>;
	reportInteractionFailure?: (itemId: string, error: unknown) => void;
	getConnectedAccount?: () => import("../services/xcsh-connected-account").ConnectedAccountLookup | undefined;
	getContextService?: () => Promise<import("../services/xcsh-context").ContextService>;
	personProfileService?: import("../person-profile/service").PersonProfileService;
	machineProfileService?: import("../person-profile/machine-profile").MachineProfileService;
	/** Current working directory */
	cwd: string;
	/** Resolve and admit the actual filesystem target of a tenant Read. */
	resolveTenantReadPath?: (absolutePath: string) => string;
	getTenantFilesystemFence?: (
		extras?: import("../sandbox/session-fence").SessionFenceExtras,
	) => import("../sandbox/containment").ContainmentFence | undefined;
	/** Whether UI is available */
	hasUI: boolean;
	/** Skip Python kernel availability check and warmup */
	skipPythonPreflight?: boolean;
	/** Force Python prelude warmup even when test env would normally skip it */
	forcePythonWarmup?: boolean;
	/** Pre-loaded context files (XCSH.md, etc) */
	contextFiles?: ContextFileEntry[];
	/** Pre-loaded skills */
	skills?: Skill[];
	/** Pre-loaded prompt templates */
	promptTemplates?: PromptTemplate[];
	/** Immutable workspace prompt inputs shared with non-isolated child sessions. */
	readonly preparedSystemPromptInputs?: import("../system-prompt").PreparedSystemPromptInputs;
	/** Whether LSP integrations are enabled */
	enableLsp?: boolean;
	/** Whether an edit-capable tool is available in this session (controls hashline output) */
	hasEditTool?: boolean;
	/** Event bus for tool/extension communication */
	eventBus?: EventBus;
	/** Output schema for structured completion (subagents) */
	outputSchema?: unknown;
	/** Whether to include the submit_result tool by default */
	requireSubmitResultTool?: boolean;
	/** Task recursion depth (0 = top-level, 1 = first child, etc.) */
	taskDepth?: number;
	/** Get session file */
	getSessionFile: () => string | null;
	/** Shared session owner for state used by both tool and slash command. */
	getSessionManager?: () => import("../session/session-manager").SessionManager;
	/** Exact human input for the active turn; model tool arguments are not its authority. */
	getActiveHumanQuestion?: () => string | null;
	previewLoadBalancer?: (callId: string, signal?: AbortSignal) => Promise<string>;
	showInventory?: (
		query: import("../services/http-load-balancer-inventory").InventoryQuery,
		execution: import("../services/context-execution").ContextExecutionSnapshot,
		signal?: AbortSignal,
		toolCallId?: string,
	) => Promise<string>;
	/** Original human input and its admission clock for the running turn. */
	getActiveHumanInput?: () => ActiveHumanInput | undefined;
	getActiveTlsEvidenceMode?: () => import("../services/tls-audit-target").TlsEvidenceMode | undefined;
	getActiveAIAssistantAdmission?: () => import("../services/ai-assistant").AIAssistantQuestion | undefined;
	/** Get Python kernel owner ID for session-scoped retained-kernel cleanup */
	getPythonKernelOwnerId?: () => string | null;
	/** Reject new Python work once session disposal has started. */
	assertPythonExecutionAllowed?: () => void;
	/** Track tool-owned Python work so session disposal can await/abort it like direct session Python runs. */
	trackPythonExecution?<T>(execution: Promise<T>, abortController: AbortController): Promise<T>;
	/** Secret obfuscator for masking sensitive output */
	obfuscator?: import("../secrets/obfuscator").SecretObfuscator;
	/** Get session ID */
	getSessionId?: () => string | null;
	/** Get artifacts directory for artifact:// URLs */
	getArtifactsDir?: () => string | null;
	/** Allocate a new artifact path and ID for session-scoped truncated output. */
	allocateOutputArtifact?: (toolType: string) => Promise<{ id?: string; path?: string }>;
	/** Get session spawns */
	getSessionSpawns: () => string | null;
	/** Get resolved model string if explicitly set for this session */
	getModelString?: () => string | undefined;
	/** Get the current session model string, regardless of how it was chosen */
	getActiveModelString?: () => string | undefined;
	getModelFamily?: () => import("../routing/model-families").ModelFamilyId | undefined;
	getFamilyVisionModel?: () => import("@f5-sales-demo/pi-ai").Model | undefined;
	authorizeModel?: (
		model: import("@f5-sales-demo/pi-ai").Model,
	) => Promise<{ model: import("@f5-sales-demo/pi-ai").Model; apiKey: string; project?: string }>;
	/** Auth storage for passing to subagents (avoids re-discovery) */
	authStorage?: import("../session/auth-storage").AuthStorage;
	/** Model registry for passing to subagents (avoids re-discovery) */
	modelRegistry?: import("../config/model-registry").ModelRegistry;
	/** Internal URL router for built-in protocols. */
	internalRouter?: InternalUrlRouter;
	/** Agent output manager for unique agent:// IDs across task invocations */
	agentOutputManager?: AgentOutputManager;
	/** Async background job manager for bash/task async execution */
	asyncJobManager?: AsyncJobManager;
	waitForSteering?: (signal: AbortSignal) => Promise<void>;
	/** Shared async manager when the session supports certificate completion turns. */
	certificateJobManager?: AsyncJobManager;
	/** Settings instance for passing to subagents */
	settings: Settings;
	/** Blob store used for durable media descriptors. */
	mediaBlobStore?: import("../session/blob-store").BlobStore;
	/** Persist a media message outside model context. */
	appendMediaMessage?: (message: import("../media/types").MediaMessage) => void;
	/** Plan mode state (if active) */
	getPlanModeState?: () => PlanModeState | undefined;
	/** Get compact conversation context for subagents (excludes tool results, system prompts) */
	getCompactContext?: () => string;
	/** Get cached todo phases for this session. */
	getTodoPhases?: () => TodoPhase[];
	/** Replace cached todo phases for this session. */
	setTodoPhases?: (phases: TodoPhase[]) => void;
	/** Search metadata for every deferred registered tool. */
	getDiscoverableTools?: () => DiscoverableTool[];
	/** Cached generalized deferred-tool search index. */
	getDiscoverableToolSearchIndex?: () => DiscoverableToolSearchIndex;
	/** Activate deferred tools from any registered source. */
	activateDiscoveredTools?: (toolNames: string[]) => Promise<string[]>;
	/** Names currently advertised to the model. */
	getActiveTools?: () => string[];
	/** Trusted registered schema lookup for client tool-search results. */
	getToolDefinition?: (name: string) => ModelTool | undefined;
	/** The tool-choice queue used to force forthcoming tool invocations and carry invocation handlers. */
	getToolChoiceQueue?(): ToolChoiceQueue;
	/** Build a model-provider-specific ToolChoice that targets the named tool, or undefined if unsupported. */
	buildToolChoice?(toolName: string): ToolChoice | undefined;
	/** Steer a hidden custom message into the conversation (e.g. a preview reminder). */
	steer?(message: { customType: string; content: string; details?: unknown }): void;
	/** Peek the currently in-flight tool-choice queue directive's invocation handler. Used by the `resolve` tool to dispatch to the pending action. */
	peekQueueInvoker?(): ((input: unknown) => Promise<unknown> | unknown) | undefined;
	/** Get active checkpoint state if any. */
	getCheckpointState?: () => CheckpointState | undefined;
	/** Set or clear active checkpoint state. */
	setCheckpointState?: (state: CheckpointState | null) => void;

	/** Queue a hidden message to be injected at the next agent turn. */
	queueDeferredMessage?(message: CustomMessage): void;

	/** Extension bridge server (available when Chrome extension is connected). */
	bridgeServer?: import("../browser/extension-bridge").BridgeServer;
}

type ToolFactory = (session: ToolSession) => Tool | null | Promise<Tool | null>;

export const BUILTIN_TOOLS: Record<string, ToolFactory> = {
	classify: s => new ClassifyTool(s),
	person_profile: s => new PersonProfileTool(s),
	tls_audit: s => new TlsAuditTool(s),
	waf_signatures: s => new WafSignaturesTool(s),
	xcsh_context: s => new XcshContextTool(s),
	machine_profile: s => new MachineProfileTool(s),
	ast_grep: s => new AstGrepTool(s),
	ast_edit: s => new AstEditTool(s),
	render_mermaid: s => new RenderMermaidTool(s),
	request_user_input: s => new RequestUserInputTool(s),
	request_user_input_async: s => new RequestUserInputAsyncTool(s),
	bash: s => new BashTool(s),
	write_stdin: s => (s.settings.get("async.enabled") ? new WriteStdinTool(s) : null),
	clock_sleep: s => new ClockSleepTool(s),
	clock_curr_time: () => new ClockCurrTimeTool(),
	debug: DebugTool.createIf,
	python: s => PythonTool.create(s),
	calc: s => new CalculatorTool(s),
	ssh: loadSshTool,
	edit: s => new EditTool(s),
	find: s => new FindTool(s),
	grep: s => new GrepTool(s),
	lsp: LspTool.createIf,
	notebook: s => new NotebookTool(s),
	read: s => new ReadTool(s),
	display_media: s => new DisplayMediaTool(s),
	render_map: s => new RenderMapTool(s),
	inspect_image: s => new InspectImageTool(s),
	browser: s => new BrowserTool(s),
	catalog_workflow_runner: s => new CatalogWorkflowRunnerTool(s),
	checkpoint: CheckpointTool.createIf,
	rewind: RewindTool.createIf,
	task: TaskTool.create,
	cancel_job: CancelJobTool.createIf,
	poll: PollTool.createIf,
	todo_write: s => new TodoWriteTool(s),
	web_search: s => new SearchTool(s),
	search_tool_bm25: SearchToolBm25Tool.createIf,
	write: s => new WriteTool(s),
	xcsh_api: s => new XcshApiTool(s, undefined, true),
	xcsh_iam: s => new XcshIamTool(s),
	xcsh_console: s => new XcshConsoleTool(s),
	xcsh_docs: s => new XcshDocsTool(s),
	xcsh_support: s => new XcshSupportTool(s),
	domain_challenge_pending: s => new DomainChallengePendingTool(s),
	xcsh_cloudstatus: s => new XcshCloudstatusTool(s),
	xcsh_map: s => new XcshMapTool(s),
	[TENANT_OVERVIEW_TOOL]: s => new XcshTenantOverviewTool(s),
	xcsh_quotas: s => new XcshTenantQuotasTool(s),
	xc_configuration_guidance: s => new XcConfigurationGuidanceTool(s),
	xcsh_blindfold: s => new XcshBlindfoldTool(s),
	set_presentation_profile: s => new SetPresentationProfileTool(s),
	get_page_context: GetPageContextTool.createIf,
};

export const HIDDEN_TOOLS: Record<string, ToolFactory> = {
	xcsh_backup: async s => new (await import("./xcsh-backup")).XcshBackupTool(s),
	xcsh_ai_assistant: s => new XcshAIAssistantTool(s),
	submit_result: s => new SubmitResultTool(s),
	report_finding: () => reportFindingTool,
	report_tool_issue: s => createReportToolIssueTool(s),
	resolve: s => new ResolveTool(s),
};

export type ToolName = keyof typeof BUILTIN_TOOLS;

export type PythonToolMode = "ipy-only" | "bash-only" | "both";

/**
 * Create tools from BUILTIN_TOOLS registry.
 */
export async function createTools(session: ToolSession, toolNames?: string[]): Promise<Tool[]> {
	const includeSubmitResult = session.requireSubmitResultTool === true;
	const enableLsp = session.enableLsp ?? true;
	const requestedTools = toolNames?.length ? [...new Set(toolNames.map(name => name.toLowerCase()))] : undefined;
	const pythonMode = getPythonModeFromEnv() ?? session.settings.get("python.toolMode");
	const allowBash = pythonMode !== "ipy-only";
	const allowPython = pythonMode !== "bash-only";
	if (!allowPython && requestedTools?.includes("python")) throw Error("Python is disabled by python.toolMode.");

	// Auto-include AST counterparts when their text-based sibling is present
	if (requestedTools) {
		if (
			requestedTools.includes("grep") &&
			!requestedTools.includes("ast_grep") &&
			session.settings.get("astGrep.enabled")
		) {
			requestedTools.push("ast_grep");
		}
		if (
			requestedTools.includes("edit") &&
			!requestedTools.includes("ast_edit") &&
			session.settings.get("astEdit.enabled")
		) {
			requestedTools.push("ast_edit");
		}
	}
	const allTools: Record<string, ToolFactory> = { ...BUILTIN_TOOLS, ...HIDDEN_TOOLS };
	const isToolAllowed = (name: string) => {
		if (name === "lsp") return enableLsp && session.settings.get("lsp.enabled");
		if (name === "bash" || name === "write_stdin") return allowBash;
		if (name === "python") return allowPython;
		if (name === "debug") return session.settings.get("debug.enabled");
		if (name === "todo_write") return !includeSubmitResult && session.settings.get("todo.enabled");
		if (name === "find") return session.settings.get("find.enabled");
		if (name === "grep") return session.settings.get("grep.enabled");
		if (name === "ast_grep") return session.settings.get("astGrep.enabled");
		if (name === "ast_edit") return session.settings.get("astEdit.enabled");
		if (name === "render_mermaid") return session.settings.get("renderMermaid.enabled");
		if (name === "notebook") return session.settings.get("notebook.enabled");
		if (name === "inspect_image") return session.settings.get("inspect_image.enabled");
		if (name === "web_search")
			return session.settings.get("web_search.enabled") && session.settings.get("web_search.mode") !== "disabled";
		if (name === "search_tool_bm25") return session.settings.get("context.loadingMode") === "progressive";
		if (name === "calc") return session.settings.get("calc.enabled");
		if (name === "browser") return session.settings.get("browser.enabled");
		if (name === "checkpoint" || name === "rewind") return session.settings.get("checkpoint.enabled");
		if (name === "task") {
			const maxDepth = session.settings.get("task.maxRecursionDepth") ?? 2;
			const currentDepth = session.taskDepth ?? 0;
			return maxDepth < 0 || currentDepth < maxDepth;
		}
		return true;
	};
	if (includeSubmitResult && requestedTools && !requestedTools.includes("submit_result")) {
		requestedTools.push("submit_result");
	}

	const filteredRequestedTools = requestedTools?.filter(name => name in allTools && isToolAllowed(name));
	const baseEntries =
		filteredRequestedTools !== undefined
			? filteredRequestedTools.filter(name => name !== "resolve").map(name => [name, allTools[name]] as const)
			: [
					...Object.entries(BUILTIN_TOOLS).filter(([name]) => isToolAllowed(name)),
					...(includeSubmitResult ? ([["submit_result", HIDDEN_TOOLS.submit_result]] as const) : []),
				];

	const baseResults = await Promise.all(
		baseEntries.map(async ([name, factory]) => {
			const tool = await logger.time(
				`createTools:${name}`,
				name === "python" ? () => PythonTool.create(session, requestedTools?.includes("python")) : factory,
				session,
			);
			return tool ? wrapToolWithMetaNotice(wrapAsyncTool(tool, session)) : null;
		}),
	);
	const tools = baseResults.filter((r): r is Tool => r !== null);
	const hasDeferrableTools = tools.some(tool => tool.deferrable === true);
	if (hasDeferrableTools && !tools.some(tool => tool.name === "resolve")) {
		const resolveTool = await logger.time("createTools:resolve", HIDDEN_TOOLS.resolve, session);
		if (resolveTool) {
			tools.push(wrapToolWithMetaNotice(resolveTool));
		}
	}

	// Auto-inject report_tool_issue when autoqa is enabled (env or setting).
	// Injected unconditionally into every agent, regardless of requested tool list.
	const autoQA = isAutoQaEnabled(session.settings);
	if (autoQA && !tools.some(t => t.name === "report_tool_issue")) {
		const qaTool = await HIDDEN_TOOLS.report_tool_issue(session);
		if (qaTool) {
			tools.push(wrapToolWithMetaNotice(qaTool));
		}
	}

	return tools;
}
