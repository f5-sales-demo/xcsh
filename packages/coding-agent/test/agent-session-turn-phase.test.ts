import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentTool } from "@f5-sales-demo/pi-agent-core";
import { type AssistantMessage, getBundledModel, type Model } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { Type } from "@sinclair/typebox";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { NativeLifecycleLocalOperationError } from "../src/extensibility/extensions/bundled/native-lifecycle-control";
import type { ExtensionRunner } from "../src/extensibility/extensions/runner";
import { AgentSession, type AgentSessionEvent } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

class MockAssistantStream extends AssistantMessageEventStream {}

function assistant(
	model: Model,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(5);
	}
	throw new Error("Timed out waiting for condition");
}

describe("AgentSession normalized turn phases", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
	});

	it("persists a failed outcome when a provider stops without a final answer", async () => {
		const model = getBundledModel("openai", "gpt-4o-mini")!;
		authStorage = await AuthStorage.create(":memory:");
		authStorage.setRuntimeApiKey(model.provider, "synthetic-key");
		const tool: AgentTool = {
			name: "fixture_read",
			label: "Fixture read",
			description: "Read a synthetic fixture.",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "Synthetic evidence" }], details: {} }),
		};
		let round = 0;
		const agent = new Agent({
			getApiKey: () => "synthetic-key",
			initialState: { model, systemPrompt: "Fixture.", tools: [tool], messages: [] },
			streamFn: () => {
				const stream = new MockAssistantStream();
				round++;
				const result =
					round === 1
						? assistant(model, [{ type: "toolCall", id: "fixture", name: tool.name, arguments: {} }], "toolUse")
						: assistant(model, [], "stop");
				stream.push({
					type: "done",
					reason: result.stopReason === "toolUse" ? "toolUse" : "stop",
					message: result,
				});
				return stream;
			},
		});
		const manager = SessionManager.inMemory();
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		const terminal: string[] = [];
		session.subscribe(event => {
			if (event.type === "turn_phase" && ["error", "idle", "aborted"].includes(event.phase))
				terminal.push(event.phase);
		});
		await session.prompt("Read the fixture and summarize it.");
		expect(terminal).toEqual(["error"]);
		const final = manager
			.getBranch()
			.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
		expect(final).toMatchObject({
			message: { stopReason: "error", errorMessage: expect.stringContaining("without an answer") },
		});
		expect(round).toBe(2);
	});

	it("keeps the turn active until delayed post-tool consumer work settles", async () => {
		const model = getBundledModel("openai", "gpt-4o-mini");
		if (!model) throw new Error("Expected bundled OpenAI test model");
		tempDir = TempDir.createSync("@pi-turn-phase-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.setRuntimeApiKey(model.provider, "test-key");

		const intentObserved = Promise.withResolvers<void>();
		const finishIntent = Promise.withResolvers<void>();
		const dispatchObserved = Promise.withResolvers<void>();
		const finishTool = Promise.withResolvers<void>();
		const finalModelTurnObserved = Promise.withResolvers<void>();
		const finishFinalModelTurn = Promise.withResolvers<void>();
		const uiFinalizationObserved = Promise.withResolvers<void>();
		const finishUiFinalization = Promise.withResolvers<void>();
		const ordinaryAgentEndObserved = Promise.withResolvers<void>();
		const finishOrdinaryAgentEnd = Promise.withResolvers<void>();
		const toolCall = { type: "toolCall" as const, id: "PRIVATE_CALL_ID", name: "bash", arguments: {} };
		let modelTurn = 0;
		const tool: AgentTool = {
			name: "bash",
			label: "Bash",
			description: "Test tool",
			parameters: Type.Object({}),
			execute: async () => {
				dispatchObserved.resolve();
				await finishTool.promise;
				return { content: [{ type: "text", text: "PRIVATE_RESULT" }], details: {} };
			},
		};
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "Test", tools: [tool], messages: [] },
			streamFn: () => {
				const stream = new MockAssistantStream();
				modelTurn++;
				void (async () => {
					if (modelTurn === 1) {
						const partial = assistant(model, [toolCall], "toolUse");
						stream.push({ type: "start", partial: assistant(model, [], "toolUse") });
						stream.push({ type: "toolcall_start", contentIndex: 0, partial });
						intentObserved.resolve();
						await finishIntent.promise;
						stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
						stream.push({ type: "done", reason: "toolUse", message: partial });
						return;
					}
					finalModelTurnObserved.resolve();
					await finishFinalModelTurn.promise;
					const final = assistant(model, [{ type: "text", text: "done" }], "stop");
					stream.push({ type: "start", partial: assistant(model, [], "stop") });
					stream.push({ type: "done", reason: "stop", message: final });
				})();
				return stream;
			},
		});

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		const phases: string[] = [];
		let uiFinalizationSettled = false;
		let ordinaryAgentEndSettled = false;
		let idleObservedBeforeUiFinalizationSettled = false;
		session.subscribe(
			async (event: AgentSessionEvent) => {
				if (event.type === "agent_end") {
					uiFinalizationObserved.resolve();
					await finishUiFinalization.promise;
					uiFinalizationSettled = true;
				}
				if (event.type === "turn_phase") {
					phases.push(event.phase);
					if (event.phase === "idle" && !uiFinalizationSettled) {
						idleObservedBeforeUiFinalizationSettled = true;
					}
				}
			},
			{ waitForTurnSettlement: true },
		);
		session.subscribe(async (event: AgentSessionEvent) => {
			if (event.type !== "agent_end") return;
			ordinaryAgentEndObserved.resolve();
			await finishOrdinaryAgentEnd.promise;
			ordinaryAgentEndSettled = true;
		});

		const prompt = session.prompt("PRIVATE_PROMPT");
		await intentObserved.promise;
		await waitFor(() => phases.at(-1) === "tool_call");

		finishIntent.resolve();
		await dispatchObserved.promise;
		expect(phases.at(-1)).toBe("tool_call");
		finishTool.resolve();
		await finalModelTurnObserved.promise;
		await waitFor(() => phases.at(-1) === "thinking");

		finishFinalModelTurn.resolve();
		await uiFinalizationObserved.promise;
		await ordinaryAgentEndObserved.promise;
		await Bun.sleep(0);
		const phaseDuringUiFinalization = phases.at(-1);
		finishUiFinalization.resolve();
		await waitFor(() => phases.at(-1) === "idle");
		expect(phaseDuringUiFinalization).toBe("thinking");
		expect(idleObservedBeforeUiFinalizationSettled).toBe(false);
		expect(ordinaryAgentEndSettled).toBe(false);
		finishOrdinaryAgentEnd.resolve();
		await prompt;
		expect(JSON.stringify(phases)).not.toContain("PRIVATE_");
	});

	it("does not reject a failed prompt before queued lifecycle consumers settle", async () => {
		const model = getBundledModel("openai", "gpt-4o-mini");
		if (!model) throw new Error("Expected bundled OpenAI test model");
		tempDir = TempDir.createSync("@pi-turn-failure-phase-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.setRuntimeApiKey(model.provider, "test-key");

		const failureObserved = Promise.withResolvers<void>();
		const finishFailureConsumer = Promise.withResolvers<void>();
		const extensionRunner = {
			emitBeforeAgentStart: vi.fn(async () => {
				throw new NativeLifecycleLocalOperationError(new Error("owned operation failed"));
			}),
			emit: vi.fn(async (event: AgentSessionEvent) => {
				if (event.type !== "turn_phase" || event.phase !== "error") return;
				failureObserved.resolve();
				await finishFailureConsumer.promise;
			}),
		} as unknown as ExtensionRunner;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "Test", tools: [], messages: [] },
			streamFn: () => {
				throw new Error("model must not run after the local operation fails");
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
			extensionRunner,
		});

		let promptSettled = false;
		const outcome = session
			.prompt("trigger owned operation")
			.then(
				() => ({ error: undefined }),
				error => ({ error }),
			)
			.finally(() => {
				promptSettled = true;
			});
		await failureObserved.promise;
		await Bun.sleep(0);
		expect(promptSettled).toBe(false);
		finishFailureConsumer.resolve();
		expect((await outcome).error).toBeInstanceOf(NativeLifecycleLocalOperationError);
	});
});
