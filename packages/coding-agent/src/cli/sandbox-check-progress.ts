export const SANDBOX_CHECK_PROGRESS_ENV = "XCSH_TEST_SANDBOX_CHECK_PROGRESS";
export const SANDBOX_CHECK_PROGRESS_PREFIX = "xcsh sandbox check progress\t";

export const sandboxCheckPhases = [
	"command entry",
	"setup",
	"structured tools share the boundary",
	"Bash grep pattern remains data (#2931)",
	"Bash Python heredoc remains data (#2931)",
	"workspace read, write, glob, and recursion",
	"system temp supports direct file creation",
	"system temp remains enumerable",
	"operator home remains enumerable",
	"filesystem root remains enumerable",
	"named sibling follows the active boundary",
	"ordinary workspace parent can be enumerated",
	"explicit grant restores private-store enumeration",
	"account container cannot be enumerated",
	"named other account remains reachable",
	"cross-session stores hide listings and keep named access",
	"operator home supports direct file creation",
	"cwd resets across tool calls",
	"fixture cleanup",
	"fixture cleanup complete",
] as const;

export type SandboxCheckPhase = (typeof sandboxCheckPhases)[number];

export function createSandboxCheckProgress(): ((phase: SandboxCheckPhase) => void) | undefined {
	if (process.env[SANDBOX_CHECK_PROGRESS_ENV] !== "1") return undefined;
	const started = performance.now();
	return phase => {
		const elapsed = Math.round(performance.now() - started);
		process.stderr.write(`${SANDBOX_CHECK_PROGRESS_PREFIX}${elapsed} ms\t${phase}\n`);
	};
}
