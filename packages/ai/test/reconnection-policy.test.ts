import { expect, test } from "bun:test";
import { classifyRecoveryFailure, RecoveryState, type RecoveryStatus } from "../src/utils/recovery";

function fixture(options = {}) {
	let now = 1_000;
	const delays: number[] = [];
	const events: RecoveryStatus[] = [];
	const state = new RecoveryState({
		...options,
		id: "sampling-test",
		clock: () => now,
		random: () => 0.5,
		sleep: async (ms: number) => {
			delays.push(ms);
			now += ms;
		},
		onStatus: (status: RecoveryStatus) => events.push(status),
	});
	return { state, delays, events };
}
const streamFailure = classifyRecoveryFailure({ code: "ECONNRESET", message: "socket closed" }, "stream");
const connectionFailure = classifyRecoveryFailure({ code: "ECONNREFUSED" }, "connection");

test("runtime disabling stops recovery without resetting its allowance", async () => {
	let enabled = true;
	const state = new RecoveryState({
		isEnabled: () => enabled,
		sleep: async () => {
			enabled = false;
		},
	});
	expect(await state.retry(streamFailure, "stream")).toBe(false);
	expect(state.counters.stream).toBe(1);
	expect(state.canRetry(streamFailure, "stream")).toBe(false);
});

test("bounded jitter stays at the specified ten percent endpoints", async () => {
	for (const [sample, expected] of [
		[0, 180],
		[1, 220],
	] as const) {
		let delay = 0;
		const state = new RecoveryState({
			clock: () => 1000,
			random: () => sample,
			sleep: async ms => {
				delay = ms;
			},
		});
		await state.retry(streamFailure, "request");
		expect(delay).toBeCloseTo(expected, 6);
	}
});

test("sampling recovery has independent five-stream and four-request budgets", async () => {
	const { state, delays } = fixture();
	for (let i = 0; i < 4; i++) expect(await state.retry(streamFailure, "request")).toBe(true);
	expect(await state.retry(streamFailure, "request")).toBe(false);
	for (let i = 0; i < 5; i++) expect(await state.retry(streamFailure, "stream")).toBe(true);
	expect(await state.retry(streamFailure, "stream")).toBe(false);
	expect(delays).toEqual([200, 400, 800, 1600, 200, 400, 800, 1600, 3200]);
});

test("connection waiting is unlimited and does not consume bounded allowances", async () => {
	const { state, delays, events } = fixture();
	for (let i = 0; i < 105; i++) expect(await state.retry(connectionFailure, "stream")).toBe(true);
	expect(delays.slice(0, 7)).toEqual([5000, 10000, 20000, 40000, 60000, 60000, 60000]);
	expect(state.counters).toEqual({ request: 0, stream: 0, connection: 105 });
	expect(events.at(-1)).toMatchObject({ phase: "waiting", layer: "connection", attempt: 105 });
	expect(events.at(-1)?.limit).toBeUndefined();
	expect(state.diagnostics.first).toEqual(connectionFailure);
	expect(state.diagnostics.last).toEqual(connectionFailure);
});

test("disabled retries, internal requests and Bedrock retain bounded behavior", async () => {
	for (const options of [
		{ scope: "internal" },
		{ provider: "amazon-bedrock" },
		{ unboundedConnectionRetries: false },
	]) {
		const { state } = fixture({ ...options, maxRetries: 1 });
		expect(await state.retry(connectionFailure, "stream")).toBe(true);
		expect(await state.retry(connectionFailure, "stream")).toBe(false);
	}
	expect(await fixture({ enabled: false }).state.retry(connectionFailure, "stream")).toBe(false);
});

test("explicit budgets are capped at 100 and explicit base delay survives", async () => {
	const { state, delays } = fixture({ maxRetries: 1000, requestMaxRetries: 0, baseDelayMs: 7 });
	expect(state.options.maxRetries).toBe(100);
	expect(await state.retry(streamFailure, "request")).toBe(false);
	expect(await state.retry(streamFailure, "stream")).toBe(true);
	expect(delays).toEqual([7]);
});

test("server deadline is carried through retries and fallback without resetting budgets", async () => {
	const { state, delays } = fixture({ maxRetries: 1 });
	expect(await state.retry({ ...streamFailure, retryAt: 9_000 }, "stream")).toBe(true);
	await state.fallback(streamFailure);
	expect(state.retryAt).toBe(9_000);
	expect(await state.retry(streamFailure, "stream")).toBe(false);
	expect(delays).toEqual([8000]);
});

test("terminal facts override misleading messages, retry advice and retry flags", () => {
	for (const code of [
		"insufficient_quota",
		"usage_limit_reached",
		"api_spend_limit_exceeded",
		"response_incomplete",
		"invalid_api_key",
		"usage_accounting_failed",
	]) {
		expect(
			classifyRecoveryFailure(
				{ code, message: "fetch failed overloaded retry", status: 429, retryable: true },
				"connection",
			).kind,
		).toBe("terminal");
	}
	expect(
		classifyRecoveryFailure({ status: 401, message: "network error", code: "ECONNRESET" }, "connection").kind,
	).toBe("terminal");
	expect(classifyRecoveryFailure({ name: "AbortError", message: "fetch failed" }, "connection").kind).toBe(
		"interrupted",
	);
	expect(classifyRecoveryFailure(new Error("unknown provider failure"), "connection").kind).toBe("terminal");
});

test("connection eligibility requires transport evidence before headers", () => {
	expect(connectionFailure.kind).toBe("connection");
	expect(classifyRecoveryFailure({ code: "ECONNREFUSED", status: 503 }, "connection").kind).toBe("transient");
	expect(classifyRecoveryFailure({ code: "ECONNRESET" }, "stream").kind).toBe("transient");
	expect(classifyRecoveryFailure({ status: 200, providerFailureCode: "invalid_request" }, "stream").kind).toBe(
		"terminal",
	);
});

test("waiting cancellation releases timers and cannot issue another retry", async () => {
	const controller = new AbortController();
	const state = new RecoveryState({ id: "cancel-test" });
	const pending = state.retry(connectionFailure, "stream", controller.signal);
	controller.abort();
	await expect(pending).rejects.toThrow();
	expect(state.status?.phase).toBe("interrupted");
	expect(await state.retry(connectionFailure, "stream", controller.signal)).toBe(false);
});

test("production hides the first transient WebSocket notice, then restores status on activity", async () => {
	const { state, events } = fixture();
	await state.retry({ ...streamFailure, transport: "websocket" }, "stream");
	expect(events).toHaveLength(0);
	await state.retry({ ...streamFailure, transport: "websocket" }, "stream");
	expect(events.at(-1)?.attempt).toBe(2);
	state.activity();
	expect(events.at(-1)?.phase).toBe("resumed");
});

test("recovery status reasons exclude raw bodies, URLs, secrets and control characters", async () => {
	const { state, events } = fixture();
	await state.retry(
		classifyRecoveryFailure(
			{ status: 503, message: "https://secret.example?token=credential\nAuthorization: Bearer secret\u001b[31m" },
			"request",
		),
		"request",
	);
	expect(events.at(-1)?.reason).toBe("Provider unavailable (HTTP 503)");
});
