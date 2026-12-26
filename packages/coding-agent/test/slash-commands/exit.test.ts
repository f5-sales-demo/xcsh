import { describe, expect, it, vi } from "bun:test";
import type { ImageDraftSnapshot } from "../../src/modes/components/image-draft";
import { createSessionTeardown, settleWorkBeforeExit } from "../../src/modes/session-teardown";
import type { InteractiveModeContext } from "../../src/modes/types";
import { executeBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";

describe("/exit", () => {
	it.each([false, true])("starts shutdown on submission with isStreaming=%s", async isStreaming => {
		const shutdown = vi.fn(async () => {});
		const ctx = {
			editor: { setText: vi.fn() },
			session: { isStreaming },
			shutdown,
		} as unknown as InteractiveModeContext;
		const submittedDraft: ImageDraftSnapshot = {
			version: 1,
			editor: { text: "/EXIT", cursor: { line: 0, col: 5 }, elements: [] },
			attachments: [],
			sources: {},
		};
		expect(await executeBuiltinSlashCommand("/EXIT", { ctx, submittedDraft, handleBackgroundCommand() {} })).toBe(
			true,
		);
		expect(shutdown).toHaveBeenCalledTimes(1);
		expect(shutdown).toHaveBeenCalledWith({ submittedDraft });
	});
});

describe("graceful exit", () => {
	it("blocks new work, clears queues, cancels supported work, and saves after other jobs settle", async () => {
		const entered = Promise.withResolvers<void>();
		const streaming = Promise.withResolvers<void>();
		const finishedJob = Promise.withResolvers<void>();
		const work = {
			isStreaming: true,
			isCompacting: true,
			isGeneratingHandoff: true,
			isBashRunning: true,
			isPythonRunning: true,
		};
		const makeJob = (type: "terminal" | "telemetry" | "task") => ({
			id: type,
			type,
			status: "running" as const,
			startTime: 0,
			label: type,
		});
		const jobs = [makeJob("terminal"), makeJob("telemetry"), makeJob("task")];
		const session = {
			...work,
			clearQueue: vi.fn(() => ({ steering: ["queued prompt"], followUp: [] })),
			abort: vi.fn(async () => {
				entered.resolve();
				await streaming.promise;
				session.isStreaming = false;
			}),
			abortCompaction: vi.fn(() => {
				session.isCompacting = false;
			}),
			abortHandoff: vi.fn(() => {
				session.isGeneratingHandoff = false;
			}),
			abortBash: vi.fn(() => {
				session.isBashRunning = false;
			}),
			abortPython: vi.fn(() => {
				session.isPythonRunning = false;
			}),
			getAsyncJobSnapshot: () => ({ running: [...jobs], recent: [] }),
			stopSessionJobs: vi.fn((id: string) => {
				jobs.splice(
					jobs.findIndex(job => job.id === id),
					1,
				);
				return [id];
			}),
		};
		const beginDispose = vi.fn();
		const saveDraft = vi.fn(async (_text: string) => {});
		const disposeSession = vi.fn(async () => {});
		const teardown = createSessionTeardown({
			getDraftText: () => "unsent draft",
			beginDispose,
			saveDraft,
			disposeSession,
		});
		const completion = teardown(async () => {
			await settleWorkBeforeExit(session);
			finishedJob.resolve();
		});
		expect(teardown()).toBe(completion);
		await entered.promise;
		expect(beginDispose).toHaveBeenCalledTimes(1);
		expect(session.clearQueue).toHaveBeenCalledTimes(1);
		expect(session.stopSessionJobs.mock.calls).toEqual([["terminal"], ["telemetry"]]);
		expect(session.abortCompaction).toHaveBeenCalledTimes(1);
		expect(session.abortHandoff).toHaveBeenCalledTimes(1);
		expect(session.abortBash).toHaveBeenCalledTimes(1);
		expect(session.abortPython).toHaveBeenCalledTimes(1);
		streaming.resolve();
		await Bun.sleep(35);
		expect(saveDraft).not.toHaveBeenCalled();
		expect(disposeSession).not.toHaveBeenCalled();
		expect(jobs.map(job => job.type)).toEqual(["task"]);
		jobs.pop();
		await finishedJob.promise;
		await completion;
		expect(saveDraft).toHaveBeenCalledTimes(1);
		expect(saveDraft).toHaveBeenCalledWith("unsent draft");
		expect(disposeSession).toHaveBeenCalledTimes(1);
	});

	it("disposes the session and propagates a draft save error", async () => {
		const disposeSession = vi.fn(async () => {});
		const teardown = createSessionTeardown({
			getDraftText: () => "unsent",
			beginDispose() {},
			async saveDraft() {
				throw new Error("disk unavailable");
			},
			disposeSession,
		});
		await expect(teardown(async () => {})).rejects.toThrow("disk unavailable");
		expect(disposeSession).toHaveBeenCalledTimes(1);
	});
});
