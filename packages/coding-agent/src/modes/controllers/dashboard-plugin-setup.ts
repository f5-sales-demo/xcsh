import * as path from "node:path";
import type { IntegrationHandle, IntegrationSetupPlan, SetupStepRunner } from "../../integrations";
import { createSetupStepRunner, executeReviewedSetup } from "../../integrations";
import { formatSetupCommand, type SetupStepRunnerOptions } from "../../integrations/setup";
import { personProfileService } from "../../person-profile/service";
import { createContextEnv } from "../../services/context-env";
import { reviewIntegrationConfiguration } from "../components/integration-configuration";
import type { DashboardPlugin, PluginReadinessStatus } from "../components/plugins/types";
import { runReviewedAction } from "../components/reviewed-action-dialog";
import type { InteractiveModeContext } from "../types";
import { ContextCommandController } from "./context-command-controller";

function setupHandle(ctx: InteractiveModeContext, plugin: DashboardPlugin): IntegrationHandle<unknown> | undefined {
	if (!plugin.installPath || !plugin.enabled || plugin.shadowedBy) return undefined;
	const readiness = plugin.lifecycle?.readiness;
	const handles = ctx.session.extensionRunner
		?.getAllRegisteredIntegrations(plugin.installPath)
		.filter(handle =>
			readiness?.kind === "integration"
				? handle.id === readiness.id
				: handle.setupPlan && plugin.lifecycle?.integrations.includes(handle.id),
		);
	return handles?.length === 1 ? handles[0] : undefined;
}

function supportsHost(plugin: DashboardPlugin): boolean {
	return plugin.lifecycle?.platforms?.includes(process.platform) ?? true;
}

export async function dashboardPluginReadiness(
	ctx: InteractiveModeContext,
	plugin: DashboardPlugin,
): Promise<PluginReadinessStatus | undefined> {
	if (!supportsHost(plugin)) return { state: "unavailable", reason: "unsupported_host" };
	if (plugin.lifecycle?.readiness?.kind === "installation") return { state: "ready" };
	const handle = setupHandle(ctx, plugin);
	if (!handle) return undefined;
	return readinessStatus(handle, await handle.get());
}

function readinessStatus(
	handle: IntegrationHandle<unknown>,
	{ state, reason, retryAt, guidance }: PluginReadinessStatus,
): PluginReadinessStatus {
	return { state, reason, retryAt, guidance, canConfigure: Boolean(handle.prepareConfiguration) };
}

/** A dynamically prepared plan may omit satisfied steps, but cannot expand the selected catalog action. */
export function catalogCoversSetup(plugin: DashboardPlugin, plan: IntegrationSetupPlan): boolean {
	const effects =
		plugin.lifecycle?.setupEffects?.filter(effect => !effect.platform || effect.platform === process.platform) ?? [];
	if (
		plugin.version !== plugin.catalogVersion ||
		(plugin.catalogLifecycle && JSON.stringify(plugin.catalogLifecycle) !== JSON.stringify(plugin.lifecycle)) ||
		plan.guidedAction?.kind !== plugin.lifecycle?.guidedSetup ||
		plan.requiredEnvironment.some(name => !plugin.lifecycle?.setupEnvironment?.includes(name)) ||
		plan.pluginDependencies.some(id => !plugin.lifecycle?.pluginDependencies.includes(id)) ||
		plan.profileFields.some(field => !plugin.lifecycle?.collectedData.includes(field))
	)
		return false;
	if (!effects?.length && !plan.guidedAction) return false;
	let next = 0;
	for (const step of plan.steps) {
		if (step.archive) return false;
		const index = effects.findIndex((effect, i) => {
			if (
				i < next ||
				effect.kind !== step.kind ||
				effect.argv.length !== step.argv.length ||
				effect.stdin !== step.stdin ||
				step.environment?.some(name => !effect.environment?.includes(name))
			)
				return false;
			return effect.argv.every((arg, index) => {
				if (!arg.startsWith("<plugin>/")) return arg === step.argv[index];
				if (!plugin.installPath) return false;
				const root = path.resolve(plugin.installPath);
				const resolved = path.resolve(root, arg.slice("<plugin>/".length));
				return resolved.startsWith(root + path.sep) && resolved === step.argv[index];
			});
		});
		if (index < 0) return false;
		next = index + 1;
	}
	return true;
}

async function withLoginTerminal(
	ctx: InteractiveModeContext,
	signal: AbortSignal | undefined,
	execute: (signal: AbortSignal, terminal?: Bun.Terminal) => Promise<number>,
): Promise<number> {
	const interrupt = new AbortController();
	const abort = () => interrupt.abort();
	const combined = signal ? AbortSignal.any([signal, interrupt.signal]) : interrupt.signal;
	ctx.ui.stop();
	const input = process.stdin;
	const output = process.stdout;
	const wasRaw = input.isRaw ?? false;
	const wasPaused = input.isPaused();
	let terminal: Bun.Terminal | undefined;
	const resize = () => terminal?.resize(output.columns || 80, output.rows || 24);
	const forward = (chunk: Buffer | string) => {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		if (bytes.includes(3) || (bytes.length === 1 && bytes[0] === 27)) abort();
		else terminal?.write(bytes);
	};
	process.on("SIGINT", abort);
	try {
		// On POSIX, the login process must have its own controlling terminal. Delivering
		// SIGINT to the outer foreground group also terminates shells and SSH launchers.
		if (process.platform !== "win32" && input.isTTY && output.isTTY) {
			terminal = new Bun.Terminal({
				cols: output.columns || 80,
				rows: output.rows || 24,
				data: (_tty, data) => {
					output.write(data);
				},
			});
			input.setRawMode(true);
			input.on("data", forward);
			input.resume();
			output.on("resize", resize);
			output.write("Press Esc or Ctrl+C to return to plugins.\r\n");
		}
		return await execute(combined, terminal);
	} finally {
		process.off("SIGINT", abort);
		if (terminal) {
			output.off("resize", resize);
			input.off("data", forward);
			if (wasPaused) input.pause();
			input.setRawMode(wasRaw);
			terminal.close();
		}
		ctx.ui.start();
		ctx.ui.requestRender(true);
	}
}

/** Give login and other foreground setup commands the terminal while the TUI is paused. */
export function createInteractiveSetupRunner(
	ctx: InteractiveModeContext,
	options: Pick<SetupStepRunnerOptions, "nonInteractiveOutput"> = {},
	runner?: SetupStepRunner,
): SetupStepRunner {
	const env = createContextEnv(ctx.settings);
	const run = (terminal?: Bun.Terminal) =>
		runner ?? createSetupStepRunner(name => env.get(name) ?? process.env[name], { ...options, terminal });
	return (step, signal) =>
		step.kind === "login" || step.stdin
			? withLoginTerminal(ctx, signal, (combined, terminal) => run(terminal)(step, combined))
			: run()(step, signal);
}

export async function runDashboardPluginSetup(
	ctx: InteractiveModeContext,
	plugin: DashboardPlugin,
	signal: AbortSignal,
	progress: (message: string) => void,
	runner?: SetupStepRunner,
	probeOnly = false,
	contributionsReloaded = false,
): Promise<PluginReadinessStatus> {
	if (!contributionsReloaded)
		await ctx.refreshSlashCommandState(undefined, { reloadExtensions: true, requiredPluginPath: plugin.installPath });
	signal.throwIfAborted();
	if (!supportsHost(plugin)) return { state: "unavailable", reason: "unsupported_host" };
	const handle = setupHandle(ctx, plugin);
	if (!handle) return { state: "error", reason: "dependency_missing" };
	handle.invalidate();
	let current = await handle.get(signal);
	const readiness = plugin.lifecycle?.readiness;
	if (probeOnly || (readiness?.kind === "integration" && readiness.action === "verify"))
		return readinessStatus(handle, current);
	if (current.state !== "ready") {
		if (
			!handle.setupPlan ||
			(current.state !== "setup_required" && current.state !== "degraded") ||
			current.reason === "network" ||
			current.reason === "permission_denied" ||
			current.reason === "unsupported_host"
		)
			return readinessStatus(handle, current);
		const plan = handle.prepareSetup ? await handle.prepareSetup(signal) : handle.setupPlan!;
		const run = createInteractiveSetupRunner(ctx, { nonInteractiveOutput: "ignore" }, runner);
		const assertCurrent = () => {
			signal.throwIfAborted();
			if (setupHandle(ctx, plugin) !== handle || handle.setupPlan !== plan)
				throw new Error("The installed copy or setup plan changed. Open Details to review it.");
		};
		const foreground: SetupStepRunner = async (step, abort) => {
			assertCurrent();
			progress(`${handle.name} · ${step.kind === "login" ? "signing in" : "installing prerequisites"}…`);
			return run(step, abort ?? signal);
		};
		const execute = async (target: IntegrationSetupPlan, abort: AbortSignal) => {
			assertCurrent();
			abort.throwIfAborted();
			if (target.guidedAction) {
				await new ContextCommandController(ctx).handleGuidedSetup(true);
				current = await handle.verifyAfterSetup(target, abort);
			} else {
				current = await executeReviewedSetup(handle, target, foreground, abort);
				if (!runner && target.profileFields.length) await personProfileService.reconcileFromCollectors(abort, 0);
			}
		};
		if (catalogCoversSetup(plugin, plan)) {
			await execute(plan, signal);
		} else {
			const review = {
				identity: plugin.id,
				scope: plugin.scope ?? "user",
				revision: JSON.stringify(plan),
				changes: plan.steps.map(step => ({
					field: step.kind,
					before: "Pending",
					after: step.archive ? JSON.stringify(step.archive) : formatSetupCommand(step.argv),
				})),
				consequence: [
					...(plan.guidedAction ? ["Open the native xcsh context wizard."] : []),
					...(plan.notes ?? []),
					`Step environment: ${[...new Set(plan.steps.flatMap(step => step.environment ?? []))].join(", ") || "none"}`,
					`Plugin dependencies: ${plan.pluginDependencies.join(", ") || "none"}`,
					`Profile categories: ${plan.profileFields.join(", ") || "none"}`,
					`Required environment: ${plan.requiredEnvironment.join(", ") || "none"}`,
					`Verification: ${plan.verification.map(step => formatSetupCommand(step.argv)).join(", ")}`,
				].join("\n"),
			};
			const outcome = await runReviewedAction(ctx, `Set up ${handle.name}`, {
				review,
				primaryAction: plugin.lifecycle?.readiness ? "Run setup" : undefined,
				resolve: async () =>
					setupHandle(ctx, plugin) === handle && handle.setupPlan === plan ? { review, target: plan } : undefined,
				execute: (target, abort) => execute(target, AbortSignal.any([signal, abort])),
			});
			if (outcome !== "succeeded") throw new Error(`Setup ${outcome}.`);
		}
	} else if (!runner && handle.setupPlan?.profileFields.length) {
		await personProfileService.reconcileFromCollectors(signal);
	}
	if (current.state === "ready" && handle.prepareConfiguration) {
		await reviewIntegrationConfiguration(ctx, handle);
		current = await handle.get(signal);
	}
	return readinessStatus(handle, current);
}
