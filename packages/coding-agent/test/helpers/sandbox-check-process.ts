import { basename } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { SANDBOX_CHECK_PROGRESS_PREFIX, sandboxCheckPhases } from "../../src/cli/sandbox-check-progress";

const ordinaryTimeouts = { processMs: 30_000, testMs: 40_000 };
const intelOnArmTimeouts = { processMs: 60_000, testMs: 75_000 };
const terminationGraceMs = 5_000;
const phases = new Set<string>(sandboxCheckPhases);

export function sandboxCheckTimeouts(
	firstJsonCheck: boolean,
	executable: string | undefined,
	platform = process.platform,
	arch = process.arch,
): { processMs: number; testMs: number } {
	// The macOS signing workflow supplies this basename for its signed Intel artifact.
	return firstJsonCheck &&
		platform === "darwin" &&
		arch === "arm64" &&
		executable &&
		basename(executable) === "xcsh-darwin-x64"
		? intelOnArmTimeouts
		: ordinaryTimeouts;
}

export interface SandboxCheckProcessResult {
	exitCode: number;
	stdout: string;
	lastPhase: string | undefined;
}

export async function waitForSandboxCheckProcess(
	child: Bun.Subprocess<"ignore", "pipe", "pipe">,
	label: string,
	timeoutMs: number,
	graceMs = terminationGraceMs,
): Promise<SandboxCheckProcessResult> {
	const started = performance.now();
	const isRunning = () => child.exitCode === null && child.signalCode === null;
	let lastPhase: string | undefined;
	let deadline: { elapsed: number; phase: string | undefined } | undefined;
	let forceKill: ReturnType<typeof setTimeout> | undefined;
	const timer = setTimeout(() => {
		if (!isRunning()) return;
		deadline = { elapsed: Math.round(performance.now() - started), phase: lastPhase };
		child.kill("SIGTERM");
		forceKill = setTimeout(() => {
			if (isRunning()) child.kill("SIGKILL");
		}, graceMs);
	}, timeoutMs);

	try {
		const lines = createInterface({ input: Readable.fromWeb(child.stderr), crlfDelay: Infinity });
		const drained = (async () => {
			for await (const line of lines) {
				if (!line.startsWith(SANDBOX_CHECK_PROGRESS_PREFIX)) continue;
				const match = /^(\d+ ms)\t([^\t]+)$/.exec(line.slice(SANDBOX_CHECK_PROGRESS_PREFIX.length));
				if (match && phases.has(match[2])) lastPhase = `${match[2]} (${match[1]})`;
			}
		})();
		const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text(), drained]);
		const elapsed = Math.round(performance.now() - started);
		if (deadline) {
			const outcome = child.signalCode ?? `exit ${exitCode}`;
			throw new Error(
				`sandbox check (${label}) timed out after ${deadline.elapsed} ms (limit ${timeoutMs} ms). ` +
					`Phase at deadline: ${deadline.phase ?? "unavailable"}. Last phase: ${lastPhase ?? "unavailable"}. ` +
					`Termination ended with ${outcome} after ${elapsed} ms`,
			);
		}
		if (child.signalCode !== null) {
			throw new Error(`sandbox check (${label}) ended with ${child.signalCode} after ${elapsed} ms`);
		}
		console.info(`sandbox check (${label}) exited ${exitCode} after ${elapsed} ms`);
		return { exitCode, stdout, lastPhase };
	} finally {
		clearTimeout(timer);
		clearTimeout(forceKill);
		if (isRunning()) child.kill("SIGKILL");
		await child.exited;
	}
}
