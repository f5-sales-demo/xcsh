import { afterEach, expect, test, vi } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentTool, ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import type { AssistantMessage, Model } from "@f5-sales-demo/pi-ai";
import { streamOpenAICodexResponses } from "@f5-sales-demo/pi-ai/providers/openai-codex-responses";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { Type } from "@sinclair/typebox";
import { ModelRegistry } from "../src/config/model-registry";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { applyModelSelection, prepareModelSelection } from "../src/modes/controllers/model-selection";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
	_resetSettingsForTest();
});
const codexToken = `test.${Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "synthetic" } }),
).toBase64()}.test`;

async function harness(options?: { persistentSession?: boolean; codexEndpoint?: string; tools?: AgentTool[] }) {
	_resetSettingsForTest();
	const dir = mkdtempSync(join(tmpdir(), "model-selection-session-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const auth = await AuthStorage.create(join(dir, "auth.db"));
	cleanups.push(() => auth.close());
	for (const provider of ["anthropic", "google-vertex", "ollama", "openai-codex"])
		auth.setRuntimeApiKey(provider, "test-key");
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({
			providers: {
				ollama: {
					baseUrl: "http://127.0.0.1:1/v1",
					api: "openai-completions",
					auth: "none",
					models: [{ id: "uat-local" }],
				},
			},
		}),
	);
	const registry = new ModelRegistry(auth, join(dir, "models.json"));
	const models = [
		registry.find("anthropic", "claude-sonnet-4-5")!,
		registry.find("google-vertex", "gemini-2.5-pro")!,
		registry.find("ollama", "uat-local")!,
		registry.find("openai-codex", "gpt-6-sol")!,
	];
	if (options?.codexEndpoint) {
		registry.registerProvider(
			"openai-codex",
			{
				baseUrl: options.codexEndpoint,
				apiKey: codexToken,
				models: ["gpt-6.1-sol", "gpt-6.2-sol"].map(id => ({
					...models[3]!,
					id,
					name: id,
					baseUrl: options.codexEndpoint,
				})),
			},
			"fixture",
		);
	}
	const settings = await Settings.init({ cwd: dir, agentDir: dir });
	settings.set("modelRoles", { default: "anthropic/claude-sonnet-4-5:low" });
	settings.set("compaction.enabled", false);
	settings.set("retry.enabled", false);
	await settings.flush({ throwOnError: true });
	const requests: { selector: string; messages: number }[] = [];
	const agent = new Agent({
		initialState: { model: models[0], tools: options?.tools ?? [], systemPrompt: "Test", messages: [] },
		preferWebsockets: !!options?.codexEndpoint,
		streamFn: (model, context, streamOptions) => {
			if (options?.codexEndpoint && model.api === "openai-codex-responses") {
				return streamOpenAICodexResponses(model as Model<"openai-codex-responses">, context, {
					...streamOptions,
					apiKey: codexToken,
					maxRetries: 0,
					fetch: (() => {
						throw new Error("Unexpected SSE request");
					}) as unknown as typeof fetch,
				});
			}
			requests.push({ selector: `${model.provider}/${model.id}`, messages: context.messages.length });
			const stream = new AssistantMessageEventStream();
			const message: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "UAT answer" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
			queueMicrotask(() => {
				stream.push({ type: "done", reason: "stop", message });
				stream.end();
			});
			return stream;
		},
	});
	const session = new AgentSession({
		agent,
		toolRegistry: new Map(options?.tools?.map(tool => [tool.name, tool])),
		modelRegistry: registry,
		settings,
		sessionManager: options?.persistentSession
			? SessionManager.create(dir, join(dir, "sessions"))
			: SessionManager.inMemory(dir),
	});
	if (options?.codexEndpoint) agent.sessionId = session.sessionId;
	cleanups.push(() => session.dispose());
	return { session, settings, models, requests, dir };
}
test("model selection resolves the live catalog entry and distinguishes an exact role no-op", async () => {
	const { session, settings, models } = await harness();
	const role = {
		scope: "role" as const,
		role: "smol",
		model: { ...models[1] },
		selector: "google-vertex/gemini-2.5-pro",
		thinkingLevel: ThinkingLevel.High,
	};
	const prepared = prepareModelSelection(session, role);
	expect(prepared?.target.model).toBe(models[1]);
	expect(prepared?.hasChanges).toBe(true);
	settings.setModelRole("smol", "google-vertex/gemini-2.5-pro:high");
	expect(prepareModelSelection(session, role)?.hasChanges).toBe(false);
	expect(
		prepareModelSelection(session, {
			...role,
			model: { ...models[1], id: "removed-model" },
			selector: "google-vertex/removed-model",
		}),
	).toBeUndefined();
});

test("conversation switches route actual turns across providers and retain conversation and saved default", async () => {
	const { session, settings, models, requests } = await harness();
	for (const model of [models[0], models[1], models[2], models[0]]) {
		await applyModelSelection(session, {
			scope: "conversation",
			model,
			selector: `${model.provider}/${model.id}`,
			thinkingLevel: ThinkingLevel.Inherit,
		});
		await session.prompt("Say UAT answer.");
		expect(requests.at(-1)?.selector).toBe(`${model.provider}/${model.id}`);
	}
	expect(requests.map(request => request.messages)).toEqual([1, 3, 5, 7]);
	expect(settings.getModelRole("default")).toBe("anthropic/claude-sonnet-4-5:low");
});

test("context selection persists only for its provider and applies even when it is the only change", async () => {
	const { session, settings, models } = await harness();
	const codex = models[3]!;
	const selection = {
		scope: "conversation",
		model: codex,
		selector: "openai-codex/gpt-6-sol",
		thinkingLevel: ThinkingLevel.High,
	} as const;
	await applyModelSelection(session, selection);
	expect(prepareModelSelection(session, selection)?.hasChanges).toBe(false);
	const prepared = prepareModelSelection(session, { ...selection, contextTier: "codex-max" });
	expect(prepared?.hasChanges).toBe(true);
	await applyModelSelection(session, prepared!.target);
	expect(settings.get("providers.openaiContextTier")).toBe("codex-max");
	expect(settings.get("providers.litellmContextTier")).toBe("provider-max");
	expect(session.modelRegistry.find("openai-codex", "gpt-6-sol")?.contextWindow).toBe(872_000);
});

test("context selection rolls back settings and registry limits when session persistence fails", async () => {
	const { session, settings, models } = await harness();
	const flush = vi.spyOn(session.sessionManager, "flush").mockRejectedValueOnce(new Error("session disk full"));
	await expect(
		applyModelSelection(session, {
			scope: "conversation",
			model: models[3]!,
			selector: "openai-codex/gpt-6-sol",
			thinkingLevel: ThinkingLevel.High,
			contextTier: "codex-max",
		}),
	).rejects.toThrow("session disk full");
	expect(settings.get("providers.openaiContextTier")).toBe("standard");
	expect(session.modelRegistry.find("openai-codex", "gpt-6-sol")?.contextWindow).toBe(272_000);
	flush.mockRestore();
});
test("saved roles are independent and a failed persistence never changes the active model", async () => {
	const { session, settings, models, dir } = await harness();
	for (const role of ["smol", "slow", "plan", "custom-review"]) {
		await applyModelSelection(session, {
			scope: "role",
			role,
			model: models[1],
			selector: "google-vertex/gemini-2.5-pro",
			thinkingLevel: ThinkingLevel.High,
		});
		expect(session.model).toBe(models[0]);
	}
	const saved = await Bun.file(join(dir, "config.yml")).text();
	expect(saved).toContain("custom-review: google-vertex/gemini-2.5-pro:high");
	const previousRoles = settings.get("modelRoles");
	const flush = vi.spyOn(settings, "flush").mockRejectedValue(new Error("disk full"));
	await expect(
		applyModelSelection(session, {
			scope: "default",
			model: models[1],
			selector: "google-vertex/gemini-2.5-pro",
			thinkingLevel: ThinkingLevel.High,
		}),
	).rejects.toThrow("disk full");
	expect(session.model).toBe(models[0]);
	expect(settings.get("modelRoles")).toEqual(previousRoles);
	flush.mockRestore();
	await settings.flush();
});
test("strict settings flush surfaces real filesystem errors and retries after repair", async () => {
	const { settings, dir } = await harness();
	const config = join(dir, "config.yml");
	unlinkSync(config);
	mkdirSync(config);
	settings.setModelRole("smol", "anthropic/claude-sonnet-4-5:low");
	await expect(settings.flush({ throwOnError: true })).rejects.toThrow();
	rmSync(config, { recursive: true });
	await settings.flush({ throwOnError: true });
	expect(await Bun.file(config).text()).toContain("smol: anthropic/claude-sonnet-4-5:low");
});

test("resume restores a conversation selection made before its first request", async () => {
	const { session, models } = await harness({ persistentSession: true });
	await applyModelSelection(session, {
		scope: "conversation",
		model: models[1],
		selector: "google-vertex/gemini-2.5-pro",
		thinkingLevel: ThinkingLevel.High,
	});
	expect(session.sessionManager.buildSessionContext().models.default).toBe("google-vertex/gemini-2.5-pro");
	const sessionFile = session.sessionManager.getSessionFile();
	expect(sessionFile).toBeDefined();
	expect(await Bun.file(sessionFile!).exists()).toBe(true);
	const reopenedManager = await SessionManager.open(sessionFile!);
	expect(reopenedManager.buildSessionContext().models.default).toBe("google-vertex/gemini-2.5-pro");
	await reopenedManager.close();
	const resumed = new AgentSession({
		agent: new Agent({ initialState: { model: models[1], tools: [], messages: [], systemPrompt: "Test" } }),
		settings: session.settings,
		sessionManager: session.sessionManager,
		modelRegistry: session.modelRegistry,
	});
	await resumed.dispose();
});

test("saving default changes current and future selections without altering other roles", async () => {
	const { session, settings, models, dir } = await harness();
	await applyModelSelection(session, {
		scope: "default",
		model: models[1],
		selector: "google-vertex/gemini-2.5-pro",
		thinkingLevel: ThinkingLevel.High,
	});
	expect(session.model).toBe(models[1]);
	expect(session.thinkingLevel).toBe(ThinkingLevel.High);
	expect(settings.getModelRole("default")).toBe("google-vertex/gemini-2.5-pro:high");
	expect(await Bun.file(join(dir, "config.yml")).text()).toContain("default: google-vertex/gemini-2.5-pro:high");
	await applyModelSelection(session, {
		scope: "role",
		role: "smol",
		model: models[0],
		selector: "anthropic/claude-sonnet-4-5",
		thinkingLevel: ThinkingLevel.Low,
	});
	const sequential = Bun.YAML.parse(await Bun.file(join(dir, "config.yml")).text()) as {
		modelRoles?: Record<string, string>;
	};
	expect(sequential.modelRoles?.default).toBe("google-vertex/gemini-2.5-pro:high");
	expect(sequential.modelRoles?.smol).toBe("anthropic/claude-sonnet-4-5:low");
});

test("role saves preserve a concurrently written sibling role", async () => {
	const { settings, dir } = await harness();
	settings.setModelRole("default", "google-vertex/gemini-2.5-pro:high");
	await settings.flush({ throwOnError: true });
	const configPath = join(dir, "config.yml");
	const external = Bun.YAML.parse(await Bun.file(configPath).text()) as Record<string, unknown>;
	external.modelRoles = {
		...((external.modelRoles as Record<string, string>) ?? {}),
		slow: "anthropic/external:high",
	};
	await Bun.write(configPath, Bun.YAML.stringify(external));
	settings.setModelRole("smol", "anthropic/claude-sonnet-4-5:low");
	await settings.flush({ throwOnError: true });
	const saved = Bun.YAML.parse(await Bun.file(configPath).text()) as { modelRoles?: Record<string, string> };
	expect(saved.modelRoles).toMatchObject({
		default: "google-vertex/gemini-2.5-pro:high",
		slow: "anthropic/external:high",
		smol: "anthropic/claude-sonnet-4-5:low",
	});
});

test("session persistence failure restores the previous active model", async () => {
	const { session, models } = await harness();
	const flush = vi.spyOn(session.sessionManager, "flush").mockRejectedValueOnce(new Error("session disk full"));
	await expect(
		applyModelSelection(session, {
			scope: "conversation",
			model: models[1],
			selector: "google-vertex/gemini-2.5-pro",
			thinkingLevel: ThinkingLevel.High,
		}),
	).rejects.toThrow("session disk full");
	expect(session.model).toBe(models[0]);
	flush.mockRestore();
});

for (const scope of ["conversation", "default"] as const) {
	test(`thinking display selection rolls back session controls after failed ${scope} persistence`, async () => {
		const { session, models } = await harness();
		session.setAnthropicControls({ thinkingDisplay: "summarized" });
		const flush = vi.spyOn(session.sessionManager, "flush").mockRejectedValueOnce(new Error("session disk full"));
		await expect(
			applyModelSelection(session, {
				scope,
				model: models[0],
				selector: "anthropic/claude-sonnet-4-5",
				thinkingLevel: ThinkingLevel.Low,
				thinkingDisplay: "omitted",
			}),
		).rejects.toThrow("session disk full");
		expect(session.agent.anthropicControls.thinkingDisplay).toBe("summarized");
		expect(
			session.sessionManager
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === "anthropic-controls")
				.at(-1),
		).toMatchObject({ data: { thinkingDisplay: "summarized" } });
		flush.mockRestore();
	});
}

test("saving an Anthropic default persists the thinking display for future sessions", async () => {
	const { session, settings, models } = await harness();
	await applyModelSelection(session, {
		scope: "default",
		model: models[0],
		selector: "anthropic/claude-sonnet-4-5",
		thinkingLevel: ThinkingLevel.Low,
		thinkingDisplay: "omitted",
	});
	expect(settings.get("anthropic.thinkingDisplay")).toBe("omitted");
	expect(session.agent.anthropicControls.thinkingDisplay).toBe("omitted");
});
test("role-only assignments preserve the active conversation thinking display", async () => {
	const { session, settings, models } = await harness();
	session.setAnthropicControls({ thinkingDisplay: "summarized" });
	await applyModelSelection(session, {
		scope: "role",
		role: "smol",
		model: models[0],
		selector: "anthropic/claude-sonnet-4-5",
		thinkingLevel: ThinkingLevel.Low,
		thinkingDisplay: "omitted",
	});
	expect(settings.get("anthropic.thinkingDisplay")).toBe("summarized");
	expect(session.agent.anthropicControls.thinkingDisplay).toBe("summarized");
});

function codexFixture() {
	type Request = {
		model: string;
		input: { role?: string; type?: string }[];
		reasoning?: { effort: string };
	};
	const requests: Request[] = [];
	let pending = Promise.withResolvers<(events: object[]) => void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (server.upgrade(request)) return;
			return new Response("Expected a WebSocket", { status: 400 });
		},
		websocket: {
			message(socket, raw) {
				const request = JSON.parse(String(raw));
				if (request.type !== "response.create") return;
				requests.push(request);
				const id = `response-${requests.length}`;
				const send = (event: object) => socket.send(JSON.stringify(event));
				send({ type: "response.created", response: { id } });
				const current = pending;
				pending = Promise.withResolvers();
				current.resolve(events => {
					for (const event of events) send(event);
					if (!events.some(event => "type" in event && event.type === "error")) {
						send({
							type: "response.completed",
							response: {
								id,
								status: "completed",
								usage: { input_tokens: 2, output_tokens: 1 },
							},
						});
					}
				});
			},
		},
	});
	cleanups.push(() => server.stop(true));
	return { url: server.url.origin, requests, next: () => pending.promise };
}

function codexAnswer(text: string) {
	const id = `msg_${crypto.randomUUID()}`;
	const message = { type: "message", id, role: "assistant" };
	const part = { type: "output_text", text, annotations: [] };
	return [
		{ type: "response.output_item.added", item: { ...message, content: [], status: "in_progress" } },
		{
			type: "response.content_part.added",
			item_id: id,
			output_index: 0,
			content_index: 0,
			part: { ...part, text: "" },
		},
		{ type: "response.output_text.delta", item_id: id, output_index: 0, content_index: 0, delta: text },
		{ type: "response.output_item.done", item: { ...message, content: [part], status: "completed" } },
	];
}

async function codexSession(tools?: AgentTool[]) {
	const fixture = codexFixture();
	const { session } = await harness({ codexEndpoint: fixture.url, tools });
	const models = ["gpt-6.1-sol", "gpt-6.2-sol"].map(id => session.modelRegistry.find("openai-codex", id)!);
	const select = (model: Model, thinkingLevel: ThinkingLevel = ThinkingLevel.High) =>
		applyModelSelection(session, {
			scope: "conversation",
			model,
			selector: `openai-codex/${model.id}`,
			thinkingLevel,
		});
	await select(models[0], ThinkingLevel.Low);
	return { session, fixture, models, select };
}

test("a queued follow-up uses the latest selection after Codex completes its tools and response", async () => {
	const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "tool result" }], details: {} }));
	const {
		session,
		fixture,
		models: [sol61, sol62],
		select,
	} = await codexSession([
		{
			name: "fixture_tool",
			label: "Fixture",
			description: "Synthetic tool",
			parameters: Type.Object({}),
			execute,
		},
	]);
	const firstFrame = fixture.next();
	const turn = session.prompt("First synthetic question.");
	const finishFirst = await Promise.race([
		firstFrame,
		turn.then(() => {
			throw new Error(`First turn ended early: ${session.getLastAssistantMessage()?.errorMessage}`);
		}),
	]);
	expect(await select(sol62, ThinkingLevel.Medium)).toBe("pending");
	expect(await select(sol62, ThinkingLevel.High)).toBe("pending");
	expect(session.model?.id).toBe(sol61.id);
	expect(session.thinkingLevel).toBe(ThinkingLevel.Low);
	await session.prompt("Queued synthetic question.", { streamingBehavior: "followUp" });
	const toolContinuation = fixture.next();
	const toolCall = {
		type: "function_call",
		id: "fc_fixture",
		call_id: "call_fixture",
		name: "fixture_tool",
		arguments: "{}",
	};
	finishFirst([
		{ type: "response.output_item.added", item: { ...toolCall, arguments: "" } },
		{ type: "response.output_item.done", item: toolCall },
	]);
	const finishContinuation = await toolContinuation;
	expect(execute).toHaveBeenCalledTimes(1);
	const followUp = fixture.next();
	finishContinuation(codexAnswer("First fixture answer."));
	const finishFollowUp = await followUp;
	finishFollowUp(codexAnswer("Queued fixture answer."));
	await turn;
	expect(fixture.requests.map(request => request.model)).toEqual([sol61.id, sol61.id, sol62.id]);
	expect(fixture.requests.map(request => request.reasoning?.effort)).toEqual(["low", "low", "high"]);
	expect(fixture.requests[0].input.filter(item => item.role === "user")).toHaveLength(1);
	expect(fixture.requests[1].input.filter(item => item.type === "function_call_output")).toHaveLength(1);
	expect(session.messages.filter(message => message.role === "user")).toHaveLength(2);
	expect(execute).toHaveBeenCalledTimes(1);
	expect(session.sessionManager.buildSessionContext().models.default).toBe("openai-codex/gpt-6.2-sol");
	expect(session.sessionManager.getBranch().filter(entry => entry.type === "model_change")).toHaveLength(2);
});

test.each(["success", "error", "abort", "replace", "dispose"] as const)(
	"settles a pending conversation selection after %s",
	async outcome => {
		const {
			session,
			fixture,
			models: [sol61, sol62],
			select,
		} = await codexSession();
		const firstFrame = fixture.next();
		const turn = session.prompt("Synthetic question.");
		const finish = await firstFrame;
		await select(sol62);
		expect(session.model?.id).toBe(sol61.id);
		if (outcome === "success") finish(codexAnswer("Fixture answer."));
		if (outcome === "error") finish([{ type: "error", code: "invalid_request_error", message: "fixture failure" }]);
		if (outcome === "abort") await session.abort();
		if (outcome === "replace") await session.newSession();
		if (outcome === "dispose") await session.dispose();
		await turn;
		expect(session.model?.id).toBe(outcome === "dispose" || outcome === "replace" ? sol61.id : sol62.id);
		expect(fixture.requests.map(request => request.model)).toEqual([sol61.id]);
		if (outcome === "error" || outcome === "abort")
			expect(session.getLastAssistantMessage()?.stopReason).toBe(outcome === "error" ? "error" : "aborted");
	},
);
