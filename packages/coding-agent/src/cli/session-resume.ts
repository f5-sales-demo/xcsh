import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { normalizePathForComparison } from "@f5-sales-demo/pi-utils";
import { CliUsageError } from "@f5-sales-demo/pi-utils/cli";
import { resolveResumableSession, type SessionInfo, SessionManager } from "../session/session-manager";
import type { Args } from "./args";
import { selectSession } from "./session-picker";

export type StartupResume =
	| { kind: "quit" }
	| {
			kind: "resume" | "fresh";
			cwd: string;
			sessionDir?: string;
			open: () => Promise<SessionManager>;
	  };

async function chooseWorkingDirectory(current: string, saved: string): Promise<string | undefined> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	rl.once("SIGINT", () => rl.close());
	try {
		process.stdout.write(
			`Session working directory differs from the current directory.\n  1. Current: ${JSON.stringify(current)}\n  2. Saved:   ${JSON.stringify(saved)}\nChoose a directory [1/2, default 1]: `,
		);
		for await (const line of rl) {
			const choice = line.trim();
			if (choice === "" || choice === "1") return current;
			if (choice === "2") return saved;
			process.stdout.write("Choose 1 for current or 2 for saved: ");
		}
		return undefined;
	} finally {
		rl.close();
	}
}

export async function prepareSessionResume(args: Args, cwd: string): Promise<StartupResume> {
	const sessionDir = args.sessionDir ? path.resolve(cwd, args.sessionDir) : undefined;
	const hasTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
	const explicitPath = (filePath: string): StartupResume => ({
		kind: "resume",
		cwd,
		sessionDir,
		open: () => SessionManager.open(filePath, sessionDir, undefined, args.cwd === undefined ? undefined : cwd),
	});
	let target: SessionInfo | undefined;
	if (typeof args.resume === "string") {
		const name = args.resume;
		const filePath = path.resolve(cwd, name.startsWith("~/") ? path.join(os.homedir(), name.slice(2)) : name);
		const looksLikePath = name.includes("/") || name.includes("\\") || name.endsWith(".jsonl");
		if (looksLikePath && (name.endsWith(".jsonl") || (await Bun.file(filePath).exists()))) {
			return explicitPath(filePath);
		}
		target = (await resolveResumableSession(name, cwd, sessionDir))?.session;
		if (!target) {
			if (looksLikePath) return explicitPath(filePath);
			throw new CliUsageError(`Session "${name}" not found.`);
		}
	} else if (args.last) {
		[target] = await SessionManager.listForResume(cwd, Boolean(args.all), sessionDir);
	} else {
		if (!hasTerminal || args.print || args.mode || args.requireToolCall) {
			throw new CliUsageError(
				"The resume picker requires an interactive terminal. Specify a session or use --last.",
			);
		}
		const current = await SessionManager.listForResume(cwd, false, sessionDir);
		const all = await SessionManager.listForResume(cwd, true, sessionDir);
		const catalog = [...new Map([...all, ...current].map(item => [item.path, item])).values()];
		const result = await selectSession(current, catalog, Boolean(args.all));
		if (result === "quit") return { kind: "quit" };
		if (result !== "fresh") target = result;
	}

	if (!target) {
		return { kind: "fresh", cwd, sessionDir, open: async () => SessionManager.create(cwd, sessionDir) };
	}
	let runtimeCwd = cwd;
	if (
		args.cwd === undefined &&
		target.cwd &&
		normalizePathForComparison(target.cwd) !== normalizePathForComparison(cwd)
	) {
		if (!hasTerminal || args.print || args.mode || args.requireToolCall) {
			throw new CliUsageError(`Session is saved in "${target.cwd}". Use --cd to choose the working directory.`);
		}
		const chosen = await chooseWorkingDirectory(cwd, target.cwd);
		if (chosen === undefined) return { kind: "quit" };
		runtimeCwd = chosen;
	}
	const selected = target;
	return {
		kind: "resume",
		cwd: runtimeCwd,
		sessionDir,
		open: () => SessionManager.openExisting(selected, runtimeCwd, sessionDir),
	};
}
