import type { ExtensionAPI } from "@f5-sales-demo/xcsh";
import { settings } from "../../../config/settings";
import { evaluateToolCall } from "../../../sandbox/enforce";
import { grantRemoteSandboxPath, isRemoteAsk, type RuntimeSandboxSettings } from "../../../sandbox/remote-permissions";
import { resolveSessionFence } from "../../../sandbox/session-fence";

/**
 * Session filesystem sandbox (bundled, default-on).
 *
 * Gates protected container discovery and configured permission profiles for model-invoked tools.
 * Enforcement is a `tool_call` gate: the extension wrapper
 * blocks the tool when this returns `{ block: true }`, and fails safe (a thrown handler
 * also blocks).
 *
 * The boundary is derived from `ctx.cwd` (always the live session's directory) plus the
 * `sandbox.*` settings. Controlled by `sandbox.enabled` (default true); discovery is widened per run
 * with `--allow-path` / `--no-sandbox` or the `sandbox.allow*` settings.
 */
export default function sandboxGuard(pi: ExtensionAPI): void {
	// Policy construction and caching live in sandbox/session-fence.ts, shared with the bash
	// tool's internal-URL boundary check so the two cannot disagree about what is reachable.
	// Both use the session's settings, with the global proxy as a fallback for the guard.
	pi.on("tool_call", async (event, ctx) => {
		const sessionSettings = (ctx.settings ?? settings) as RuntimeSandboxSettings;
		const fence = resolveSessionFence(ctx.cwd, sessionSettings);
		if (!fence) return undefined; // --no-sandbox / sandbox.enabled = false
		const decision = evaluateToolCall({
			toolName: event.toolName,
			input: event.input as Record<string, unknown>,
			cwd: ctx.cwd,
			fence,
		});
		const ask = isRemoteAsk(sessionSettings);
		if (!decision.block && !ask) return undefined;
		// Resumable Bash approves at the PTY boundary so direct tool execution shares the same gate.
		const resumableBash = event.toolName === "bash" && event.input.yield_time_ms !== undefined;
		if (ask && !decision.block && !resumableBash && (event.toolName === "bash" || event.toolName === "python")) {
			const choice = await ctx.ui.select(`Approve ${event.toolName} execution`, ["Allow once", "Decline"]);
			return choice === "Allow once" ? undefined : { block: true, reason: `${event.toolName} execution declined` };
		}
		if (!decision.block) return undefined;
		if (ask && decision.path && decision.access) {
			const choice = await ctx.ui.select(
				`Approve sandbox access\n${decision.reason ?? `${decision.access}: ${decision.path}`}`,
				["Allow for session", "Decline"],
			);
			if (choice === "Allow for session") {
				grantRemoteSandboxPath(sessionSettings, decision.path, decision.access);
				const updatedFence = resolveSessionFence(ctx.cwd, sessionSettings);
				if (
					updatedFence &&
					!evaluateToolCall({
						toolName: event.toolName,
						input: event.input as Record<string, unknown>,
						cwd: ctx.cwd,
						fence: updatedFence,
					}).block
				)
					return undefined;
			}
		}
		return { block: true, reason: decision.reason };
	});
}
