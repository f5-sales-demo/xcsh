import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import { AsyncJobManager } from "../src/async/job-manager";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { backgroundJobsLine } from "../src/modes/components/background-jobs";
import { applyRemotePermissionProfile, registerRemotePermissionSettingsAlias } from "../src/sandbox/remote-permissions";
import { createAgentSessionFixture } from "../src/sdk";
import { watchXcTelemetry } from "../src/services/xcsh-telemetry-watch";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm, createCustomMessage } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { BashTool } from "../src/tools/bash";
import { ClockSleepTool } from "../src/tools/clock";
import type { ToolSession } from "../src/tools/index";
import { PollTool } from "../src/tools/poll-tool";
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

	test("keeps the historical background outcome visible without replaying it to the model", () => {
		const outcome = createCustomMessage(
			"async-result-telemetry-fixture",
			"Prior scoped result",
			true,
			undefined,
			new Date().toISOString(),
		);
		expect(outcome.display).toBe(true);
		expect(convertToLlm([outcome])).toEqual([]);
	});

	test("polling a running watch consumes its result and preserves the terminal record", async () => {
		const completed: string[] = [];
		const manager = new AsyncJobManager({
			onJobComplete: id => {
				completed.push(id);
			},
		});
		try {
			const result = Promise.withResolvers<string>();
			const id = manager.register("telemetry", "fixture/watch", () => result.promise);
			const poll = new PollTool(testSession({ asyncJobManager: manager })).execute("poll", { jobs: [id] });
			result.resolve("exact fixture match");
			expect((await poll).details?.jobs[0]?.resultText).toBe("exact fixture match");
			await manager.drainDeliveries();
			expect(completed).toEqual([id]);
		} finally {
			await manager.dispose();
		}
	});

	test("a poll cannot consume an in-flight result after its original scope changes", async () => {
		let scopeCurrent = true;
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		try {
			const result = Promise.withResolvers<string>();
			const id = manager.register("telemetry", "fixture/watch", () => result.promise, {
				isCurrent: () => scopeCurrent,
			});
			const poll = new PollTool(testSession({ asyncJobManager: manager })).execute("poll", { jobs: [id] });
			scopeCurrent = false;
			result.resolve("late fixture match");
			expect((await poll).details?.jobs).toEqual([]);
			expect(manager.getJob(id)).toBeUndefined();
		} finally {
			await manager.dispose();
		}
	});

	test("composer shows watch cadence and adapts to a narrow pane or multiple jobs", () => {
		const now = Date.now();
		const watch = {
			id: "telemetry-fixture",
			type: "telemetry" as const,
			status: "running" as const,
			label: "fixture/poll-lb",
			startTime: now,
			progress: { state: "waiting", nextCheckAt: now + 30_000 },
		};
		expect(backgroundJobsLine([watch], 60, now)).toContain("Telemetry watch waiting | next check");
		expect(backgroundJobsLine([watch], 24, now)).toBe("Telemetry watch waiting");
		expect(backgroundJobsLine([watch, { ...watch, id: "terminal", type: "terminal" }], 24, now)).toBe(
			"2 jobs running | /jobs",
		);
		expect(backgroundJobsLine([], 60, now)).toBe("");
	});

	test("uses one outgoing provider request for the visible background result", async () => {
		const directory = await mkdtemp(join(tmpdir(), "xcsh-watch-delivery-"));
		const requests: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				requests.push(await request.text());
				const events = [
					{ type: "message_start", message: { id: "fixture", usage: { input_tokens: 1 } } },
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
					{ type: "message_stop" },
				];
				return new Response(
					events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
					{
						headers: { "Content-Type": "text/event-stream" },
					},
				);
			},
		});
		const auth = await AuthStorage.create(join(directory, "fixture-auth.db"));
		try {
			auth.setRuntimeApiKey("anthropic", "fixture-provider-key");
			const model = { ...getBundledModel("anthropic", "claude-sonnet-4-5")!, baseUrl: server.url.origin };
			const { session } = await createAgentSessionFixture({
				cwd: directory,
				agentDir: directory,
				authStorage: auth,
				modelRegistry: new ModelRegistry(auth),
				model,
				sessionManager: SessionManager.inMemory(directory),
				settings: Settings.isolated({ "async.enabled": true }),
				toolNames: [],
				skills: [],
				rules: [],
				disableExtensionDiscovery: true,
				enableLsp: false,
			});
			try {
				await session.recordBackgroundOutcome(
					{
						id: "telemetry-fixture",
						ownerId: session.sessionId,
						type: "telemetry",
						status: "completed",
						startTime: Date.now(),
						label: "fixture/poll-lb",
						abortController: new AbortController(),
						promise: Promise.resolve(),
					},
					"Sanitized fixture match",
				);
				expect(requests).toHaveLength(0);
				await session.prompt("Continue with the investigation.");
				await session.prompt("Answer a different question.");
				expect(requests).toHaveLength(2);
				expect(requests[0]).toContain("Sanitized fixture match");
				expect(requests[1]).not.toContain("Sanitized fixture match");
			} finally {
				await session.dispose();
			}
		} finally {
			auth.close();
			server.stop(true);
			await rm(directory, { recursive: true, force: true });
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
				undefined,
				[12],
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
			expect(results.at(-1)?.content[0]).toMatchObject({ text: expect.stringContaining("expected status 12") });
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
