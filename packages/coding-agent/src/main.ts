import { imageDraftForInput } from "./modes/components/image-draft";
/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import { realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ImageContent } from "@f5-sales-demo/pi-ai";
import {
	$env,
	APP_NAME,
	getConfigDirName,
	getProjectDir,
	getXCSHConfigDir,
	logger,
	postmortem,
	setProjectDir,
	setShellPwd,
	VERSION,
} from "@f5-sales-demo/pi-utils";
import { CliUsageError } from "@f5-sales-demo/pi-utils/cli";
import { CONTEXT_HANDOFF_ENV, parseContextHandoff, verifyProfileSelection } from "@f5-sales-demo/xcsh-f5-core/contexts";
import chalk from "chalk";
import { LOCALIP_HOST, resolveBridgeTls } from "./browser/bridge-cert";
import { ChatHandler } from "./browser/chat-handler";
import { type BridgeServer, startBridgeServer } from "./browser/extension-bridge";
import { setSharedBridgeServer } from "./browser/provider";
import { invalidate as invalidateFsCache } from "./capability/fs";
import { type Args, parseArgs, resolveLaunchArgs } from "./cli/args";
import { processFileArguments } from "./cli/file-processor";
import { LAUNCH_FLAGS } from "./cli/flag-spec";
import { buildInitialMessage } from "./cli/initial-message";
import { listModels } from "./cli/list-models";
import { prepareSessionResume, type StartupResume } from "./cli/session-resume";
import { isInteractiveTerminal, shouldShowStartupFeedback } from "./cli/startup";
import {
	defaultInstallChannelDependencies,
	getStartupUpdateNotice,
	resolveInstallChannel,
} from "./cli/update-recommendation";
import { findConfigFile } from "./config";
import { ModelRegistry, ModelsConfigFile } from "./config/model-registry";
import {
	getDefaultModelRefreshProvider,
	parseModelString,
	resolveCliModel,
	resolveModelRoleValue,
	resolveModelScope,
	type ScopedModel,
} from "./config/model-resolver";
import { getDefault, type SettingPath, Settings, settings } from "./config/settings";
import { initializeWithSettings } from "./discovery";
import {
	clearXcshPluginRootsCache,
	injectPluginDirRoots,
	preloadPluginRoots,
	resolveActiveProjectRegistryPath,
} from "./discovery/helpers";
import { exportFromFile } from "./export/html";
import { discoverAndLoadExtensions, loadExtensions } from "./extensibility/extensions";
import type { ExtensionFlag, ExtensionUIContext, LoadExtensionsResult } from "./extensibility/extensions/types";
import {
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	MarketplaceManager,
} from "./extensibility/plugins/marketplace";
import { InteractiveMode, runAcpMode, runPrintMode, runRpcMode } from "./modes";
import { StartupContextGuidance } from "./modes/components/startup-context";
import { initTheme, stopThemeWatcher } from "./modes/theme/theme";
import type { SubmittedUserInput } from "./modes/types";
import {
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	createAgentSession,
	discoverAuthStorage,
} from "./sdk";
import {
	latestTenantSelection,
	prepareTenantSession,
	rememberTenantSelection,
	type TenantContextSelection,
} from "./services/tenant-session";
import { createTenantSessionBinding, sameTenantSessionBinding } from "./services/tenant-session-binding";
import { ContextService } from "./services/xcsh-context";
import { deriveTenantEnv } from "./services/xcsh-env";
import type { AgentSession } from "./session/agent-session";
import { ModelFamilyRequiredError } from "./session/agent-session";
import { resolveResumableSession, SessionManager } from "./session/session-manager";
import { profileDump, profileMark } from "./startup-profile";
import { resolvePromptInput } from "./system-prompt";
import type { LspStartupServerInfo } from "./tools";
import { EventBus } from "./utils/event-bus";
import { fuzzyFilter } from "./utils/fuzzy";

async function checkForNewVersion(currentVersion: string): Promise<string | undefined> {
	if (!settings.get("startup.checkUpdate")) {
		return;
	}
	try {
		const response = await fetch("https://registry.npmjs.org/@f5-sales-demo/xcsh/latest");
		if (!response.ok) return undefined;

		const data = (await response.json()) as { version?: string };
		const latestVersion = data.version;

		if (latestVersion && Bun.semver.order(latestVersion, currentVersion) > 0) {
			return latestVersion;
		}

		return undefined;
	} catch {
		return undefined;
	}
}

const RPC_DEFAULTED_SETTING_PATHS: SettingPath[] = [
	"async.enabled",
	"async.maxJobs",
	"bash.autoBackground.enabled",
	"bash.autoBackground.thresholdMs",
	"task.isolation.mode",
	"task.isolation.merge",
	"task.isolation.commits",
	"task.eager",
	"task.maxConcurrency",
	"task.maxRecursionDepth",
	"task.disabledAgents",
	"task.agentModelOverrides",
];

function applyRpcDefaultSettingOverrides(): void {
	for (const settingPath of RPC_DEFAULTED_SETTING_PATHS) {
		settings.override(settingPath, getDefault(settingPath));
	}
}

async function readPipedInput(): Promise<string | undefined> {
	if (process.stdin.isTTY !== false) return undefined;
	try {
		const text = await Bun.stdin.text();
		if (text.trim().length === 0) return undefined;
		return text;
	} catch {
		return undefined;
	}
}

export interface InteractiveModeNotify {
	kind: "warn" | "error" | "info";
	message: string;
}

export async function submitInteractiveInput(
	mode: Pick<InteractiveMode, "markPendingSubmissionStarted" | "finishPendingSubmission" | "showError"> &
		Partial<Pick<InteractiveMode, "restoreFailedSubmission" | "saveSubmittedImageSources">>,
	session: Pick<AgentSession, "prompt">,
	input: SubmittedUserInput,
): Promise<void> {
	if (input.cancelled) {
		return;
	}

	try {
		// Continue shortcuts submit an already-started empty prompt with no optimistic user message.
		if (!input.started && !mode.markPendingSubmissionStarted(input)) {
			return;
		}
		await session.prompt(input.text, {
			images: input.images,
			responseMedia: input.responseMedia,
			...(input.userTaskText !== undefined ? { userTaskText: input.userTaskText } : {}),
		});
	} catch (error: unknown) {
		await mode.restoreFailedSubmission?.(input);
		if (!(error instanceof ModelFamilyRequiredError)) {
			mode.showError(error instanceof Error ? error.message : "Unknown error occurred");
		}
	} finally {
		try {
			await mode.saveSubmittedImageSources?.(input);
		} catch (error) {
			mode.showError(error instanceof Error ? error.message : "Could not retain image sources");
		} finally {
			mode.finishPendingSubmission(input);
		}
	}
}

async function runMarketplaceMaintenance(): Promise<void> {
	const policy = settings.get("marketplace.autoUpdate");
	if (policy === "off") return;
	try {
		const startupMgr = new MarketplaceManager({
			marketplacesRegistryPath: getMarketplacesRegistryPath(),
			installedRegistryPath: getInstalledPluginsRegistryPath(),
			projectInstalledRegistryPath: (await resolveActiveProjectRegistryPath(getProjectDir())) ?? undefined,
			marketplacesCacheDir: getMarketplacesCacheDir(),
			pluginsCacheDir: getPluginsCacheDir(),
			clearPluginRootsCache: (extraPaths?: readonly string[]) => {
				const h = os.homedir();
				invalidateFsCache(path.join(h, getConfigDirName(), "plugins", "installed_plugins.json"));
				for (const p of extraPaths ?? []) invalidateFsCache(p);
				clearXcshPluginRootsCache();
			},
		});
		await startupMgr.refreshStaleMarketplaces();
		const updates = policy === "auto" ? await startupMgr.upgradeAllPlugins() : await startupMgr.checkForUpdates();
		if (updates.length) logger.debug("Marketplace plugin updates", { policy, count: updates.length });
	} catch (error) {
		logger.debug("Marketplace maintenance failed", { error: String(error) });
	}
}

async function runInteractiveMode(
	session: AgentSession,
	version: string,
	notifs: (InteractiveModeNotify | null)[],
	inputReady: ReturnType<typeof Promise.withResolvers<void>>,
	initialInput: { messages: string[]; text?: string; images?: ImageContent[]; sources?: ImageContent[] },
	setExtensionUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void,
	lspServers: LspStartupServerInfo[] | undefined,
	eventBus: EventBus | undefined,
	startup: Pick<
		CreateAgentSessionResult,
		"startupContextUnavailable" | "startupUnavailableProfile" | "startupContextValidation"
	>,
	prepareSwitch: (session: AgentSession, selection: TenantContextSelection) => Promise<CreateAgentSessionResult>,
): Promise<CreateAgentSessionResult> {
	profileMark("interactive: enter runInteractiveMode");

	const replacement = Promise.withResolvers<CreateAgentSessionResult>();
	let switching = false;
	const mode = new InteractiveMode(
		session,
		version,
		setExtensionUIContext,
		lspServers,
		eventBus,
		session.sessionManager.isPersisted()
			? async selection => {
					if (switching) throw new Error("A tenant switch is already in progress.");
					switching = true;
					const submitAttempt = mode.editor.onSubmitAttempt;
					mode.editor.onSubmitAttempt = () => false;
					try {
						replacement.resolve(await prepareSwitch(session, selection));
					} catch (error) {
						mode.editor.onSubmitAttempt = submitAttempt;
						switching = false;
						throw error;
					}
				}
			: undefined,
	);

	const contextService = ContextService.instance;
	const guidance =
		settings.get("startup.quiet") && !startup.startupContextUnavailable
			? undefined
			: StartupContextGuidance.create(contextService, {
					unavailable: startup.startupContextUnavailable,
					unavailableProfile: startup.startupUnavailableProfile,
				});
	await mode.init(guidance, inputReady.promise);
	mode.watchStartupContextValidation(startup.startupContextValidation);
	profileMark("interactive: mode.init() done");

	mode.renderInitialMessages();
	profileMark("interactive: initial render requested");

	for (const notify of notifs) {
		if (!notify) {
			continue;
		}
		if (notify.kind === "warn") {
			mode.showWarning(notify.message);
		} else if (notify.kind === "error") {
			mode.showError(notify.message);
		} else if (notify.kind === "info") {
			mode.showStatus(notify.message);
		}
	}

	let nextInput = mode.getUserInput();
	process.nextTick(() => {
		inputReady.resolve();
		if (session.isDisposing) return;
		void runMarketplaceMaintenance();
		if (settings.get("startup.checkUpdate") && !settings.get("startup.quiet")) {
			void getStartupUpdateNotice(VERSION, {
				getLatestVersion: checkForNewVersion,
				resolveRecommendation: () => resolveInstallChannel(defaultInstallChannelDependencies(VERSION)),
			})
				.then(notice => {
					if (notice && !session.isDisposing) mode.showStatus(notice, { dim: true });
				})
				.catch(() => {});
		}
	});
	if (switching) {
		const next = await replacement.promise;
		mode.stop();
		await session.dispose();
		mode.ui.terminal.clearScreen();
		return next;
	}
	if (initialInput.text !== undefined) {
		try {
			if (initialInput.sources?.length && initialInput.images?.length) {
				const draft = await imageDraftForInput(initialInput.text, initialInput.sources);
				const imageModels: Record<string, string> = {};
				draft.attachments.forEach((entry, index) => {
					const image = initialInput.images?.[index];
					if (image)
						imageModels[entry.id] = new Bun.CryptoHasher("sha256")
							.update(Buffer.from(image.data, "base64"))
							.digest("hex");
				});
				await submitInteractiveInput(
					mode,
					session,
					mode.startPendingSubmission({
						text: initialInput.text,
						images: initialInput.images,
						draft,
						imageModels,
					}),
				);
			} else await session.prompt(initialInput.text, { images: initialInput.images });
		} catch (error: unknown) {
			if (error instanceof ModelFamilyRequiredError) mode.editor.setText(initialInput.text);
			else mode.showError(error instanceof Error ? error.message : "Unknown error occurred");
		}
	}

	for (const message of initialInput.messages) {
		try {
			await session.prompt(message);
		} catch (error: unknown) {
			if (error instanceof ModelFamilyRequiredError)
				mode.editor.setText([mode.editor.getText(), message].filter(Boolean).join("\n\n"));
			else mode.showError(error instanceof Error ? error.message : "Unknown error occurred");
		}
	}
	initialInput.text = undefined;
	initialInput.messages = [];

	profileMark("interactive: READY — awaiting first input");
	profileDump();
	const forwardInput = async () => {
		for (;;) {
			const input = await nextInput;
			if (!switching) await submitInteractiveInput(mode, session, input);
			nextInput = mode.getUserInput();
		}
	};
	const next = await Promise.race([forwardInput(), replacement.promise]);
	mode.stop();
	await session.dispose();
	mode.ui.terminal.clearScreen();
	return next;
}

function normalizePathForComparison(value: string): string {
	const resolved = path.resolve(value);
	let realPath = resolved;
	try {
		realPath = realpathSync(resolved);
	} catch {}
	return process.platform === "win32" ? realPath.toLowerCase() : realPath;
}

async function createSessionManager(parsed: Args, cwd: string): Promise<SessionManager | undefined> {
	if (parsed.fork) {
		if (parsed.noSession) {
			throw new Error("--fork requires session persistence");
		}
		const forkSource = parsed.fork;
		if (forkSource.includes("/") || forkSource.includes("\\") || forkSource.endsWith(".jsonl")) {
			return await SessionManager.forkFrom(forkSource, cwd, parsed.sessionDir);
		}
		const match = await resolveResumableSession(forkSource, cwd, parsed.sessionDir);
		if (!match) {
			throw new Error(`Session "${forkSource}" not found.`);
		}
		return await SessionManager.forkFrom(match.session.path, cwd, parsed.sessionDir);
	}

	if (parsed.noSession) {
		return SessionManager.inMemory();
	}
	if (parsed.continue) {
		return await SessionManager.continueRecent(cwd, parsed.sessionDir);
	}
	// An explicit storage directory also takes precedence over auto-resume.
	if (parsed.sessionDir) {
		return SessionManager.create(cwd, parsed.sessionDir);
	}
	// Auto-resume: behave like --continue if the setting is enabled and a prior
	// session exists. When a prior session is resumed, mark parsed.continue so
	// buildSessionOptions restores the session's model/thinking instead of
	// overriding them with CLI defaults.
	if (settings.get("autoResume")) {
		const manager = await SessionManager.continueRecent(cwd, parsed.sessionDir);
		if (manager.getEntries().length > 0) {
			parsed.continue = true;
		}
		return manager;
	}
	// Default case (new session) returns undefined, SDK will create one
	return undefined;
}

async function maybeAutoChdir(parsed: Pick<Args, "allowHome" | "cwd">): Promise<void> {
	if (parsed.cwd !== undefined) {
		try {
			setProjectDir(parsed.cwd);
			setShellPwd(getProjectDir());
		} catch {
			throw new CliUsageError(`Cannot use working directory "${parsed.cwd}".`);
		}
		return;
	}
	if (parsed.allowHome) {
		return;
	}

	const home = os.homedir();
	if (!home) {
		return;
	}

	// A nested xcsh process may inherit a profile that permits named home access but withholds parent
	// metadata. Comparison is advisory auto-chdir logic, so an unavailable realpath must fall back to
	// the resolved spelling instead of crashing before command dispatch (#2817).
	const cwd = normalizePathForComparison(getProjectDir());
	const normalizedHome = normalizePathForComparison(home);
	if (cwd !== normalizedHome) {
		return;
	}

	const isDirectory = async (p: string) => {
		try {
			const s = await fs.stat(p);
			return s.isDirectory();
		} catch {
			return false;
		}
	};

	const candidates = [path.join(home, "tmp"), "/tmp", "/var/tmp"];
	for (const candidate of candidates) {
		try {
			if (!(await isDirectory(candidate))) {
				continue;
			}
			setProjectDir(candidate);
			return;
		} catch {
			// Try next candidate.
		}
	}

	try {
		const fallback = os.tmpdir();
		if (fallback && normalizePathForComparison(fallback) !== cwd && (await isDirectory(fallback))) {
			setProjectDir(fallback);
		}
	} catch {
		// Ignore fallback errors.
	}
}

/** Discover SYSTEM.md file if no CLI system prompt was provided */
function discoverSystemPromptFile(): string | undefined {
	// Check project-local first (.omp/SYSTEM.md, .pi/SYSTEM.md legacy)
	const projectPath = findConfigFile("SYSTEM.md", { user: false });
	if (projectPath) {
		return projectPath;
	}
	// If not found, check SYSTEM.md file in the global directory.
	const globalPath = findConfigFile("SYSTEM.md", { user: true });
	if (globalPath) {
		return globalPath;
	}
	return undefined;
}

/** Discover APPEND_SYSTEM.md file if no CLI append system prompt was provided */
function discoverAppendSystemPromptFile(): string | undefined {
	const projectPath = findConfigFile("APPEND_SYSTEM.md", { user: false });
	if (projectPath) {
		return projectPath;
	}
	const globalPath = findConfigFile("APPEND_SYSTEM.md", { user: true });
	if (globalPath) {
		return globalPath;
	}
	return undefined;
}

async function buildSessionOptions(
	parsed: Args,
	scopedModels: ScopedModel[],
	sessionManager: SessionManager | undefined,
	modelRegistry: ModelRegistry,
): Promise<{ options: CreateAgentSessionOptions }> {
	const options: CreateAgentSessionOptions = {
		cwd: getProjectDir(),
		contextName: parsed.context,
	};

	// Auto-discover SYSTEM.md if no CLI system prompt provided
	const systemPromptSource = sessionManager?.tenantWorkspace
		? undefined
		: (parsed.systemPrompt ?? discoverSystemPromptFile());
	const resolvedSystemPrompt = await resolvePromptInput(systemPromptSource, "system prompt");
	const appendPromptSource = sessionManager?.tenantWorkspace
		? undefined
		: (parsed.appendSystemPrompt ?? discoverAppendSystemPromptFile());
	const resolvedAppendPrompt = await resolvePromptInput(appendPromptSource, "append system prompt");

	if (sessionManager) {
		options.sessionManager = sessionManager;
	}
	if (parsed.providerSessionId) {
		options.providerSessionId = parsed.providerSessionId;
	}

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --model <provider>/<pattern>
	const modelMatchPreferences = {
		usageOrder: settings.getStorage()?.getModelUsageOrder(),
	};
	if (parsed.model) {
		// Both branches below originate from --model, including the deferred modelPattern path.
		options.modelResolutionSource = "launch-flag";
		options.startupModelSelector =
			parsed.provider && !parsed.model.startsWith(`${parsed.provider}/`)
				? `${parsed.provider}/${parsed.model}`
				: parsed.model;
		const selectedProvider = getDefaultModelRefreshProvider(options.startupModelSelector, modelRegistry);
		if (selectedProvider) await modelRegistry.refreshProvider(selectedProvider, "online-if-uncached");
		const resolved = resolveCliModel({
			cliProvider: parsed.provider,
			cliModel: parsed.model,
			modelRegistry,
			preferences: modelMatchPreferences,
		});
		if (resolved.warning) {
			process.stderr.write(`${chalk.yellow(`Warning: ${resolved.warning}`)}\n`);
		}
		if (resolved.error) {
			if (
				resolved.deferToExtensions ||
				getDefaultModelRefreshProvider(options.startupModelSelector, modelRegistry)
			) {
				// Model not found in built-in registry — defer resolution to after extensions load
				// (extensions may register additional providers/models via registerProvider)
				options.modelPattern = options.startupModelSelector;
			} else {
				process.stderr.write(`${chalk.red(resolved.error)}\n`);
				process.exit(1);
			}
		} else if (resolved.model) {
			options.model = resolved.model;
			settings.overrideModelRoles({
				default: resolved.selector ?? `${resolved.model.provider}/${resolved.model.id}`,
			});
			if (!parsed.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
			}
		}
	} else if (scopedModels.length > 0 && !parsed.continue && !parsed.resume) {
		const remembered = settings.getModelRole("default");
		if (remembered) {
			const rememberedSpec = resolveModelRoleValue(
				remembered,
				scopedModels.map(scopedModel => scopedModel.model),
				{
					settings,
					matchPreferences: modelMatchPreferences,
					modelRegistry,
				},
			);
			const rememberedResolvedModel = rememberedSpec.model;
			if (rememberedResolvedModel) options.startupModelSelector = remembered;
			const rememberedModel = rememberedResolvedModel
				? scopedModels.find(
						scopedModel =>
							scopedModel.model.provider === rememberedResolvedModel.provider &&
							scopedModel.model.id === rememberedResolvedModel.id,
					)
				: scopedModels.find(scopedModel => scopedModel.model.id.toLowerCase() === remembered.toLowerCase());
			if (rememberedModel) {
				options.model = rememberedModel.model;
				// Apply explicit thinking level from remembered role value
				if (!parsed.thinking && rememberedSpec.explicitThinkingLevel && rememberedSpec.thinkingLevel) {
					options.thinkingLevel = rememberedSpec.thinkingLevel;
				}
			}
		}
		if (!options.model) options.model = scopedModels[0].model;
	}

	// Thinking level
	if (parsed.thinking) {
		options.thinkingLevel = parsed.thinking;
	} else if (
		scopedModels.length > 0 &&
		scopedModels[0].explicitThinkingLevel === true &&
		!parsed.continue &&
		!parsed.resume
	) {
		options.thinkingLevel = scopedModels[0].thinkingLevel;
	}

	// Scoped models for Ctrl+P cycling - fill in default thinking levels when not explicit
	if (scopedModels.length > 0) {
		const defaultThinkingLevel = settings.get("defaultThinkingLevel");
		options.scopedModels = scopedModels.map(scopedModel => ({
			model: scopedModel.model,
			thinkingLevel: scopedModel.explicitThinkingLevel
				? (scopedModel.thinkingLevel ?? defaultThinkingLevel)
				: defaultThinkingLevel,
		}));
	}

	// API key from CLI - set in authStorage
	// (handled by caller before createAgentSession)

	// System prompt
	if (resolvedSystemPrompt && resolvedAppendPrompt) {
		options.systemPrompt = `${resolvedSystemPrompt}\n\n${resolvedAppendPrompt}`;
	} else if (resolvedSystemPrompt) {
		options.systemPrompt = resolvedSystemPrompt;
	} else if (resolvedAppendPrompt) {
		options.systemPrompt = defaultPrompt => `${defaultPrompt}\n\n${resolvedAppendPrompt}`;
	}

	// Tools
	if (parsed.noTools) {
		options.toolNames = parsed.tools && parsed.tools.length > 0 ? parsed.tools : [];
	} else if (parsed.tools) {
		options.toolNames = parsed.tools;
	}

	if (parsed.noLsp) {
		options.enableLsp = false;
	}

	// Skills
	if (parsed.noSkills) {
		options.skills = [];
	} else if (parsed.skills && parsed.skills.length > 0) {
		// Override includeSkills for this session
		settings.override("skills.includeSkills", parsed.skills as string[]);
	}

	// Rules
	if (parsed.noRules) {
		options.rules = [];
	}

	// Additional extension paths from CLI
	const cliExtensionPaths = parsed.noExtensions ? [] : [...(parsed.extensions ?? []), ...(parsed.hooks ?? [])];
	if (cliExtensionPaths.length > 0) {
		options.additionalExtensionPaths = cliExtensionPaths;
	}

	if (parsed.noExtensions) {
		options.disableExtensionDiscovery = true;
		options.additionalExtensionPaths = [];
	}

	return { options };
}

/**
 * Reject flags nothing claimed, with a non-zero exit.
 *
 * Unrecognized flags used to be dropped in silence, so `xcsh --model=opus` ran the configured
 * default and any misspelled flag did nothing at all (#2469). `parseArgs` only collects them,
 * because during the bootstrap parse the extension flag registry does not exist yet — pass
 * `extensionFlags` once it does, and anything still unclaimed is a real typo.
 */
function reportUnrecognizedFlags(
	parsed: Args,
	extensionFlags?: ReadonlyMap<string, { type: "boolean" | "string" }>,
): void {
	const unclaimed = parsed.unrecognizedFlags.filter(flag => !extensionFlags?.has(flag.name));
	if (unclaimed.length === 0) return;

	const known = [...Object.keys(LAUNCH_FLAGS), ...(extensionFlags?.keys() ?? [])];
	for (const flag of unclaimed) {
		process.stderr.write(`${chalk.red(`Error: Unknown flag ${flag.token}`)}\n`);
		const suggestion = fuzzyFilter(known, flag.name, name => name)[0];
		if (suggestion) {
			process.stderr.write(`  Did you mean --${suggestion}?\n`);
		}
	}
	process.stderr.write(`\nRun ${APP_NAME} --help to see available flags, or pass -- to send text as a prompt.\n`);
	process.exit(1);
}

function collectExtensionFlags(result: LoadExtensionsResult): {
	flags: Map<string, ExtensionFlag>;
	registeredNames: Map<string, string>;
} {
	const flags = new Map<string, ExtensionFlag>();
	const registeredNames = new Map<string, string>();
	for (const extension of result.extensions) {
		for (const [registeredName, flag] of extension.flags) {
			const cliName = registeredName.replace(/^--/, "");
			flags.set(cliName, flag);
			registeredNames.set(cliName, registeredName);
		}
	}
	return { flags, registeredNames };
}

export async function runRootCommand(rawArgs: string[], resumeCommand = false): Promise<void> {
	logger.startTiming();
	profileMark("entry: runtime + module-graph loaded (pre-main)");

	// Initialize theme early with defaults (CLI commands need symbols)
	// Will be re-initialized with user preferences later
	await logger.time("initTheme:initial", initTheme);

	let preloadedExtensions: LoadExtensionsResult | undefined;
	let extensionEventBus: EventBus | undefined;
	let registeredFlagNames = new Map<string, string>();
	let startupResume: StartupResume | undefined;
	let bootstrapArgs: Args | undefined;
	let startupTenantSelection: import("./services/tenant-session").RecentTenantSelection | undefined;
	let startupTenantSession: SessionManager | undefined;
	let startupTenantUnavailable = false;
	const rawEditorContext = process.env[CONTEXT_HANDOFF_ENV];
	const editorHandoff = rawEditorContext === undefined ? undefined : parseContextHandoff(rawEditorContext);
	const editorContext = editorHandoff?.selection;
	delete process.env[CONTEXT_HANDOFF_ENV];
	const resolved = await resolveLaunchArgs(
		rawArgs,
		async bootstrap => {
			bootstrapArgs = parseArgs(rawArgs, undefined, resumeCommand);
			if (
				editorHandoff &&
				(bootstrapArgs.context ||
					bootstrapArgs.resume ||
					bootstrapArgs.continue ||
					bootstrapArgs.fork ||
					bootstrapArgs.noSession)
			)
				throw new CliUsageError("The editor context binding owns the session selection.");
			if (bootstrapArgs.all && !bootstrapArgs.resume) throw new CliUsageError("--all requires session resume");
			// Resume scopes are relative to where the user invoked the command, including from home.
			await logger.time("maybeAutoChdir", maybeAutoChdir, {
				...bootstrap,
				allowHome: bootstrap.allowHome || Boolean(bootstrapArgs.resume),
			});
			if (bootstrapArgs.resume && !bootstrapArgs.fork && !bootstrapArgs.noSession) {
				startupResume = await prepareSessionResume(bootstrapArgs, getProjectDir());
				if (startupResume.kind === "quit") return new Map();
				if (startupResume.cwd !== getProjectDir()) {
					await maybeAutoChdir({ cwd: startupResume.cwd });
				}
			}
			const cwd = getProjectDir();
			const sandboxOverrides: Partial<Record<SettingPath, unknown>> = {};
			if (bootstrap.noSandbox) sandboxOverrides["sandbox.enabled"] = false;
			if (bootstrap.noMemories) sandboxOverrides["memories.enabled"] = false;
			if (bootstrap.allowPath.length > 0) {
				sandboxOverrides["sandbox.allowRead"] = bootstrap.allowPath;
				sandboxOverrides["sandbox.allowWrite"] = bootstrap.allowPath;
			}
			await logger.time("settings:init", Settings.init, {
				cwd,
				overrides: Object.keys(sandboxOverrides).length > 0 ? sandboxOverrides : undefined,
			});
			profileMark("startup: settings loaded");
			if (bootstrapArgs.quietStartup) settings.override("startup.quiet", true);
			if (
				process.env.XCSH_BROWSER_PROVIDER?.toLowerCase() !== "extension" &&
				shouldShowStartupFeedback(
					bootstrapArgs,
					process.stdin.isTTY,
					process.stdout.isTTY,
					settings.get("startup.quiet"),
				)
			) {
				process.stdout.write("Starting xcsh…\n");
				profileMark("startup: visible feedback");
			}
			initializeWithSettings(settings);

			if (editorContext) {
				const service = ContextService.init(getXCSHConfigDir());
				const verified = await verifyProfileSelection(service, editorContext);
				const staged = await prepareTenantSession({
					target: { name: editorContext.profileId },
					scope: verified.context.delegatedTenant
						? { kind: "managed", ...verified.context.delegatedTenant }
						: { kind: "operating" },
					expectedOrigin: editorContext.origin,
					service,
					project: cwd,
					agentDir: settings.getAgentDir(),
					resume: bootstrapArgs.mode === "rpc" ? false : undefined,
				});
				try {
					verified.assertCurrent();
					staged.commit(verified.context.defaultNamespace);
				} catch (error) {
					await staged.sessionManager.close();
					throw error;
				}
				startupTenantSession = staged.sessionManager;
				return new Map();
			}

			const tenantResume = startupResume?.kind === "resume" ? startupResume.tenant : undefined;
			if (
				tenantResume ||
				(editorContext === undefined &&
					isInteractiveTerminal(bootstrapArgs) &&
					!startupResume &&
					!bootstrapArgs.continue &&
					!bootstrapArgs.fork &&
					!bootstrapArgs.noSession)
			) {
				const agentDir = settings.getAgentDir();
				const remembered = latestTenantSelection(cwd, agentDir);
				const explicit = bootstrapArgs.context;
				if (tenantResume || explicit || remembered !== undefined) {
					const service = ContextService.init(getXCSHConfigDir());
					const profile = explicit ? service.selectProfile(explicit) : undefined;
					if (tenantResume && profile && tenantResume.target.name !== profile.name)
						throw new CliUsageError("The selected tenant session belongs to a different saved profile.");
					const recalled = profile
						? { target: { name: profile.name }, origin: profile.apiUrl, scope: { kind: "operating" as const } }
						: remembered;
					const selected =
						tenantResume ??
						(recalled && {
							target: recalled.target,
							scope: recalled.scope,
							expectedOrigin: recalled.origin,
							resume: settings.get("autoResume") && bootstrapArgs.sessionDir === undefined,
						});
					let staged: Awaited<ReturnType<typeof prepareTenantSession>> | undefined;
					try {
						if (!selected) throw new Error("Saved profile selection is invalid.");
						staged = await prepareTenantSession({
							...selected,
							service,
							project: cwd,
							agentDir,
						});
						staged.commit();
						startupTenantSession = staged.sessionManager;
						if (explicit || tenantResume) startupTenantSelection = staged.selection;
						return new Map();
					} catch (error) {
						await staged?.sessionManager.close();
						if (explicit || tenantResume) throw error;
						service.clearRestoredContext(true);
						startupTenantUnavailable = true;
					}
				}
			}

			const home = os.homedir();
			if (bootstrap.pluginDirs.length > 0) {
				await logger.time("injectPluginDirRoots", injectPluginDirRoots, home, bootstrap.pluginDirs, cwd);
			} else {
				await logger.time("preloadPluginRoots", preloadPluginRoots, home, cwd);
			}

			const configuredPaths = [...bootstrap.extensions, ...bootstrap.hooks];
			extensionEventBus = new EventBus();
			preloadedExtensions = bootstrap.noExtensions
				? await logger.time(
						"loadExtensions",
						loadExtensions,
						configuredPaths,
						cwd,
						extensionEventBus,
						bootstrap.bundledExtensions,
					)
				: await logger.time(
						"discoverAndLoadExtensions",
						discoverAndLoadExtensions,
						[...configuredPaths, ...(settings.get("extensions") ?? [])],
						cwd,
						extensionEventBus,
						settings.get("disabledExtensions") ?? [],
					);
			for (const { path: extensionPath, error } of preloadedExtensions.errors) {
				logger.error("Failed to load extension", { path: extensionPath, error });
			}
			const collected = collectExtensionFlags(preloadedExtensions);
			registeredFlagNames = collected.registeredNames;
			return collected.flags;
		},
		resumeCommand,
	);
	if (startupResume?.kind === "quit") return;
	const parsedArgs = resolved.parsed;
	if (bootstrapArgs && parsedArgs.resume !== bootstrapArgs.resume) {
		throw new CliUsageError("Place the session ID or name before extension flags, or use --resume=SESSION.");
	}
	if (startupResume && parsedArgs.sessionDir) parsedArgs.sessionDir = startupResume.sessionDir;
	if (startupResume?.kind === "fresh") {
		parsedArgs.resume = undefined;
		parsedArgs.continue = false;
	}
	if (resolved.bootstrap.preExtensionExit) {
		await logger.time("maybeAutoChdir", maybeAutoChdir, parsedArgs);
	} else {
		reportUnrecognizedFlags(parsedArgs, resolved.extensionFlags);
		for (const [flagName, value] of parsedArgs.unknownFlags) {
			preloadedExtensions?.runtime.flagValues.set(registeredFlagNames.get(flagName) ?? flagName, value);
		}
	}

	const notifs: (InteractiveModeNotify | null)[] = [];

	// Create AuthStorage and ModelRegistry upfront
	const authStorage = await logger.time("discoverModels", discoverAuthStorage);
	const registrySettings = await Settings.init({ cwd: getProjectDir() });
	const modelRegistry = new ModelRegistry(authStorage, undefined, {
		getProviderOrder: () => registrySettings.get("modelProviderOrder"),
		getOpenAIContextTier: () => registrySettings.get("providers.openaiContextTier"),
		getLiteLLMContextTier: () => registrySettings.get("providers.litellmContextTier"),
	});
	// Explicit CLI selectors and scopes must see providers loaded during bootstrap.
	// Keep their declarations queued for the SDK's source reconciliation and reload.
	for (const registration of preloadedExtensions?.runtime.pendingProviderRegistrations ?? []) {
		modelRegistry.registerProvider(registration.name, registration.config, registration.sourceId);
	}

	profileMark("startup: local model registry ready");

	// The three early exits below return before extensions load, so no extension flag could ever be
	// legal on them: anything unrecognized on those paths is a typo and is reported now. Every other
	// invocation waits until the extension registry exists, or a registered flag would be rejected
	// before the extension that defines it has had a chance to load.
	if (parsedArgs.version || parsedArgs.listModels !== undefined || parsedArgs.export) {
		reportUnrecognizedFlags(parsedArgs);
	}

	if (parsedArgs.version) {
		process.stdout.write(`${VERSION}\n`);
		process.exit(0);
	}

	if (parsedArgs.listModels !== undefined) {
		await logger.time("settings:init:list-models", Settings.init, { cwd: getProjectDir() });
		await modelRegistry.refresh("online");
		const searchPattern = typeof parsedArgs.listModels === "string" ? parsedArgs.listModels : undefined;
		await listModels(modelRegistry, searchPattern);
		process.exit(0);
	}

	if (parsedArgs.export) {
		let result: string;
		try {
			const outputPath = parsedArgs.messages.length > 0 ? parsedArgs.messages[0] : undefined;
			result = await exportFromFile(parsedArgs.export, outputPath);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : "Failed to export session";
			process.stderr.write(`${chalk.red(`Error: ${message}`)}\n`);
			process.exit(1);
		}
		process.stdout.write(`Exported to: ${result}\n`);
		process.exit(0);
	}

	if (parsedArgs.mode === "rpc" && parsedArgs.fileArgs.length > 0) {
		process.stderr.write(`${chalk.red("Error: @file arguments are not supported in RPC mode")}\n`);
		process.exit(1);
	}

	const cwd = getProjectDir();

	// The SDK applies the session's selected context before constructing the prompt.
	if (!startupTenantSession && !startupTenantUnavailable) {
		const service = ContextService.init(getXCSHConfigDir());
		if (editorHandoff?.suppressInherited) service.clearRestoredContext(true);
	}

	if (parsedArgs.mode === "rpc") {
		applyRpcDefaultSettingOverrides();
	}
	if (parsedArgs.noPty) {
		Bun.env.PI_NO_PTY = "1";
	}
	if (parsedArgs.noTitle || parsedArgs.mode === "rpc") {
		Bun.env.PI_NO_TITLE = "1";
	}
	const { pipedInput, fileText, fileImages, fileImageSources } = await logger.time(
		"prepareInitialMessage",
		async () => {
			const pipedInput = await readPipedInput();
			if (parsedArgs.fileArgs.length === 0) {
				return { pipedInput, fileText: undefined, fileImages: undefined, fileImageSources: undefined };
			}
			const processed = await processFileArguments(parsedArgs.fileArgs, {
				autoResizeImages: settings.get("images.autoResize"),
				preserveSources: !parsedArgs.print && !parsedArgs.mode && pipedInput === undefined,
			});
			return {
				pipedInput,
				fileText: processed.text,
				fileImages: processed.images,
				fileImageSources: processed.sourceImages,
			};
		},
	);
	const { initialMessage, initialImages } = buildInitialMessage({
		parsed: parsedArgs,
		fileText,
		fileImages,
		stdinContent: pipedInput,
	});
	const autoPrint = pipedInput !== undefined && !parsedArgs.print && parsedArgs.mode === undefined;
	const isInteractive =
		!parsedArgs.print && !parsedArgs.requireToolCall && !autoPrint && parsedArgs.mode === undefined;
	const mode = parsedArgs.mode || "text";
	if (parsedArgs.requireToolCall && mode !== "text" && mode !== "json") {
		throw new Error("--require-tool-call supports text and JSON output modes");
	}

	// Apply model role overrides from CLI args or env vars (ephemeral, not persisted)
	const smolModel = parsedArgs.smol ?? $env.PI_SMOL_MODEL;
	const slowModel = parsedArgs.slow ?? $env.PI_SLOW_MODEL;
	const planModel = parsedArgs.plan ?? $env.PI_PLAN_MODEL;
	if (
		isInteractive &&
		(parsedArgs.model || parsedArgs.provider || parsedArgs.models || smolModel || slowModel || planModel)
	) {
		process.stderr.write("Use /model to choose a family in an interactive session.\n");
		process.exit(1);
	}
	if (smolModel || slowModel || planModel) {
		settings.overrideModelRoles({
			smol: smolModel,
			slow: slowModel,
			plan: planModel,
		});
	}

	await logger.time(
		"initTheme:final",
		initTheme,
		isInteractive,
		settings.get("symbolPreset"),
		settings.get("colorBlindMode"),
		settings.get("theme.dark"),
		settings.get("theme.light"),
		settings.get("theme.forceSlot"),
	);

	let scopedModels: ScopedModel[] = [];
	const modelPatterns = isInteractive ? undefined : (parsedArgs.models ?? settings.get("enabledModels"));
	const modelMatchPreferences = {
		usageOrder: settings.getStorage()?.getModelUsageOrder(),
	};
	if (modelPatterns && modelPatterns.length > 0) {
		const providers = [
			...new Set(
				modelPatterns.flatMap(pattern => {
					const provider = parseModelString(pattern)?.provider;
					return provider && modelRegistry.getProviderAccessState(provider).configured ? [provider] : [];
				}),
			),
		];
		if (providers.length) await modelRegistry.refreshProviders(providers, "online-if-uncached");
		scopedModels = await logger.time(
			"resolveModelScope",
			resolveModelScope,
			modelPatterns,
			modelRegistry,
			modelMatchPreferences,
		);
	}

	// Prepare the target before project discovery, then revalidate it at the point of activation.
	const sessionManager =
		startupTenantSession ??
		(startupResume
			? await logger.time("openStartupSession", startupResume.open)
			: await logger.time("createSessionManager", createSessionManager, parsedArgs, cwd));

	profileMark("startup: scope and target session resolved");
	const { options: sessionOptions } = await logger.time(
		"buildSessionOptions",
		buildSessionOptions,
		parsedArgs,
		scopedModels,
		sessionManager,
		modelRegistry,
	);
	if (
		!parsedArgs.model &&
		!scopedModels.length &&
		modelPatterns?.length &&
		!startupResume &&
		!parsedArgs.continue &&
		!parsedArgs.resume
	) {
		// An empty local scope must not silently select an unrelated default.
		sessionOptions.startupScopePatterns = modelPatterns;
		sessionOptions.modelPattern = modelPatterns[0];
	}
	sessionOptions.launchModelScope = parsedArgs.models;
	sessionOptions.authStorage = authStorage;
	sessionOptions.modelRegistry = modelRegistry;
	sessionOptions.hasUI = isInteractive;
	sessionOptions.enableCertificateJobs = isInteractive || mode === "rpc" || mode === "acp";
	sessionOptions.contextService = ContextService.instance;
	sessionOptions.useDefaultContext =
		editorContext === undefined && !isInteractive && process.env.XCSH_BROWSER_PROVIDER?.toLowerCase() !== "extension";
	const inputReady = Promise.withResolvers<void>();
	if (isInteractive) sessionOptions.inputReady = inputReady.promise;
	if (editorContext === undefined && isInteractive && isInteractiveTerminal(parsedArgs)) {
		sessionOptions.interactiveStartup =
			startupResume?.kind === "resume" || parsedArgs.fork || sessionManager?.hasPersistedSessionFile()
				? "restore"
				: "fresh";
	}
	if (preloadedExtensions && extensionEventBus) {
		sessionOptions.preloadedExtensions = preloadedExtensions;
		sessionOptions.eventBus = extensionEventBus;
	}

	// Handle CLI --api-key as runtime override (not persisted)
	if (parsedArgs.apiKey) {
		if (!sessionOptions.model && !sessionOptions.modelPattern) {
			process.stderr.write(
				`${chalk.red("--api-key requires a model to be specified via --model, --provider/--model, or --models")}\n`,
			);
			process.exit(1);
		}
		const provider = sessionOptions.model?.provider ?? sessionOptions.modelPattern?.split("/")[0];
		if (provider && (sessionOptions.model || sessionOptions.modelPattern?.includes("/"))) {
			authStorage.setRuntimeApiKey(provider, parsedArgs.apiKey);
		}
	}

	// INSTANT-ON: start the bridge before heavy session initialization.
	// Chat messages that arrive before the session is ready get a "warming up" response.
	let bridgeServer: BridgeServer | null = null;
	let sessionReady = false;
	if (process.env.XCSH_BROWSER_PROVIDER?.toLowerCase() === "extension") {
		const sessionId = process.env.XCSH_SESSION_ID;
		if (!sessionId) {
			throw new Error("The extension bridge requires a manager-bound browser session.");
		}
		const readInfo = () => {
			let apiUrl: string | null = null;
			let contextBound = false;
			try {
				apiUrl = ContextService.instance.activeApiUrl;
				contextBound = ContextService.instance.getStatus().activeContextName != null;
			} catch {
				/* ContextService not initialized */
			}
			apiUrl = apiUrl ?? process.env.XCSH_API_URL ?? null;
			const tenantKey = process.env.XCSH_SESSION_TENANT ?? null;
			const { tenant, env } = deriveTenantEnv(apiUrl, tenantKey);
			return { tenant, env, contextBound, sessionId };
		};
		// Provision the wss cert before binding (network path is provision-once-cached).
		// `undefined` (offline / local-ip.sh unreachable) → the bridge starts ws-only.
		const tls = await resolveBridgeTls();
		bridgeServer = await startBridgeServer(undefined, {
			serveKind: "browser",
			sessionInfo: readInfo,
			...(tls ? { tls } : {}),
		});
		console.error(
			`[xcsh] extension bridge listening on ws://127.0.0.1:${bridgeServer.port}` +
				(bridgeServer.wssPort ? ` + wss://${LOCALIP_HOST}:${bridgeServer.wssPort}` : ""),
		);
		// Make the bridge globally available so ALL selectProvider() calls reuse it
		// (prevents starting a conflicting second bridge on the same port).
		setSharedBridgeServer(bridgeServer);
		ContextService.onContextChange(() => bridgeServer?.broadcastTenantChanged());
		// Warm-up handler: respond to early chat_request before the session loads.
		// Deactivates once sessionReady=true (the real ChatHandler takes over).
		bridgeServer.onMessage(msg => {
			if (sessionReady) return; // real ChatHandler handles it now
			if (msg.type === "chat_request" && typeof msg.id === "string") {
				bridgeServer!.send({
					type: "chat_error",
					id: msg.id,
					reason: "session-busy",
				});
			}
		});
	}

	// CHAT-BACKEND OPTIMIZATIONS: when serving the Chrome extension chat, suppress
	// heavy front-loaded startup that blocks the session. Plugins still load — they
	// just don't block with interactive prompts or welcome-screen network calls.
	if (bridgeServer) {
		// startup.quiet skips the welcome screen + plugin status checks (which do
		// network calls + can show blocking "Fix now?" TUI prompts like AWS SSO).
		settings.override("startup.quiet", true);

		// TOOL SCOPING: restrict the tool set to browser-automation tools only.
		// Without this, the LLM has bash/read/write/todo/spec-reader and orchestrates
		// complex multi-step tool chains instead of calling catalog_workflow_runner
		// directly. With scoped tools, the ONLY way to create a resource is the
		// form-driven workflow runner — exactly what the human watching the browser wants.
		sessionOptions.toolNames = [
			"catalog_workflow_runner",
			"navigate",
			"click",
			"click_element",
			"fill",
			"type_text",
			"screenshot",
			"login",
			"read_ax",
			"get_page_context",
			"query_dom",
			"find",
			"wait_for",
			"key_press",
			"select_option",
			"label_select",
			"scroll_to",
			"annotate",
			"set_explain_mode",
		];
	}

	// Trusted process configuration can disable automatic discovery (for isolated CLI tests or embedding).
	sessionOptions.profileDiscovery = process.env.XCSH_PROFILE_DISCOVERY !== "0";

	if (startupTenantSession) {
		sessionOptions.contextName = undefined;
	}

	const {
		session,
		setToolUIContext,
		modelFallbackMessage,
		lspServers,
		eventBus,
		startupContextUnavailable,
		startupUnavailableProfile,
		startupContextValidation,
	} = await logger.time("createAgentSession", createAgentSession, sessionOptions);
	logger.time("main:afterCreateSession");
	if (startupTenantSelection) {
		try {
			rememberTenantSelection(cwd, settings.getAgentDir(), startupTenantSelection);
		} catch {
			logger.warn("Could not remember the applied tenant selection");
		}
	}
	profileMark("createAgentSession done");
	if (parsedArgs.apiKey && !sessionOptions.model && session.model) {
		authStorage.setRuntimeApiKey(session.model.provider, parsedArgs.apiKey);
	}

	if (modelFallbackMessage && !isInteractive) {
		notifs.push({ kind: "warn", message: modelFallbackMessage });
	}

	const modelRegistryError = modelRegistry.getError();
	if (modelRegistryError && !isInteractive) {
		notifs.push({ kind: "error", message: modelRegistryError.message });
	}

	if (!isInteractive && !session.model) {
		if (modelFallbackMessage) {
			process.stderr.write(`${chalk.red(modelFallbackMessage)}\n`);
		} else {
			process.stderr.write(`${chalk.red("No models available.")}\n`);
		}
		process.stderr.write(`${chalk.yellow("\nSet an API key environment variable:")}\n`);
		process.stderr.write("  ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, etc.\n");
		process.stderr.write(`${chalk.yellow(`\nOr create ${ModelsConfigFile.path()}`)}\n`);
		process.exit(1);
	}

	const extensionFlagValues = session.extensionRunner?.getFlagValues() ?? new Map<string, boolean | string>();
	const createAcpSession = async (cwd: string) => {
		const nextSettings = await session.settings.cloneForCwd(cwd);
		nextSettings.clearOverride("bash.environment");
		nextSettings.clearOverride("xcsh.contextAuthority");
		nextSettings.clearOverride("xcsh.sensitiveKeys");
		const nextSessionManager = SessionManager.create(cwd, parsedArgs.sessionDir);
		const nextSessionOptions = { ...sessionOptions };
		delete nextSessionOptions.preloadedExtensions;
		delete nextSessionOptions.eventBus;
		delete nextSessionOptions.contextService;
		const { session: nextSession } = await createAgentSession({
			...nextSessionOptions,
			cwd,
			sessionManager: nextSessionManager,
			settings: nextSettings,
			authStorage,
			modelRegistry,
			hasUI: false,
		});
		if (nextSession.extensionRunner) {
			for (const [flagName, value] of extensionFlagValues) {
				nextSession.extensionRunner.setFlagValue(flagName, value);
			}
		}
		return nextSession;
	};

	// Wire the chat handler + browser provider into the ALREADY-running bridge.
	// The browser provider uses the SAME bridge the chat handler communicates on,
	// so when the LLM calls catalog_workflow_runner, the runner drives the browser
	// through the bridge → the extension → the console tab the user is watching.
	if (bridgeServer) {
		sessionReady = true; // deactivate the warm-up handler

		const chatHandler = new ChatHandler(bridgeServer, session);
		chatHandler.attach();
		session.addDisposeHook(() => {
			chatHandler.dispose();
			return bridgeServer!.close();
		});
	}

	if (mode === "rpc") {
		await runRpcMode(session);
	} else if (mode === "acp") {
		await runAcpMode(session, createAcpSession);
	} else if (isInteractive) {
		const scopedModelsForDisplay = sessionOptions.scopedModels ?? scopedModels;
		if (scopedModelsForDisplay.length > 0) {
			const modelList = scopedModelsForDisplay
				.map(scopedModel => {
					const thinkingStr = !scopedModel.thinkingLevel ? `:${scopedModel.thinkingLevel}` : "";
					return `${scopedModel.model.id}${thinkingStr}`;
				})
				.join(", ");
			process.stdout.write(`${chalk.dim(`Model scope: ${modelList} ${chalk.gray("(Ctrl+P to cycle)")}`)}\n`);
		}

		if ($env.PI_TIMING) {
			logger.printTimings();
			if ($env.PI_TIMING === "x") {
				process.exit(0);
			}
		}

		logger.endTiming();
		const launchProject = cwd;
		const operatorAgentDir = sessionOptions.agentDir ?? session.settings.getAgentDir();
		const switchTenant = async (current: AgentSession, selection: TenantContextSelection) => {
			const service = ContextService.instance;
			const currentManager = current.sessionManager;
			const activeBinding = currentManager.tenantWorkspace?.binding;
			const keepJournal =
				!selection.sessionFile &&
				selection.resume !== false &&
				selection.expectedOrigin &&
				sameTenantSessionBinding(
					activeBinding,
					createTenantSessionBinding(
						launchProject,
						selection.target.name,
						selection.expectedOrigin,
						selection.scope,
					),
				);
			if (keepJournal) await currentManager.ensureOnDisk();
			const staged = await prepareTenantSession({
				...selection,
				sessionFile: keepJournal ? (currentManager.getSessionFile() ?? undefined) : selection.sessionFile,
				service,
				project: launchProject,
				agentDir: operatorAgentDir,
			});
			try {
				const next = await current.transitionTenantWorkspace(async () => {
					const file = staged.sessionManager.getSessionFile();
					if (file && current.sessionManager.getSessionFile() === file) {
						await staged.sessionManager.setSessionFile(file);
					}
					const rollback = service.checkpointTenantContext();
					try {
						staged.commit();
						return await createAgentSession({
							...sessionOptions,
							cwd: staged.sessionManager.getCwd(),
							sessionManager: staged.sessionManager,
							contextName: undefined,
							inputReady: undefined,
							preloadedExtensions: undefined,
							eventBus: undefined,
							model: undefined,
							modelPattern: sessionOptions.startupModelSelector,
							modelRegistry: undefined,
						});
					} catch (error) {
						rollback();
						throw error;
					}
				});
				try {
					rememberTenantSelection(launchProject, operatorAgentDir, staged.selection);
				} catch (error) {
					logger.warn("Could not remember the applied tenant selection", { error: String(error) });
				}
				return { ...next, startupContextValidation: service.validateToken() };
			} catch (error) {
				await staged.sessionManager.close();
				throw error;
			}
		};
		let view: Pick<
			CreateAgentSessionResult,
			| "session"
			| "setToolUIContext"
			| "lspServers"
			| "eventBus"
			| "startupContextUnavailable"
			| "startupUnavailableProfile"
			| "startupContextValidation"
		> = {
			session,
			setToolUIContext,
			lspServers,
			eventBus,
			startupContextUnavailable,
			startupUnavailableProfile,
			startupContextValidation,
		};
		const initialInput = {
			messages: parsedArgs.messages,
			text: initialMessage,
			images: initialImages,
			sources: fileImageSources,
		};
		let first = true;
		for (;;) {
			view = await runInteractiveMode(
				view.session,
				VERSION,
				first ? notifs : [],
				first ? inputReady : Promise.withResolvers<void>(),
				initialInput,
				view.setToolUIContext,
				view.lspServers,
				view.eventBus,
				view,
				switchTenant,
			);
			first = false;
		}
	} else {
		// Non-interactive (--print, piped, --mode json): force temperature=0 for
		// deterministic HCL generation. Interactive mode keeps its configured value.
		session.agent.temperature = 0;
		const exitCode = await runPrintMode(session, {
			mode,
			messages: parsedArgs.messages,
			initialMessage,
			initialImages,
			requireToolCall: parsedArgs.requireToolCall,
		});
		await session.dispose();
		stopThemeWatcher();
		await postmortem.quit(exitCode);
	}
}

export async function main(args: string[]): Promise<void> {
	const { runCli } = await import("./cli");
	await runCli(args.length === 0 ? ["launch"] : args);
}
