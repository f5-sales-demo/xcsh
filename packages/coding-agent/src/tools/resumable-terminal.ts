import { setTimeout as delay } from "node:timers/promises";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@f5-sales-demo/pi-agent-core";
import { type PtyRunResult, PtySession, sanitizeText } from "@f5-sales-demo/pi-natives";
import { type Static, Type } from "@sinclair/typebox";
import type { AsyncJob } from "../async";
import { isRemoteAsk, onRemotePermissionChange } from "../sandbox/remote-permissions";
import { DEFAULT_MAX_BYTES, TailBuffer } from "../session/streaming-output";
import type { ToolSession } from ".";
import { type BashPtyOptions, startBashPty } from "./bash-interactive";
import { ToolError, throwIfAborted } from "./tool-errors";

const writeSchema = Type.Object({
	session_id: Type.String({ description: "ID returned by a yielded Bash tool call" }),
	chars: Type.String({
		maxLength: 16_384,
		description: "Terminal input. Use an empty string to read output or status.",
	}),
	yield_time_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 30_000 })),
});

export type TerminalDetails = {
	session_id: string;
	state: "running" | "exited" | "cancelled" | "timed_out" | "failed";
	exitCode?: number;
	output: string;
	truncated: boolean;
};

type TerminalResult = AgentToolResult<TerminalDetails> & { details: TerminalDetails };

function statusText(
	details: Pick<TerminalDetails, "state" | "exitCode">,
	expectedExitCodes: readonly number[],
): string {
	switch (details.state) {
		case "exited": {
			if (details.exitCode === undefined) return "exited";
			const expected = details.exitCode !== 0 && expectedExitCodes.includes(details.exitCode) ? "expected " : "";
			return `exited with ${expected}status ${details.exitCode}`;
		}
		case "timed_out":
			return "timed out";
		case "cancelled":
			return "cancelled";
		case "failed":
			return "failed to execute";
		default:
			return "running";
	}
}

class ResumableTerminal {
	readonly #pty = new PtySession();
	#buffer = new TailBuffer(DEFAULT_MAX_BYTES);
	#unreadBytes = 0;
	#changed = Promise.withResolvers<void>();
	#ready: Promise<void> = Promise.resolve();
	#state: TerminalDetails["state"] = "running";
	#exitCode?: number;

	constructor(
		readonly isCurrent: () => boolean,
		readonly expectedExitCodes: readonly number[],
	) {}

	async run(session: ToolSession, options: BashPtyOptions, id: string, signal: AbortSignal): Promise<string> {
		const finish = (result: PtyRunResult) => {
			this.#state = result.timedOut ? "timed_out" : result.cancelled ? "cancelled" : "exited";
			this.#exitCode = result.exitCode;
		};
		try {
			finish(
				await startBashPty(this.#pty, session.settings, { ...options, signal }, chunk => {
					this.#append(sanitizeText(chunk.replace(/\r\n?/gu, "\n")));
				}),
			);
		} catch (error) {
			this.#state = signal.aborted ? "cancelled" : "failed";
			this.#append(options.maskSecrets?.(String(error)) ?? String(error));
		} finally {
			this.#changed.resolve();
		}
		return `Terminal ${id} ${statusText({ state: this.#state, exitCode: this.#exitCode }, this.expectedExitCodes)}.`;
	}

	#append(text: string): void {
		if (!text) return;
		this.#buffer.append(text);
		this.#unreadBytes += Buffer.byteLength(text);
		this.#changed.resolve();
		this.#changed = Promise.withResolvers<void>();
	}

	async exchange(
		id: string,
		chars: string,
		waitMs: number,
		signal?: AbortSignal,
		authorize?: () => Promise<void>,
	): Promise<TerminalResult> {
		const previous = this.#ready;
		const next = Promise.withResolvers<void>();
		this.#ready = next.promise;
		try {
			await previous;
			throwIfAborted(signal);
			if (!this.isCurrent()) throw new ToolError("The terminal's session or permissions changed.");
			if (chars) {
				if (this.#state !== "running")
					throw new ToolError(`Terminal ${id} has ended. Send empty input to read its output.`);
				await authorize?.();
				throwIfAborted(signal);
				if (!this.isCurrent()) throw new ToolError("The terminal's session or permissions changed.");
				if (this.#state !== "running")
					throw new ToolError(`Terminal ${id} has ended. Send empty input to read its output.`);
				this.#pty.write(chars);
			}
			if (this.#state === "running" && this.#unreadBytes === 0) {
				const finished = new AbortController();
				const waitSignal = signal ? AbortSignal.any([signal, finished.signal]) : finished.signal;
				try {
					await Promise.race([this.#changed.promise, delay(waitMs, undefined, { signal: waitSignal })]);
				} finally {
					finished.abort();
				}
			}
			throwIfAborted(signal);
			if (!this.isCurrent()) throw new ToolError("The terminal's session or permissions changed.");
			const output = this.#buffer.text();
			const truncated = this.#unreadBytes > DEFAULT_MAX_BYTES;
			this.#buffer = new TailBuffer(DEFAULT_MAX_BYTES);
			this.#unreadBytes = 0;
			const details = { session_id: id, state: this.#state, exitCode: this.#exitCode, output, truncated };
			const status = `Terminal ${id} ${statusText(details, this.expectedExitCodes)}.`;
			const nextStep = details.state === "running" ? " Use write_stdin with this session_id to continue." : "";
			const text = [status + nextStep, truncated ? "Older unread output was truncated." : "", output]
				.filter(Boolean)
				.join("\n");
			return { content: [{ type: "text", text }], details };
		} finally {
			next.resolve();
		}
	}
}

const terminals = new WeakMap<AsyncJob, ResumableTerminal>();

export async function startResumableTerminal(
	session: ToolSession,
	options: BashPtyOptions,
	label: string,
	yieldMs: number,
	isCurrent: () => boolean,
	signal?: AbortSignal,
	expectedExitCodes: readonly number[] = [],
): Promise<TerminalResult> {
	throwIfAborted(signal);
	const manager = session.asyncJobManager;
	if (!manager) throw new ToolError("Terminal job manager unavailable for this session.");
	const context = await session.getContextService?.();
	throwIfAborted(signal);
	if (!isCurrent()) throw new ToolError("The terminal's session or permissions changed.");
	const terminal = new ResumableTerminal(isCurrent, expectedExitCodes);
	const id = manager.register("terminal", label, async ({ jobId, signal }) => {
		const revalidate = () => {
			try {
				if (isCurrent()) return;
			} catch {
				// An unavailable permission boundary cannot authorize further execution.
			}
			manager.cancel(jobId);
		};
		const stopWatchingPermissions = onRemotePermissionChange(session.settings, revalidate);
		context?.onContextChange(revalidate);
		try {
			return await terminal.run(session, options, jobId, signal);
		} finally {
			context?.offContextChange(revalidate);
			stopWatchingPermissions();
		}
	});
	terminals.set(manager.getJob(id)!, terminal);
	manager.watchJobs([id]);
	try {
		// The initial yield window collects early output and ends early only if the command exits.
		const job = manager.getJob(id)!;
		const wait = new AbortController();
		const waitSignal = signal ? AbortSignal.any([wait.signal, signal]) : wait.signal;
		try {
			await Promise.race([job.promise, delay(yieldMs, undefined, { signal: waitSignal })]);
		} finally {
			wait.abort();
		}
		const result = await terminal.exchange(id, "", 0, signal);
		if (result.details.state !== "running") manager.acknowledgeDeliveries([id]);
		return result;
	} catch (error) {
		manager.cancel(id);
		throw error;
	} finally {
		manager.unwatchJobs([id]);
	}
}

export class WriteStdinTool implements AgentTool<typeof writeSchema, TerminalDetails> {
	readonly name = "write_stdin";
	readonly label = "Terminal input";
	readonly description = "Send input to a Bash PTY started with yield_time_ms, or read new output and exit status.";
	readonly parameters = writeSchema;
	readonly concurrency = "exclusive" as const;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_toolCallId: string,
		{ session_id, chars, yield_time_ms }: Static<typeof writeSchema>,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<TerminalDetails>,
		context?: AgentToolContext,
	): Promise<TerminalResult> {
		if (!this.session.settings.get("async.enabled"))
			throw new ToolError("Resumable terminals require async.enabled.");
		const manager = this.session.asyncJobManager;
		const job = manager?.getJob(session_id);
		const terminal = job && terminals.get(job);
		if (!manager || !job || !terminal || job.ownerId !== this.session.getSessionId?.())
			throw new ToolError(`Terminal session ${session_id} is unavailable in this session.`);
		if (!terminal.isCurrent()) {
			manager.cancel(session_id);
			throw new ToolError("The terminal's session or permissions changed.");
		}
		return terminal.exchange(session_id, chars, yield_time_ms ?? (chars ? 250 : 5_000), signal, async () => {
			if (job.status !== "running") throw new ToolError(`Terminal ${session_id} is no longer running.`);
			if (!isRemoteAsk(this.session.settings)) return;
			const preview = JSON.stringify(sanitizeText(chars.slice(0, 160)));
			const title = `Approve input to terminal ${session_id}\n${preview}${chars.length > 160 ? "…" : ""}`;
			const choice = await context?.ui?.select(title, ["Allow once", "Decline"], { signal });
			if (choice !== "Allow once") throw new ToolError("Terminal input declined.");
			if (job.status !== "running") throw new ToolError(`Terminal ${session_id} is no longer running.`);
		});
	}
}
