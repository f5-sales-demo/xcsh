import { getXCSHConfigDir } from "@f5-sales-demo/pi-utils";
/**
 * Plugin CLI command handlers.
 *
 * Handles `xcsh plugin <command>` subcommands for plugin lifecycle management.
 */

import * as os from "node:os";
import { createInterface } from "node:readline/promises";
import { APP_NAME, getProjectDir, pathIsWithin } from "@f5-sales-demo/pi-utils";
import { CliUsageError } from "@f5-sales-demo/pi-utils/cli";
import chalk from "chalk";
import { Settings } from "../config/settings";
import { preloadPluginRoots, resolveOrDefaultProjectRegistryPath } from "../discovery/helpers";
import { discoverAndLoadExtensions } from "../extensibility/extensions";
import { PluginManager, parseSettingValue, validateSetting } from "../extensibility/plugins";
import {
	formatMarketplaceRefreshWarning,
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	MarketplaceManager,
	resolvePluginDependencyPlan,
} from "../extensibility/plugins/marketplace/index.js";
import { readInstalledLifecycle } from "../extensibility/plugins/marketplace/runtime";
import type { MarketplacePluginLifecycle } from "../extensibility/plugins/marketplace/types";
import type { ConfigurationReviewer } from "../integrations/setup";
import {
	describeIntegrationSetupNextAction,
	describeSetupPlan,
	executeCatalogPrerequisites,
	executeConfigurationSetup,
	executeInstallAuthorizedSetup,
	executeReviewedSetup,
} from "../integrations/setup";
import type { IntegrationHandle, IntegrationState, IntegrationStatus } from "../integrations/types";
import { theme } from "../modes/theme/theme";
import { personProfileService } from "../person-profile/service";
import { captureNextContextExecution, runWithContextExecution } from "../services/context-execution";
import { contextEnvironment, isF5ContextEnvKey } from "../services/effective-f5-config";
import { ContextError, ContextService } from "../services/xcsh-context";

// =============================================================================
// Types
// =============================================================================

export type PluginAction =
	| "install"
	| "uninstall"
	| "list"
	| "link"
	| "doctor"
	| "features"
	| "config"
	| "enable"
	| "disable"
	| "marketplace"
	| "discover"
	| "upgrade"
	| "status"
	| "setup";

export interface PluginCommandArgs {
	action: PluginAction;
	args: string[];
	flags: {
		json?: boolean;
		fix?: boolean;
		force?: boolean;
		dryRun?: boolean;
		local?: boolean;
		enable?: string;
		disable?: string;
		set?: string;
		scope?: "user" | "project";
		context?: string;
	};
}

// =============================================================================
// Argument Parser
// =============================================================================

const VALID_ACTIONS: PluginAction[] = [
	"install",
	"uninstall",
	"list",
	"link",
	"doctor",
	"features",
	"config",
	"enable",
	"disable",
	"marketplace",
	"discover",
	"upgrade",
	"status",
	"setup",
];

/**
 * Parse plugin subcommand arguments.
 * Returns undefined if not a plugin command.
 */
export function parsePluginArgs(args: string[]): PluginCommandArgs | undefined {
	if (args.length === 0 || args[0] !== "plugin") {
		return undefined;
	}

	if (args.length < 2) {
		return { action: "list", args: [], flags: {} };
	}

	const action = args[1];
	if (!VALID_ACTIONS.includes(action as PluginAction)) {
		console.error(chalk.red(`Unknown plugin command: ${action}`));
		console.error(`Valid commands: ${VALID_ACTIONS.join(", ")}`);
		process.exit(1);
	}

	const result: PluginCommandArgs = {
		action: action as PluginAction,
		args: [],
		flags: {},
	};

	// Parse remaining arguments
	for (let i = 2; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--json") {
			result.flags.json = true;
		} else if (arg === "--fix") {
			result.flags.fix = true;
		} else if (arg === "--force") {
			result.flags.force = true;
		} else if (arg === "--dry-run") {
			result.flags.dryRun = true;
		} else if (arg === "-l" || arg === "--local") {
			result.flags.local = true;
		} else if (arg === "--enable" && i + 1 < args.length) {
			result.flags.enable = args[++i];
		} else if (arg === "--disable" && i + 1 < args.length) {
			result.flags.disable = args[++i];
		} else if (arg === "--set" && i + 1 < args.length) {
			result.flags.set = args[++i];
		} else if (arg === "--scope" && i + 1 < args.length && !args[i + 1].startsWith("-")) {
			const s = args[++i];
			if (s === "user" || s === "project") {
				result.flags.scope = s;
			} else {
				console.error(chalk.red(`Invalid --scope value: "${s}". Must be "user" or "project".`));
				process.exit(1);
			}
		} else if (arg === "--scope") {
			// --scope with no value following
			console.error(chalk.red(`--scope requires a value: "user" or "project".`));
			process.exit(1);
		} else if (arg === "--context" && i + 1 < args.length && !args[i + 1].startsWith("-")) {
			result.flags.context = args[++i];
		} else if (arg === "--context") {
			console.error(chalk.red("--context requires a saved context name."));
			process.exit(1);
		} else if (!arg.startsWith("-")) {
			result.args.push(arg);
		}
	}

	return result;
}

import { classifyInstallTarget } from "./classify-install-target";

export { classifyInstallTarget } from "./classify-install-target";

// =============================================================================
// Command Handlers
// =============================================================================

/**
 * Run a plugin command.
 */
export async function runPluginCommand(cmd: PluginCommandArgs): Promise<void> {
	const manager = new PluginManager();
	if (cmd.flags.context && cmd.action !== "status" && cmd.action !== "setup")
		throw new CliUsageError("plugin --context is supported only for integration status or setup");

	switch (cmd.action) {
		case "install":
			await handleInstall(manager, cmd.args, cmd.flags);
			break;
		case "uninstall":
			await handleUninstall(manager, cmd.args, cmd.flags);
			break;
		case "list":
			await handleList(manager, cmd.flags);
			break;
		case "link":
			await handleLink(manager, cmd.args, cmd.flags);
			break;
		case "doctor":
			await handleDoctor(manager, cmd.flags);
			break;
		case "features":
			await handleFeatures(manager, cmd.args, cmd.flags);
			break;
		case "config":
			await handleConfig(manager, cmd.args, cmd.flags);
			break;
		case "enable":
			await handleEnable(manager, cmd.args, cmd.flags);
			break;
		case "disable":
			await handleDisable(manager, cmd.args, cmd.flags);
			break;
		case "marketplace":
			await handleMarketplace(cmd.args, cmd.flags);
			break;
		case "discover":
			await handleDiscover(cmd.args, cmd.flags);
			break;
		case "upgrade":
			await handleUpgrade(cmd.args, cmd.flags);
			break;
		case "status":
			await handleIntegrationStatus(cmd.args, cmd.flags);
			break;
		case "setup":
			await handleIntegrationSetup(cmd.args, cmd.flags);
			break;
	}
}

export async function loadIntegrationHandles(
	home: string = os.homedir(),
	cwd: string = process.cwd(),
	installPath?: string,
): Promise<IntegrationHandle<unknown>[]> {
	await preloadPluginRoots(home, cwd);
	const loaded = await discoverAndLoadExtensions([], cwd, undefined, [], home);
	const matchesPath = (candidate: string) => !installPath || pathIsWithin(installPath, candidate);
	const errors = loaded.errors.filter(error => matchesPath(error.path));
	if (errors.length) {
		const details = errors.map(({ path, error }) => `${path}: ${error}`).join("\n");
		throw new Error(`Unable to load ${errors.length} plugin extension(s):\n${details}`);
	}
	return loaded.extensions
		.filter(extension => matchesPath(extension.resolvedPath))
		.flatMap(extension => [...extension.integrations.values()]);
}

function matchesIntegration(handle: IntegrationHandle<unknown>, target: string): boolean {
	const pluginName = target.split("@")[0];
	return handle.id === target || handle.plugin === target || handle.plugin?.split("@")[0] === pluginName;
}

export { describeIntegrationSetupNextAction } from "../integrations/setup";

export function selectSetupIntegration(
	handles: readonly IntegrationHandle<unknown>[],
	target: string,
): IntegrationHandle<unknown> {
	const matches = handles.filter(handle => matchesIntegration(handle, target));
	if (!matches.length) throw new Error(`No enabled integration is registered for ${target}`);
	const setupMatches = matches.filter(handle => handle.setupPlan !== undefined);
	if (!setupMatches.length) throw new Error(`No setup plan is registered for ${target}`);
	if (setupMatches.length > 1)
		throw new Error(`Plugin ${target} registers multiple setup plans; use an integration id`);
	return setupMatches[0];
}

export async function withPluginContext<T>(name: string | undefined, run: () => Promise<T>): Promise<T> {
	let environment: Record<string, string>;
	try {
		await Settings.init({ cwd: getProjectDir() });
		const service = ContextService.initialized ? ContextService.instance : ContextService.init(getXCSHConfigDir());
		const context = await service.activateSavedSelection(getProjectDir(), name);
		if (!context) return run();
		environment = contextEnvironment(context);
	} catch (error) {
		if (error instanceof ContextError) throw new CliUsageError(error.message);
		throw error;
	}
	const previous = new Map<string, string | undefined>();
	for (const key of new Set([...Object.keys(process.env).filter(isF5ContextEnvKey), ...Object.keys(environment)])) {
		previous.set(key, process.env[key]);
		if (isF5ContextEnvKey(key)) {
			if (environment[key] === undefined) delete process.env[key];
			else process.env[key] = environment[key];
		} else if (process.env[key] === undefined && environment[key] !== undefined) process.env[key] = environment[key];
	}
	try {
		return await runWithContextExecution(captureNextContextExecution(Settings.instance), run);
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/** A direct scope request must never fall through to the other installed copy. */
async function resolveScopedIntegration(target: string, scope: "user" | "project") {
	const manager = await makeMarketplaceManager();
	const entries = (await manager.listInstalledPlugins()).filter(
		entry =>
			entry.scope === scope && (entry.id === target || (!target.includes("@") && entry.id.split("@")[0] === target)),
	);
	if (entries.length !== 1)
		throw new CliUsageError(`Select one installed plugin in ${scope} scope by its full identifier.`);
	const summary = entries[0];
	if (summary.shadowedBy || summary.effectiveEnabled === false || !summary.entries[0])
		throw new CliUsageError(`Plugin ${summary.id} in ${scope} scope is disabled or shadowed. Select an active copy.`);
	const lifecycle = await readInstalledLifecycle(summary);
	return { id: summary.id, version: summary.entries[0].version, path: summary.entries[0].installPath, lifecycle };
}

function writeIntegrationReadiness(target: string, status: Pick<IntegrationStatus, "state" | "reason" | "guidance">) {
	process.stdout.write(`${target}: ${status.state}${status.reason ? ` (${status.reason})` : ""}\n`);
	if (status.guidance) process.stdout.write(`  ${status.guidance}\n`);
}

async function handleIntegrationStatus(
	args: string[],
	flags: { json?: boolean; context?: string; scope?: "user" | "project" },
): Promise<void> {
	if (args.length > 1 || (flags.scope && !args[0]))
		throw new Error(`Usage: ${APP_NAME} plugin status [plugin] [--context <selector>] [--scope <scope>] [--json]`);
	const scoped = flags.scope ? await resolveScopedIntegration(args[0], flags.scope) : undefined;
	const handles = await loadIntegrationHandles(undefined, undefined, scoped?.path);
	const selected = args[0] ? handles.filter(handle => matchesIntegration(handle, args[0])) : handles;
	if (args[0] && !selected.length) throw new Error(`No enabled integration is registered for ${args[0]}`);
	await withPluginContext(flags.context, async () => {
		const statuses = await Promise.all(
			selected.map(async handle => {
				const { value: _, ...status } = await handle.get();
				return {
					...status,
					nextAction: status.state === "setup_required" ? describeIntegrationSetupNextAction(handle) : undefined,
				};
			}),
		);
		if (flags.json) {
			process.stdout.write(`${JSON.stringify({ integrations: statuses })}\n`);
			return;
		}
		if (!statuses.length) {
			process.stdout.write("No enabled plugin integrations are registered.\n");
			return;
		}
		for (const status of statuses) {
			writeIntegrationReadiness(status.plugin ?? status.id, status);
			if (status.nextAction) process.stdout.write(`  next: ${status.nextAction}\n`);
		}
	});
}

export function shouldSkipIntegrationSetup(state: IntegrationState, force = false, hasConfiguration = false): boolean {
	return state === "ready" && !force && !hasConfiguration;
}

export async function reviewAndExecuteIntegrationSetup(
	handle: IntegrationHandle<unknown>,
	options: { force?: boolean; reviewConfiguration?: ConfigurationReviewer } = {},
) {
	if (!handle.setupPlan) throw new Error(`Integration ${handle.id} does not declare setup`);
	const current = await handle.get();
	if (handle.prepareConfiguration && !options.force && current.state !== "ready" && current.state !== "setup_required")
		throw new Error(
			`Integration ${handle.id} authentication could not be verified (${current.reason ?? current.state}); retry readiness before configuration setup.`,
		);
	if (shouldSkipIntegrationSetup(current.state, options.force)) {
		if (options.reviewConfiguration) await executeConfigurationSetup(handle, options.reviewConfiguration);
		else await reviewIntegrationConfiguration(handle);
		if (handle.setupPlan.profileFields.length) await personProfileService.reconcileFromCollectors();
		return handle.get();
	}
	const plan = handle.prepareSetup ? await handle.prepareSetup(undefined, { force: options.force }) : handle.setupPlan;
	if (plan.guidedAction?.kind === "context_wizard")
		throw new Error(
			`Plugin ${handle.plugin ?? handle.id} setup requires interactive xcsh; run /plugins setup ${handle.plugin ?? handle.id} in the xcsh TUI.`,
		);
	if (plan.steps.length) {
		process.stdout.write(`${describeSetupPlan(handle)}\n`);
		const prompt = createInterface({ input: process.stdin, output: process.stdout });
		try {
			const answer = await prompt.question('Type "setup" to run this exact plan: ');
			if (answer !== "setup") throw new Error("Plugin setup cancelled");
		} finally {
			prompt.close();
		}
	}
	const result = await executeReviewedSetup(handle, plan);
	if (result.state === "ready") {
		if (options.reviewConfiguration) await executeConfigurationSetup(handle, options.reviewConfiguration);
		else await reviewIntegrationConfiguration(handle);
	}
	await personProfileService.reconcileFromCollectors(undefined, 0);
	return handle.get();
}

async function reviewIntegrationConfiguration(handle: IntegrationHandle<unknown>) {
	await executeConfigurationSetup(handle, async plan => {
		process.stdout.write(`${plan.title}\n${plan.summary.join("\n")}\n`);
		const prompt = createInterface({ input: process.stdin, output: process.stdout });
		try {
			const answers: Record<string, string> = {};
			for (const question of plan.questions) {
				const choices = question.options ? ` (${question.options.join(", ")})` : "";
				const answer = await prompt.question(`${question.prompt}${choices} [${question.defaultValue ?? ""}]: `);
				answers[question.id] = answer || question.defaultValue || "";
			}
			await plan.validate(answers);
			process.stdout.write(`${JSON.stringify(answers, null, 2)}\n`);
			return (await prompt.question('Type "save" to apply this private configuration: ')) === "save"
				? answers
				: undefined;
		} finally {
			prompt.close();
		}
	});
}

async function handleIntegrationSetup(
	args: string[],
	flags: { json?: boolean; context?: string; force?: boolean; scope?: "user" | "project" },
): Promise<void> {
	if (flags.json) throw new CliUsageError("plugin setup is human-only and does not accept --json");
	if (args.length !== 1)
		throw new CliUsageError(`Usage: ${APP_NAME} plugin setup <plugin> [--context <selector>] [--force]`);
	const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
	if (!interactive && (!flags.scope || flags.force))
		throw new CliUsageError("Plugin setup requires an interactive terminal");
	try {
		const scoped = flags.scope ? await resolveScopedIntegration(args[0], flags.scope) : undefined;
		const readiness = scoped?.lifecycle?.readiness;
		let prerequisiteLifecycle: MarketplacePluginLifecycle | undefined;
		if (!interactive) {
			if (!scoped?.lifecycle?.setupEffects?.some(effect => effect.unattended))
				throw new Error("Plugin setup requires an interactive terminal");
			const [plugin, marketplace] = scoped.id.split("@");
			const catalog = await (await makeMarketplaceManager()).getPluginInfo(plugin, marketplace);
			if (
				catalog?.version !== scoped.version ||
				JSON.stringify(catalog.lifecycle) !== JSON.stringify(scoped.lifecycle)
			)
				throw new Error(
					"Installed prerequisites differ from the catalog. Review plugin setup in an interactive terminal.",
				);
			prerequisiteLifecycle = catalog.lifecycle;
		}
		const handles = await loadIntegrationHandles(undefined, undefined, scoped?.path);
		await withPluginContext(flags.context, async () => {
			const handle = selectSetupIntegration(handles, readiness?.kind === "integration" ? readiness.id : args[0]);
			if (prerequisiteLifecycle) {
				const result = await executeCatalogPrerequisites(handle, prerequisiteLifecycle);
				writeIntegrationReadiness(handle.plugin ?? handle.id, result);
				if (result.state === "setup_required")
					process.stdout.write(
						`Continue in a terminal with ${APP_NAME} plugin setup ${scoped!.id} --scope ${flags.scope}\n`,
					);
				return;
			}
			if (readiness?.kind === "integration" && readiness.action === "verify") {
				const result = await handle.get();
				process.stdout.write(
					`${handle.plugin ?? handle.id}: ${result.state}${result.reason ? ` (${result.reason})` : ""}\n`,
				);
				return;
			}
			const current = await handle.get();
			if (shouldSkipIntegrationSetup(current.state, flags.force, Boolean(handle.prepareConfiguration))) {
				if (handle.setupPlan?.profileFields.length) await personProfileService.reconcileFromCollectors();
				process.stdout.write(`${handle.plugin ?? handle.id}: ready (setup is not required)\n`);
				if (current.guidance) process.stdout.write(`  ${current.guidance}\n`);
				return;
			}
			const result = await reviewAndExecuteIntegrationSetup(handle, { force: flags.force });
			writeIntegrationReadiness(handle.plugin ?? handle.id, result);
		});
	} catch (error) {
		throw new CliUsageError(error instanceof Error ? error.message : "Plugin setup failed");
	}
}

/** Direct terminal installs may consume only the root plugin's declared setup authorization. */
export function shouldContinueInstallAuthorizedSetup(options: {
	direct: boolean;
	json?: boolean;
	inputTTY: boolean;
	outputTTY: boolean;
	lifecycle: Pick<MarketplacePluginLifecycle, "setupRequired" | "setupAuthorization" | "readiness">;
	handleCount: number;
}): boolean {
	const verifyOnly =
		options.lifecycle.readiness?.kind === "integration" && options.lifecycle.readiness.action === "verify";
	return (
		options.direct &&
		!options.json &&
		options.inputTTY &&
		options.outputTTY &&
		options.lifecycle.setupRequired &&
		options.lifecycle.setupAuthorization === "install" &&
		!verifyOnly &&
		options.handleCount > 0
	);
}

async function reportMarketplaceInstallation(
	plugin: string,
	marketplace: string,
	entry: {
		version: string;
		scope: string;
		setupRequired: boolean;
		setupAuthorization?: "separate" | "install";
		installPath: string;
		readiness?: MarketplacePluginLifecycle["readiness"];
		catalogLifecycle?: MarketplacePluginLifecycle;
	},
	flags: { json?: boolean; scope?: "user" | "project" },
	dependencyPlan: ReturnType<typeof resolvePluginDependencyPlan>,
	direct: boolean,
): Promise<void> {
	const interactive = direct && !flags.json && process.stdin.isTTY && process.stdout.isTTY;
	let handles: IntegrationHandle<unknown>[] = [];
	let setupFailure: string | undefined;
	try {
		const active = (await (await makeMarketplaceManager()).listInstalledPlugins()).some(
			item =>
				item.id === `${plugin}@${marketplace}` &&
				item.scope === entry.scope &&
				!item.shadowedBy &&
				item.effectiveEnabled !== false &&
				item.entries[0]?.installPath === entry.installPath,
		);
		if (active)
			handles = (await loadIntegrationHandles(undefined, undefined, entry.installPath)).filter(handle =>
				matchesIntegration(handle, plugin),
			);
	} catch (error) {
		// The registry write already succeeded; keep the setup failure separate.
		if (!interactive && entry.setupRequired && entry.setupAuthorization === "install") throw error;
		if (interactive && entry.setupRequired && entry.setupAuthorization === "install")
			setupFailure = error instanceof Error ? error.message : "Integration loading failed";
	}
	let installSetup: Awaited<ReturnType<typeof executeInstallAuthorizedSetup>>;
	if (
		!setupFailure &&
		shouldContinueInstallAuthorizedSetup({
			direct,
			json: flags.json,
			inputTTY: Boolean(process.stdin.isTTY),
			outputTTY: Boolean(process.stdout.isTTY),
			lifecycle: entry,
			handleCount: handles.length,
		})
	) {
		try {
			installSetup = await executeInstallAuthorizedSetup({
				plugin,
				lifecycle: entry,
				trigger: "direct-install",
				handles,
				review: async handle => {
					process.stdout.write(`${describeSetupPlan(handle)}\n`);
				},
			});
		} catch (error) {
			setupFailure = error instanceof Error ? error.message : "Integration setup failed";
		}
	} else if (
		!setupFailure &&
		!interactive &&
		direct &&
		flags.scope &&
		!flags.json &&
		entry.catalogLifecycle?.setupAuthorization === "install" &&
		entry.catalogLifecycle.setupEffects?.some(
			effect => effect.unattended && (!effect.platform || effect.platform === process.platform),
		)
	) {
		const readiness = entry.catalogLifecycle.readiness;
		const handle = readiness?.kind === "integration" && handles.find(candidate => candidate.id === readiness.id);
		if (handle) {
			try {
				await executeCatalogPrerequisites(handle, entry.catalogLifecycle);
			} catch (error) {
				setupFailure = error instanceof Error ? error.message : "Prerequisite installation failed";
			}
		}
	}
	if (setupFailure) {
		process.stdout.write(`${theme.status.success} Installed ${plugin} from ${marketplace} (${entry.version})\n`);
		process.stdout.write(
			`Dependency plan: ${dependencyPlan.map(item => `${item.pluginId}@${item.version}`).join(" -> ")}\n`,
		);
		process.stderr.write(`Setup incomplete: ${setupFailure}\n`);
		process.stderr.write(`Next: ${APP_NAME} plugin setup ${plugin}@${marketplace} --scope ${entry.scope}\n`);
		return;
	}
	if (installSetup) await personProfileService.reconcileFromCollectors(undefined, 0);
	const statuses = await Promise.all(
		handles.map(async handle => {
			const { value: _, ...status } = await handle.get();
			return status;
		}),
	);
	const setupHandles = handles.filter(handle => handle.setupPlan !== undefined);
	const setupHandle =
		entry.readiness?.kind === "integration"
			? setupHandles.find(handle => entry.readiness?.kind === "integration" && handle.id === entry.readiness.id)
			: setupHandles.length === 1
				? setupHandles[0]
				: undefined;
	const setupStatus = setupHandle ? statuses.find(status => status.id === setupHandle.id) : undefined;
	const target = `${plugin}@${marketplace} --scope ${entry.scope}`;
	const verifyOnly = entry.readiness?.kind === "integration" && entry.readiness.action === "verify";
	const needsProbe = verifyOnly || setupStatus?.reason === "network" || setupStatus?.state === "rate_limited";
	const nextAction =
		entry.setupRequired && setupStatus?.state !== "ready"
			? needsProbe
				? `${APP_NAME} plugin status ${target}`
				: setupHandle?.setupPlan?.guidedAction
					? describeIntegrationSetupNextAction(setupHandle)
					: `${APP_NAME} plugin setup ${entry.readiness ? target : plugin}`
			: undefined;
	if (!interactive) {
		const result = {
			installation: { state: "installed", plugin, marketplace, version: entry.version, scope: entry.scope },
			dependencyPlan,
			readiness: { integrations: statuses },
			...(nextAction ? { nextAction } : {}),
		};
		if (flags.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		else {
			process.stdout.write(`${theme.status.success} Installed ${plugin} from ${marketplace} (${entry.version})\n`);
			process.stdout.write(
				`  Dependency plan: ${dependencyPlan.map(item => `${item.pluginId}@${item.version}`).join(" -> ")}\n`,
			);
			for (const status of statuses) writeIntegrationReadiness(`  ${status.id}`, status);
			if (nextAction) process.stdout.write(`  next: ${nextAction}\n`);
		}
		return;
	}
	process.stdout.write(`${theme.status.success} Installed ${plugin} from ${marketplace} (${entry.version})\n`);
	process.stdout.write(
		`Dependency plan: ${dependencyPlan.map(item => `${item.pluginId}@${item.version}`).join(" -> ")}\n`,
	);
	if (installSetup) {
		writeIntegrationReadiness(plugin, installSetup);
		if (nextAction) process.stdout.write(`  next: ${nextAction}\n`);
		return;
	}
	if (
		!setupHandle ||
		setupStatus?.state === "ready" ||
		(entry.readiness?.kind === "integration" && entry.readiness.action === "verify") ||
		setupStatus?.reason === "network" ||
		setupStatus?.reason === "permission_denied" ||
		setupStatus?.reason === "unsupported_host"
	)
		return;
	try {
		const result = await reviewAndExecuteIntegrationSetup(setupHandle);
		writeIntegrationReadiness(plugin, result);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.stderr.write(`Next: ${APP_NAME} plugin setup ${plugin}\n`);
	}
}

// =============================================================================
// Marketplace Handlers
// =============================================================================

async function makeMarketplaceManager(): Promise<MarketplaceManager> {
	return new MarketplaceManager({
		marketplacesRegistryPath: getMarketplacesRegistryPath(),
		installedRegistryPath: getInstalledPluginsRegistryPath(),
		projectInstalledRegistryPath: await resolveOrDefaultProjectRegistryPath(getProjectDir()),
		marketplacesCacheDir: getMarketplacesCacheDir(),
		pluginsCacheDir: getPluginsCacheDir(),
	});
}

async function handleMarketplace(args: string[], _flags: PluginCommandArgs["flags"]): Promise<void> {
	const subcommand = args[0] ?? "list";
	const manager = await makeMarketplaceManager();

	switch (subcommand) {
		case "add": {
			const source = args[1];
			if (!source) {
				console.error(chalk.red(`Usage: ${APP_NAME} plugin marketplace add <source>`));
				process.exit(1);
			}
			try {
				await manager.addMarketplace(source);
				console.log(chalk.green(`${theme.status.success} Added marketplace: ${source}`));
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to add marketplace: ${err}`));
				process.exit(1);
			}
			break;
		}
		case "remove":
		case "rm": {
			const name = args[1];
			if (!name) {
				console.error(chalk.red(`Usage: ${APP_NAME} plugin marketplace remove <name>`));
				process.exit(1);
			}
			try {
				await manager.removeMarketplace(name);
				console.log(chalk.green(`${theme.status.success} Removed marketplace: ${name}`));
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to remove marketplace: ${err}`));
				process.exit(1);
			}
			break;
		}
		case "update": {
			try {
				const name = args[1];
				if (name) {
					await manager.updateMarketplace(name);
					console.log(chalk.green(`${theme.status.success} Updated marketplace: ${name}`));
				} else {
					const result = await manager.refreshMarketplaces();
					const warning = formatMarketplaceRefreshWarning(result);
					if (warning) console.error(chalk.yellow(warning));
					console.log(chalk.green(`${theme.status.success} Updated ${result.successful.length} marketplace(s)`));
				}
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to update marketplace: ${err}`));
				process.exit(1);
			}
			break;
		}
		case "enable":
		case "disable": {
			const name = args[1];
			if (!name) {
				console.error(chalk.red(`Usage: ${APP_NAME} plugin marketplace ${subcommand} <name>`));
				process.exit(1);
			}
			try {
				await manager.setMarketplaceEnabled(name, subcommand === "enable");
				console.log(
					chalk.green(
						`${theme.status.success} ${subcommand === "enable" ? "Enabled" : "Disabled"} marketplace: ${name}`,
					),
				);
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to ${subcommand} marketplace: ${err}`));
				process.exit(1);
			}
			break;
		}
		default: {
			if (subcommand !== "list") {
				console.error(chalk.red(`Unknown marketplace subcommand: ${subcommand}`));
				console.error(chalk.dim("Valid subcommands: add, remove, update, enable, disable, list"));
				process.exit(1);
			}
			try {
				const marketplaces = await manager.listMarketplaces();
				if (marketplaces.length === 0) {
					console.log(chalk.dim("No marketplaces configured"));
					console.log(chalk.dim(`\nAdd one with: ${APP_NAME} plugin marketplace add <source>`));
					return;
				}
				console.log(chalk.bold("Configured Marketplaces:\n"));
				for (const mp of marketplaces) {
					const state = mp.enabled ? chalk.green("enabled") : chalk.yellow("disabled");
					const kind = mp.builtIn ? chalk.dim("built-in") : chalk.dim("custom");
					console.log(`  ${chalk.cyan(mp.name)}  ${state}  ${kind}  ${chalk.dim(mp.sourceUri)}`);
				}
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to list marketplaces: ${err}`));
				process.exit(1);
			}
			break;
		}
	}
}

async function handleDiscover(args: string[], _flags: PluginCommandArgs["flags"]): Promise<void> {
	const marketplace = args[0];
	const manager = await makeMarketplaceManager();
	try {
		const refresh = await manager.refreshMarketplaces(marketplace ? [marketplace] : undefined);
		const warning = formatMarketplaceRefreshWarning(refresh);
		if (warning) console.error(chalk.yellow(warning));
		const plugins = await manager.listAvailablePlugins(marketplace);

		if (plugins.length === 0) {
			console.log(chalk.dim(marketplace ? `No plugins found in ${marketplace}` : "No plugins available"));
			return;
		}

		console.log(chalk.bold(`Available Plugins${marketplace ? ` (${marketplace})` : ""}:\n`));
		for (const plugin of plugins) {
			console.log(`  ${chalk.cyan(plugin.name)}${plugin.version ? `@${plugin.version}` : ""}`);
			if (plugin.description) {
				console.log(chalk.dim(`    ${plugin.description}`));
			}
		}
	} catch (err) {
		console.error(chalk.red(`${theme.status.error} Failed to discover plugins: ${err}`));
		process.exit(1);
	}
}

async function handleUpgrade(args: string[], flags: PluginCommandArgs["flags"]): Promise<void> {
	const manager = await makeMarketplaceManager();
	const pluginId = args[0];
	try {
		if (flags.dryRun) {
			const installed = pluginId
				? (await manager.listInstalledPlugins()).filter(entry => entry.id === pluginId)
				: [];
			if (pluginId && installed.length === 0) {
				throw new Error(`Plugin "${pluginId}" is not installed`);
			}
			if (pluginId && flags.scope && !installed.some(entry => entry.scope === flags.scope)) {
				throw new Error(`Plugin "${pluginId}" is not installed in ${flags.scope} scope`);
			}

			const available = await manager.previewPluginUpdates();
			const updates = available.filter(
				update =>
					(pluginId === undefined || update.pluginId === pluginId) &&
					(flags.scope === undefined || update.scope === flags.scope),
			);
			const marketplaces = [
				...new Set(updates.map(update => update.pluginId.slice(update.pluginId.lastIndexOf("@") + 1))),
			];
			const dependencyPreview = await manager.previewMarketplacePlugins(marketplaces);
			const plannedUpdates = updates.map(update => {
				const separator = update.pluginId.lastIndexOf("@");
				const name = update.pluginId.slice(0, separator);
				const marketplace = update.pluginId.slice(separator + 1);
				return {
					...update,
					dependencyPlan: resolvePluginDependencyPlan(
						{
							name: marketplace,
							owner: { name: marketplace },
							plugins: dependencyPreview.plugins
								.filter(item => item.marketplace === marketplace)
								.map(item => item.plugin),
						},
						name,
						update.scope,
					),
				};
			});
			if (flags.json) {
				process.stdout.write(`${JSON.stringify({ dryRun: true, updates: plannedUpdates }, null, 2)}\n`);
			} else if (updates.length === 0) {
				process.stdout.write(
					`${pluginId ? `${pluginId} is up to date.` : "All marketplace plugins are up to date."}\n`,
				);
			} else {
				for (const update of plannedUpdates) {
					process.stdout.write(
						`${chalk.dim(
							`[dry-run] Would upgrade ${update.pluginId} (${update.scope}): ${update.from} -> ${update.to}`,
						)}\n`,
					);
					process.stdout.write(
						`${chalk.dim(`  Dependency plan: ${update.dependencyPlan.map(item => `${item.pluginId}@${item.version}`).join(" -> ")}`)}\n`,
					);
				}
			}
			return;
		}

		const refresh = await manager.refreshMarketplaces();
		const refreshWarning = formatMarketplaceRefreshWarning(refresh);
		if (refreshWarning) console.error(chalk.yellow(refreshWarning));

		if (pluginId) {
			if (flags.scope) {
				const result = await manager.upgradePlugin(pluginId, flags.scope);
				console.log(chalk.green(`Upgraded ${pluginId} (${flags.scope}) to ${result.version}`));
			} else {
				const entries = await manager.upgradePluginAcrossScopes(pluginId);
				for (const entry of entries) {
					console.log(chalk.green(`Upgraded ${pluginId} (${entry.scope}) to ${entry.version}`));
				}
			}
		} else {
			if (flags.scope) {
				console.error(
					chalk.yellow(
						`Warning: --scope is ignored when upgrading all plugins. Use 'xcsh plugin upgrade <id> --scope ${flags.scope}' to target a specific plugin and scope.`,
					),
				);
			}
			const results = await manager.upgradeAllPlugins();
			if (results.length === 0) {
				console.log("All marketplace plugins are up to date.");
			} else {
				for (const r of results) {
					console.log(chalk.green(`  ${r.pluginId} (${r.scope}): ${r.from} -> ${r.to}`));
				}
			}
		}
	} catch (err) {
		console.error(chalk.red(`Failed to upgrade: ${err}`));
		process.exit(1);
	}
}

async function handleInstall(
	manager: PluginManager,
	packages: string[],
	flags: { json?: boolean; force?: boolean; dryRun?: boolean; scope?: "user" | "project" },
): Promise<void> {
	if (packages.length === 0) {
		console.error(chalk.red(`Usage: ${APP_NAME} plugin install <package[@version]>[features] ...`));
		console.error(chalk.dim("Examples:"));
		console.error(chalk.dim(`  ${APP_NAME} plugin install @f5-sales-demo/exa`));
		console.error(chalk.dim(`  ${APP_NAME} plugin install name@marketplace`));
		process.exit(1);
	}

	// Build classification inputs: known marketplace names, plus a catalog index
	// (plugin name -> marketplaces that publish it) so a bare name resolves to the
	// marketplace plugin instead of a same-named public npm package.
	const mktMgr = await makeMarketplaceManager();
	const marketplaces = await mktMgr.listMarketplaces();
	const knownMarketplaces = new Set(marketplaces.map(m => m.name));
	const qualifiedNames = packages.flatMap(spec => {
		const target = classifyInstallTarget(spec, knownMarketplaces);
		return target.type === "marketplace" ? [target.marketplace] : [];
	});
	// Qualified requests already identify their catalogs. Bare or mixed requests
	// still need complete discovery to retain marketplace/npm ambiguity handling.
	const selectedNames = qualifiedNames.length === packages.length ? [...new Set(qualifiedNames)] : undefined;
	const preview = flags.dryRun ? await mktMgr.previewMarketplacePlugins(selectedNames) : undefined;
	const refresh = preview ?? (await mktMgr.refreshMarketplaces(selectedNames));
	const refreshWarning = formatMarketplaceRefreshWarning(refresh);
	if (refreshWarning) console.error(chalk.yellow(refreshWarning));
	const catalogIndex = new Map<string, string[]>();
	const listings = preview
		? preview.plugins
		: await Promise.all(
				marketplaces
					.filter(mp => !selectedNames || selectedNames.includes(mp.name))
					.map(async mp => {
						const plugins = await mktMgr.listAvailablePlugins(mp.name).catch(() => []);
						return plugins.map(plugin => ({ marketplace: mp.name, plugin }));
					}),
			).then(groups => groups.flat());
	for (const { marketplace, plugin } of listings) {
		const sources = catalogIndex.get(plugin.name) ?? [];
		if (!sources.includes(marketplace)) sources.push(marketplace);
		catalogIndex.set(plugin.name, sources);
	}

	for (const spec of packages) {
		const target = classifyInstallTarget(spec, knownMarketplaces, catalogIndex);

		if (target.type === "ambiguous") {
			console.error(
				chalk.red(
					`${theme.status.error} "${target.name}" is published by multiple marketplaces: ${target.marketplaces.join(", ")}.`,
				),
			);
			console.error(chalk.dim(`Disambiguate with ${target.name}@<marketplace>.`));
			process.exit(1);
		}

		if (target.type === "marketplace") {
			const catalogEntry = listings.find(
				item => item.marketplace === target.marketplace && item.plugin.name === target.name,
			)?.plugin;
			const scope = flags.scope ?? "user";
			const dependencyPlan = resolvePluginDependencyPlan(
				{
					name: target.marketplace,
					owner: { name: target.marketplace },
					plugins: listings.filter(item => item.marketplace === target.marketplace).map(item => item.plugin),
				},
				target.name,
				scope,
			);
			if (flags.dryRun) {
				const preview = {
					action: "install",
					target: `${target.name}@${target.marketplace}`,
					scope,
					dryRun: true,
					dependencyPlan,
				};
				if (flags.json) console.log(JSON.stringify(preview, null, 2));
				else {
					console.log(chalk.dim(`[dry-run] Would install ${preview.target} (${preview.scope})`));
					console.log(
						chalk.dim(
							`  Dependency plan: ${dependencyPlan.map(item => `${item.pluginId}@${item.version}`).join(" -> ")}`,
						),
					);
				}
				continue;
			}
			try {
				const entry = await mktMgr.installPlugin(target.name, target.marketplace, {
					force: flags.force,
					scope: flags.scope,
					validateCatalog: current => {
						const next = current.plugins.find(item => item.name === target.name);
						if (
							JSON.stringify(next) !== JSON.stringify(catalogEntry) ||
							JSON.stringify(resolvePluginDependencyPlan(current, target.name, scope)) !==
								JSON.stringify(dependencyPlan)
						)
							throw new Error(
								"The selected plugin or its dependency plan changed. Review the current catalog and retry.",
							);
					},
				});
				await reportMarketplaceInstallation(
					target.name,
					target.marketplace,
					{
						...entry,
						setupRequired: catalogEntry?.lifecycle.setupRequired ?? false,
						setupAuthorization: catalogEntry?.lifecycle.setupAuthorization,
						readiness: catalogEntry?.lifecycle.readiness,
						catalogLifecycle: catalogEntry?.lifecycle,
					},
					flags,
					dependencyPlan,
					packages.length === 1,
				);
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to install ${spec}: ${err}`));
				process.exit(1);
			}
			continue;
		}

		// --scope only applies to marketplace installs; warn when it would be silently no-op'd for npm.
		if (flags.scope) {
			console.error(
				chalk.yellow(
					`Warning: --scope is only supported for marketplace installs (name@marketplace). Ignoring for ${spec}.`,
				),
			);
		}

		// npm path
		try {
			const result = await manager.install(spec, { force: flags.force, dryRun: flags.dryRun });

			if (flags.json) {
				console.log(JSON.stringify(result, null, 2));
			} else {
				if (flags.dryRun) {
					console.log(chalk.dim(`[dry-run] Would install ${spec}`));
				} else {
					console.log(chalk.green(`${theme.status.success} Installed ${result.name}@${result.version}`));
					if (result.enabledFeatures && result.enabledFeatures.length > 0) {
						console.log(chalk.dim(`  Features: ${result.enabledFeatures.join(", ")}`));
					}
					if (result.manifest.description) {
						console.log(chalk.dim(`  ${result.manifest.description}`));
					}
				}
			}
		} catch (err) {
			console.error(chalk.red(`${theme.status.error} Failed to install ${spec}: ${err}`));
			process.exit(1);
		}
	}
}

async function handleUninstall(
	manager: PluginManager,
	packages: string[],
	flags: { json?: boolean; dryRun?: boolean; scope?: "user" | "project" },
): Promise<void> {
	if (packages.length === 0) {
		console.error(chalk.red(`Usage: ${APP_NAME} plugin uninstall <package> ...`));
		process.exit(1);
	}

	// For uninstall, check the installed plugins registry directly.
	// This works even if the marketplace entry was later removed from marketplaces.json.
	const mktMgr = await makeMarketplaceManager();
	const installedPlugins = new Set((await mktMgr.listInstalledPlugins()).map(p => p.id));
	const knownMarketplaces = new Set((await mktMgr.listMarketplaces()).map(marketplace => marketplace.name));

	for (const name of packages) {
		const target = classifyInstallTarget(name, knownMarketplaces);
		if (installedPlugins.has(name) || target.type === "marketplace") {
			// Exact match against installed marketplace plugin IDs (name@marketplace)
			try {
				if (flags.dryRun) {
					const preview = await mktMgr.previewUninstallPlugin(name, flags.scope);
					if (flags.json) {
						console.log(
							JSON.stringify(
								{
									action: "uninstall",
									target: preview.pluginId,
									scope: preview.scope,
									dryRun: true,
									installPaths: preview.installPaths,
								},
								null,
								2,
							),
						);
					} else {
						console.log(chalk.dim(`[dry-run] Would uninstall ${preview.pluginId} (${preview.scope})`));
					}
					continue;
				}
				await mktMgr.uninstallPlugin(name, flags.scope);
				if (flags.json) console.log(JSON.stringify({ uninstalled: name }));
				else console.log(chalk.green(`${theme.status.success} Uninstalled ${name}`));
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to uninstall ${name}: ${err}`));
				process.exit(1);
			}
			continue;
		}

		// npm path
		try {
			await manager.uninstall(name);
			if (flags.json) {
				console.log(JSON.stringify({ uninstalled: name }));
			} else {
				console.log(chalk.green(`${theme.status.success} Uninstalled ${name}`));
			}
		} catch (err) {
			console.error(chalk.red(`${theme.status.error} Failed to uninstall ${name}: ${err}`));
			process.exit(1);
		}
	}
}

async function handleList(manager: PluginManager, flags: { json?: boolean }): Promise<void> {
	const npmPlugins = await manager.list();
	const mktMgr = await makeMarketplaceManager();
	const mktPlugins = await mktMgr.listInstalledPlugins();

	if (flags.json) {
		console.log(JSON.stringify({ npm: npmPlugins, marketplace: mktPlugins }, null, 2));
		return;
	}

	if (npmPlugins.length === 0 && mktPlugins.length === 0) {
		console.log(chalk.dim("No plugins installed"));
		console.log(chalk.dim(`\nInstall plugins with: ${APP_NAME} plugin install <package>`));
		return;
	}

	if (npmPlugins.length > 0) {
		console.log(chalk.bold("npm Plugins:\n"));
		for (const plugin of npmPlugins) {
			const status = plugin.enabled ? chalk.green(theme.status.enabled) : chalk.dim(theme.status.disabled);
			const nameVersion = `${plugin.name}@${plugin.version}`;
			console.log(`${status} ${nameVersion}`);
			if (plugin.manifest.description) {
				console.log(chalk.dim(`  ${plugin.manifest.description}`));
			}
			if (plugin.enabledFeatures && plugin.enabledFeatures.length > 0) {
				console.log(chalk.dim(`  Features: ${plugin.enabledFeatures.join(", ")}`));
			}
			if (plugin.manifest.features) {
				const availableFeatures = Object.keys(plugin.manifest.features);
				if (availableFeatures.length > 0) {
					const enabledSet = new Set(plugin.enabledFeatures ?? []);
					const featureDisplay = availableFeatures
						.map(f => (enabledSet.has(f) ? chalk.green(f) : chalk.dim(f)))
						.join(", ");
					console.log(chalk.dim(`  Available: [${featureDisplay}]`));
				}
			}
		}
	}

	if (mktPlugins.length > 0) {
		if (npmPlugins.length > 0) console.log();
		console.log(chalk.bold("Marketplace Plugins:\n"));
		for (const plugin of mktPlugins) {
			const entry = plugin.entries[0];
			const version = entry?.version ?? "unknown";
			const shadowLabel = plugin.shadowedBy ? chalk.dim(" [shadowed]") : "";
			const scopeLabel = chalk.dim(` (${plugin.scope})`);
			console.log(`  ${plugin.id} (${version})${scopeLabel}${shadowLabel}`);
		}
	}
}

async function handleLink(manager: PluginManager, paths: string[], flags: { json?: boolean }): Promise<void> {
	if (paths.length === 0) {
		console.error(chalk.red(`Usage: ${APP_NAME} plugin link <path>`));
		process.exit(1);
	}

	try {
		const result = await manager.link(paths[0]);

		if (flags.json) {
			console.log(JSON.stringify(result, null, 2));
		} else {
			console.log(chalk.green(`${theme.status.success} Linked ${result.name} from ${paths[0]}`));
		}
	} catch (err) {
		console.error(chalk.red(`${theme.status.error} Failed to link: ${err}`));
		process.exit(1);
	}
}

async function handleDoctor(
	manager: PluginManager,
	flags: { json?: boolean; fix?: boolean; local?: boolean; scope?: "user" | "project" },
): Promise<void> {
	if (flags.local && flags.scope === "user") throw new CliUsageError("--local conflicts with --scope user");
	const checks = await manager.doctor({
		fix: flags.fix,
		scope: flags.scope ?? (flags.local ? "project" : undefined),
		projectInstalledRegistryPath: await resolveOrDefaultProjectRegistryPath(getProjectDir()),
	});
	if (checks.some(check => check.status === "error" && !check.fixed)) process.exitCode = 1;

	if (flags.json) {
		console.log(JSON.stringify(checks, null, 2));
		return;
	}

	console.log(chalk.bold("Plugin Health Check\n"));

	for (const check of checks) {
		const icon =
			check.status === "ok"
				? chalk.green(theme.status.success)
				: check.status === "warning"
					? chalk.yellow(theme.status.warning)
					: chalk.red(theme.status.error);
		console.log(`${icon} ${check.name}: ${check.message}`);
		if (check.fixed) {
			console.log(chalk.dim(`  ${theme.nav.cursor} Fixed`));
		}
	}

	const errors = checks.filter(c => c.status === "error" && !c.fixed).length;
	const warnings = checks.filter(c => c.status === "warning" && !c.fixed).length;
	const ok = checks.filter(c => c.status === "ok").length;
	const fixed = checks.filter(c => c.fixed).length;

	console.log("");
	console.log(`Summary: ${ok} ok, ${warnings} warnings, ${errors} errors${fixed > 0 ? `, ${fixed} fixed` : ""}`);

	if (errors > 0) {
		if (!flags.fix) {
			console.log(chalk.dim("\nRun with --fix to attempt automatic repair"));
		}
		process.exit(1);
	}
}

async function handleFeatures(
	manager: PluginManager,
	args: string[],
	flags: { json?: boolean; enable?: string; disable?: string; set?: string },
): Promise<void> {
	if (args.length === 0) {
		console.error(
			chalk.red(`Usage: ${APP_NAME} plugin features <plugin> [--enable f1,f2] [--disable f1] [--set f1,f2]`),
		);
		process.exit(1);
	}

	const pluginName = args[0];
	const plugins = await manager.list();
	const plugin = plugins.find(p => p.name === pluginName);

	if (!plugin) {
		console.error(chalk.red(`Plugin "${pluginName}" not found`));
		process.exit(1);
	}

	// Handle modifications
	if (flags.enable || flags.disable || flags.set) {
		let currentFeatures = new Set((await manager.getEnabledFeatures(pluginName)) ?? []);

		if (flags.set) {
			// --set replaces all features
			currentFeatures = new Set(
				flags.set
					.split(",")
					.map(f => f.trim())
					.filter(Boolean),
			);
		} else {
			if (flags.enable) {
				for (const f of flags.enable
					.split(",")
					.map(f => f.trim())
					.filter(Boolean)) {
					currentFeatures.add(f);
				}
			}
			if (flags.disable) {
				for (const f of flags.disable
					.split(",")
					.map(f => f.trim())
					.filter(Boolean)) {
					currentFeatures.delete(f);
				}
			}
		}

		await manager.setEnabledFeatures(pluginName, [...currentFeatures]);
		console.log(chalk.green(`${theme.status.success} Updated features for ${pluginName}`));
	}

	// Display current state
	const updatedFeatures = await manager.getEnabledFeatures(pluginName);

	if (flags.json) {
		console.log(
			JSON.stringify(
				{
					plugin: pluginName,
					enabledFeatures: updatedFeatures,
					availableFeatures: plugin.manifest.features ? Object.keys(plugin.manifest.features) : [],
				},
				null,
				2,
			),
		);
		return;
	}

	console.log(chalk.bold(`Features for ${pluginName}:\n`));

	if (!plugin.manifest.features || Object.keys(plugin.manifest.features).length === 0) {
		console.log(chalk.dim("  No optional features available"));
		return;
	}

	const enabledSet = new Set(updatedFeatures ?? []);
	for (const [name, feat] of Object.entries(plugin.manifest.features)) {
		const enabled = enabledSet.has(name);
		const icon = enabled ? chalk.green(theme.status.enabled) : chalk.dim(theme.status.disabled);
		const defaultLabel = feat.default ? chalk.dim(" (default)") : "";
		console.log(`${icon} ${name}${defaultLabel}`);
		if (feat.description) {
			console.log(chalk.dim(`    ${feat.description}`));
		}
	}
}

async function handleConfig(
	manager: PluginManager,
	args: string[],
	flags: { json?: boolean; local?: boolean },
): Promise<void> {
	if (args.length === 0) {
		console.error(
			chalk.red(`Usage: ${APP_NAME} plugin config <list|get|set|delete|validate> <plugin> [key] [value]`),
		);
		process.exit(1);
	}

	const [subcommand, pluginName, key, ...valueArgs] = args;

	// Special case: validate doesn't need a plugin name
	if (subcommand === "validate") {
		await handleConfigValidate(manager, flags);
		return;
	}

	if (!pluginName) {
		console.error(chalk.red("Plugin name required"));
		process.exit(1);
	}

	const plugins = await manager.list();
	const plugin = plugins.find(p => p.name === pluginName);

	if (!plugin) {
		console.error(chalk.red(`Plugin "${pluginName}" not found`));
		process.exit(1);
	}

	switch (subcommand) {
		case "list": {
			const settings = await manager.getPluginSettings(pluginName);
			const schema = plugin.manifest.settings || {};

			if (flags.json) {
				console.log(JSON.stringify({ settings, schema }, null, 2));
				return;
			}

			console.log(chalk.bold(`Settings for ${pluginName}:\n`));

			if (Object.keys(schema).length === 0) {
				console.log(chalk.dim("  No settings defined"));
				return;
			}

			for (const [k, s] of Object.entries(schema)) {
				const value = settings[k] ?? s.default;
				const displayValue = s.secret && value ? "********" : String(value ?? chalk.dim("(not set)"));
				console.log(`  ${k}: ${displayValue}`);
				if (s.description) {
					console.log(chalk.dim(`    ${s.description}`));
				}
				if (s.env) {
					console.log(chalk.dim(`    env: ${s.env}`));
				}
			}
			break;
		}

		case "get": {
			if (!key) {
				console.error(chalk.red("Key required"));
				process.exit(1);
			}

			const settings = await manager.getPluginSettings(pluginName);
			const schema = plugin.manifest.settings?.[key];
			const value = settings[key] ?? schema?.default;

			if (flags.json) {
				console.log(JSON.stringify({ [key]: value }));
			} else {
				const displayValue = schema?.secret && value ? "********" : String(value ?? "(not set)");
				console.log(displayValue);
			}
			break;
		}

		case "set": {
			if (!key) {
				console.error(chalk.red("Key required"));
				process.exit(1);
			}

			const valueStr = valueArgs.join(" ");
			const schema = plugin.manifest.settings?.[key];

			// Parse value according to type
			let value: unknown = valueStr;
			if (schema) {
				value = parseSettingValue(valueStr, schema);

				// Validate
				const validation = validateSetting(value, schema);
				if (!validation.valid) {
					console.error(chalk.red(validation.error!));
					process.exit(1);
				}
			}

			await manager.setPluginSetting(pluginName, key, value);
			console.log(chalk.green(`${theme.status.success} Set ${key}`));
			break;
		}

		case "delete": {
			if (!key) {
				console.error(chalk.red("Key required"));
				process.exit(1);
			}

			await manager.deletePluginSetting(pluginName, key);
			console.log(chalk.green(`${theme.status.success} Deleted ${key}`));
			break;
		}

		default:
			console.error(chalk.red(`Unknown config subcommand: ${subcommand}`));
			console.error(chalk.dim("Valid subcommands: list, get, set, delete, validate"));
			process.exit(1);
	}
}

async function handleConfigValidate(manager: PluginManager, flags: { json?: boolean }): Promise<void> {
	const plugins = await manager.list();
	const results: Array<{ plugin: string; key: string; error: string }> = [];

	for (const plugin of plugins) {
		const settings = await manager.getPluginSettings(plugin.name);
		const schema = plugin.manifest.settings || {};

		for (const [key, s] of Object.entries(schema)) {
			const value = settings[key];
			if (value !== undefined) {
				const validation = validateSetting(value, s);
				if (!validation.valid) {
					results.push({ plugin: plugin.name, key, error: validation.error! });
				}
			}
		}
	}

	if (flags.json) {
		console.log(JSON.stringify({ valid: results.length === 0, errors: results }, null, 2));
		return;
	}

	if (results.length === 0) {
		console.log(chalk.green(`${theme.status.success} All settings valid`));
	} else {
		for (const { plugin, key, error } of results) {
			console.log(chalk.red(`${theme.status.error} ${plugin}.${key}: ${error}`));
		}
		process.exit(1);
	}
}

async function handleEnable(
	manager: PluginManager,
	plugins: string[],
	flags: { json?: boolean; scope?: "user" | "project" },
): Promise<void> {
	if (plugins.length === 0) {
		console.error(chalk.red(`Usage: ${APP_NAME} plugin enable <plugin> ...`));
		process.exit(1);
	}

	const mktMgr = await makeMarketplaceManager();
	const installedPlugins = new Set((await mktMgr.listInstalledPlugins()).map(p => p.id));

	for (const name of plugins) {
		if (installedPlugins.has(name)) {
			try {
				await mktMgr.setPluginEnabled(name, true, flags.scope);
				if (flags.json) {
					console.log(JSON.stringify({ enabled: name }));
				} else {
					console.log(chalk.green(`${theme.status.success} Enabled ${name}`));
				}
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to enable ${name}: ${err}`));
				process.exit(1);
			}
			continue;
		}

		try {
			await manager.setEnabled(name, true);
			if (flags.json) {
				console.log(JSON.stringify({ enabled: name }));
			} else {
				console.log(chalk.green(`${theme.status.success} Enabled ${name}`));
			}
		} catch (err) {
			console.error(chalk.red(`${theme.status.error} Failed to enable ${name}: ${err}`));
			process.exit(1);
		}
	}
}

async function handleDisable(
	manager: PluginManager,
	plugins: string[],
	flags: { json?: boolean; scope?: "user" | "project" },
): Promise<void> {
	if (plugins.length === 0) {
		console.error(chalk.red(`Usage: ${APP_NAME} plugin disable <plugin> ...`));
		process.exit(1);
	}

	const mktMgr = await makeMarketplaceManager();
	const installedPlugins = new Set((await mktMgr.listInstalledPlugins()).map(p => p.id));

	for (const name of plugins) {
		if (installedPlugins.has(name)) {
			try {
				await mktMgr.setPluginEnabled(name, false, flags.scope);
				if (flags.json) {
					console.log(JSON.stringify({ disabled: name }));
				} else {
					console.log(chalk.green(`${theme.status.success} Disabled ${name}`));
				}
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to disable ${name}: ${err}`));
				process.exit(1);
			}
			continue;
		}

		try {
			await manager.setEnabled(name, false);
			if (flags.json) {
				console.log(JSON.stringify({ disabled: name }));
			} else {
				console.log(chalk.green(`${theme.status.success} Disabled ${name}`));
			}
		} catch (err) {
			console.error(chalk.red(`${theme.status.error} Failed to disable ${name}: ${err}`));
			process.exit(1);
		}
	}
}

// =============================================================================
// Help
// =============================================================================

export function printPluginHelp(): void {
	console.log(`${chalk.bold(`${APP_NAME} plugin`)} - Plugin lifecycle management

${chalk.bold("Commands:")}
  install <pkg[@ver]>[features]  Install plugins from npm
  uninstall <pkg>                Remove plugins
  list                           Show installed plugins
  link <path>                    Link local plugin for development
  doctor                         Check plugin health
  features <pkg>                 View/modify enabled features
  config <cmd> <pkg> [key] [val] Manage plugin settings
  enable <pkg>                   Enable a disabled plugin
  disable <pkg>                  Disable plugin without uninstalling
  marketplace <cmd>            Manage marketplace sources (add, remove, update, list)
  discover [marketplace]        Browse available marketplace plugins

${chalk.bold("Feature Syntax:")}
  pkg                Install with default features
  pkg[feat1,feat2]   Install with specific features
  pkg[*]             Install with all features
  pkg[]              Install with no optional features

${chalk.bold("Config Subcommands:")}
  config list <pkg>              List all settings
  config get <pkg> <key>         Get a setting value
  config set <pkg> <key> <val>   Set a setting value
  config delete <pkg> <key>      Delete a setting
  config validate                Validate all plugin settings

${chalk.bold("Options:")}
  --json           Output as JSON
  --fix            Attempt automatic fixes (doctor)
  --force          Overwrite without prompting (install)
  --scope <scope>  Marketplace install/uninstall scope: user (default) or project
  --dry-run        Preview supported install, uninstall, or upgrade changes
  -l, --local      Use project-local overrides

${chalk.bold("Examples:")}
  ${APP_NAME} plugin install @f5-sales-demo/exa[search]
  ${APP_NAME} plugin list --json
  ${APP_NAME} plugin features my-plugin --enable search,web
  ${APP_NAME} plugin config set my-plugin apiKey sk-xxx
  ${APP_NAME} plugin doctor --fix
  ${APP_NAME} plugin install --scope project name@marketplace
`);
}
