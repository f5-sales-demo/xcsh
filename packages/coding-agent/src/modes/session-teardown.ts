import { logger } from "@f5-sales-demo/pi-utils";
import type { AgentSession } from "../session/agent-session";

export interface SessionTeardownDeps {
	getDraftText: () => string;
	beginDispose: () => void;
	saveDraft: (text: string) => Promise<void>;
	disposeSession: () => Promise<void>;
}

export type SessionTeardown = (prepare?: () => Promise<void>) => Promise<void>;

/** Build a one-shot teardown shared by interactive and postmortem exits. */
export function createSessionTeardown(deps: SessionTeardownDeps): SessionTeardown {
	let pending: Promise<void> | undefined;
	const run: SessionTeardown = async prepare => {
		const draft = deps.getDraftText();
		deps.beginDispose();
		try {
			await prepare?.();
			try {
				await deps.saveDraft(draft);
			} catch (error) {
				if (prepare) throw error;
				logger.warn("Failed to save session draft during teardown", { error: String(error) });
			}
		} finally {
			await deps.disposeSession();
		}
	};
	return prepare => (pending ??= run(prepare));
}

/** Stop work that would keep /exit open, then give other jobs time to finish. */
export async function settleWorkBeforeExit(
	session: Pick<
		AgentSession,
		| "clearQueue"
		| "abort"
		| "abortCompaction"
		| "abortHandoff"
		| "abortBash"
		| "abortPython"
		| "isStreaming"
		| "isCompacting"
		| "isGeneratingHandoff"
		| "isBashRunning"
		| "isPythonRunning"
		| "getAsyncJobSnapshot"
		| "stopSessionJobs"
	>,
): Promise<void> {
	session.clearQueue();
	session.abortCompaction();
	session.abortHandoff();
	session.abortBash();
	session.abortPython();
	const stopJobs = () => {
		const jobs = session.getAsyncJobSnapshot({ recentLimit: 0 })?.running ?? [];
		for (const job of jobs) {
			if (job.type === "terminal" || job.type === "telemetry") session.stopSessionJobs(job.id);
		}
		return jobs.length;
	};
	// A foreground tool can be waiting on a terminal. Cancel its job before joining it.
	stopJobs();
	await session.abort();
	while (
		session.isStreaming ||
		session.isCompacting ||
		session.isGeneratingHandoff ||
		session.isBashRunning ||
		session.isPythonRunning
	)
		await Bun.sleep(10);
	while (stopJobs() > 0) await Bun.sleep(25);
}
