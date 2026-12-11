import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { writeFile } from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentTool, ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { type AssistantMessage, Effort } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { Type } from "@sinclair/typebox";
import { ModelRegistry } from "../src/config/model-registry";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { EventController } from "../src/modes/controllers/event-controller";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { initTheme } from "../src/modes/theme/theme";
import defaultModePrompt from "../src/prompts/system/default-mode-active.md" with { type: "text" };
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";

describe("InteractiveMode plan review rendering", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;
	let mode: InteractiveMode;
	let toolRegistry: Map<string, AgentTool>;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		_resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-plan-review-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-5-5");
		if (!model) {
			throw new Error("Expected claude-sonnet-5-5 to exist in registry");
		}

		toolRegistry = new Map();
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				convertToLlm,
				initialState: {
					model,
					systemPrompt: "Test",
					tools: [],
					messages: [],
				},
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			toolRegistry,
		});
		mode = new InteractiveMode(session, "test");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		_resetSettingsForTest();
	});

	function assistant(
		content: AssistantMessage["content"],
		stopReason: AssistantMessage["stopReason"] = "stop",
	): AssistantMessage {
		return {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: session.model!.id,
			stopReason,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
	}

	function answer(markdown: string): AssistantMessage {
		return assistant([{ type: "text", text: `<proposed_plan>\n${markdown}\n</proposed_plan>` }]);
	}

	function complete(message: AssistantMessage): AssistantMessageEventStream {
		const stream = new AssistantMessageEventStream();
		if (message.stopReason === "error" || message.stopReason === "aborted")
			stream.push({ type: "error", reason: message.stopReason, error: message });
		else
			stream.push({
				type: "done",
				reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
				message,
			});
		return stream;
	}

	async function offer(markdown: string) {
		const available = Promise.withResolvers<void>();
		const unsubscribe = session.subscribe(event => {
			if (event.type === "plan_available") available.resolve();
		});
		session.agent.streamFn = () => complete(answer(markdown));
		try {
			await session.prompt("Make a plan");
			await available.promise;
			return session.conversationPlans.current!;
		} finally {
			unsubscribe();
		}
	}

	async function showReview(markdown: string) {
		mode.isInitialized = true;
		const controller = new EventController(mode);
		const unsubscribe = session.subscribe(event => {
			if (event.type === "plan_available" || event.type === "plan_resolved") return controller.handleEvent(event);
		});
		session.addBeforeDisposeHook(unsubscribe);
		const plan = await offer(markdown);
		const selector = mode.editorContainer.children[0];
		expect(selector).not.toBe(mode.editor);
		return { plan, selector };
	}

	const labels = ["Yes, implement this plan", "Yes, clear context and implement", "No, stay in Plan mode"];
	const explanations = [
		"Switch to Default and start coding",
		"Start a fresh thread (current context: 13% used)",
		"Continue planning with the model",
	];

	it("uses the Codex copy and adapts the explanations to the terminal width", async () => {
		await mode.handlePlanModeCommand();
		const usage = vi.spyOn(session, "getContextUsage").mockReturnValue({
			percent: 12.6,
			tokens: 126,
			contextWindow: 1000,
		});
		const { selector } = await showReview("Write report.json");
		usage.mockReturnValue(undefined);

		const wide = selector.render(100).map(line => Bun.stripANSI(line));
		expect(wide).toHaveLength(8);
		expect(wide.join("\n")).toContain("Implement this plan?");
		for (const [index, label] of labels.entries()) {
			expect(wide.find(line => line.includes(label))).toContain(explanations[index]);
		}
		expect(wide.join("\n")).toContain("Up/Down: move · Enter: select · Esc: close");
		expect(wide.join("\n")).not.toMatch(/Choose an option|\d+ of \d+|│\s*>\s*│/);

		selector.handleInput?.("\x1b[B");
		const narrowFrame = selector.render(42);
		const narrow = narrowFrame.map(line => Bun.stripANSI(line).replace(/^│|│$/g, "").trim());
		for (const label of labels) expect(narrow.some(line => line.endsWith(label))).toBe(true);
		const selection = narrow.findIndex(line => line.endsWith(labels[1]));
		expect(narrow.slice(selection + 1, selection + 3).join(" ")).toBe(explanations[1]);
		expect(narrowFrame[selection]).toMatch(/\x1b\[(48;|10[0-7]m|4[0-7]m)/);
		expect(narrow[selection + 3]).toBe(labels[2]);
		const text = narrow.join("\n");
		expect(text).not.toContain(explanations[0]);
		expect(text).not.toContain(explanations[2]);
		expect(text).toContain("Enter: select");
		expect(text).toContain("Esc: close");
		expect(narrowFrame.every(line => visibleWidth(line) <= 42)).toBe(true);
		selector.handleInput?.("\x1b");
	});

	it.each([undefined, null, Number.NaN, Infinity, -1, 101])(
		"shows the fallback when context usage is %s",
		async percent => {
			await mode.handlePlanModeCommand();
			vi.spyOn(session, "getContextUsage").mockReturnValue(
				percent === undefined ? undefined : { percent, tokens: null, contextWindow: 1000 },
			);
			const { selector } = await showReview("Write report.json");
			const line = selector
				.render(100)
				.map(value => Bun.stripANSI(value))
				.find(value => value.includes(labels[1]));
			expect(line?.trimEnd()).toMatch(/Fresh thread with this plan\s*│$/);
			selector.handleInput?.("\x1b");
		},
	);

	it("selects Plan on every /plan invocation", async () => {
		await mode.handlePlanModeCommand();
		await mode.handlePlanModeCommand();
		expect(mode.getRemoteCollaborationMode()).toBe("plan");
	});

	it("offers the plan only after the live turn settles", async () => {
		const provider = new AssistantMessageEventStream();
		const providerStarted = Promise.withResolvers<void>();
		session.agent.streamFn = () => {
			providerStarted.resolve();
			return provider;
		};
		await mode.handlePlanModeCommand();
		const atSettlement = Promise.withResolvers<void>();
		const releaseSettlement = Promise.withResolvers<void>();
		const available = Promise.withResolvers<string>();
		let reviewCount = 0;
		let busyAtReview: boolean | undefined;
		session.subscribe(
			async event => {
				if (event.type === "agent_end") {
					atSettlement.resolve();
					await releaseSettlement.promise;
				}
				if (event.type === "plan_available") {
					reviewCount++;
					busyAtReview = session.isStreaming;
					available.resolve(event.plan.markdown);
				}
			},
			{ waitForTurnSettlement: true },
		);
		const turn = session.prompt("Make a plan");
		try {
			await providerStarted.promise;
			const message = answer("Write report.json");
			const part = (message.content[0] as { type: "text"; text: string }).text;
			provider.push({ type: "start", partial: assistant([]) });
			for (const delta of [part.slice(0, 9), part.slice(9, -4), part.slice(-4)]) {
				provider.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
			}
			provider.push({ type: "done", reason: "stop", message });
			await atSettlement.promise;
			expect(reviewCount).toBe(0);
		} finally {
			releaseSettlement.resolve();
			await turn;
		}
		expect(await available.promise).toBe("Write report.json");
		expect(reviewCount).toBe(1);
		expect(busyAtReview).toBe(false);
	});

	it("applies remote Plan and Default through the idempotent terminal mode lifecycle", async () => {
		const appendModeChange = vi.spyOn(session.sessionManager, "appendModeChange");
		const workModel = session.model;
		const planModel = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!planModel) throw new Error("Expected claude-opus-5-5 to exist in registry");
		vi.spyOn(session, "resolveRoleModelWithThinking").mockReturnValue({
			model: planModel,
			thinkingLevel: undefined,
			explicitThinkingLevel: false,
			warning: undefined,
		});
		const setModelTemporary = vi.spyOn(session, "setModelTemporary");
		expect(mode.getRemoteCollaborationMode()).toBe("default");
		await mode.setRemoteCollaborationMode("plan");
		expect(mode.getRemoteCollaborationMode()).toBe("plan");
		expect(mode.planModeEnabled).toBe(true);
		expect(session.model).toBe(workModel);
		expect(setModelTemporary).not.toHaveBeenCalled();
		expect(session.getPlanModeState()).toMatchObject({ enabled: true });
		await mode.setRemoteCollaborationMode("plan");
		expect(appendModeChange.mock.calls.filter(([value]) => value === "plan")).toHaveLength(1);

		await mode.setRemoteCollaborationMode("default");
		expect(mode.getRemoteCollaborationMode()).toBe("default");
		expect(mode.planModeEnabled).toBe(false);
		expect(session.model).toBe(workModel);
		expect(session.getPlanModeState()).toBeUndefined();
		await mode.setRemoteCollaborationMode("default");
		expect(appendModeChange.mock.calls.filter(([value]) => value === "none")).toHaveLength(1);
	});

	it("admits one Default handoff through the terminal picker with the work model and effort", async () => {
		const workModel = session.model!;
		const planModel = modelRegistry.find("anthropic", "claude-opus-5-5")!;
		vi.spyOn(session, "resolveRoleModelWithThinking").mockReturnValue({
			model: planModel,
			thinkingLevel: ThinkingLevel.Low,
			explicitThinkingLevel: true,
			warning: undefined,
		});
		session.setThinkingLevel(ThinkingLevel.High);
		await mode.handlePlanModeCommand();
		expect(session.model).toBe(planModel);
		expect(session.thinkingLevel).toBe(ThinkingLevel.Low);
		mode.isInitialized = true;
		const controller = new EventController(mode);
		const file = path.join(tempDir.path(), "report.json");
		const finished = Promise.withResolvers<void>();
		const atProvider = Promise.withResolvers<void>();
		const releaseProvider = Promise.withResolvers<void>();
		const selectorReady = Promise.withResolvers<void>();
		let implementationCalls = 0;
		let request: { model: string; effort?: Effort; developers: string[]; approved: boolean } | undefined;
		const write: AgentTool = {
			name: "write_test_report",
			label: "Write report",
			description: "Write the test report",
			parameters: Type.Object({}),
			execute: async () => {
				if (session.getPlanModeState()?.enabled) throw new Error("A plan cannot write the fixture");
				await writeFile(file, '{"format":"compact"}\n');
				return { content: [{ type: "text", text: "Wrote report.json" }], details: {} };
			},
		};
		toolRegistry.set(write.name, write);
		session.agent.setTools([write]);
		const journal = session.sessionManager;
		const sourceId = session.sessionId;
		const stopEvents = session.subscribe(async event => {
			if (event.type === "plan_available") {
				await controller.handleEvent(event);
				selectorReady.resolve();
			}
			if (event.type === "plan_resolved") await controller.handleEvent(event);
			if (event.type === "agent_end" && implementationCalls > 0) finished.resolve();
		});
		session.addBeforeDisposeHook(stopEvents);

		const plan = await offer("Write report.json");
		expect(await Bun.file(file).exists()).toBe(false);
		await selectorReady.promise;
		session.agent.streamFn = async (model, context, options) => {
			if (implementationCalls++ > 0) return complete(assistant([{ type: "text", text: "Done" }]));
			request = {
				model: model.id,
				effort: options?.reasoning,
				developers: context.messages.flatMap(message =>
					message.role !== "developer"
						? []
						: typeof message.content === "string"
							? [message.content]
							: message.content.filter(part => part.type === "text").map(part => part.text),
				),
				approved: JSON.stringify(context.messages).includes("Approved plan:"),
			};
			atProvider.resolve();
			await releaseProvider.promise;
			return complete(assistant([{ type: "toolCall", id: "write-1", name: write.name, arguments: {} }], "toolUse"));
		};
		const selector = mode.editorContainer.children[0];
		selector.handleInput?.("\r");
		try {
			await atProvider.promise;
			expect(await session.decidePlan(plan.id, "implement")).toEqual({ accepted: false });
		} finally {
			releaseProvider.resolve();
		}
		await finished.promise;
		await session.waitForIdle();
		expect(request).toMatchObject({
			model: workModel.id,
			effort: Effort.High,
			approved: true,
		});
		expect(request?.developers.at(-1)).toBe(defaultModePrompt);
		expect(implementationCalls).toBe(2);
		expect(session.sessionId).toBe(sourceId);
		expect(mode.getRemoteCollaborationMode()).toBe("default");
		expect(journal.buildSessionContext().mode).toBe("none");
		const prompts = journal
			.getBranch()
			.filter(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					JSON.stringify(entry.message.content).includes("Implement the plan."),
			);
		expect(prompts).toHaveLength(1);
		expect(await Bun.file(file).text()).toBe('{"format":"compact"}\n');
	});

	it("transfers the full plan before publishing the new session", async () => {
		await mode.handlePlanModeCommand();
		const { selector } = await showReview("Selected plan");
		const original = session.sessionId;
		const switched = Promise.withResolvers<string>();
		session.subscribe(event => {
			if (event.type === "interaction_snapshot")
				switched.resolve(JSON.stringify(session.sessionManager.getBranch()));
		});
		const request = Promise.withResolvers<string>();
		session.agent.streamFn = (_model, context) => {
			request.resolve(JSON.stringify(context.messages));
			return complete(assistant([{ type: "text", text: "Done" }]));
		};
		selector.handleInput?.("\x1b[B");
		selector.handleInput?.("\r");
		const transferred = await switched.promise;
		const providerRequest = await request.promise;
		await session.waitForIdle();
		expect(session.sessionId).not.toBe(original);
		expect(transferred).toContain("Selected plan");
		expect(providerRequest).toContain("Selected plan");
		expect(providerRequest).not.toContain("Make a plan");
		expect(session.getPlanModeState()).toBeUndefined();
	});

	it("dismisses a settled review without recording a plan decision", async () => {
		await mode.setRemoteCollaborationMode("plan");
		const { plan, selector } = await showReview("# Draft");
		const resolved: string[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "plan_resolved") resolved.push(event.planId);
		});
		try {
			selector.handleInput?.("\x1b");
			await Bun.sleep(0);
			expect(resolved).toEqual([plan.id]);
			expect(session.isPlanReviewAvailable(plan.id)).toBe(false);
			expect(mode.editorContainer.children[0]).toBe(mode.editor);
			expect(mode.getRemoteCollaborationMode()).toBe("plan");
			expect(session.sessionManager.getEntries()).not.toContainEqual(
				expect.objectContaining({ type: "custom", customType: "plan-decision" }),
			);
		} finally {
			unsubscribe();
		}
	});

	it("staying and plain implementation language retain Plan; only a revised plan is offered", async () => {
		await mode.handlePlanModeCommand();
		const { plan: old, selector } = await showReview("Old");
		const decide = vi.spyOn(session, "decidePlan");
		const original = session.sessionId;
		selector.handleInput?.("\x1b[B");
		selector.handleInput?.("\x1b[B");
		selector.handleInput?.("\r");
		await Bun.sleep(0);
		expect(decide).toHaveBeenCalledWith(old.id, "stay");
		expect(await decide.mock.results[0]?.value).toEqual({ accepted: true });
		expect(session.sessionId).toBe(original);
		expect(mode.getRemoteCollaborationMode()).toBe("plan");
		session.agent.streamFn = () => complete(answer("Old"));
		await session.prompt("Go ahead and implement");
		expect(session.getPlanModeState()?.enabled).toBe(true);
		expect(session.conversationPlans.current).toEqual({ ...old, status: "resolved" });
		const current = await offer("New");
		expect(await session.decidePlan(old.id, "implement")).toEqual({ accepted: false });
		expect(current.markdown).toBe("New");
	});

	it("a failed fresh transfer keeps the source decision available", async () => {
		await mode.handlePlanModeCommand();
		const plan = await offer("Retry me");
		const fresh = vi
			.spyOn(session.sessionManager, "newSession")
			.mockRejectedValueOnce(new Error("Test transfer failure"));
		const original = session.sessionId;
		expect(await session.decidePlan(plan.id, "fresh")).toEqual({ accepted: false });
		expect(session.sessionId).toBe(original);
		expect(session.conversationPlans.current?.status).toBe("pending");
		expect(session.getPlanModeState()?.enabled).toBe(true);
		expect(await session.decidePlan(plan.id, "fresh")).toEqual({ accepted: true });
		expect(fresh).toHaveBeenCalledTimes(2);
		await session.waitForIdle();
	});

	it.each(["error", "aborted"] as const)("does not persist a plan from an %s response", async stopReason => {
		await mode.handlePlanModeCommand();
		session.agent.streamFn = () => complete({ ...answer("Incomplete"), stopReason });
		const onReview = vi.fn();
		session.subscribe(event => {
			if (event.type === "plan_available") onReview();
		});
		await session.prompt("Make a plan");
		await session.waitForIdle();
		expect(onReview).not.toHaveBeenCalled();
		expect(session.conversationPlans.current).toBeUndefined();
	});

	it("suppresses review when a user queues input after the agent loop’s final queue read", async () => {
		await mode.handlePlanModeCommand();
		session.agent.streamFn = () => complete(answer("Stale plan"));
		const enqueued = Promise.withResolvers<void>();
		const unsubscribe = session.agent.subscribe(event => {
			if (event.type === "agent_end")
				void session.followUp("Use revised.json").then(enqueued.resolve, enqueued.reject);
		});
		try {
			await session.prompt("Make a plan");
			await enqueued.promise;
			expect(session.agent.hasQueuedMessages()).toBe(true);
			expect(session.conversationPlans.current).toBeUndefined();
		} finally {
			unsubscribe();
			session.clearQueue();
		}
	});

	it("publishes only the proposal after an admitted steer", async () => {
		await mode.handlePlanModeCommand();
		const streamed = Promise.withResolvers<void>();
		const first = new AssistantMessageEventStream();
		const proposals: string[] = [];
		session.agent.streamFn = (_model, context) => {
			if (JSON.stringify(context.messages.at(-1)).includes("Use revised.json"))
				return complete(answer("Write revised.json"));
			streamed.resolve();
			return first;
		};
		session.subscribe(event => {
			if (event.type === "plan_available") proposals.push(event.plan.markdown);
		});
		const turn = session.prompt("Make a plan");
		try {
			await streamed.promise;
			await session.steer("Use revised.json");
		} finally {
			first.push({ type: "done", reason: "stop", message: answer("Write report.json") });
			await turn;
		}
		expect(proposals).toEqual(["Write revised.json"]);
	});

	it("keeps the active revision retryable when work-model preparation fails", async () => {
		await mode.handlePlanModeCommand();
		const plan = await offer("Retry this work");
		const getApiKey = vi.spyOn(modelRegistry, "getApiKey").mockResolvedValueOnce(undefined);
		expect(await session.decidePlan(plan.id, "implement")).toEqual({ accepted: false });
		expect(session.conversationPlans.current).toEqual(plan);
		expect(session.getPlanModeState()?.enabled).toBe(true);
		expect(session.sessionManager.buildSessionContext().mode).toBe("plan");
		expect(getApiKey).toHaveBeenCalled();
		session.agent.streamFn = () => complete(assistant([{ type: "text", text: "Done" }]));
		expect(await session.decidePlan(plan.id, "implement")).toEqual({ accepted: true });
		await session.waitForIdle();
	});

	it("Default mode removes the waiting tool from the model-facing active set", () => {
		const waiting = {
			name: "request_user_input",
			label: "Input",
			description: "Input",
			parameters: {},
			execute: async () => ({ content: [], details: {} }),
		};
		session.agent.setTools([waiting as never]);
		session.setPlanModeState(undefined);
		expect(session.getActiveToolNames()).not.toContain("request_user_input");
	});
	it("session changes restore only the destination conversation plan and mode", async () => {
		session.setPlanModeState({ enabled: true });
		session.sessionManager.appendModeChange("plan");
		const plan = session.conversationPlans.append("old", "<proposed_plan>\nSaved plan\n</proposed_plan>")!;
		session.sessionManager.appendCustomEntry("proposed-plan", plan);
		// Materialize the journal so the test exercises a real session switch.
		await session.sessionManager.ensureOnDisk();
		await session.sessionManager.flush();
		const oldFile = session.sessionFile!;
		const persisted = await SessionManager.open(oldFile);
		expect(persisted.getBranch().some(entry => entry.type === "custom" && entry.customType === "proposed-plan")).toBe(
			true,
		);
		await persisted.close();
		expect(await session.newSession()).toBe(true);
		expect(session.conversationPlans.current).toBeUndefined();
		expect(session.getPlanModeState()).toBeUndefined();
		expect(await session.decidePlan(plan.id, "implement")).toEqual({ accepted: false });
		expect(await session.switchSession(oldFile)).toBe(true);
		expect(session.conversationPlans.current).toEqual({ ...plan, status: "superseded" });
		expect(await session.decidePlan(plan.id, "implement")).toEqual({ accepted: false });
		expect(session.getPlanModeState()?.enabled).toBe(true);
	});
});
