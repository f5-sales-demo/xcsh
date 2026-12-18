import * as os from "node:os";
import * as path from "node:path";
import { type AutocompleteItem, Text } from "@f5-sales-demo/pi-tui";
import { getConfigDirName, isEnoent, t } from "@f5-sales-demo/pi-utils";
import { backupSubcommands, completeBackupArguments } from "../backup/request";
import { clearCache as clearCapabilityFsCache, invalidate as invalidateFsCache } from "../capability/fs";
import { parseModelString } from "../config/model-resolver";
import {
	clearXcshPluginRootsCache,
	resolveActiveProjectRegistryPath,
	resolveOrDefaultProjectRegistryPath,
} from "../discovery/helpers.js";
import { PluginManager } from "../extensibility/plugins";
import {
	formatMarketplaceRefreshWarning,
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	MarketplaceManager,
} from "../extensibility/plugins/marketplace";
import { parseMarketplaceCatalog } from "../extensibility/plugins/marketplace/fetcher";
import {
	createSetupStepRunner,
	describeInstallSetupOutcome,
	describeInteractiveInstallSetupNextAction,
	describeSetupPlan,
	executeInstallAuthorizedSetup,
	executeReviewedSetup,
	formatSetupCommand,
} from "../integrations/setup";
import type { IntegrationHandle, IntegrationSetupPlan } from "../integrations/types";
import { BorderedLoader } from "../modes/components/bordered-loader";
import { reviewIntegrationConfiguration } from "../modes/components/integration-configuration";
import type { ActionReview } from "../modes/components/reviewed-action";
import { runReviewedAction } from "../modes/components/reviewed-action-dialog";
import { getLoginOptions } from "../modes/controllers/login-options";
import { theme } from "../modes/theme/theme";
import type { InteractiveModeContext } from "../modes/types";
import { reviewClipboardAction } from "../modes/utils/clipboard-action";
import { personProfileService } from "../person-profile/service";
import { resolveRemoteThreadId } from "../remote-control/thread-identity";
import { createContextEnv } from "../services/context-env";
import { ContextService, contextSelectionCommands, profileLocation } from "../services/xcsh-context";
import { handleFastCommand } from "./fast-command";
import {
	parseMarketplaceInstallArgs,
	parsePluginScopeArgs,
	resolveMarketplaceInstallSpec,
} from "./marketplace-install-parser";
import {
	executeMarketplaceAddition,
	executePluginInstall,
	executePluginUpgrade,
	executePluginUpgradeAll,
	prepareMarketplaceAddition,
	prepareMarketplaceEnabled,
	prepareMarketplaceRemoval,
	preparePluginEnabled,
	preparePluginInstall,
	preparePluginRemoval,
	preparePluginUpgrade,
	preparePluginUpgradeAll,
} from "./plugin-reviewed-actions";
import { retiredSlashCommandReplacement } from "./retired-commands";

const forceSelectors = new WeakSet<InteractiveModeContext>();
const routeReviews = new WeakSet<InteractiveModeContext>();
const pluginMetadataRefreshes = new WeakSet<InteractiveModeContext>();
const unresolvedRouteSaves = new WeakSet<InteractiveModeContext["settings"]>();
const pendingProfileSaves = new WeakMap<
	InteractiveModeContext["session"],
	{
		settings: InteractiveModeContext["settings"];
		profile: string;
		sessionId: string;
		revision: string;
		roles: Record<string, string>;
	}
>();

async function readOptionalTextFile(filePath: string): Promise<string | undefined> {
	try {
		return await Bun.file(filePath).text();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

function tryGetContextService(): ContextService | null {
	try {
		return ContextService.instance;
	} catch (err) {
		// Expected only when the service hasn't been init()'d yet. Any other error
		// is surfaced by rethrowing so the TUI's unhandled-rejection path logs it.
		if (err instanceof Error && err.message.includes("not initialized")) {
			return null;
		}
		throw err;
	}
}

/** Declarative subcommand definition for commands with nested actions. */
export interface SubcommandDef {
	name: string;
	description: string;
	/** Usage hint shown as dim ghost text, e.g. "<name> [--scope project|user]". */
	usage?: string;
	subcommands?: SubcommandDef[];
	/**
	 * Optional sync provider for dynamic completions of this subcommand's arguments.
	 *
	 * `argumentPrefix` is the text after the subcommand name and its trailing space.
	 * For multi-token arguments (e.g. `/context env unset KEY1 KEY2`), the provider
	 * receives the full tail (`"KEY1 KEY2"`) and must return items whose `value`
	 * contains the complete replacement for that tail — including any already-typed
	 * tokens the user should keep. The infrastructure prepends `<subcommand> ` to
	 * each returned `value` before handing items to `applyCompletion`.
	 *
	 * Return `null` or `[]` to signal "no dropdown"; both are treated identically.
	 */
	getArgumentCompletions?: (argumentPrefix: string) => AutocompleteItem[] | null;
}

/** Declarative builtin slash command definition used by autocomplete and help UI. */
export interface BuiltinSlashCommand {
	name: string;
	description: string;
	/** Subcommands for dropdown completion. */
	subcommands?: SubcommandDef[];
	/** Static inline hint when command takes a simple argument (no subcommands). */
	inlineHint?: string;
	getArgumentCompletions?: (argumentPrefix: string) => AutocompleteItem[] | null;
}

interface ParsedBuiltinSlashCommand {
	name: string;
	args: string;
	text: string;
}

interface BuiltinSlashCommandSpec extends BuiltinSlashCommand {
	allowArgs?: boolean;
	/**
	 * Handle the command. Return a string to pass remaining text through as prompt input.
	 * Return void/undefined to consume the input entirely.
	 */
	handle: (
		command: ParsedBuiltinSlashCommand,
		runtime: BuiltinSlashCommandRuntime,
	) => Promise<string | undefined> | Promise<void> | string | void;
}

export interface BuiltinSlashCommandRuntime {
	ctx: InteractiveModeContext;
	onAccepted?: (name: string) => void;
	historyCwd?: string;
	submittedDraft?: import("../modes/components/image-draft").ImageDraftSnapshot;
	handleBackgroundCommand: () => void;
}

function activeContextSetupRunner(runtime: BuiltinSlashCommandRuntime) {
	const contextEnv = createContextEnv(runtime.ctx.settings);
	return createSetupStepRunner(name => contextEnv.get(name) ?? process.env[name]);
}

function activeContextSatisfiesSetup(runtime: BuiltinSlashCommandRuntime, plan: IntegrationSetupPlan): boolean {
	const contextEnv = createContextEnv(runtime.ctx.settings);
	return plan.requiredEnvironment.every(name => Boolean(contextEnv.get(name) ?? process.env[name]));
}

function parseBuiltinSlashCommand(text: string): ParsedBuiltinSlashCommand | null {
	if (!text.startsWith("/")) return null;
	const body = text.slice(1);
	if (!body) return null;

	const firstWhitespace = body.search(/\s/);
	const firstColon = body.indexOf(":");
	const firstSeparator =
		firstWhitespace === -1 ? firstColon : firstColon === -1 ? firstWhitespace : Math.min(firstWhitespace, firstColon);

	if (firstSeparator === -1) {
		return {
			name: body,
			args: "",
			text,
		};
	}

	return {
		name: body.slice(0, firstSeparator),
		args: body.slice(firstSeparator + 1).trim(),
		text,
	};
}

interface ShutdownSnapshot {
	sessionId: string;
	streaming: boolean;
	compacting: boolean;
	handoff: boolean;
	bash: boolean;
	python: boolean;
	queued: number;
	asyncJobs: string[];
}

function inspectShutdown(ctx: InteractiveModeContext): ShutdownSnapshot {
	return {
		sessionId: ctx.sessionManager.getSessionId(),
		streaming: ctx.session.isStreaming,
		compacting: ctx.session.isCompacting,
		handoff: ctx.session.isGeneratingHandoff,
		bash: ctx.session.isBashRunning,
		python: ctx.session.isPythonRunning,
		queued: ctx.session.queuedMessageCount,
		asyncJobs: (ctx.session.getAsyncJobSnapshot()?.running ?? []).map(job => job.id).sort(),
	};
}

function hasOutstandingShutdownWork(snapshot: ShutdownSnapshot): boolean {
	return (
		snapshot.streaming ||
		snapshot.compacting ||
		snapshot.handoff ||
		snapshot.bash ||
		snapshot.python ||
		snapshot.queued > 0 ||
		snapshot.asyncJobs.length > 0
	);
}

function shutdownReview(snapshot: ShutdownSnapshot): ActionReview {
	const changes: ActionReview["changes"] = [
		...(snapshot.streaming ? [{ field: "Active response", before: "Running", after: "Interrupt" }] : []),
		...(snapshot.compacting ? [{ field: "Compaction", before: "Running", after: "Interrupt" }] : []),
		...(snapshot.handoff ? [{ field: "Handoff", before: "Running", after: "Interrupt" }] : []),
		...(snapshot.bash ? [{ field: "Shell command", before: "Running", after: "Interrupt" }] : []),
		...(snapshot.python ? [{ field: "Python execution", before: "Running", after: "Interrupt" }] : []),
		...(snapshot.queued > 0
			? [
					{
						field: "Queued prompts",
						before: String(snapshot.queued),
						after: "Discard",
					},
				]
			: []),
		...(snapshot.asyncJobs.length > 0
			? [
					{
						field: "Non-cancellable async jobs",
						before: `${snapshot.asyncJobs.length} (${snapshot.asyncJobs.join(", ")})`,
						after: "Wait for completion",
					},
				]
			: []),
		{ field: "Process", before: "Running", after: "Exit after settlement" },
	];
	return {
		identity: `session:${snapshot.sessionId}`,
		scope: "Current xcsh process · current session",
		revision: JSON.stringify(snapshot),
		changes,
		consequence:
			"Interrupts supported foreground work, discards queued prompts, waits for non-cancellable async jobs, flushes session state, then exits. Use /background instead to keep the active response running.",
	};
}

async function settleWorkBeforeShutdown(ctx: InteractiveModeContext): Promise<void> {
	const session = ctx.session;
	session.clearQueue();
	session.abortCompaction();
	session.abortHandoff();
	session.abortBash();
	session.abortPython();
	if (session.isStreaming) await session.abort();
	while (
		session.isStreaming ||
		session.isCompacting ||
		session.isGeneratingHandoff ||
		session.isBashRunning ||
		session.isPythonRunning
	)
		await Bun.sleep(10);
	while ((session.getAsyncJobSnapshot()?.running.length ?? 0) > 0) await Bun.sleep(25);
}

const shutdownHandler = async (
	_command: ParsedBuiltinSlashCommand,
	runtime: BuiltinSlashCommandRuntime,
): Promise<void> => {
	const ctx = runtime.ctx;
	ctx.editor.setText("");
	const restoreAttachments = async () => {
		if (!runtime.submittedDraft?.attachments.length || !ctx.imageDraft) return;
		await ctx.imageDraft.settled();
		const { attachmentsOnlyDraft, mergeImageDrafts } = await import("../modes/components/image-draft");
		ctx.imageDraft.restore(mergeImageDrafts(attachmentsOnlyDraft(runtime.submittedDraft), ctx.imageDraft.snapshot()));
	};
	const initial = inspectShutdown(ctx);
	if (!hasOutstandingShutdownWork(initial)) {
		await restoreAttachments();
		await ctx.shutdown();
		return;
	}

	const session = ctx.session;
	const manager = ctx.sessionManager;
	const outcome = await runReviewedAction(ctx, "exit session", {
		review: shutdownReview(initial),
		resolve: async () => {
			if (ctx.session !== session || ctx.sessionManager !== manager) return undefined;
			const current = inspectShutdown(ctx);
			if (current.sessionId !== initial.sessionId) return undefined;
			return { review: shutdownReview(current), target: ctx };
		},
		execute: settleWorkBeforeShutdown,
	});
	if (outcome === "busy") ctx.showStatus("Another reviewed action is already open.");
	else if (outcome === "succeeded") {
		await restoreAttachments();
		await ctx.shutdown();
	}
};

function savedContextCompletions(prefix: string, cwd?: string, globalOnly = false): AutocompleteItem[] {
	const lower = prefix.toLowerCase();
	const listing = tryGetContextService()?.inspectChoices(cwd, globalOnly ? ["global"] : undefined);
	if (!listing) return [];
	return contextSelectionCommands(listing).flatMap(({ scope, value, exactValue, context, target, needsId }) => {
		if (![value, exactValue].some(candidate => candidate.toLowerCase().startsWith(lower))) return [];
		return [
			{
				value: prefix.includes("@") ? exactValue : value,
				label: scope,
				description: `${profileLocation(target.source)} · ${context.apiUrl}${needsId ? ` · ${context.name.slice(0, 8)}` : ""}`,
			},
		];
	});
}

function completeSessionNamespace(prefix: string) {
	if (prefix.includes(" ")) return null;
	const service = tryGetContextService();
	if (!service?.getStatus().activeContextName) return null;
	const lower = prefix.toLowerCase();
	const items = service
		.getCachedNamespaces()
		.filter(namespace => namespace.toLowerCase().startsWith(lower))
		.map(namespace => ({ value: namespace, label: namespace }));
	return items.length > 0 ? items : null;
}

const CONTEXT_SUBCOMMANDS: SubcommandDef[] = [
	{
		name: "edit",
		description: "Edit saved fields with masked credential replacement",
		usage: "[selector] [--source local|global]",
	},
	{ name: "list", description: t("commands.context.sub.list.description") },
	{
		name: "activate",
		description: t("commands.context.sub.activate.description"),
		usage: "<selector> [--source local|global]",
	},
	{
		name: "validate",
		description: t("commands.context.sub.validate.description"),
		usage: "[selector] [--source local|global]",
	},
	{
		name: "show",
		description: t("commands.context.sub.show.description"),
		usage: "[selector] [--source local|global]",
	},
	{ name: "status", description: t("commands.context.sub.status.description") },
	{
		name: "create",
		description: t("commands.context.sub.create.description"),
	},
	{
		name: "delete",
		description: t("commands.context.sub.delete.description"),
		usage: "<selector> [--source local|global] --confirm",
	},
	{
		name: "export",
		description: t("commands.context.sub.export.description"),
		usage: "[selector] [--include-token]",
		getArgumentCompletions(prefix: string) {
			const svc = tryGetContextService();
			if (!svc) return null;
			const tokens = prefix.split(/\s+/).filter(Boolean);
			const hasIncludeToken = tokens.includes("--include-token");
			const positionalsTyped = tokens.filter(t => !t.startsWith("--"));
			// Last token is "in-progress" if the prefix does not end with space.
			const trailingSpace = prefix.endsWith(" ") || prefix === "";
			const typedPositionalCount = trailingSpace
				? positionalsTyped.length
				: Math.max(0, positionalsTyped.length - 1);
			const completingToken = trailingSpace ? "" : (tokens[tokens.length - 1] ?? "");
			// `head` is every already-typed token EXCEPT the one being
			// completed. getArgumentCompletions.value replaces the whole
			// argument tail, so value must carry every token the user
			// should keep — otherwise accepting a suggestion silently
			// drops the other args. Contract: see SubcommandDef JSDoc
			// above (line ~58).
			const headTokens = trailingSpace ? tokens : tokens.slice(0, -1);
			const head = headTokens.length > 0 ? `${headTokens.join(" ")} ` : "";

			const items: { value: string; label: string; description?: string }[] = [];

			if (typedPositionalCount === 0)
				items.push(
					...savedContextCompletions(completingToken, undefined, true).map(item => ({
						...item,
						value: `${head}${item.value}`,
					})),
				);

			// Offer --include-token unless already present. Match is
			// case-sensitive because the handler's flag check uses
			// exact-match `flags.has("--include-token")` — offering
			// the suggestion for mis-cased prefixes (e.g. `--INCLUDE`)
			// would produce a suggestion the handler then ignores.
			if (!hasIncludeToken && "--include-token".startsWith(completingToken)) {
				items.push({
					value: `${head}--include-token`,
					label: "--include-token",
					description: "emit unmasked tokens",
				});
			}

			return items.length > 0 ? items : null;
		},
	},
	{
		name: "import",
		description: t("commands.context.sub.import.description"),
		usage: "<path-or-json> [--overwrite]",
		// No dynamic completion — paths are hard to complete correctly,
		// and faking it would only mislead. Users pre-expand paths in
		// their shell.
	},

	{
		name: "link",
		description: "Link a project to a saved global context",
		usage: "<global-selector>",
	},
	{ name: "unlink", description: "Remove the project's local context link" },
	{
		name: "env",
		description: t("commands.context.sub.env.description"),
		subcommands: [
			{ name: "list", description: "List saved environment variables" },
			{ name: "set", description: t("commands.context.sub.set.description"), usage: "KEY=VALUE [KEY2=VALUE2 ...]" },
			{
				name: "unset",
				description: t("commands.context.sub.unset.description"),
				usage: "KEY [KEY2 ...]",
				getArgumentCompletions(prefix: string) {
					const lastSpace = prefix.lastIndexOf(" ");
					const headRaw = lastSpace === -1 ? "" : prefix.slice(0, lastSpace + 1);
					const tail = lastSpace === -1 ? prefix : prefix.slice(lastSpace + 1);
					const svc = tryGetContextService();
					if (!svc) return null;
					const knownKeys = svc.getActiveEnvKeys();
					const knownExact = new Set(knownKeys);
					// Group known keys by their lowercased form so we can detect
					// case-distinct collisions (e.g. both `Foo` and `FOO` present).
					const variantsByLower = new Map<string, string[]>();
					for (const k of knownKeys) {
						const lower = k.toLowerCase();
						const existing = variantsByLower.get(lower);
						if (existing) existing.push(k);
						else variantsByLower.set(lower, [k]);
					}
					// Normalization priority:
					//   1. Exact-case match → preserve user's token verbatim
					//   2. Lowercase maps to exactly one canonical → rewrite (the common
					//      "user typed lowercase, context has uppercase" path)
					//   3. Lowercase maps to multiple canonicals (ambiguous) → preserve
					//      as-typed. Auto-picking one would silently target the wrong
					//      variable. The handler will match nothing and report a no-op,
					//      letting the user retype the exact case they meant.
					//   4. No match → preserve as-typed so typos surface via handler.
					const typedTokens = headRaw.trim().split(/\s+/).filter(Boolean);
					const normalizedTokens = typedTokens.map(t => {
						if (knownExact.has(t)) return t;
						const variants = variantsByLower.get(t.toLowerCase());
						if (variants && variants.length === 1) return variants[0];
						return t;
					});
					const head = normalizedTokens.length > 0 ? `${normalizedTokens.join(" ")} ` : "";
					const alreadyExact = new Set(normalizedTokens);
					const items = knownKeys
						.filter(k => !alreadyExact.has(k))
						.filter(k => k.toLowerCase().startsWith(tail.toLowerCase()))
						.map(k => ({
							value: `${head}${k} `,
							label: k,
							description: "env var on active context",
						}));
					return items.length > 0 ? items : null;
				},
			},
		],
	},
	{ name: "wizard", description: t("commands.context.sub.wizard.description") },
];

const BUILTIN_SLASH_COMMAND_REGISTRY: ReadonlyArray<BuiltinSlashCommandSpec> = [
	{
		name: "attach",
		description: "Attach image files to the current draft",
		inlineHint: "<image paths>",
		allowArgs: true,
		handle: async (command, runtime) => {
			const { imagePathsFromPaste } = await import("../modes/components/image-file-input");
			const { loadImageInput } = await import("../utils/image-loading");
			const cwd = runtime.ctx.sessionManager.getCwd();
			const paths = imagePathsFromPaste(command.args, cwd);
			if (!paths.length || !runtime.ctx.imageDraft) throw new Error("Attach requires available image files");
			const draft = runtime.ctx.imageDraft;
			const results = await Promise.all(
				paths.map(filename =>
					draft.attach(async () => {
						const image = await loadImageInput({ path: filename, cwd, autoResize: false });
						return image ? { type: "image", data: image.data, mimeType: image.mimeType } : null;
					}),
				),
			);
			if (!results.some(Boolean)) throw new Error("No image files could be attached");
		},
	},
	{
		name: "settings",
		description: t("commands.settings.description"),
		handle: (_command, runtime) => {
			runtime.ctx.showSettingsSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "questions",
		description: "Answer pending questions while work continues",
		handle: (_command, runtime) => {
			if (!runtime.ctx.editor.onOpenQuestion?.()) runtime.ctx.showStatus("No pending questions.");
		},
	},
	{
		name: "plan",
		description: t("commands.plan.description"),
		inlineHint: t("commands.plan.inlineHint"),
		allowArgs: true,
		handle: async (command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handlePlanModeCommand(command.args || undefined);
		},
	},
	{
		name: "model",
		description: t("commands.model.description"),
		handle: (_command, runtime) => {
			runtime.ctx.showModelSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "fast",
		description: t("commands.fast.description"),
		subcommands: [
			{ name: "on", description: t("commands.fast.sub.on.description") },
			{ name: "off", description: t("commands.fast.sub.off.description") },
			{
				name: "status",
				description: t("commands.fast.sub.status.description"),
			},
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			runtime.ctx.editor.setText("");
			await handleFastCommand(runtime.ctx, command.args);
		},
	},
	{
		name: "export",
		description: t("commands.export.description"),
		inlineHint: t("commands.export.inlineHint"),
		allowArgs: true,
		handle: async (command, runtime) => {
			await runtime.ctx.handleExportCommand(command.text);
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "dump",
		description: t("commands.dump.description"),
		handle: async (_command, runtime) => {
			await runtime.ctx.handleDumpCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "share",
		description: t("commands.share.description"),
		handle: async (_command, runtime) => {
			await runtime.ctx.handleShareCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "browser",
		description: t("commands.browser.description"),
		subcommands: [
			{
				name: "status",
				description: "Show user-default and effective browser settings",
			},
			{
				name: "headless",
				description: t("commands.browser.sub.headless.description"),
			},
			{
				name: "visible",
				description: t("commands.browser.sub.visible.description"),
			},
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			runtime.ctx.editor.setText("");
			const { handleBrowserModeCommand } = await import("./browser-command");
			await handleBrowserModeCommand(runtime.ctx, command.args);
		},
	},
	{
		name: "chrome",
		description: t("commands.chrome.description"),
		subcommands: [
			{
				name: "status",
				description: t("commands.chrome.sub.status.description"),
			},
			{
				name: "relaunch",
				description: t("commands.chrome.sub.relaunch.description"),
			},
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			runtime.ctx.editor.setText("");
			const { handleChromeCommand } = await import("./browser-command");
			await handleChromeCommand(runtime.ctx, command.args);
		},
	},
	{
		name: "copy",
		description: t("commands.copy.description"),
		subcommands: [
			{ name: "last", description: t("commands.copy.sub.last.description") },
			{ name: "code", description: t("commands.copy.sub.code.description") },
			{ name: "all", description: t("commands.copy.sub.all.description") },
			{ name: "cmd", description: t("commands.copy.sub.cmd.description") },
			{ name: "link", description: t("commands.copy.sub.link.description") },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const sub = command.args.trim().toLowerCase() || undefined;
			await runtime.ctx.handleCopyCommand(sub);
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "open",
		description: t("commands.open.description"),
		allowArgs: true,
		handle: async (command, runtime) => {
			await runtime.ctx.handleOpenCommand(command.args);
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "remote",
		description: "Manage the native xcsh remote connection",
		subcommands: [
			{ name: "status", description: "Show relay and current terminal status" },
			{ name: "enable", description: "Establish the remote connection" },
			{ name: "restart", description: "Restart the remote connection" },
			{ name: "disable", description: "Stop the remote connection" },
			{ name: "pair", description: "Create a phone pairing code" },
			{ name: "clients", description: "List paired remote clients" },
			{ name: "revoke", description: "Revoke one client", usage: "<client-id>" },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const [action = "status", ...rest] = command.args.trim().toLowerCase().split(/\s+/).filter(Boolean);
			if (!(["status", "enable", "restart", "disable", "pair", "clients", "revoke"] as string[]).includes(action)) {
				runtime.ctx.showError("Usage: /remote [status|enable|restart|disable|pair|clients|revoke <client-id>]");
				runtime.ctx.editor.setText("");
				return;
			}
			if (action === "revoke" && rest.length !== 1) {
				runtime.ctx.showError("Usage: /remote revoke <client-id>");
				runtime.ctx.editor.setText("");
				return;
			}
			try {
				const { runRemoteControl } = await import("../remote-control/control");
				const result = (await runRemoteControl(
					action,
					action === "revoke"
						? { clientId: rest[0] }
						: action === "enable"
							? {
									cwd: runtime.ctx.sessionManager.getCwd(),
									primarySessionId: resolveRemoteThreadId(runtime.ctx.session),
								}
							: {},
				)) as Record<string, unknown> | undefined;
				if (action === "pair" && result && typeof result.manual_pairing_code === "string")
					runtime.ctx.showStatus(`Remote pairing code: ${result.manual_pairing_code}`);
				else if (action === "clients" && Array.isArray(result?.data))
					runtime.ctx.showStatus(
						result.data.length
							? result.data.map(client => String((client as Record<string, unknown>).clientId)).join("\n")
							: "No paired remote clients.",
					);
				else if (result && typeof result.relay === "string")
					runtime.ctx.showStatus(`Remote: ${result.relay}; live terminal sessions: ${result.liveSessions ?? 0}`);
				else runtime.ctx.showStatus(`Remote ${action} completed.`);
			} catch (error) {
				runtime.ctx.showError(error instanceof Error ? error.message : "Remote action failed");
			}
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "session",
		description: t("commands.session.description"),
		subcommands: [
			{ name: "info", description: t("commands.session.sub.info.description") },
			{
				name: "delete",
				description: t("commands.session.sub.delete.description"),
			},
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const sub = command.args.trim().toLowerCase() || "info";
			if (sub === "delete") {
				runtime.ctx.editor.setText("");
				await runtime.ctx.handleSessionDeleteCommand();
				return;
			}
			// Default: show session info
			await runtime.ctx.handleSessionCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "jobs",
		description: t("commands.jobs.description"),
		handle: async (_command, runtime) => {
			await runtime.ctx.handleJobsCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "usage",
		description: t("commands.usage.description"),
		handle: async (_command, runtime) => {
			await runtime.ctx.handleUsageCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "changelog",
		description: t("commands.changelog.description"),
		subcommands: [
			{
				name: "full",
				description: t("commands.changelog.sub.full.description"),
			},
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const args = command.args.split(/\s+/).filter(Boolean);
			if (args.length > 1 || (args.length === 1 && args[0].toLowerCase() !== "full")) {
				runtime.ctx.showError("Usage: /changelog [full]");
				runtime.ctx.editor.setText("");
				return;
			}
			const showFull = args.length === 1;
			await runtime.ctx.handleChangelogCommand(showFull);
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "hotkeys",
		description: t("commands.hotkeys.description"),
		handle: async (_command, runtime) => {
			await runtime.ctx.handleHotkeysCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "tools",
		description: t("commands.tools.description"),
		handle: async (_command, runtime) => {
			await runtime.ctx.handleToolsCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "extensions",
		description: t("commands.extensions.description"),
		handle: (_command, runtime) => {
			runtime.ctx.showExtensionsDashboard();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "agents",
		description: t("commands.agents.description"),
		handle: (_command, runtime) => {
			runtime.ctx.showAgentsDashboard();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "branch",
		description: t("commands.branch.description"),
		handle: (_command, runtime) => {
			runtime.ctx.showUserMessageSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "fork",
		description: t("commands.fork.description"),
		handle: async (_command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleForkCommand();
		},
	},
	{
		name: "tree",
		description: t("commands.tree.description"),
		handle: (_command, runtime) => {
			runtime.ctx.showTreeSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "login",
		description: t("commands.login.description"),
		inlineHint: t("commands.login.inlineHint"),
		allowArgs: true,
		handle: async (command, runtime) => {
			const manualInput = runtime.ctx.oauthManualInput;
			const args = command.args.trim();
			if (args.toLowerCase() === "copy") {
				const url = manualInput.authorizationUrl;
				if (url) {
					await reviewClipboardAction(runtime.ctx, {
						title: "sign-in URL copy",
						identity: `login:${manualInput.pendingProviderId}:authorization-url`,
						label: "Current sign-in URL",
						success: "Sign-in URL copied to the local clipboard.",
						reopen: "Run /login copy while this login is waiting to review it again.",
						current: () => manualInput.authorizationUrl === url,
						resolveText: () => manualInput.authorizationUrl,
					});
				} else runtime.ctx.showWarning(t("commands.login.noUrlToCopy"));
				runtime.ctx.editor.setText("");
				return;
			}
			if (args.length > 0) {
				const matchedProvider = getLoginOptions().find(provider => provider.id === args);
				if (matchedProvider) {
					if (manualInput.hasPending()) {
						const pendingProvider = manualInput.pendingProviderId;
						const message = pendingProvider
							? t("commands.login.alreadyInProgressFor", {
									provider: pendingProvider,
								})
							: t("commands.login.alreadyInProgress");
						runtime.ctx.showWarning(message);
						runtime.ctx.editor.setText("");
						return;
					}
					void runtime.ctx.showOAuthSelector("login", matchedProvider.id);
					runtime.ctx.editor.setText("");
					return;
				}
				const submitted = manualInput.submit(args);
				if (submitted) {
					runtime.ctx.showStatus(t("commands.login.callbackReceived"));
				} else {
					runtime.ctx.showWarning(t("commands.login.noCallbackWaiting"));
				}
				runtime.ctx.editor.setText("");
				return;
			}

			if (manualInput.hasPending()) {
				const provider = manualInput.pendingProviderId;
				const message = provider
					? t("commands.login.alreadyInProgressFor", { provider })
					: t("commands.login.alreadyInProgress");
				runtime.ctx.showWarning(message);
				runtime.ctx.editor.setText("");
				return;
			}

			void runtime.ctx.showOAuthSelector("login");
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "logout",
		description: t("commands.logout.description"),
		handle: (_command, runtime) => {
			void runtime.ctx.showOAuthSelector("logout");
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "ssh",
		description: t("commands.ssh.description"),
		subcommands: [
			{
				name: "add",
				description: t("commands.ssh.sub.add.description"),
				usage: "<name> --host <host> [--user <user>] [--port <port>] [--key <keyPath>]",
			},
			{ name: "list", description: t("commands.ssh.sub.list.description") },
			{
				name: "remove",
				description: t("commands.ssh.sub.remove.description"),
				usage: "<name> [--scope project|user]",
			},
			{ name: "help", description: t("commands.ssh.sub.help.description") },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			runtime.ctx.editor.addToHistory(command.text, runtime.historyCwd);
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleSSHCommand(command.text);
		},
	},
	{
		name: "media",
		description: "Control rich-media playback",
		subcommands: [
			{ name: "play", description: "Play media", usage: "<latest|id>" },
			{ name: "pause", description: "Pause media", usage: "<latest|id>" },
			{
				name: "stop",
				description: "Stop and reset media",
				usage: "<latest|id>",
			},
		],
		allowArgs: true,
		handle: (command, runtime) => {
			runtime.ctx.editor.setText("");
			runtime.ctx.handleMediaCommand(command.text);
		},
	},
	{
		name: "new",
		description: t("commands.new.description"),
		handle: async (_command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleClearCommand();
		},
	},
	{
		name: "compact",
		description: t("commands.compact.description"),
		inlineHint: t("commands.compact.inlineHint"),
		allowArgs: true,
		handle: async (command, runtime) => {
			const customInstructions = command.args || undefined;
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleCompactCommand(customInstructions);
		},
	},
	{
		name: "recap",
		description: "Summarize the recent conversation",
		handle: async (_command, runtime) => {
			runtime.ctx.editor.setText("");
			try {
				runtime.ctx.statusContainer.clear();
				runtime.ctx.statusContainer.addChild(new Text(theme.fg("dim", "Creating recap…"), 1, 0));
				runtime.ctx.ui.requestRender();
				await runtime.ctx.session.generateRecap();
			} catch (error) {
				runtime.ctx.showError(`Recap failed: ${error instanceof Error ? error.message : String(error)}`);
			} finally {
				runtime.ctx.statusContainer.clear();
				runtime.ctx.ui.requestRender();
			}
		},
	},
	{
		name: "handoff",
		description: t("commands.handoff.description"),
		inlineHint: t("commands.handoff.inlineHint"),
		allowArgs: true,
		handle: async (command, runtime) => {
			const customInstructions = command.args || undefined;
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleHandoffCommand(customInstructions);
		},
	},
	{
		name: "resume",
		description: t("commands.resume.description"),
		handle: async (_command, runtime) => {
			const { ctx } = runtime;
			ctx.editor.setText("");
			if (ctx.sessionManager?.tenantWorkspace) {
				const { ContextCommandController } = await import("../modes/controllers/context-command-controller");
				await new ContextCommandController(ctx).handleTenantResume();
			} else {
				ctx.showSessionSelector();
			}
		},
	},
	{
		name: "btw",
		description: t("commands.btw.description"),
		inlineHint: t("commands.btw.inlineHint"),
		allowArgs: true,
		handle: async (command, runtime) => {
			const question = command.text.slice(`/${command.name}`.length).trim();
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleBtwCommand(question);
		},
	},
	{
		name: "background",
		description: t("commands.background.description"),
		handle: (_command, runtime) => {
			runtime.ctx.editor.setText("");
			runtime.handleBackgroundCommand();
		},
	},
	{
		name: "debug",
		description: t("commands.debug.description"),
		handle: (_command, runtime) => {
			runtime.ctx.showDebugSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "memory",
		description: t("commands.memory.description"),
		subcommands: [
			{ name: "view", description: t("commands.memory.sub.view.description") },
			{
				name: "clear",
				description: t("commands.memory.sub.clear.description"),
			},
			{
				name: "enqueue",
				description: t("commands.memory.sub.enqueue.description"),
			},
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleMemoryCommand(command.text);
		},
	},
	{
		name: "rename",
		description: t("commands.rename.description"),
		inlineHint: t("commands.rename.inlineHint"),
		allowArgs: true,
		handle: async (command, runtime) => {
			const title = command.args.trim();
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleRenameCommand(title);
		},
	},

	{
		name: "move",
		description: t("commands.move.description"),
		inlineHint: t("commands.move.inlineHint"),
		allowArgs: true,
		handle: async (command, runtime) => {
			const targetPath = command.args;
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleMoveCommand(targetPath);
		},
	},
	{
		name: "exit",
		description: t("commands.exit.description"),
		handle: shutdownHandler,
	},
	{
		name: "plugins",
		description: t("commands.plugin.description"),
		subcommands: [
			{
				name: "marketplace",
				description: t("commands.plugin.sub.marketplace.description"),
				subcommands: [
					{ name: "add", description: "Add a marketplace source", usage: "<source>" },
					{ name: "remove", description: "Remove a marketplace source", usage: "<selector>" },
					{ name: "update", description: "Refresh marketplace catalogs", usage: "[selector]" },
					{ name: "enable", description: "Enable a marketplace source", usage: "<selector>" },
					{ name: "disable", description: "Disable a marketplace source", usage: "<selector>" },
					{ name: "list", description: "List marketplace sources" },
				],
			},
			{
				name: "install",
				description: t("commands.plugin.sub.install.description"),
				usage: "[--force] [--scope user|project] <name[@marketplace]>",
			},
			{
				name: "uninstall",
				description: t("commands.plugin.sub.uninstall.description"),
				usage: "[--scope user|project] <name@marketplace>",
			},
			{
				name: "enable",
				description: t("commands.plugin.sub.enable.description"),
				usage: "[--scope user|project] <name@marketplace>",
			},
			{
				name: "disable",
				description: t("commands.plugin.sub.disable.description"),
				usage: "[--scope user|project] <name@marketplace>",
			},
			{
				name: "upgrade",
				description: t("commands.plugin.sub.upgrade.description"),
				usage: "[--scope user|project] [name@marketplace]",
			},
			{
				name: "discover",
				description: t("commands.plugin.sub.discover.description"),
				usage: "[marketplace]",
			},
			{ name: "list", description: t("commands.plugin.sub.list.description") },
			{ name: "status", description: "Show registered integration readiness", usage: "[plugin-or-integration]" },
			{
				name: "validate",
				description: t("commands.plugin.sub.validate.description"),
				usage: "[path]",
			},
			{
				name: "setup",
				description: t("commands.plugin.sub.setup.description"),
			},
			{
				name: "doctor",
				description: "Show CLI plugin health-check guidance",
			},
			{ name: "help", description: t("commands.plugin.sub.help.description") },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const pluginStatus = (message: string) => runtime.ctx.showStatus(message, { plugin: true });
			const pluginError = (message: string) => runtime.ctx.showError(message, { plugin: true });
			runtime.ctx.editor.setText("");
			const args = command.args.trim().split(/\s+/);
			const sub = args[0].toLowerCase();
			const rest = args.slice(1).join(" ").trim();

			// /plugins (no args) → open interactive dashboard
			if (!sub) {
				runtime.ctx.showPluginDashboard();
				return;
			}

			// /plugins install (no args) → interactive browser
			if (sub === "install" && !rest) {
				try {
					runtime.ctx.showPluginDashboard();
				} catch (err) {
					pluginStatus(t("commands.plugin.error", { message: String(err) }));
				}
				return;
			}

			// /plugins uninstall (no args) → interactive uninstall selector
			if (sub === "uninstall" && !rest) {
				try {
					runtime.ctx.showPluginDashboard();
				} catch (err) {
					pluginStatus(t("commands.plugin.error", { message: String(err) }));
				}
				return;
			}

			const mgr = new MarketplaceManager({
				marketplacesRegistryPath: getMarketplacesRegistryPath(),
				installedRegistryPath: getInstalledPluginsRegistryPath(),
				projectInstalledRegistryPath: await resolveOrDefaultProjectRegistryPath(
					runtime.ctx.sessionManager.getCwd(),
				),
				marketplacesCacheDir: getMarketplacesCacheDir(),
				pluginsCacheDir: getPluginsCacheDir(),
				clearPluginRootsCache: (extraPaths?: readonly string[]) => {
					const home = os.homedir();
					invalidateFsCache(path.join(home, getConfigDirName(), "plugins", "installed_plugins.json"));
					for (const p of extraPaths ?? []) invalidateFsCache(p);
					clearXcshPluginRootsCache();
				},
			});

			try {
				const showPluginStatus = (
					message: string,
					refresh?: Awaited<ReturnType<typeof mgr.refreshMarketplaces>>,
				) => {
					const warning = refresh ? formatMarketplaceRefreshWarning(refresh) : undefined;
					pluginStatus(warning ? `${warning}\n\n${message}` : message);
				};
				switch (sub) {
					// ── Marketplace management (/plugins marketplace add|remove|update|list) ──
					case "marketplace": {
						const mktArgs = rest.split(/\s+/);
						const mktSub = mktArgs[0].toLowerCase();
						const mktRest = mktArgs.slice(1).join(" ").trim();
						switch (mktSub) {
							case "add": {
								if (!mktRest) {
									pluginStatus(t("commands.plugin.marketplace.addUsage"));
									return;
								}
								const prepared = await prepareMarketplaceAddition(mgr, mktRest);
								const outcome = await runReviewedAction(runtime.ctx, "marketplace addition", {
									review: prepared.review,
									resolve: async () => {
										const current = await prepareMarketplaceAddition(mgr, mktRest);
										return { review: current.review, target: current.target };
									},
									execute: target => executeMarketplaceAddition(mgr, target),
								});
								if (outcome === "busy") pluginStatus("Another reviewed action is already open.");
								else if (outcome === "succeeded")
									pluginStatus(t("commands.plugin.marketplace.added", { name: prepared.target.name }));
								else if (outcome === "unresolved")
									pluginError("Marketplace addition remains unresolved; retry from a fresh review.");
								break;
							}
							case "remove": {
								if (!mktRest) {
									pluginStatus(t("commands.plugin.marketplace.removeUsage"));
									return;
								}
								const prepared = await prepareMarketplaceRemoval(mgr, mktRest);
								const outcome = await runReviewedAction(runtime.ctx, "marketplace removal", {
									review: prepared.review,
									resolve: async () => {
										const current = await prepareMarketplaceRemoval(mgr, mktRest);
										return { review: current.review, target: current.target };
									},
									execute: target => mgr.removeMarketplace(target.name),
								});
								if (outcome === "busy") pluginStatus("Another reviewed action is already open.");
								else if (outcome === "succeeded")
									pluginStatus(t("commands.plugin.marketplace.removed", { name: mktRest }));
								else if (outcome === "unresolved")
									pluginError("Marketplace removal remains unresolved; retry from a fresh review.");
								break;
							}
							case "update": {
								if (mktRest) {
									await mgr.updateMarketplace(mktRest);
									pluginStatus(t("commands.plugin.marketplace.updated", { name: mktRest }));
								} else {
									const refresh = await mgr.refreshMarketplaces();
									showPluginStatus(
										t("commands.plugin.marketplace.updatedAll", {
											count: refresh.successful.length,
										}),
										refresh,
									);
								}
								break;
							}
							case "enable":
							case "disable": {
								if (!mktRest) {
									pluginStatus(`Usage: /plugins marketplace ${mktSub} <name>`);
									return;
								}
								const enabled = mktSub === "enable";
								const prepared = await prepareMarketplaceEnabled(mgr, mktRest, enabled);
								if (!prepared) {
									pluginStatus(`Marketplace ${mktRest} is already ${mktSub}d.`);
									break;
								}
								const outcome = await runReviewedAction(runtime.ctx, `marketplace ${mktSub}`, {
									review: prepared.review,
									resolve: async () => {
										const current = await prepareMarketplaceEnabled(mgr, mktRest, enabled);
										if (!current) return undefined;
										return { review: current.review, target: current.target };
									},
									execute: async target => {
										await mgr.setMarketplaceEnabled(target.name, target.enabled);
									},
								});
								if (outcome === "busy") pluginStatus("Another reviewed action is already open.");
								else if (outcome === "succeeded")
									pluginStatus(`Marketplace ${mktRest} ${enabled ? "enabled" : "disabled"}.`);
								else if (outcome === "unresolved")
									pluginError(`Marketplace ${mktSub} remains unresolved; retry from a fresh review.`);
								break;
							}
							case "":
							case "list": {
								const marketplaces = await mgr.listMarketplaces();
								if (marketplaces.length === 0) {
									pluginStatus(t("commands.plugin.marketplace.noneConfiguredGetStarted"));
								} else {
									const lines = marketplaces.map(
										m =>
											`  ${m.name}  ${m.enabled ? "enabled" : "disabled"}  ${m.builtIn ? "built-in" : "custom"}  ${m.sourceUri}`,
									);
									pluginStatus(
										`Marketplaces:\n${lines.join("\n")}\n\n${t("commands.plugin.marketplace.listHint")}`,
									);
								}
								break;
							}
							default:
								pluginStatus("Usage: /plugins marketplace [add|remove|update|enable|disable|list]");
						}
						break;
					}
					// ── Plugin discovery ──
					case "discover": {
						const refresh = await mgr.refreshMarketplaces(rest ? [rest] : undefined);
						const plugins = await mgr.listAvailablePlugins(rest || undefined);
						if (plugins.length === 0) {
							const marketplaces = await mgr.listMarketplaces();
							if (marketplaces.length === 0) {
								showPluginStatus(t("commands.plugin.marketplace.noneConfiguredTry"), refresh);
							} else {
								showPluginStatus(t("commands.plugin.marketplace.noPluginsAvailable"), refresh);
							}
						} else {
							const lines = plugins.map(
								p =>
									`  ${p.name}${p.version ? `@${p.version}` : ""}${p.description ? ` - ${p.description}` : ""}`,
							);
							showPluginStatus(`Available plugins:\n${lines.join("\n")}`, refresh);
						}
						break;
					}
					// ── Install ──
					case "install": {
						const parsed = parseMarketplaceInstallArgs(rest);
						if ("error" in parsed) {
							pluginStatus(parsed.error);
							return;
						}
						const preview = parsed.installSpec.includes("@") ? undefined : await mgr.previewMarketplacePlugins();
						const resolved = resolveMarketplaceInstallSpec(
							parsed.installSpec,
							preview?.plugins.map(({ marketplace, plugin }) => ({ marketplace, name: plugin.name })) ?? [],
						);
						if ("error" in resolved) {
							pluginStatus(resolved.error);
							return;
						}
						const { name, marketplace } = resolved;
						const prepared = await preparePluginInstall(mgr, name, marketplace, parsed.scope, parsed.force);
						const outcome = await runReviewedAction(runtime.ctx, "plugin installation", {
							review: prepared.review,
							resolve: async () => {
								const current = await preparePluginInstall(mgr, name, marketplace, parsed.scope, parsed.force);
								return { review: current.review, target: current.target };
							},
							execute: target => executePluginInstall(mgr, target),
						});
						if (outcome === "busy") pluginStatus("Another reviewed action is already open.");
						else if (outcome === "succeeded") {
							await runtime.ctx.refreshSlashCommandState(undefined, { reloadExtensions: true });
							const handles = runtime.ctx.session?.extensionRunner?.getAllRegisteredIntegrations() ?? [];
							const setupResult = await executeInstallAuthorizedSetup({
								plugin: name,
								lifecycle: prepared.target,
								trigger: "direct-install",
								handles,
								run: activeContextSetupRunner(runtime),
								review: async handle => {
									showPluginStatus(describeSetupPlan(handle));
								},
							});
							if (setupResult) await personProfileService.reconcileFromCollectors(undefined, 0);
							const installed = t("commands.plugin.installed", { name, marketplace });
							if (setupResult) {
								const dependencyPlan = JSON.parse(prepared.target.dependencyPlanRevision) as Array<{
									pluginId: string;
								}>;
								showPluginStatus(
									`${installed}\n${describeInstallSetupOutcome(name, setupResult, dependencyPlan, handles)}`,
								);
							} else {
								const nextAction = describeInteractiveInstallSetupNextAction(name, prepared.target);
								showPluginStatus(nextAction ? `${installed}\nnext: ${nextAction}` : installed);
							}
						} else if (outcome === "unresolved")
							pluginError("Plugin installation remains unresolved; retry from a fresh review.");
						break;
					}
					// ── Uninstall ──
					case "uninstall": {
						const uninstArgs = parsePluginScopeArgs(
							rest,
							"Usage: /plugins uninstall [--scope user|project] <name[@marketplace]>",
						);
						if ("error" in uninstArgs) {
							pluginStatus(uninstArgs.error);
							return;
						}
						const prepared = await preparePluginRemoval(mgr, uninstArgs.pluginId, uninstArgs.scope);
						const outcome = await runReviewedAction(runtime.ctx, "plugin removal", {
							review: prepared.review,
							resolve: async () => {
								const current = await preparePluginRemoval(mgr, uninstArgs.pluginId, uninstArgs.scope);
								return { review: current.review, target: current.target };
							},
							execute: target => mgr.uninstallPlugin(target.pluginId, target.scope),
						});
						if (outcome === "busy") pluginStatus("Another reviewed action is already open.");
						else if (outcome === "succeeded") {
							await runtime.ctx.refreshSlashCommandState(undefined, { reloadExtensions: true });
							pluginStatus(
								t("commands.plugin.uninstalled", {
									pluginId: uninstArgs.pluginId,
								}),
							);
						} else if (outcome === "unresolved")
							pluginError("Plugin removal remains unresolved; retry from a fresh review.");
						break;
					}
					// ── Enable / Disable ──
					case "enable":
					case "disable": {
						const parsed = parsePluginScopeArgs(
							rest ?? "",
							`Usage: /plugins ${sub} [--scope user|project] <name@marketplace>`,
						);
						if ("error" in parsed) {
							pluginStatus(parsed.error);
							return;
						}
						const isEnable = sub === "enable";
						const prepared = await preparePluginEnabled(mgr, parsed.pluginId, parsed.scope, isEnable);
						if (!prepared) {
							pluginStatus(
								`Nothing changed. Plugin ${parsed.pluginId} is already ${isEnable ? "enabled" : "disabled"}.`,
							);
							break;
						}
						const outcome = await runReviewedAction(runtime.ctx, `plugin ${sub}`, {
							review: prepared.review,
							resolve: async () => {
								const current = await preparePluginEnabled(mgr, parsed.pluginId, parsed.scope, isEnable);
								return current ? { review: current.review, target: current.target } : undefined;
							},
							execute: target => mgr.setPluginEnabled(target.pluginId, isEnable, target.scope),
						});
						if (outcome === "busy") pluginStatus("Another reviewed action is already open.");
						else if (outcome === "succeeded") {
							await runtime.ctx.refreshSlashCommandState(undefined, { reloadExtensions: true });
							pluginStatus(
								isEnable
									? t("commands.plugin.enabled", { pluginId: parsed.pluginId })
									: t("commands.plugin.disabled", { pluginId: parsed.pluginId }),
							);
						} else if (outcome === "unresolved")
							pluginError(`Plugin ${sub} remains unresolved; retry from a fresh review.`);
						break;
					}
					// ── Upgrade ──
					case "upgrade": {
						if (rest) {
							const upArgs = parsePluginScopeArgs(
								rest,
								"Usage: /plugins upgrade [--scope user|project] <name@marketplace>",
							);
							if ("error" in upArgs) {
								pluginStatus(upArgs.error);
								return;
							}
							const prepared = await preparePluginUpgrade(mgr, upArgs.pluginId, upArgs.scope);
							if (!prepared) {
								pluginStatus(`Nothing changed. Plugin ${upArgs.pluginId} is already up to date.`);
								break;
							}
							const outcome = await runReviewedAction(runtime.ctx, "plugin upgrade", {
								review: prepared.review,
								resolve: async () => {
									const current = await preparePluginUpgrade(mgr, upArgs.pluginId, upArgs.scope);
									return current ? { review: current.review, target: current.target } : undefined;
								},
								execute: target => executePluginUpgrade(mgr, target),
							});
							if (outcome === "busy") pluginStatus("Another reviewed action is already open.");
							else if (outcome === "succeeded") {
								await runtime.ctx.refreshSlashCommandState(undefined, { reloadExtensions: true });
								showPluginStatus(
									t("commands.plugin.upgraded", {
										pluginId: upArgs.pluginId,
										version: prepared.target.to,
									}),
								);
							} else if (outcome === "unresolved")
								pluginError("Plugin upgrade remains unresolved; retry from a fresh review.");
						} else {
							const prepared = await preparePluginUpgradeAll(mgr);
							if (!prepared) {
								showPluginStatus(t("commands.plugin.allUpToDate"));
								break;
							}
							let result: Awaited<ReturnType<typeof executePluginUpgradeAll>> | undefined;
							const outcome = await runReviewedAction(runtime.ctx, "plugin upgrades", {
								review: prepared.review,
								resolve: async () => {
									const current = await preparePluginUpgradeAll(mgr);
									return current ? { review: current.review, target: current.target } : undefined;
								},
								execute: async target => {
									result = await executePluginUpgradeAll(mgr, target);
								},
							});
							if (outcome === "busy") pluginStatus("Another reviewed action is already open.");
							else if (outcome === "unresolved")
								pluginError("Plugin upgrades remain unresolved; retry from a fresh review.");
							else if (outcome === "succeeded" && result) {
								await runtime.ctx.refreshSlashCommandState(undefined, { reloadExtensions: true });
								const lines = result.completed.map(
									update => `  ${update.pluginId} [${update.scope}]: ${update.from} -> ${update.to}`,
								);
								if (result.failed.length) {
									const failures = result.failed.map(
										failure => `  ${failure.pluginId} [${failure.scope}]: ${failure.error}`,
									);
									pluginStatus(
										`${result.completed.length} plugin scope(s) upgraded; ${result.failed.length} unresolved. Re-run /plugins upgrade to review only unresolved operations.\n${[
											...lines,
											...failures,
										].join("\n")}`,
									);
								} else
									showPluginStatus(
										`${t("commands.plugin.upgradedCount", { count: result.completed.length })}:\n${lines.join("\n")}`,
									);
							}
						}
						break;
					}
					case "status": {
						const targets = rest.split(/\s+/).filter(Boolean);
						if (targets.length > 1 || targets.some(target => target.startsWith("-"))) {
							pluginError(
								"Usage: /plugins status [plugin-or-integration]. Use /context to select the active context; status does not accept flags.",
							);
							break;
						}
						const target = targets[0];
						const handles = runtime.ctx.session?.extensionRunner?.getAllRegisteredIntegrations() ?? [];
						const selected = target
							? handles.filter(
									handle =>
										handle.id === target ||
										handle.plugin === target ||
										handle.plugin?.split("@")[0] === target,
								)
							: handles;
						if (target && !selected.length) {
							pluginError(`No enabled integration is registered for ${target}`);
							break;
						}
						if (!selected.length) {
							pluginStatus("No enabled plugin integrations are registered.");
							break;
						}
						const lines = await Promise.all(
							selected.map(async handle => {
								const snapshot = await handle.get();
								const summary = `${handle.plugin ?? handle.id}: ${snapshot.state}${snapshot.reason ? ` (${snapshot.reason})` : ""}`;
								return snapshot.state === "setup_required"
									? `${summary}\n  next: /plugins setup ${handle.id}`
									: summary;
							}),
						);
						pluginStatus(lines.join("\n"));
						break;
					}
					// ── Installed list ──
					case "list": {
						const lines: string[] = [];
						const npm = new PluginManager();
						const npmPlugins = await npm.list();
						if (npmPlugins.length > 0) {
							lines.push(t("commands.plugin.npmPlugins"));
							for (const p of npmPlugins) {
								const status = p.enabled === false ? " (disabled)" : "";
								lines.push(`  ${p.name}@${p.version}${status}`);
							}
						}
						const mktPlugins = await mgr.listInstalledPlugins();
						if (mktPlugins.length > 0) {
							if (lines.length > 0) lines.push("");
							lines.push(t("commands.plugin.marketplacePlugins"));
							for (const p of mktPlugins) {
								const entry = p.entries[0];
								const status = entry?.enabled === false ? " (disabled)" : "";
								const shadowed = p.shadowedBy ? " [shadowed]" : "";
								lines.push(`  ${p.id} v${entry?.version ?? "?"}${status} [${p.scope}]${shadowed}`);
							}
						}
						if (lines.length === 0) {
							pluginStatus(t("commands.plugin.noneInstalled"));
						} else {
							pluginStatus(lines.join("\n"));
						}
						break;
					}
					// ── Validate ──
					case "validate": {
						const targetPath = rest
							? path.resolve(runtime.ctx.sessionManager.getCwd(), rest)
							: runtime.ctx.sessionManager.getCwd();
						const catalogPath = path.join(targetPath, ".xcsh-plugin", "marketplace.json");
						const pluginPath = path.join(targetPath, ".xcsh-plugin", "plugin.json");
						const catalogContent = await readOptionalTextFile(catalogPath);
						if (catalogContent !== undefined) {
							const catalog = parseMarketplaceCatalog(catalogContent, catalogPath);
							pluginStatus(
								t("commands.plugin.validate.marketplaceValid", {
									name: catalog.name,
									count: catalog.plugins.length,
								}),
							);
						} else {
							const pluginContent = await readOptionalTextFile(pluginPath);
							if (pluginContent === undefined) {
								pluginStatus(t("commands.plugin.validate.notFound", { path: targetPath }));
								break;
							}
							const manifest = JSON.parse(pluginContent);
							pluginStatus(
								t("commands.plugin.validate.pluginValid", {
									name: manifest.name ?? path.basename(targetPath),
								}),
							);
						}
						break;
					}
					// ── Setup (reviewed authentication/readiness plan) ──
					case "setup": {
						if (!rest) {
							pluginStatus("Usage: /plugins setup <plugin>");
							break;
						}
						const matches = (runtime.ctx.session.extensionRunner?.getAllRegisteredIntegrations() ?? []).filter(
							handle =>
								(handle.id === rest || handle.plugin === rest || handle.plugin?.split("@")[0] === rest) &&
								handle.setupPlan !== undefined,
						);
						if (matches.length !== 1) {
							pluginError(
								matches.length
									? `Plugin ${rest} registers multiple setup plans; use an integration id.`
									: `No setup plan is registered for ${rest}.`,
							);
							break;
						}
						const handle = matches[0] as IntegrationHandle<unknown>;
						let plan = handle.setupPlan;
						if (!plan) {
							pluginError(`Integration ${handle.id} does not declare setup.`);
							break;
						}
						const current = await handle.get();
						if (handle.prepareConfiguration && current.state !== "ready" && current.state !== "setup_required") {
							pluginError(
								`Integration ${handle.id} authentication could not be verified (${current.reason ?? current.state}); retry readiness before configuration setup.`,
							);
							break;
						}
						if (current.state === "ready") {
							await reviewIntegrationConfiguration(runtime.ctx, handle);
							showPluginStatus(`${handle.plugin ?? handle.id}: ready (setup is not required)`);
							break;
						}
						if (handle.prepareSetup) plan = await handle.prepareSetup();
						if (plan.guidedAction?.kind === "context_wizard") {
							if (activeContextSatisfiesSetup(runtime, plan)) {
								const refreshed = await handle.verifyAfterSetup(plan);
								if (refreshed.state === "ready") {
									showPluginStatus(`${handle.plugin ?? handle.id}: ready (setup is not required)`);
									break;
								}
							}
							const { ContextCommandController } = await import(
								"../modes/controllers/context-command-controller"
							);
							const controller = new ContextCommandController(runtime.ctx);
							await controller.handleGuidedSetup();
							break;
						}
						let result: Awaited<ReturnType<typeof executeReviewedSetup>> | undefined;
						const review: ActionReview = {
							identity: `integration:${handle.id}`,
							scope: handle.plugin ?? handle.id,
							revision: JSON.stringify(plan),
							changes: plan.steps.map((step, index) => ({
								field: `${index + 1}. ${step.kind}`,
								before: "not run",
								after: `${step.archive ? JSON.stringify(step.archive, null, 2) : formatSetupCommand(step.argv)} (timeout ${step.timeoutMs}ms)`,
							})),
							consequence: [
								...(plan.notes ?? []),
								`Verification: ${plan.verification.map(step => formatSetupCommand(step.argv)).join(", ")}`,
							].join("\n"),
						};
						const outcome = await runReviewedAction(runtime.ctx, `plugin setup ${rest}`, {
							review,
							resolve: async () => ({ review, target: { handle, plan } }),
							execute: async target => {
								result = await executeReviewedSetup(
									target.handle,
									target.plan,
									activeContextSetupRunner(runtime),
								);
								await personProfileService.reconcileFromCollectors(undefined, 0);
							},
						});
						if (outcome === "busy") pluginStatus("Another reviewed action is already open.");
						else if (outcome === "unresolved")
							pluginError(`Plugin setup for ${rest} remains unresolved; retry from a fresh review.`);
						else if (outcome === "succeeded" && result) {
							if (result.state === "ready") await reviewIntegrationConfiguration(runtime.ctx, handle);
							showPluginStatus(
								`${handle.plugin ?? handle.id}: ${result.state}${result.reason ? ` (${result.reason})` : ""}`,
							);
						}
						break;
					}
					case "doctor": {
						pluginError("Plugin health checks are CLI-only; run xcsh plugin doctor.");
						break;
					}
					// ── Help ──
					case "help": {
						pluginStatus(
							`${t("commands.plugin.help")}\n\n/plugins status [plugin-or-integration]  Show readiness in the active context`,
						);
						break;
					}
					default: {
						pluginError(`Unknown plugin subcommand: ${sub}. Run /plugins help for available commands.`);
						break;
					}
				}
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				pluginError(t("commands.plugin.error", { message: msg }));
			}
		},
	},
	{
		name: "reload-plugins",
		description: t("commands.reloadPlugins.description"),
		handle: async (_command, runtime) => {
			runtime.ctx.editor.setText("");
			if (pluginMetadataRefreshes.has(runtime.ctx)) {
				runtime.ctx.showStatus("Plugin metadata refresh already in progress; no duplicate refresh was started.");
				return;
			}

			pluginMetadataRefreshes.add(runtime.ctx);
			runtime.ctx.showStatus(
				"Refreshing plugin metadata and extension registrations… Running plugin processes will not be restarted.",
			);
			try {
				// Invalidate the fs content cache for all registry files so
				// every provider re-reads command and plugin metadata from disk.
				clearCapabilityFsCache();
				const home = os.homedir();
				invalidateFsCache(path.join(home, getConfigDirName(), "plugins", "installed_plugins.json"));
				const projectPath = await resolveActiveProjectRegistryPath(runtime.ctx.sessionManager.getCwd());
				if (projectPath) invalidateFsCache(projectPath);
				clearXcshPluginRootsCache();
				await runtime.ctx.refreshSlashCommandState(undefined, { reloadExtensions: true });
				runtime.ctx.showStatus(
					"Plugin metadata and extension registrations refreshed. Commands, integrations, profile collectors, hooks, tools, skills, agents, and advisories now use the latest discovered files. Running plugin processes were not restarted.",
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				runtime.ctx.showError(
					`Plugin metadata refresh failed: ${message}. The process was not restarted; resolve the problem and run /reload-plugins again.`,
				);
			} finally {
				pluginMetadataRefreshes.delete(runtime.ctx);
			}
		},
	},
	{
		name: "force",
		description: t("commands.force.description"),
		inlineHint: t("commands.force.inlineHint"),
		allowArgs: true,
		handle: async (command, runtime) => {
			const spaceIdx = command.args.indexOf(" ");
			let toolName = spaceIdx === -1 ? command.args : command.args.slice(0, spaceIdx);
			const prompt = spaceIdx === -1 ? "" : command.args.slice(spaceIdx + 1).trim();
			if (forceSelectors.has(runtime.ctx)) {
				runtime.ctx.showStatus("A forced-tool choice is already open; no additional directive was queued.");
				return;
			}

			if (!toolName) {
				runtime.ctx.editor.setText("");
				const session = runtime.ctx.session;
				const manager = runtime.ctx.sessionManager;
				const sessionId = manager.getSessionId();
				const tools = [...new Set(session.getActiveToolNames())].sort();
				if (!tools.length) {
					runtime.ctx.showStatus("No active tools are available to force; nothing was queued.");
					return;
				}
				const choices = new Map(tools.map(name => [`Queue forced tool: ${name}`, name]));
				forceSelectors.add(runtime.ctx);
				try {
					const choice = await runtime.ctx.showHookSelector("Queue a forced tool call · Current session", [
						"Cancel",
						...choices.keys(),
					]);
					if (!choice || choice === "Cancel") return;
					if (
						runtime.ctx.session !== session ||
						runtime.ctx.sessionManager !== manager ||
						manager.getSessionId() !== sessionId
					) {
						runtime.ctx.showError("Session changed. Open /force again to choose an active tool.");
						return;
					}
					const selected = choices.get(choice);
					if (!selected) throw new Error("The selected tool is no longer available. Open /force again.");
					toolName = selected;
				} catch (error) {
					runtime.ctx.showError(error instanceof Error ? error.message : String(error));
					return;
				} finally {
					forceSelectors.delete(runtime.ctx);
				}
			}

			try {
				runtime.ctx.session.setForcedToolChoice(toolName);
				runtime.ctx.showStatus(
					`Queued ${toolName} once, then no tools. Earlier queued directives may run first; no tool has run yet.`,
				);
			} catch (error) {
				runtime.ctx.showError(error instanceof Error ? error.message : String(error));
				runtime.ctx.editor.setText("");
				return;
			}

			runtime.ctx.editor.setText("");

			// If a prompt was provided, pass it through as input
			if (prompt) return prompt;
		},
	},
	{
		name: "apply",
		description: "Apply a configuration to a resource from a file (create or update)",
		inlineHint: "-f <file.json|file.yaml> [-n namespace] [--dry-run=client|server]",
		allowArgs: true,
		getArgumentCompletions(_prefix: string) {
			return null;
		},
		handle: async (command, runtime) => {
			const { handleResourceCommand } = await import("./resource-commands");
			await handleResourceCommand("apply", command, runtime.ctx, runtime.historyCwd);
		},
	},
	{
		name: "create",
		description: "Create a resource from a file (fail if exists)",
		inlineHint: "-f <file.json|file.yaml> [-n namespace] [--dry-run=client|server]",
		allowArgs: true,
		getArgumentCompletions(_prefix: string) {
			return null;
		},
		handle: async (command, runtime) => {
			const { handleResourceCommand } = await import("./resource-commands");
			await handleResourceCommand("create", command, runtime.ctx, runtime.historyCwd);
		},
	},
	{
		name: "delete",
		description: "Delete a resource by file or by kind and name",
		inlineHint: "<kind> <name> | -f <file> [-n namespace] [--force]",
		allowArgs: true,
		getArgumentCompletions(prefix: string) {
			try {
				const { getKindCompletions } = require("./resource-commands") as typeof import("./resource-commands");
				return getKindCompletions(prefix);
			} catch {
				return null;
			}
		},
		handle: async (command, runtime) => {
			const { handleResourceCommand } = await import("./resource-commands");
			await handleResourceCommand("delete", command, runtime.ctx, runtime.historyCwd);
		},
	},
	{
		name: "describe",
		description: "Show detailed information about a resource",
		inlineHint: "<kind> <name> [-n namespace] [-o json|yaml]",
		allowArgs: true,
		getArgumentCompletions(prefix: string) {
			try {
				const { getKindCompletions } = require("./resource-commands") as typeof import("./resource-commands");
				return getKindCompletions(prefix);
			} catch {
				return null;
			}
		},
		handle: async (command, runtime) => {
			const { handleResourceCommand } = await import("./resource-commands");
			await handleResourceCommand("describe", command, runtime.ctx, runtime.historyCwd);
		},
	},
	{
		name: "diff",
		description: "Preview what changes would be applied from a file",
		inlineHint: "-f <file.json|file.yaml> [-n namespace]",
		allowArgs: true,
		getArgumentCompletions(_prefix: string) {
			return null;
		},
		handle: async (command, runtime) => {
			const { handleResourceCommand } = await import("./resource-commands");
			await handleResourceCommand("diff", command, runtime.ctx, runtime.historyCwd);
		},
	},
	{
		name: "signatures",
		description: "Browse F5 WAF signatures, check coverage and look up request evidence",
		allowArgs: true,
		subcommands: [
			{ name: "list", description: "Browse the catalog", usage: "[--page N] [--size 10|50|100]" },
			{ name: "search", description: "Search CVE, ID, name, risk, accuracy, attack_type or system" },
			{ name: "show", description: "Inspect a signature ID" },
			{
				name: "coverage",
				description: "Check application configuration for a CVE or signature",
				usage: "[--app NAME] [--scope http|cdn|load-balancers]",
			},
			{
				name: "evidence",
				description: "Look up an exact application security event",
				usage: "--app NAME --request-id ID --start UTC --end UTC",
			},
		],
		handle: async (command, runtime) => {
			const { parseSignatureCommand } = await import("../services/waf-signatures");
			const { runSignatureCommand } = await import("./signatures");
			try {
				await runSignatureCommand(
					runtime.ctx,
					command.text,
					parseSignatureCommand(command.args),
					runtime.historyCwd,
				);
			} catch (error) {
				runtime.ctx.showError(error instanceof Error ? error.message : "Invalid /signatures arguments");
			}
		},
	},
	{
		name: "get",
		description: "List or fetch F5 XC resources",
		inlineHint: "<kind> [name] [-n namespace] [-o json|yaml|table]",
		allowArgs: true,
		getArgumentCompletions(prefix: string) {
			try {
				const { getKindCompletions } = require("./resource-commands") as typeof import("./resource-commands");
				return getKindCompletions(prefix);
			} catch {
				return null;
			}
		},
		handle: async (command, runtime) => {
			const { handleResourceCommand } = await import("./resource-commands");
			await handleResourceCommand("get", command, runtime.ctx, runtime.historyCwd);
		},
	},
	{
		name: "backup",
		description: "Capture and verify F5 XC tenant configuration backups",
		allowArgs: true,
		subcommands: backupSubcommands,
		getArgumentCompletions: completeBackupArguments,
		handle: async (command, runtime) => {
			const { handleBackupCommand } = await import("./backup-command");
			await handleBackupCommand(command, runtime.ctx, runtime.historyCwd);
		},
	},
	{
		name: "manifest",
		description: "Export live F5 XC resources as {kind, metadata, spec} manifest files",
		inlineHint: "<kind> [name] [-n namespace] [-o json|yaml] [-f output-path] [--all]",
		allowArgs: true,
		getArgumentCompletions(prefix: string) {
			try {
				const { getExportKindCompletions } = require("./export-command") as typeof import("./export-command");
				return getExportKindCompletions(prefix);
			} catch {
				return null;
			}
		},
		handle: async (command, runtime) => {
			const { handleExportResourceCommand } = await import("./export-command");
			await handleExportResourceCommand(command, runtime.ctx, runtime.historyCwd);
		},
	},
	{
		name: "context",
		description: t("commands.context.description"),
		allowArgs: true,
		getArgumentCompletions: completeContextArguments,
		subcommands: CONTEXT_SUBCOMMANDS,
		handle: async (command, runtime) => {
			const subcommand = command.args.trim().split(/\s+/)[0]?.toLowerCase();
			const mayContainCredential =
				subcommand === "create" || subcommand === "import" || /^env\s+set\b/i.test(command.args);
			runtime.ctx.editor.addToHistory(
				mayContainCredential ? `/context ${subcommand === "env" ? "env set" : subcommand}` : command.text,
				runtime.historyCwd,
			);
			runtime.ctx.editor.setText("");
			const { ContextCommandController } = await import("../modes/controllers/context-command-controller");
			const controller = new ContextCommandController(runtime.ctx);
			await controller.handle(command);
		},
	},
	{
		name: "namespace",
		description: t("commands.namespace.description"),
		inlineHint: "[namespace]",
		allowArgs: true,
		getArgumentCompletions: completeSessionNamespace,
		handle: async (command, runtime) => {
			runtime.ctx.editor.addToHistory(command.text, runtime.historyCwd);
			runtime.ctx.editor.setText("");
			const { ContextCommandController } = await import("../modes/controllers/context-command-controller");
			await new ContextCommandController(runtime.ctx).handleNamespace(command.args);
		},
	},
	{
		name: "tenant-quotas",
		description: "Show tenant-wide quota usage and available object capacity",
		inlineHint: "[KEY] [--category objects|resources|apis] [--count N]",
		allowArgs: true,
		handle: async (command, runtime) => {
			runtime.ctx.editor.addToHistory(command.text, runtime.historyCwd);
			runtime.ctx.editor.setText("");
			const { handleTenantQuotas } = await import("./tenant-quotas");
			await handleTenantQuotas(command.args, runtime.ctx);
		},
	},
	{
		name: "ai-assistant",
		description: "Ask the F5 XC AI Assistant in the active context",
		inlineHint: "<question> | help | reset | details",
		allowArgs: true,
		handle: async (command, runtime) => {
			const { formatAIAssistantResult, getAIAssistantConversation } = await import("../services/ai-assistant");
			const { ReportDetailsComponent } = await import("../modes/components/selector-frame");
			const { ctx } = runtime;
			const conversation = getAIAssistantConversation(ctx.sessionManager);
			const args = command.args?.trim();
			ctx.editor.setText("");
			const showPanel = async (title: string, content: string) => {
				await ctx.showHookCustom<void>(
					(ui, _theme, _keys, done) =>
						new ReportDetailsComponent(
							title,
							"",
							content,
							() => done(),
							() => ui.terminal.rows,
						),
				);
			};
			if (args === "help") {
				await showPanel(
					"F5 XC AI Assistant",
					[
						"Capability              Required argument",
						"XC guidance             Topic",
						"WAAP explanation        Request or security event ID",
						"WAAP filter             Load balancer and time window",
						"MCN site posture        Site name",
						"Live resource lookup   Chat model and connected context",
						"",
						"Ask explicitly on each turn, including follow-ups.",
						"Ask the F5 XC AI Assistant in chat or use /ai-assistant <question>.",
						"Questions are read-only and use the active tenant and namespace.",
						"Discovery uses XC inventory and security events before consulting the Assistant.",
						"The complete query can use up to 2,048 UTF-8 bytes.",
						"/ai-assistant details opens the latest response.",
						"/ai-assistant reset clears the conversation.",
					].join("\n"),
				);
				return;
			}
			if (args === "reset") {
				conversation.reset();
				ctx.showStatus("AI Assistant conversation cleared.");
				return;
			}
			if (args === "details") {
				const service = await ContextService.getOrInit(undefined, ctx.sessionManager.getCwd());
				conversation.syncContext(service.getStatus());
				const result = conversation.lastResult;
				if (result) await showPanel("F5 XC AI Assistant details", formatAIAssistantResult(result, true));
				else ctx.showError("No AI Assistant response to expand.");
				return;
			}
			await ctx.session.promptAIAssistant(
				args ?? "",
				!!(runtime.submittedDraft?.attachments.length || ctx.pendingImages?.length),
			);
		},
	},
	{
		name: "route",
		description: "Display or configure provider-agnostic dynamic model routing",
		allowArgs: true,
		subcommands: [
			{
				name: "status",
				description: "Display dynamic routing status and active tier",
			},
			{ name: "off", description: "Disable dynamic model routing" },
			{
				name: "shadow",
				description: "Record dynamic model routing decisions speculatively without switching",
			},
			{
				name: "auto",
				description: "Enable dynamic model routing and clear manual model pins",
			},
			{
				name: "profile",
				description: "Select a provider-sticky subscription routing profile",
			},
		],
		handle: async (command, runtime) => {
			runtime.ctx.editor.addToHistory(command.text, runtime.historyCwd);
			runtime.ctx.editor.setText("");
			const { handleRouteCommand } = await import("../routing/commands");
			const args = command.args ? command.args.split(/\s+/) : ["status"];
			const status = runtime.ctx.session.getRoutingStatus();
			const currentModel = runtime.ctx.session.model
				? `${runtime.ctx.session.model.provider}/${runtime.ctx.session.model.id}`
				: "unknown";
			const res = await handleRouteCommand(args, {
				coordinator: runtime.ctx.session.routingCoordinator,
				currentModel,
				mode: status.mode,
				profile: status.profile,
			});
			if (res.newMode) {
				const ctx = runtime.ctx;
				if (routeReviews.has(ctx)) {
					ctx.showStatus("A routing review is already open.");
					return;
				}
				routeReviews.add(ctx);
				try {
					const session = ctx.session;
					const manager = ctx.sessionManager;
					const sessionId = manager.getSessionId();
					const settings = ctx.settings;
					const mode = res.newMode;
					const setting = session.getRoutingModeSetting();
					const modeLabel = status.profile === "litellm/openai" ? "LiteLLM OpenAI routing mode" : "Routing mode";
					const current = session.getRoutingStatus();
					if (
						settings.inspectScopes(setting).userValue === mode &&
						!(mode === "auto" && current.mode === "auto" && current.manualPin) &&
						!unresolvedRouteSaves.has(settings)
					) {
						ctx.showStatus(
							`User routing mode is already ${mode}; effective mode: ${current.mode}. Nothing changed.`,
						);
						return;
					}
					const review = (): ActionReview => {
						const current = session.getRoutingStatus();
						const scopes = settings.inspectScopes(setting);
						const effective = scopes.runtimeValue ?? scopes.projectValue ?? mode;
						return {
							identity: `routing:${sessionId}`,
							scope: `User settings · ${modeLabel}; manual pin affects the current session`,
							revision: JSON.stringify({
								current,
								scopes,
								unresolved: unresolvedRouteSaves.has(settings),
							}),
							changes: [
								{
									field: "User routing mode",
									before: scopes.userValue,
									after: mode,
								},
								{
									field: "Effective routing mode",
									before: current.mode,
									after: effective,
								},
								...(unresolvedRouteSaves.has(settings)
									? [
											{
												field: "Persistence",
												before: "Unresolved prior write",
												after: "Retry saving user preference",
											},
										]
									: []),
								...(mode === "auto" && effective === "auto"
									? [
											{
												field: "Manual model pin",
												before: current.manualPin ?? "none",
												after: "none",
											},
										]
									: []),
							],
							consequence:
								effective !== mode
									? "Saves the user preference only. Project/runtime overrides retain the effective mode and current manual pin."
									: mode === "auto"
										? "Future requests may switch models and incur different costs. Clears the current manual model pin."
										: mode === "shadow"
											? "Records routing decisions without switching models."
											: "Stops dynamic routing; retains the current model.",
						};
					};
					const outcome = await runReviewedAction(ctx, "routing mode", {
						review: review(),
						resolve: async () =>
							ctx.session === session &&
							ctx.sessionManager === manager &&
							ctx.settings === settings &&
							manager.getSessionId() === sessionId &&
							session.getRoutingModeSetting() === setting
								? { review: review(), target: session }
								: undefined,
						execute: async target => {
							unresolvedRouteSaves.add(settings);
							if (settings.inspectScopes(setting).userValue !== mode) target.setRoutingMode(mode);
							await settings.flush({ throwOnError: true });
							if (settings.inspectScopes(setting).userValue !== mode)
								throw new Error("User routing mode did not reach the reviewed value.");
							unresolvedRouteSaves.delete(settings);
							if (mode === "auto" && target.getRoutingStatus().mode === "auto") target.clearRoutingPin();
						},
					});
					if (outcome === "succeeded")
						ctx.showStatus(
							`Saved routing mode: ${mode}. Effective mode: ${session.getRoutingStatus().mode}. Manual pin: ${session.getRoutingStatus().manualPin ?? "none"}.`,
						);
					if (outcome === "unresolved")
						ctx.showError(
							"Routing save is unresolved; state may have changed. Review the command again to retry.",
						);
				} finally {
					routeReviews.delete(ctx);
				}
				return;
			}
			if (res.newProfile) {
				const ctx = runtime.ctx;
				if (routeReviews.has(ctx)) {
					ctx.showStatus("A routing review is already open.");
					return;
				}
				routeReviews.add(ctx);
				try {
					const session = ctx.session;
					const manager = ctx.sessionManager;
					const sessionId = manager.getSessionId();
					const settings = ctx.settings;
					const profile = res.newProfile;
					const revision = (proposed: Record<string, string>, resolvedRoles?: Record<string, string>) =>
						JSON.stringify({
							roles: settings.inspectScopes("modelRoles"),
							profileScopes: settings.inspectScopes("routing.profile"),
							model: session.model ? `${session.model.provider}/${session.model.id}` : "none",
							thinking: session.thinkingLevel,
							proposed,
							resolvedRoles,
						});
					const currentTarget = () =>
						ctx.session === session &&
						ctx.sessionManager === manager &&
						ctx.settings === settings &&
						manager.getSessionId() === sessionId;
					const saveOnly = (roles: Record<string, string>) => {
						const pending = pendingProfileSaves.get(session);
						return (
							pending?.settings === settings &&
							pending.profile === profile &&
							pending.sessionId === sessionId &&
							pending.revision === revision(roles)
						);
					};
					const prepare = async () => {
						if (!currentTarget()) return undefined;
						const pending = pendingProfileSaves.get(session);
						const prepared =
							pending && saveOnly(pending.roles)
								? { applied: true, roles: pending.roles, resolvedRoles: {}, missingModels: [] }
								: await session.prepareRoutingProfile(profile);
						if (!currentTarget()) return undefined;
						if (!prepared.applied)
							throw new Error(`Routing profile ${profile} unavailable: ${prepared.missingModels.join(", ")}`);
						const roles = settings.inspectScopes("modelRoles");
						const profileScopes = settings.inspectScopes("routing.profile");
						const effectiveRoles = {
							...prepared.roles,
							...prepared.resolvedRoles,
							...roles.projectValue,
							...roles.runtimeValue,
						};
						const model = session.model ? `${session.model.provider}/${session.model.id}` : "none";
						const review: ActionReview = {
							identity: `routing-profile:${profile}:session:${sessionId}`,
							scope: "User settings · Role assignments and profile; current session model switch",
							revision: revision(prepared.roles, prepared.resolvedRoles),
							changes: [
								{
									field: "User profile",
									before: profileScopes.userValue,
									after: profile,
								},
								...(saveOnly(prepared.roles)
									? [
											{
												field: "Persistence",
												before: "Profile/model already applied; save unresolved",
												after: "Retry saving only",
											},
										]
									: []),
								{
									field: "Effective profile",
									before: profileScopes.effectiveValue,
									after: profileScopes.runtimeValue ?? profileScopes.projectValue ?? profile,
								},
								...Object.keys(prepared.roles)
									.sort()
									.map(role => ({
										field: `User role ${role}`,
										before: roles.userValue?.[role] ?? "unset",
										after:
											prepared.resolvedRoles[role] && prepared.resolvedRoles[role] !== prepared.roles[role]
												? `${prepared.resolvedRoles[role]} (${prepared.roles[role]})`
												: prepared.roles[role],
									})),
								{
									field: "Active model / reasoning",
									before: `${model}:${session.thinkingLevel}`,
									after: effectiveRoles.default ?? "unavailable",
								},
							],
							consequence: saveOnly(prepared.roles)
								? "Retries only the unresolved settings save. Does not repeat the completed profile or model switch."
								: "Saves role selectors, retaining project/runtime overrides. Switches the current model to the effective default role; later requests may have different costs. Routing mode is unchanged.",
						};
						return {
							review,
							target: {
								roles: prepared.roles,
								resolvedRoles: prepared.resolvedRoles,
								revision: review.revision,
							},
						};
					};
					const editorContainer = (
						ctx as unknown as { editorContainer?: InteractiveModeContext["editorContainer"] }
					).editorContainer;
					const uiWithFocus = ctx.ui as unknown as Partial<InteractiveModeContext["ui"]>;
					const canMountLoader = Boolean(editorContainer && typeof uiWithFocus.setFocus === "function");
					const loader = canMountLoader
						? new BorderedLoader(ctx.ui, theme, `Resolving routing profile ${profile}`, false)
						: undefined;
					if (loader && editorContainer) {
						editorContainer.clear();
						editorContainer.addChild(loader);
						uiWithFocus.setFocus?.(loader);
						ctx.ui.requestRender();
					}
					let prepared: Awaited<ReturnType<typeof prepare>>;
					try {
						prepared = await prepare();
					} finally {
						if (loader && editorContainer) {
							loader.dispose();
							editorContainer.clear();
							editorContainer.addChild(ctx.editor);
							uiWithFocus.setFocus?.(ctx.editor);
							ctx.ui.requestRender();
						}
					}
					if (!prepared) {
						ctx.showError("Session changed. Open the routing profile again.");
						return;
					}
					const roleScopes = settings.inspectScopes("modelRoles");
					const profileScopes = settings.inspectScopes("routing.profile");
					const expectedDefault = parseModelString(
						{
							...prepared.target.roles,
							...prepared.target.resolvedRoles,
							...roleScopes.projectValue,
							...roleScopes.runtimeValue,
						}.default ?? "",
					);
					const currentModelMatches = Boolean(
						expectedDefault &&
							session.model?.provider === expectedDefault.provider &&
							session.model.id === expectedDefault.id &&
							session.thinkingLevel === expectedDefault.thinkingLevel,
					);
					const userRolesMatch = Object.entries(prepared.target.roles).every(
						([role, selector]) => roleScopes.userValue?.[role] === selector,
					);
					if (
						profileScopes.userValue === profile &&
						userRolesMatch &&
						currentModelMatches &&
						!pendingProfileSaves.has(session)
					) {
						ctx.showStatus(
							`Routing profile is already ${profile}; active model and role assignments match. Nothing changed.`,
						);
						return;
					}
					const outcome = await runReviewedAction(ctx, "routing profile", {
						review: prepared.review,
						resolve: prepare,
						execute: async proposal => {
							if (!saveOnly(proposal.roles)) {
								const applied = await session.applyRoutingProfile(
									profile,
									proposal,
									() =>
										currentTarget() && revision(proposal.roles, proposal.resolvedRoles) === proposal.revision,
								);
								if (!applied.applied)
									throw new Error(`Profile unavailable: ${applied.missingModels.join(", ")}`);
								pendingProfileSaves.set(session, {
									settings,
									profile,
									sessionId,
									revision: revision(proposal.roles),
									roles: structuredClone(proposal.roles),
								});
							}
							await settings.flush({ throwOnError: true });
							pendingProfileSaves.delete(session);
						},
					});
					if (outcome === "succeeded")
						ctx.showStatus(
							`Routing profile saved: ${profile}. Effective profile: ${session.getRoutingStatus().profile}.`,
						);
					if (outcome === "unresolved")
						ctx.showError(
							"Routing profile save is unresolved; settings or active model may have changed. Review again to retry.",
						);
				} catch (error) {
					ctx.showError(error instanceof Error ? error.message : String(error));
				} finally {
					routeReviews.delete(ctx);
				}
				return;
			}
			if (res.error) runtime.ctx.showError(res.output);
			else if (args[0].toLowerCase() === "status") {
				const scopes = runtime.ctx.settings.inspectScopes(runtime.ctx.session.getRoutingModeSetting());
				const profileScopes = runtime.ctx.settings.inspectScopes("routing.profile");
				runtime.ctx.showStatus(
					[
						`User routing mode: ${scopes.userValue}`,
						`Mode overrides — project: ${scopes.projectValue ?? "none"}; runtime: ${scopes.runtimeValue ?? "none"}`,
						`User routing profile: ${profileScopes.userValue ?? "none"}`,
						`Profile overrides — project: ${profileScopes.projectValue ?? "none"}; runtime: ${profileScopes.runtimeValue ?? "none"}`,
						...(unresolvedRouteSaves.has(runtime.ctx.settings)
							? ["User routing save unresolved; review the mode again to retry."]
							: []),
						res.output,
					].join("\n"),
				);
			} else runtime.ctx.showStatus(res.output);
		},
	},
];

const BUILTIN_SLASH_COMMAND_LOOKUP = new Map(BUILTIN_SLASH_COMMAND_REGISTRY.map(command => [command.name, command]));

/** Complete one level of a command tree and preserve the parent path in replacement values. */
export function completeSubcommands(subcommands: readonly SubcommandDef[], prefix: string): AutocompleteItem[] | null {
	const argumentPrefix = prefix.trimStart();
	const separator = argumentPrefix.search(/\s/);
	if (separator === -1) {
		const lower = argumentPrefix.toLowerCase();
		const matches = subcommands
			.filter(sub => sub.name.startsWith(lower))
			.map(sub => ({
				value: `${sub.name} `,
				label: sub.name,
				description: sub.description,
				hint: sub.usage,
			}));
		return matches.length ? matches : null;
	}
	const name = argumentPrefix.slice(0, separator).toLowerCase();
	const sub = subcommands.find(sub => sub.name === name);
	if (!sub) return null;
	const items = completeSubcommandArguments(sub, argumentPrefix.slice(separator + 1).trimStart());
	return items?.length ? items.map(item => ({ ...item, value: `${name} ${item.value}` })) : null;
}

function completeSubcommandArguments(sub: SubcommandDef, prefix: string): AutocompleteItem[] | null | undefined {
	return sub.subcommands ? completeSubcommands(sub.subcommands, prefix) : sub.getArgumentCompletions?.(prefix);
}

function subcommandPaths(subcommands: readonly SubcommandDef[] = [], parent = ""): string[] {
	return subcommands.flatMap(sub => {
		const name = parent + sub.name;
		return [name, ...subcommandPaths(sub.subcommands, `${name} `)];
	});
}

/** Internal acceptance inventory; never exposes executable callbacks or changes command dispatch. */
export function getBuiltinSlashCommandInventory() {
	return BUILTIN_SLASH_COMMAND_REGISTRY.map(command => ({
		name: command.name,
		acceptsArguments: Boolean(command.allowArgs),
		subcommands: subcommandPaths(command.subcommands),
	}));
}

/** Builtin command metadata used for slash-command autocomplete and help text. */
export const BUILTIN_SLASH_COMMAND_DEFS: ReadonlyArray<BuiltinSlashCommand> = BUILTIN_SLASH_COMMAND_REGISTRY.map(
	command => ({
		name: command.name,
		description: command.description,
		subcommands: command.subcommands,
		inlineHint: command.inlineHint,
		getArgumentCompletions: command.getArgumentCompletions,
	}),
);

/** Report retired interactive syntax before command dispatch or prompt processing. */
export function warnRetiredSlashCommand(text: string, ctx: InteractiveModeContext): boolean {
	const parsed = parseBuiltinSlashCommand(text);
	return parsed ? warnRetiredCommand(parsed, ctx) : false;
}

function warnRetiredCommand(parsed: ParsedBuiltinSlashCommand, ctx: InteractiveModeContext): boolean {
	const name = parsed.name.toLowerCase();
	const command = BUILTIN_SLASH_COMMAND_LOOKUP.get(name === "plugin" ? "plugins" : name);
	const replacement = retiredSlashCommandReplacement(name, parsed.args, command?.subcommands);
	if (!replacement) return false;
	ctx.showWarning(t("commands.retired.use", { replacement }));
	return true;
}

/**
 * Execute a builtin slash command when it matches known command syntax.
 *
 * Returns `false` when no builtin matched. Returns `true` when a command consumed
 * the input entirely. Returns a `string` when the command was handled but remaining
 * text should be sent as a prompt.
 */
export async function executeBuiltinSlashCommand(
	text: string,
	runtime: BuiltinSlashCommandRuntime,
): Promise<string | boolean> {
	const parsed = parseBuiltinSlashCommand(text);
	if (!parsed) return false;

	parsed.text = `/${parsed.name.toLowerCase()}${parsed.text.slice(parsed.name.length + 1)}`;
	parsed.name = parsed.name.toLowerCase();
	const command = BUILTIN_SLASH_COMMAND_LOOKUP.get(parsed.name);
	if (warnRetiredCommand(parsed, runtime.ctx)) return true;
	if (!command) return false;
	if (parsed.args.length > 0 && !command.allowArgs) {
		runtime.ctx.showWarning(t("commands.retired.use", { replacement: `/${command.name}` }));
		return true;
	}

	runtime.onAccepted?.(command.name);
	const remaining = await command.handle(parsed, runtime);
	return remaining ?? true;
}

function completeContextSelectorFlags(tail: string, allowConfirm: boolean): AutocompleteItem[] | null {
	const tokens = tail.split(/\s+/);
	const partial = tokens.pop() ?? "";
	const previous = tokens.at(-1);
	const head = tokens.join(" ");
	if (previous === "--source") {
		return ["local", "global"]
			.filter(source => source.startsWith(partial))
			.map(source => ({
				value: `${head} ${source}`,
				label: source,
				description: source === "local" ? "Project context" : "Global context",
			}));
	}
	const options = [
		{ value: "--source", label: "--source", description: "Choose a storage source" },
		...(allowConfirm ? [{ value: "--confirm", label: "--confirm", description: "Review deletion" }] : []),
	];
	return options
		.filter(item => !tokens.includes(item.value) && item.value.startsWith(partial))
		.map(item => ({ ...item, value: `${head} ${item.value}${item.value === "--source" ? " " : ""}` }));
}

/** Complete saved selectors in the project that opened the session. */
export function completeContextArguments(argumentPrefix: string, cwd?: string): AutocompleteItem[] | null {
	const prefix = argumentPrefix.trimStart();
	const firstSpace = prefix.search(/\s/);
	if (firstSpace === -1) {
		const items = [
			...(completeSubcommands(CONTEXT_SUBCOMMANDS, prefix) ?? []),
			...savedContextCompletions(prefix, cwd).map(item => ({ ...item, value: `activate ${item.value}` })),
		];
		return items.length ? items : null;
	}
	const name = prefix.slice(0, firstSpace).toLowerCase();
	const tail = prefix.slice(firstSpace + 1).trimStart();
	const sub = CONTEXT_SUBCOMMANDS.find(value => value.name === name);
	if (!sub) return null;
	let items: AutocompleteItem[] | null;
	if (["activate", "show", "edit", "delete", "link", "validate"].includes(name)) {
		if (/\s/.test(tail)) {
			items = name === "link" ? null : completeContextSelectorFlags(tail, name === "delete");
		} else {
			items = savedContextCompletions(tail, cwd, name === "link");
			if (name === "activate" && "-".startsWith(tail) && tryGetContextService()?.previousContextName)
				items.push({ value: "-", label: "-", description: "Switch to the previous context" });
		}
	} else items = completeSubcommandArguments(sub, tail) ?? null;
	return items?.length ? items.map(item => ({ ...item, value: `${name} ${item.value}` })) : null;
}
