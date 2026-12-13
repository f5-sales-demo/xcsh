import { expect, test } from "bun:test";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import { RecoveryState } from "@f5-sales-demo/pi-ai/utils/recovery";
import { streamProxy } from "../src/proxy";

test("proxy carries recovery identity, deadlines and exhausted allowances without a second budget", async () => {
	const original = global.fetch;
	const state = new RecoveryState({ id: "proxy-sampling" });
	const statuses: unknown[] = [];
	let payload: any;
	global.fetch = (async (_input: unknown, init?: RequestInit) => {
		payload = JSON.parse(String(init?.body));
		const events = [
			{
				type: "recovery_status",
				status: { id: state.id, phase: "waiting", layer: "stream", attempt: 5, limit: 5, retryAt: 1234 },
			},
			{
				type: "recovery_status",
				status: { id: state.id, phase: "exhausted", layer: "stream", attempt: 5, limit: 5 },
			},
			{
				type: "error",
				reason: "error",
				errorMessage: "Exhausted",
				recoveryId: state.id,
				recoveryFailure: { kind: "transient", stage: "stream", reason: "Response stream interrupted" },
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		];
		return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
	}) as typeof fetch;
	try {
		const stream = streamProxy(
			getBundledModel("openai", "gpt-4o-mini")!,
			{ messages: [] },
			{
				authToken: "synthetic",
				proxyUrl: "https://proxy.example",
				recovery: state,
				onRecoveryStatus: status => statuses.push(status),
			},
		);
		for await (const _event of stream) {
			/* drain */
		}
		expect(payload.options.recoveryId).toBe(state.id);
		expect(statuses).toHaveLength(2);
		expect((await stream.result()).recoveryId).toBe(state.id);
		expect(state.retryAt).toBe(1234);
		expect(state.canRetry({ kind: "transient", stage: "stream", reason: "interrupted" }, "stream")).toBe(false);
	} finally {
		global.fetch = original;
	}
});
