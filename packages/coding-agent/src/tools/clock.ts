import { setTimeout as delay } from "node:timers/promises";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@f5-sales-demo/pi-agent-core";
import { type Static, Type } from "@sinclair/typebox";
import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";

const MAX_SLEEP_MS = 12 * 60 * 60 * 1000;
const sleepSchema = Type.Object({
	duration_ms: Type.Integer({ minimum: 1, maximum: MAX_SLEEP_MS, description: "Milliseconds to wait" }),
});

type SleepDetails = {
	status: "waiting" | "elapsed" | "steered" | "cancelled";
	duration_ms: number;
	elapsed_ms: number;
};

export class ClockSleepTool implements AgentTool<typeof sleepSchema, SleepDetails> {
	readonly name = "clock_sleep";
	readonly label = "Wait";
	readonly description =
		"Wait inside this turn, then continue with a fresh observation. User steering or Escape ends the wait early.";
	readonly parameters = sleepSchema;
	readonly concurrency = "exclusive" as const;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_toolCallId: string,
		{ duration_ms }: Static<typeof sleepSchema>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<SleepDetails>,
	): Promise<AgentToolResult<SleepDetails> & { details: SleepDetails }> {
		if (!Number.isInteger(duration_ms) || duration_ms < 1 || duration_ms > MAX_SLEEP_MS)
			throw new ToolError(`duration_ms must be between 1 and ${MAX_SLEEP_MS}.`);
		const started = performance.now();
		const controller = new AbortController();
		const waitSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		const result = (status: SleepDetails["status"], text: string) => ({
			content: [{ type: "text" as const, text }],
			details: { status, duration_ms, elapsed_ms: Math.floor(performance.now() - started) },
		});
		const wait = async () => {
			let remaining = duration_ms;
			while (remaining > 0) {
				await delay(Math.ceil(remaining), undefined, { signal: waitSignal });
				remaining = duration_ms - (performance.now() - started);
			}
			return "elapsed" as const;
		};
		if (signal?.aborted) return result("cancelled", "Wait cancelled.");
		onUpdate?.(result("waiting", `Waiting ${duration_ms} ms. Escape cancels the wait.`));
		try {
			const steering = this.session.waitForSteering?.(waitSignal);
			const status = steering ? await Promise.race([wait(), steering.then(() => "steered" as const)]) : await wait();
			if (signal?.aborted) return result("cancelled", "Wait cancelled.");
			return result(status, status === "elapsed" ? "Wait complete." : "Wait interrupted by user steering.");
		} catch (error) {
			if (signal?.aborted) return result("cancelled", "Wait cancelled.");
			throw error;
		} finally {
			controller.abort();
		}
	}
}

const timeSchema = Type.Object({});

export class ClockCurrTimeTool implements AgentTool<typeof timeSchema, { current_time: string }> {
	readonly name = "clock_curr_time";
	readonly label = "Current time";
	readonly description = "Read the current date and time in UTC.";
	readonly parameters = timeSchema;

	async execute() {
		const current_time = new Date().toISOString();
		return { content: [{ type: "text" as const, text: current_time }], details: { current_time } };
	}
}
