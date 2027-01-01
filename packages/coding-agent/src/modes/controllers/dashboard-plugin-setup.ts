import type { IntegrationHandle, SetupStepRunner } from "../../integrations";
import { createSetupStepRunner, executeReviewedSetup } from "../../integrations";
import type { SetupStepRunnerOptions } from "../../integrations/setup";
import { personProfileService } from "../../person-profile/service";
import { createContextEnv } from "../../services/context-env";
import { reviewIntegrationConfiguration } from "../components/integration-configuration";
import type { DashboardPlugin, PluginReadinessStatus } from "../components/plugins/types";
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
				throw new Error("The installed copy or setup plan changed. Retry setup.");
		};
		const foreground: SetupStepRunner = async (step, abort) => {
			assertCurrent();
			progress(`${handle.name} · ${step.kind === "login" ? "signing in" : "installing prerequisites"}…`);
			return run(step, abort ?? signal);
		};
		assertCurrent();
		if (plan.guidedAction) {
			await new ContextCommandController(ctx).handleGuidedSetup(true);
			assertCurrent();
			current = await handle.verifyAfterSetup(plan, signal);
		} else {
			current = await executeReviewedSetup(handle, plan, foreground, signal);
			if (!runner && plan.profileFields.length) await personProfileService.reconcileFromCollectors(signal, 0);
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
