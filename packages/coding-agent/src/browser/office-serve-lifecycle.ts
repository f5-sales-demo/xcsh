/** Recycle or replace the foreground xcsh service holding the Office pane port. */
import { readlinkSync } from "node:fs";
import { basename } from "node:path";
import { OFFICE_PANE_PORT } from "./office-pane-server";

/** Injectable seams so the wait/signal logic is unit-testable without real procs. */
export interface ServeLifecycleDeps {
	/** PID listening on `port`, or 0 if none/unknown (best-effort via lsof). */
	pidListeningOn: (port: number) => number;
	/** Whether `pid` is a verified xcsh Office service. */
	isOfficeServe: (pid: number) => boolean;
	/** Send a signal to `pid` (process.kill). */
	signal: (pid: number, sig: NodeJS.Signals) => void;
	/** Await `ms` (setTimeout in prod; immediate in tests). */
	sleep: (ms: number) => Promise<void>;
}

export interface SupersedeResult {
	/** True when a stale serve was found and stepped down. */
	superseded: boolean;
	/** The stale PID we signalled (present only when superseded). */
	pid?: number;
}

const WAIT_MS = 3000;
const POLL_MS = 100;

/** Return a PID only when there is exactly one listener to inspect. */
function pidListeningOn(port: number): number {
	try {
		const pids = new Set(
			Bun.spawnSync(["lsof", "-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"])
				.stdout.toString()
				.trim()
				.split("\n")
				.map(Number)
				.filter(pid => Number.isInteger(pid) && pid > 0),
		);
		return pids.size === 1 ? (pids.values().next().value ?? 0) : 0;
	} catch {
		return 0;
	}
}

const XCSH_EXECUTABLE = /^xcsh(?:-(?:darwin|linux)-(?:arm64|x64))?$/;
const OFFICE_SERVICE_ARGS = /\s+office\s+(?:serve|sideload(?:\s+(?:excel|powerpoint|word))?)$/;

/** Verify both the executable name and its Office foreground command. */
export function isOfficeServiceCommand(executable: string, command: string): boolean {
	const binary = basename(executable);
	const args = OFFICE_SERVICE_ARGS.exec(command.trim());
	if (!args) return false;
	const entrypoint = command.trim().slice(0, args.index);
	if (XCSH_EXECUTABLE.test(binary)) {
		return entrypoint === executable || (/^\S+$/.test(entrypoint) && XCSH_EXECUTABLE.test(basename(entrypoint)));
	}
	return (
		binary === "bun" &&
		/^(?:\S*\/)?bun(?:\s+--preload\s+\S+)?\s+(?:.*\/)?packages\/coding-agent\/src\/cli(?:-bootstrap)?\.ts$/.test(
			entrypoint,
		)
	);
}

function executableForPid(pid: number): string | undefined {
	if (process.platform === "linux") {
		return readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "");
	}
	if (process.platform === "darwin") {
		const result = Bun.spawnSync(["lsof", "-nP", "-a", "-p", String(pid), "-d", "txt", "-Fn"]);
		// lsof lists the main executable before the mapped dynamic libraries.
		return result.stdout
			.toString()
			.split("\n")
			.find(line => line.startsWith("n"))
			?.slice(1);
	}
}

function isOfficeServe(pid: number): boolean {
	try {
		const result = Bun.spawnSync(["ps", "-ww", "-p", String(pid), "-o", "uid=", "-o", "command="]);
		const identity = /^\s*(\d+)\s+(.+)$/m.exec(result.stdout.toString());
		if (!identity || Number(identity[1]) !== process.getuid?.()) return false;
		const executable = executableForPid(pid);
		return executable !== undefined && isOfficeServiceCommand(executable, identity[2]);
	} catch {
		return false;
	}
}

const defaultDeps: ServeLifecycleDeps = {
	pidListeningOn,
	isOfficeServe,
	signal: (pid, sig) => process.kill(pid, sig),
	sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

/** SIGTERM `pid` and poll until `port` is released by it, or throw on timeout. */
async function signalAndWait(pid: number, port: number, deps: ServeLifecycleDeps): Promise<void> {
	try {
		deps.signal(pid, "SIGTERM");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
		throw err;
	}
	for (let waited = 0; waited < WAIT_MS; waited += POLL_MS) {
		await deps.sleep(POLL_MS);
		const now = deps.pidListeningOn(port);
		if (now <= 0 || now !== pid) return; // freed (or a different serve took over)
	}
	throw new Error(`Timed out waiting for the previous xcsh Office service (PID ${pid}) to release port ${port}.`);
}

/**
 * Step down a previous xcsh Office service holding `port` so a fresh serve can bind.
 * No-op when the port is free. Throws (without signalling) when the holder is not
 * an xcsh Office service — the caller should surface that rather than kill a stranger.
 */
export async function supersedeStaleServe(
	port = OFFICE_PANE_PORT,
	deps: ServeLifecycleDeps = defaultDeps,
): Promise<SupersedeResult> {
	const pid = deps.pidListeningOn(port);
	if (pid <= 0 || pid === process.pid) return { superseded: false };
	if (!deps.isOfficeServe(pid)) {
		throw new Error(
			`Port ${port} is held by PID ${pid}, which isn't a verified xcsh Office service. Stop it manually, then retry.`,
		);
	}
	await signalAndWait(pid, port, deps);
	return { superseded: true, pid };
}

/**
 * Stop a running xcsh Office service — used by `office recycle` and brew
 * post_install so an upgrade clears the stale serve. Returns a human message;
 * never throws for the ordinary cases (nothing running / foreign holder).
 */
export async function recycleOfficeServe(
	port = OFFICE_PANE_PORT,
	deps: ServeLifecycleDeps = defaultDeps,
): Promise<string> {
	const pid = deps.pidListeningOn(port);
	if (pid <= 0 || pid === process.pid) return "No xcsh Office service is running.";
	if (!deps.isOfficeServe(pid)) {
		return `Port ${port} is held by PID ${pid}, which isn't a verified xcsh Office service — leaving it alone.`;
	}
	await signalAndWait(pid, port, deps);
	return `Stopped the xcsh Office service (PID ${pid}). Run \`xcsh office serve\` from your workspace to restart it.`;
}
