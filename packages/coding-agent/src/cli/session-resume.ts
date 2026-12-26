import * as os from "node:os";
import * as path from "node:path";
import { getSessionsDir, isContextId, normalizePathForComparison, pathIsWithin } from "@f5-sales-demo/pi-utils";
import { CliUsageError } from "@f5-sales-demo/pi-utils/cli";
import chalk from "chalk";
import type { TenantContextSelection } from "../services/tenant-session";
import { isDelegatedTenant } from "../services/xcsh-delegated-access";
import {
	isPreviousManagedTenantLayout,
	loadEntriesFromFile,
	resolveResumableSession,
	type SessionInfo,
	SessionManager,
} from "../session/session-manager";
import { FileSessionStorage } from "../session/session-storage";
import type { Args } from "./args";
import { chooseResumeDirectory, selectSession } from "./session-picker";

export type StartupResume =
	| { kind: "quit" }
	| {
			kind: "resume" | "fresh";
			cwd: string;
			sessionDir?: string;
			open: () => Promise<SessionManager>;
			tenant?: TenantContextSelection;
	  };

const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/** Format the shell-visible summary of a successfully closed interactive session. */
export async function getSessionExitSummary(manager: SessionManager): Promise<string> {
	const lines: string[] = [];
	const usage = manager.getUsageStatistics();
	const input = usage.input + usage.cacheWrite;
	if (input || usage.output || usage.cacheRead) {
		const reasoning = manager.getEntries().reduce((sum, entry) => {
			return entry.type === "message" && entry.message.role === "assistant"
				? sum + (entry.message.usage.reasoningTokens ?? 0)
				: sum;
		}, 0);
		const count = (tokens: number) => tokens.toLocaleString("en-US");
		const cached = usage.cacheRead > 0 ? ` (+ ${count(usage.cacheRead)} cached)` : "";
		const reasoned = reasoning > 0 ? ` (reasoning ${count(reasoning)})` : "";
		lines.push(
			`Token usage: total=${count(input + usage.output)} input=${count(input)}${cached} output=${count(usage.output)}${reasoned}`,
		);
	}
	if (!manager.isPersisted()) return lines.join("\n");

	const id = manager.getSessionId();
	const file = manager.getSessionFile();
	if (!file || !manager.hasPersistedSessionFile() || (!manager.hasConversation() && !manager.hasSavedDraft())) {
		lines.push(`Session ID: ${id}`);
		return lines.join("\n");
	}

	const absolute = path.resolve(file);
	let catalogMatch = false;
	if (
		(!manager.getResumeSessionDir() || manager.tenantWorkspace) &&
		pathIsWithin(getSessionsDir(), absolute) &&
		/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)
	) {
		const match = await resolveResumableSession(id, manager.getCwd()).catch(() => undefined);
		catalogMatch = Boolean(
			match && normalizePathForComparison(match.session.path) === normalizePathForComparison(absolute),
		);
	}
	const command = `xcsh resume ${catalogMatch ? id : shellQuote(absolute)}`;
	lines.push("To continue this session, run:", `  ${chalk.cyan(command)}`);
	const title = Bun.stripANSI(manager.getResumePickerTitle() ?? "")
		.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
		.trim();
	if (title) {
		const picker = catalogMatch
			? "xcsh resume --all"
			: `xcsh resume --all --session-dir ${shellQuote(path.dirname(absolute))}`;
		lines.push(`Or run ${chalk.cyan(picker)} and select ${chalk.cyan(title)}.`);
	}
	return lines.join("\n");
}

async function tenantResume(file: string, expected?: Pick<SessionInfo, "id" | "fileIdentity">) {
	const storage = new FileSessionStorage();
	if (!storage.existsSync(file)) return undefined;
	const { fileIdentity } = storage.statSync(file);
	const [header, ...entries] = await loadEntriesFromFile(file, storage);
	if (header?.type !== "session" || !header.tenantWorkspace) return undefined;
	if (
		(expected && (header.id !== expected.id || fileIdentity !== expected.fileIdentity)) ||
		storage.statSync(file).fileIdentity !== fileIdentity
	) {
		throw new CliUsageError("The selected tenant session changed. Select it again.");
	}
	const binding = header.contextBinding;
	if (isPreviousManagedTenantLayout(header)) {
		throw new CliUsageError("This managed tenant journal belongs to the previous alpha workspace layout.");
	}
	if (
		!binding ||
		!isContextId(binding.profileId) ||
		typeof binding.projectRoot !== "string" ||
		!path.isAbsolute(binding.projectRoot) ||
		typeof binding.origin !== "string"
	) {
		throw new CliUsageError("The saved tenant session has an invalid profile binding.");
	}
	const routeName = entries.findLast(entry => entry.type === "context_change")?.managedRoute;
	const managed = {
		kind: "managed" as const,
		routeName,
		tenantId: binding.tenant?.kind === "managed" ? binding.tenant.tenantId : undefined,
	};
	const scope =
		binding.tenant?.kind === "operating"
			? { kind: "operating" as const }
			: isDelegatedTenant(managed)
				? { ...managed, kind: "managed" as const }
				: undefined;
	if (!scope) throw new CliUsageError("The saved tenant session has no verified route.");
	return {
		project: binding.projectRoot,
		selection: {
			target: { name: binding.profileId },
			scope,
			expectedOrigin: binding.origin,
			sessionFile: file,
			expectedSession: { id: header.id, fileIdentity },
		} satisfies TenantContextSelection,
	};
}

export async function prepareSessionResume(args: Args, cwd: string): Promise<StartupResume> {
	const sessionDir = args.sessionDir ? path.resolve(cwd, args.sessionDir) : undefined;
	const hasTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
	const selectTenant = async (filePath: string, expected?: SessionInfo) => {
		const saved = await tenantResume(filePath, expected);
		if (!saved) return undefined;
		if (args.cwd !== undefined && normalizePathForComparison(cwd) !== normalizePathForComparison(saved.project))
			throw new CliUsageError(
				"A tenant session must resume in its saved project. Remove --cd or select that project.",
			);
		return saved;
	};
	const explicitPath = async (filePath: string): Promise<StartupResume> => {
		const saved = await selectTenant(filePath);
		return {
			kind: "resume",
			cwd: saved?.project ?? cwd,
			sessionDir,
			tenant: saved?.selection,
			open: () => SessionManager.open(filePath, sessionDir, undefined, args.cwd === undefined ? undefined : cwd),
		};
	};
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
		target = (await SessionManager.listForResume(cwd, Boolean(args.all), sessionDir)).find(
			session => !session.archived,
		);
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
	const saved = await selectTenant(target.path, target);
	let runtimeCwd = saved?.project ?? cwd;
	if (
		!saved &&
		args.cwd === undefined &&
		target.cwd &&
		normalizePathForComparison(target.cwd) !== normalizePathForComparison(cwd)
	) {
		if (!hasTerminal || args.print || args.mode || args.requireToolCall) {
			throw new CliUsageError(`Session is saved in "${target.cwd}". Use --cd to choose the working directory.`);
		}
		const chosen = await chooseResumeDirectory(cwd, target.cwd);
		if (chosen === undefined) return { kind: "quit" };
		runtimeCwd = chosen;
	}
	const selected = target;
	return {
		kind: "resume",
		cwd: runtimeCwd,
		sessionDir,
		tenant: saved?.selection,
		open: () => SessionManager.openExisting(selected, runtimeCwd, sessionDir),
	};
}
