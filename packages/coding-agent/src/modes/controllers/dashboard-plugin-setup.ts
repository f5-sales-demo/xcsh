import type { IntegrationHandle, IntegrationSetupPlan, SetupStepRunner } from "../../integrations";
import { createSetupStepRunner, executeReviewedSetup } from "../../integrations";
import { formatSetupCommand } from "../../integrations/setup";
import { createContextEnv } from "../../services/context-env";
import { reviewIntegrationConfiguration } from "../components/integration-configuration";
import type { DashboardPlugin } from "../components/plugins/types";
import { runReviewedAction } from "../components/reviewed-action-dialog";
import type { InteractiveModeContext } from "../types";
import { ContextCommandController } from "./context-command-controller";

function setupHandle(ctx: InteractiveModeContext, plugin: DashboardPlugin): IntegrationHandle<unknown> | undefined {
	if (!plugin.installPath || !plugin.enabled || plugin.shadowedBy) return undefined;
	const handles = ctx.session.extensionRunner
		?.getAllRegisteredIntegrations(plugin.installPath)
		.filter(handle => handle.setupPlan && plugin.lifecycle?.integrations.includes(handle.id));
	return handles?.length === 1 ? handles[0] : undefined;
}

export async function dashboardPluginReady(ctx: InteractiveModeContext, plugin: DashboardPlugin): Promise<boolean> {
	return (await setupHandle(ctx, plugin)?.get())?.state === "ready";
}

/** A dynamically prepared plan may omit satisfied steps, but cannot expand the selected catalog action. */
export function catalogCoversSetup(plugin: DashboardPlugin, plan: IntegrationSetupPlan): boolean {
	const effects = plugin.lifecycle?.setupEffects?.filter(
		effect => !effect.platform || effect.platform === process.platform,
	);
	if (
		!effects?.length ||
		plugin.version !== plugin.catalogVersion ||
		plan.guidedAction ||
		plan.requiredEnvironment.length ||
		plan.pluginDependencies.some(id => !plugin.lifecycle?.pluginDependencies.includes(id)) ||
		plan.profileFields.some(field => !plugin.lifecycle?.collectedData.includes(field))
	)
		return false;
	let next = 0;
	for (const step of plan.steps) {
		if (step.archive || step.environment?.length || step.stdin) return false;
		const index = effects.findIndex(
			(effect, i) =>
				i >= next && effect.kind === step.kind && JSON.stringify(effect.argv) === JSON.stringify(step.argv),
		);
		if (index < 0) return false;
		next = index + 1;
	}
	return true;
}

export async function runDashboardPluginSetup(
	ctx: InteractiveModeContext,
	plugin: DashboardPlugin,
	signal: AbortSignal,
	progress: (message: string) => void,
	runner?: SetupStepRunner,
): Promise<void> {
	await ctx.refreshSlashCommandState(undefined, { reloadExtensions: true });
	signal.throwIfAborted();
	const handle = setupHandle(ctx, plugin);
	if (!handle) throw new Error("No unique setup plan is registered for this installed copy.");
	handle.invalidate();
	let current = await handle.get(signal);
	if (current.state !== "ready") {
		if (current.state !== "setup_required" && current.state !== "degraded")
			throw new Error(
				current.reason === "dependency_missing"
					? `Check prerequisites: ${plugin.lifecycle?.pluginDependencies.join(", ") || "see Details"}`
					: (current.reason ?? current.state),
			);
		const plan = handle.prepareSetup ? await handle.prepareSetup(signal) : handle.setupPlan!;
		const env = createContextEnv(ctx.settings);
		const run =
			runner ??
			createSetupStepRunner(name => env.get(name) ?? process.env[name], { nonInteractiveOutput: "ignore" });
		const foreground: SetupStepRunner = async (step, abort) => {
			progress(`${handle.name} · ${step.kind === "login" ? "signing in" : "installing prerequisites"}…`);
			if (step.kind !== "login" && !step.stdin) return run(step, abort);
			const interrupt = new AbortController();
			const cancel = () => interrupt.abort();
			process.on("SIGINT", cancel);
			ctx.ui.stop();
			try {
				return await run(step, AbortSignal.any([abort ?? signal, interrupt.signal]));
			} finally {
				process.off("SIGINT", cancel);
				ctx.ui.start();
				ctx.ui.requestRender(true);
			}
		};
		if (plan.guidedAction) {
			await new ContextCommandController(ctx).handleGuidedSetup(true);
			current = await handle.verifyAfterSetup(plan, signal);
		} else if (catalogCoversSetup(plugin, plan)) {
			current = await executeReviewedSetup(handle, plan, foreground, signal);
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
					...(plan.notes ?? []),
					`Required environment: ${plan.requiredEnvironment.join(", ") || "none"}`,
					`Verification: ${plan.verification.map(step => formatSetupCommand(step.argv)).join(", ")}`,
				].join("\n"),
			};
			const outcome = await runReviewedAction(ctx, `Set up ${handle.name}`, {
				review,
				resolve: async () => (handle.setupPlan === plan ? { review, target: plan } : undefined),
				execute: async (target, abort) => {
					current = await executeReviewedSetup(handle, target, foreground, AbortSignal.any([signal, abort]));
				},
			});
			if (outcome !== "succeeded") throw new Error(`Setup ${outcome}.`);
		}
	}
	if (current.state !== "ready") throw new Error(`Readiness check: ${current.reason ?? current.state}`);
	await reviewIntegrationConfiguration(ctx, handle);
}
