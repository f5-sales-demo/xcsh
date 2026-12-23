import { describe, expect, test } from "bun:test";
import { AsyncJobManager } from "../src/async/job-manager";
import { Settings } from "../src/config/settings";
import { applyRemotePermissionProfile, registerRemotePermissionSettingsAlias } from "../src/sandbox/remote-permissions";
import { watchXcTelemetry } from "../src/services/xcsh-telemetry-watch";
import { BashTool } from "../src/tools/bash";
import { ClockSleepTool } from "../src/tools/clock";
import type { ToolSession } from "../src/tools/index";
import { startResumableTerminal, WriteStdinTool } from "../src/tools/resumable-terminal";
import { XcshApiTool } from "../src/tools/xcsh-api";

function testSession(overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({}),
		...overrides,
	};
}

describe("background polling", () => {
	test("a foreground wait wakes for steering and reports monotonic elapsed time", async () => {
		const source = Promise.withResolvers<void>();
		const tool = new ClockSleepTool(testSession({ waitForSteering: () => source.promise }));
		const waiting = tool.execute("wait", { duration_ms: 2_000 });
		await Bun.sleep(20);
		source.resolve();
		const result = await waiting;
		expect(result.details).toMatchObject({ status: "steered", duration_ms: 2_000 });
		expect(result.details.elapsed_ms).toBeGreaterThanOrEqual(10);
		expect(result.details.elapsed_ms).toBeLessThan(1_000);
	});

	test("a timed wait lasts for its duration and Escape aborts a separate wait", async () => {
		const tool = new ClockSleepTool(testSession());
		expect((await tool.execute("wait", { duration_ms: 12 })).details.elapsed_ms).toBeGreaterThanOrEqual(12);
		const abort = new AbortController();
		const waiting = tool.execute("escape", { duration_ms: 6_000 }, abort.signal);
		abort.abort();
		expect((await waiting).details.status).toBe("cancelled");
	});

	test("a cancelled job is inaccessible to a different session owner", async () => {
		let owner = "initial";
		const manager = new AsyncJobManager({ getOwnerId: () => owner, onJobComplete: () => {} });
		try {
			const id = manager.register("terminal", "fixture", async () => "completed");
			await manager.waitForAll();
			owner = "replacement";
			expect(manager.getJob(id)).toBeUndefined();
			expect(manager.getAllJobs()).toEqual([]);
			expect(manager.getRecentJobs()).toEqual([]);
			expect(manager.cancel(id)).toBe(false);
		} finally {
			await manager.dispose();
		}
	});

	test("telemetry retries and distinguishes exact matches, empty reads, and failed coverage", async () => {
		const attempts = { access: 0, security: 0 };
		const correct = { namespace: "fixture", vh_name: "ves-io-http-loadbalancer-fixture-lb", req_id: "req-exact" };
		const result = await watchXcTelemetry(
			{
				namespace: "fixture",
				loadBalancer: "fixture-lb",
				source: "both",
				filter: { requestId: "req-exact" },
				intervalMs: 15,
				timeoutMs: 500,
			},
			{
				isCurrent: () => true,
				read: async (source, path, payload) => {
					expect(path).toStartWith("/api/data/namespaces/fixture/");
					expect(payload.query).toBe(
						'{namespace="fixture",vh_name="ves-io-http-loadbalancer-fixture-lb",req_id="req-exact"}',
					);
					const count = ++attempts[source];
					if (source === "access" && count === 1) return { status: 503 };
					if (source === "security" && count === 1) return { status: 200, body: { events: [] } };
					if (source === "access" && count === 2)
						return { status: 200, body: { logs: [{ ...correct, req_id: "req-exact-extra" }], total_hits: 2 } };
					return { status: 200, body: source === "access" ? { logs: [correct] } : { events: [correct] } };
				},
			},
		);
		expect(result.status).toBe("matched");
		expect(result.firstObserved).toBe("security");
		expect(result.sources).toMatchObject({
			access: { errors: 1, partial: 1, complete: 1 },
			security: { errors: 0, partial: 0, complete: 2, empty: 1 },
		});
		expect(attempts).toEqual({ access: 3, security: 2 });
	});

	test("a resumed PTY consumes output once and keeps its final exit status", async () => {
		const manager = new AsyncJobManager({ getOwnerId: () => "fixture", onJobComplete: () => {} });
		const session = testSession({ asyncJobManager: manager, getSessionId: () => "fixture" });
		try {
			const initial = await startResumableTerminal(
				session,
				{
					command: "printf 'input> '; IFS= read -r line; printf 'receipt:%s\\n' \"$line\"; exit 12",
					cwd: process.cwd(),
					timeoutMs: 3_000,
					fence: undefined,
				},
				"fixture terminal",
				300,
				() => true,
			);
			expect(initial.details).toMatchObject({ state: "running" });
			expect(initial.content[0]).toMatchObject({ text: expect.stringContaining("input>") });
			const tool = new WriteStdinTool(session);
			const id = initial.details.session_id;
			const results = [await tool.execute("send", { session_id: id, chars: "hello\n", yield_time_ms: 600 })];
			while (results.at(-1)?.details.state === "running") {
				results.push(await tool.execute("read", { session_id: id, chars: "", yield_time_ms: 600 }));
			}
			expect(results.map(result => result.details.output).join("")).toContain("receipt:hello");
			expect(results.at(-1)?.details.exitCode).toBe(12);
			expect((await tool.execute("again", { session_id: id, chars: "" })).details).toMatchObject({
				output: "",
				exitCode: 12,
			});
		} finally {
			await manager.dispose();
		}
	});

	test("empty polling does not need approval, but each model write does", async () => {
		const manager = new AsyncJobManager({ getOwnerId: () => "fixture", onJobComplete: () => {} });
		const settings = Settings.isolated({});
		const toolSettings = Settings.isolated({});
		registerRemotePermissionSettingsAlias(toolSettings, settings);
		const setAsk = () =>
			applyRemotePermissionProfile(settings, {
				approvalPolicy: "on-request",
				approvalsReviewer: "user",
				sandboxPolicy: {
					type: "workspaceWrite",
					writableRoots: [],
					networkAccess: false,
					excludeTmpdirEnvVar: false,
					excludeSlashTmp: false,
				},
				activePermissionProfile: { id: ":workspace" },
			});
		setAsk();
		const session = testSession({ settings: toolSettings, asyncJobManager: manager, getSessionId: () => "fixture" });
		try {
			await expect(
				new BashTool(session).execute("bash", { command: "printf hello", yield_time_ms: 100 }),
			).rejects.toThrow("Terminal execution declined");
			const initial = await startResumableTerminal(
				session,
				{
					command: "printf 'waiting>'; read -r line; printf 'received:%s' \"$line\"",
					cwd: process.cwd(),
					timeoutMs: 3_000,
					fence: undefined,
				},
				"approval fixture",
				300,
				() => true,
			);
			const tool = new WriteStdinTool(session);
			const id = initial.details.session_id;
			await expect(tool.execute("send", { session_id: id, chars: "denied\n" })).rejects.toThrow(
				"Terminal input declined",
			);
			expect((await tool.execute("read", { session_id: id, chars: "", yield_time_ms: 25 })).details).toMatchObject({
				state: "running",
				output: "",
			});
			expect(manager.cancel(id)).toBe(true);
			await manager.waitForAll();
			expect((await tool.execute("settled", { session_id: id, chars: "" })).details.state).toBe("cancelled");
		} finally {
			await manager.dispose();
		}
	});

	test("an in-flight telemetry read that outlives its scope cannot register a match", async () => {
		let current = true;
		const result = await watchXcTelemetry(
			{
				namespace: "fixture",
				loadBalancer: "fixture-lb",
				source: "access",
				filter: { path: "/exact" },
				intervalMs: 10,
				timeoutMs: 100,
			},
			{
				isCurrent: () => current,
				read: async () => {
					current = false;
					return {
						status: 200,
						body: { logs: [{ req_path: "/exact", vh_name: "ves-io-http-loadbalancer-fixture-lb" }] },
					};
				},
			},
		);
		expect(result.status).toBe("scope_changed");
		expect(result.firstObserved).toBeUndefined();
	});

	test("a watch sends a literal path only to its admitted origin", async () => {
		const requests: { path: string; query: string }[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const path = new URL(request.url).pathname;
				const payload = (await request.json()) as { query: string };
				requests.push({ path, query: payload.query });
				return new Response(null, { status: 307, headers: { Location: "/unexpected" } });
			},
		});
		const settings = Settings.isolated({
			"xcsh.contextAuthority": "context",
			"bash.environment": {
				XCSH_CONTEXT_NAME: "fixture",
				XCSH_NAMESPACE: "fixture",
				XCSH_API_URL: server.url.origin,
				XCSH_API_TOKEN: "fixture-credential",
			},
		});
		try {
			const tool = new XcshApiTool(testSession({ settings }));
			const result = await tool.execute("watch", {
				method: "POST",
				watch: {
					namespace: "fixture",
					loadBalancer: "fixture-lb",
					filter: { path: "/$XCSH_NAMESPACE" },
					source: "access",
					intervalMs: 1_000,
					timeoutMs: 1_000,
				},
			});
			expect(result.details?.watch).toMatchObject({ status: "timeout", sources: { access: { errors: 1 } } });
			expect(requests).toEqual([
				{
					path: "/api/data/namespaces/fixture/access_logs",
					query: '{namespace="fixture",vh_name="ves-io-http-loadbalancer-fixture-lb",req_path="/$XCSH_NAMESPACE"}',
				},
			]);
		} finally {
			server.stop(true);
		}
	});
});
