import type { Args } from "./args";

export function isInteractiveTerminal(
	args: Pick<Args, "print" | "mode" | "requireToolCall">,
	stdinIsTty = process.stdin.isTTY,
	stdoutIsTty = process.stdout.isTTY,
): boolean {
	return Boolean(stdinIsTty && stdoutIsTty && !args.print && !args.mode && !args.requireToolCall);
}

export function shouldShowStartupFeedback(
	args: Pick<Args, "print" | "mode" | "requireToolCall" | "quietStartup">,
	stdinIsTty: boolean | undefined,
	stdoutIsTty: boolean | undefined,
	quiet: boolean,
): boolean {
	return !quiet && !args.quietStartup && isInteractiveTerminal(args, stdinIsTty, stdoutIsTty);
}
