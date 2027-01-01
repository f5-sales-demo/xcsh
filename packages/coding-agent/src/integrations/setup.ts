import * as path from "node:path";
import type { MarketplacePluginLifecycle } from "../extensibility/plugins/marketplace/types";
import { presentation } from "../extensibility/presentation";
import { installArchive } from "../host/archive";
import { host } from "../host/host";
import type {
	IntegrationConfigurationAnswers,
	IntegrationConfigurationPlan,
	IntegrationHandle,
	IntegrationSetupPlan,
	IntegrationSetupStep,
	IntegrationSnapshot,
} from "./types";

export type ConfigurationReviewer = (
	plan: IntegrationConfigurationPlan,
) => Promise<IntegrationConfigurationAnswers | undefined>;

/** Authentication must be verified before discovering or applying configuration. */
export async function executeConfigurationSetup<T>(
	handle: IntegrationHandle<T>,
	review: ConfigurationReviewer,
	signal?: AbortSignal,
): Promise<void> {
	if (!handle.prepareConfiguration) return;
	signal?.throwIfAborted();
	if ((await handle.get(signal)).state !== "ready")
		throw new Error("Configuration setup requires a ready authenticated integration");
	const plan = await handle.prepareConfiguration(signal);
	signal?.throwIfAborted();
	const reviewed = await review(plan);
	if (!reviewed) throw new Error("Integration configuration setup cancelled");
	const answers = Object.freeze({ ...reviewed });
	for (const question of plan.questions) {
		if (
			typeof answers[question.id] !== "string" ||
			(question.options && !question.options.includes(answers[question.id]))
		)
			throw new Error(`Invalid answer for ${question.id}`);
	}
	signal?.throwIfAborted();
	await plan.validate(answers, signal);
	signal?.throwIfAborted();
	await plan.apply(answers, signal);
	handle.invalidate();
}

export type PluginSetupTrigger = "direct-install" | "bulk-install" | "upgrade" | "cache-refresh" | "dependency-install";

export interface InstallAuthorizedSetupOptions {
	readonly plugin: string;
	readonly lifecycle: { readonly setupRequired: boolean; readonly setupAuthorization?: "separate" | "install" };
	readonly trigger: PluginSetupTrigger;
	readonly handles: readonly IntegrationHandle<unknown>[];
	readonly run?: SetupStepRunner;
	readonly signal?: AbortSignal;
	readonly review?: (handle: IntegrationHandle<unknown>, plan: IntegrationSetupPlan) => Promise<void>;
}

export type SetupStepRunner = (step: IntegrationSetupStep, signal?: AbortSignal) => Promise<number>;
export type SetupEnvironmentResolver = (name: string) => string | undefined;
export interface SetupStepRunnerOptions {
	readonly terminal?: Bun.Terminal;
	readonly nonInteractiveOutput?: "inherit" | "ignore";
}

export function describeIntegrationSetupNextAction(
	handle: Pick<IntegrationHandle<unknown>, "id" | "plugin" | "setupPlan">,
): string {
	const target = handle.plugin ?? handle.id;
	return handle.setupPlan?.guidedAction?.kind === "context_wizard"
		? `Open xcsh interactively and run /plugins setup ${target}`
		: `xcsh plugin setup ${target}`;
}

export function describeInteractiveInstallSetupNextAction(
	plugin: string,
	lifecycle: { readonly setupRequired: boolean; readonly setupAuthorization?: "separate" | "install" },
): string | undefined {
	if (!lifecycle.setupRequired || (lifecycle.setupAuthorization ?? "separate") === "install") return undefined;
	return `/plugins setup ${plugin}`;
}

export function describeInstallSetupOutcome(
	plugin: string,
	status: Pick<IntegrationSnapshot<unknown>, "state" | "reason" | "guidance">,
	dependencyPlan: readonly { readonly pluginId: string }[],
	handles: readonly Pick<IntegrationHandle<unknown>, "id" | "plugin" | "setupPlan">[] = [],
): string {
	const summary = [`${plugin}: ${status.state}${status.reason ? ` (${status.reason})` : ""}`, status.guidance]
		.filter(Boolean)
		.join("\n");
	if (status.state === "ready") return summary;
	const blockingDependency =
		status.reason === "dependency_missing"
			? dependencyPlan.find(item => item.pluginId.split("@")[0] !== plugin)?.pluginId.split("@")[0]
			: undefined;
	const target = blockingDependency ?? plugin;
	const handle = handles.find(
		candidate => candidate.id === target || candidate.plugin === target || candidate.plugin?.split("@")[0] === target,
	);
	const nextTarget = handle?.plugin?.split("@")[0] ?? handle?.id ?? target;
	const nextAction = `/plugins setup ${nextTarget}`;
	return `${summary}\nnext: ${nextAction}`;
}

/** Display exact argv as a copyable POSIX command; execution still uses the original array. */
export function formatSetupCommand(argv: readonly string[]): string {
	return presentation.command(argv).text;
}

export function describeSetupPlan(handle: IntegrationHandle<unknown>): string {
	const plan = handle.setupPlan;
	if (!plan) return `${handle.name}: no setup is declared.`;
	const lines = [
		`${handle.name} setup plan`,
		`Plugin dependencies: ${plan.pluginDependencies.join(", ") || "none"}`,
		`Required environment names: ${plan.requiredEnvironment.join(", ") || "none"}`,
		`Person-profile categories: ${plan.profileFields.join(", ") || "none"}`,
	];
	lines.push(...(plan.notes ?? []));
	if (plan.guidedAction?.kind === "context_wizard") {
		lines.push("Guided action: native xcsh context wizard");
	} else {
		lines.push(
			"Commands:",
			...plan.steps.map(
				step =>
					`  ${step.kind}: ${step.archive ? JSON.stringify(step.archive, null, 2) : formatSetupCommand(step.argv)} (timeout ${step.timeoutMs}ms)`,
			),
			"Verification:",
			...plan.verification.map(step => `  ${formatSetupCommand(step.argv)} (timeout ${step.timeoutMs}ms)`),
		);
	}
	return lines.join("\n");
}

export function createSetupStepRunner(
	resolveEnvironment: SetupEnvironmentResolver,
	options: SetupStepRunnerOptions = {},
): SetupStepRunner {
	return async (step, signal) => {
		if (step.kind === "archive-install") {
			if (!step.archive) throw new Error("Missing archive installation specification");
			await installArchive(step.archive, signal, step.timeoutMs);
			return 0;
		}
		const environment = { ...process.env };
		for (const name of step.environment ?? []) {
			const value = resolveEnvironment(name);
			if (value === undefined) delete environment[name];
			else environment[name] = value;
		}
		const timeout = AbortSignal.timeout(step.timeoutMs);
		const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
		const interactiveInput = step.stdin === "inherit" || step.kind === "login";
		const output = step.kind === "login" ? "inherit" : (options.nonInteractiveOutput ?? "inherit");
		try {
			const child = Bun.spawn([host.findExecutable(step.argv[0]) ?? step.argv[0], ...step.argv.slice(1)], {
				env: environment,
				...(options.terminal
					? { terminal: options.terminal }
					: {
							stdin: interactiveInput ? ("inherit" as const) : ("ignore" as const),
							stdout: output,
							stderr: output,
						}),
				signal: combined,
			});
			return await child.exited;
		} catch {
			return -1;
		}
	};
}

export const runSetupStep = createSetupStepRunner(name => process.env[name]);

export async function executeReviewedSetup<T>(
	handle: IntegrationHandle<T>,
	reviewedPlan: IntegrationSetupPlan,
	run: SetupStepRunner = runSetupStep,
	signal?: AbortSignal,
): Promise<IntegrationSnapshot<T>> {
	if (reviewedPlan !== handle.setupPlan) throw new Error("Setup requires the current reviewed setup plan");
	if (reviewedPlan.guidedAction) throw new Error("Guided setup must run through its native interactive action");
	if (signal?.aborted) throw new Error("Integration setup cancelled");
	await reviewedPlan.validate?.(signal);
	if (reviewedPlan !== handle.setupPlan) throw new Error("Setup requires the current reviewed setup plan");
	for (const step of reviewedPlan.steps) {
		if (signal?.aborted) throw new Error("Integration setup cancelled");
		if (await step.isSatisfied?.(signal)) continue;
		signal?.throwIfAborted();
		if (reviewedPlan !== handle.setupPlan) throw new Error("Setup requires the current reviewed setup plan");
		if ((await run(step, signal)) !== 0) throw new Error(`Integration ${step.kind} step failed`);
	}
	return handle.verifyAfterSetup(reviewedPlan, signal);
}

/** Run only the declared installer prefix. Authentication still needs a terminal. */
export async function executeCatalogPrerequisites(
	handle: IntegrationHandle<unknown>,
	lifecycle: MarketplacePluginLifecycle,
	run: SetupStepRunner = runSetupStep,
	installPath?: string,
): Promise<IntegrationSnapshot> {
	if (
		!handle.setupPlan ||
		lifecycle.readiness?.kind !== "integration" ||
		lifecycle.readiness.action !== "setup" ||
		lifecycle.readiness.id !== handle.id
	)
		throw new Error("Plugin setup requires an interactive terminal");
	const effects = (lifecycle.setupEffects ?? []).filter(
		effect =>
			effect.unattended &&
			effect.kind === "install" &&
			!effect.stdin &&
			(!effect.platform || effect.platform === process.platform),
	);

	const current = await handle.get();
	if (!effects.length || (current.reason !== "cli_missing" && current.reason !== "dependency_missing")) return current;
	const root = installPath ? path.resolve(installPath) : undefined;
	function matchesArgument(declared: string, actual: string) {
		if (!declared.startsWith("<plugin>/")) return declared === actual;
		if (!root) return false;
		const resolved = path.resolve(root, declared.slice("<plugin>/".length));
		return resolved.startsWith(root + path.sep) && actual === resolved;
	}
	const plan = handle.prepareSetup ? await handle.prepareSetup() : handle.setupPlan;
	const firstInteractive = plan.steps.findIndex(step => step.kind !== "install" || step.stdin);
	const installers = firstInteractive < 0 ? plan.steps : plan.steps.slice(0, firstInteractive);
	let next = 0;
	for (const step of installers) {
		const index = effects.findIndex(
			(effect, i) =>
				i >= next &&
				!step.archive &&
				effect.argv.length === step.argv.length &&
				effect.argv.every((arg, j) => matchesArgument(arg, step.argv[j])) &&
				!step.environment?.some(name => !effect.environment?.includes(name)),
		);
		if (index < 0) throw new Error("Prerequisite changed. Use the current installed Marketplace version.");
		next = index + 1;
	}
	if (!installers.length || plan.guidedAction || plan.requiredEnvironment.length || plan.pluginDependencies.length)
		return current;

	await plan.validate?.();
	for (const step of installers) {
		if (await step.isSatisfied?.()) continue;
		if (handle.setupPlan !== plan) throw new Error("Setup plan changed. Retry setup.");
		if ((await run(step)) !== 0)
			throw new Error("Prerequisite installation failed. Check package availability and privileges.");
	}
	return handle.verifyAfterSetup(plan);
}

/**
 * Consume install-scoped setup authorization only for the reviewed root plugin.
 * Indirect installation surfaces deliberately return without inspecting handles.
 */
export async function executeInstallAuthorizedSetup(
	options: InstallAuthorizedSetupOptions,
): Promise<IntegrationSnapshot<unknown> | undefined> {
	if (
		options.trigger !== "direct-install" ||
		!options.lifecycle.setupRequired ||
		(options.lifecycle.setupAuthorization ?? "separate") !== "install"
	)
		return undefined;
	const matches = options.handles.filter(
		handle =>
			(handle.id === options.plugin ||
				handle.plugin === options.plugin ||
				handle.plugin?.split("@")[0] === options.plugin) &&
			handle.setupPlan !== undefined,
	);
	if (matches.length !== 1) {
		throw new Error(
			matches.length
				? `Plugin ${options.plugin} registers multiple setup plans; use an explicit plugin setup command.`
				: `Plugin ${options.plugin} authorized setup during install but no setup plan is registered.`,
		);
	}
	const handle = matches[0];
	const current = await handle.get(options.signal);
	if (current.state !== "setup_required" && current.state !== "degraded") return current;
	const plan = handle.prepareSetup ? await handle.prepareSetup(options.signal) : handle.setupPlan!;
	if (plan.steps.length || plan.guidedAction) await options.review?.(handle, plan);
	return executeReviewedSetup(handle, plan, options.run, options.signal);
}
