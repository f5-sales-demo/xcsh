import { expect, test, vi } from "bun:test";
import { join } from "node:path";
import { Agent, type StreamFn } from "@f5-sales-demo/pi-agent-core";
import { type AssistantMessage, createThinkingConfig, Effort, getBundledModel, type Model } from "@f5-sales-demo/pi-ai";
import { transformRequestBody } from "@f5-sales-demo/pi-ai/providers/openai-codex/request-transformer";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import type { Component } from "@f5-sales-demo/pi-tui";
import { getAgentDir, setAgentDir, TempDir } from "@f5-sales-demo/pi-utils";
import * as autoConfig from "../src/config/auto-config";
import { ModelRegistry, type ProviderDiscoveryState } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { SETTINGS_SCHEMA } from "../src/config/settings-schema";
import { ModelFamilySelectorComponent } from "../src/modes/components/model-family-selector";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import { initTheme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import {
	discoverLiteLLMFamilyModels,
	type LiteLLMFamilyModels,
	previewLiteLLMFamilyModels,
} from "../src/routing/litellm-family";
import { reviewModelFamily } from "../src/routing/model-families";
import { ModelProviderOperations } from "../src/routing/model-provider-operations";
import { createAgentSessionFixture as createAgentSession } from "../src/sdk";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { getBuiltinSlashCommandInventory } from "../src/slash-commands/builtin-registry";

const base = getBundledModel("anthropic", "claude-sonnet-4-5")!;

function gatewayModel(id: string, api: Model["api"] = "openai-responses"): Model {
	return {
		...base,
		id,
		name: id,
		provider: "litellm",
		api,
		baseUrl: "https://fixture.example.test",
		litellmAudit: { capability: "agent", credential: "synthetic", expiresAt: Date.now() + 60_000 },
	};
}

const models = {
	utility: gatewayModel("gpt-6-luna"),
	balanced: gatewayModel("gpt-5.6-terra", "openai-completions"),
	frontier: gatewayModel("gpt-6.2-sol"),
} satisfies LiteLLMFamilyModels;

const baseUrl = "https://fixture.example.test";
const claude = {
	utility: gatewayClaude("claude-haiku-5-5"),
	balanced: gatewayClaude("claude-sonnet-5-5"),
	frontier: gatewayClaude("claude-opus-5-5"),
};
const anthropicFamily = "litellm/anthropic";
const openaiFamily = "litellm/openai";
const fablePlan = {
	...gatewayClaude("claude-fable-5-2"),
	thinking: createThinkingConfig([Effort.Low, Effort.Medium, Effort.High], "anthropic-adaptive", Effort.High),
};
const claudeReview = { models: claude, plan: fablePlan };

function gatewayClaude(id: string): Model {
	return { ...gatewayModel(id, "anthropic-messages"), provider: "anthropic", baseUrl: `${baseUrl}/anthropic` };
}

function captureAnswers(expected: Model[]): StreamFn {
	return model => {
		expected.push(model);
		const stream = new AssistantMessageEventStream();
		const answer: AssistantMessage = {
			role: "assistant",
			model: model.id,
			provider: model.provider,
			api: model.api,
			content: [{ type: "text", text: "Fixture answer." }],
			stopReason: "stop",
			timestamp: Date.now(),
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		stream.push({ type: "done", reason: "stop", message: answer });
		return stream;
	};
}

async function withFamilyFixture(
	run: (fixture: {
		session: AgentSession;
		settings: Settings;
		registry: ModelRegistry;
		manager: SessionManager;
		available: Model[];
		cwd: string;
	}) => Promise<void>,
) {
	const tmp = TempDir.createSync("xcsh-litellm-family-");
	const auth = await AuthStorage.create(join(tmp.path(), "auth.db"));
	const settings = await Settings.open({ agentDir: join(tmp.path(), "profile") });
	const registry = new ModelRegistry(auth, join(tmp.path(), "models.yml"));
	await Bun.write(
		join(tmp.path(), "models.yml"),
		`providers:
  litellm:
    baseUrl: ${baseUrl}/v1
    api: openai-completions
  anthropic:
    baseUrl: ${baseUrl}/anthropic
    api: anthropic-messages
    discovery:
      type: openai-compat
      modelFamily: claude
`,
	);
	await registry.refresh("offline");
	const available = [base, ...Object.values(models), ...Object.values(claude), fablePlan, gatewayModel("gpt-6.1-sol")];
	vi.spyOn(registry, "refreshProvider").mockResolvedValue(undefined);
	vi.spyOn(registry, "getAvailable").mockImplementation(() => available);
	vi.spyOn(registry, "getProviderDiscoveryState").mockImplementation(
		provider =>
			({
				provider,
				status: "ok",
				stale: false,
				optional: false,
				models: available.filter(model => model.provider === provider).map(model => model.id),
			}) satisfies ProviderDiscoveryState,
	);
	vi.spyOn(registry, "getApiKey").mockResolvedValue("synthetic-test-key");
	vi.spyOn(registry, "getApiKeyForProvider").mockResolvedValue("synthetic-test-key");
	const manager = SessionManager.create(tmp.path(), join(tmp.path(), "sessions"));
	const session = new AgentSession({
		agent: new Agent({ initialState: { model: base, tools: [], messages: [] } }),
		sessionManager: manager,
		settings,
		modelRegistry: registry,
	});
	try {
		await run({ session, settings, registry, manager, available, cwd: tmp.path() });
	} finally {
		await session.dispose();
		auth.close();
		tmp.removeSync();
	}
}

test("persists a shell family choice and requires a new family after removing the active connection", async () => {
	await withFamilyFixture(async ({ session, settings, registry, manager }) => {
		const operations = new ModelProviderOperations(registry, settings);
		const answers: Model[] = [];
		session.agent.streamFn = captureAnswers(answers);
		await registry.authStorage.set("litellm", { type: "api_key", key: "synthetic-test-key" });
		const review = await operations.reviewFamily(openaiFamily, session.sessionId, false);
		await operations.applyFamily(openaiFamily, session.sessionId, review);
		const readSaved = async () =>
			(await Settings.open({ agentDir: settings.getAgentDir() })).get("routing.defaultModelFamily");
		expect(await readSaved()).toBe(openaiFamily);
		await session.applyModelFamily(openaiFamily, review, false);
		await session.prompt("Give me a concise overview.");
		const history = manager.getBranch().filter(entry => entry.type === "message");
		expect(history.length).toBeGreaterThan(0);
		expect(answers).toHaveLength(1);

		const result = await operations.remove("litellm", async () => {
			await session.requireFamilyAfterProviderRemoval("litellm", ["litellm", "anthropic"]);
		});
		expect(result).toMatchObject({ removed: true, issues: [] });
		expect(await readSaved()).toBe("none");
		expect(session.getModelPickerStatus()).toMatchObject({ familyAction: "/model" });
		expect(manager.getBranch().filter(entry => entry.type === "message")).toEqual(history);
		await expect(session.prompt("Give me another overview.")).rejects.toThrow("Choose a model family");
		expect(answers).toHaveLength(1);
	});
});

test("requires an online agent-qualified model for all tiers and previews the newest exact available route", async () => {
	await withFamilyFixture(async ({ registry, session, available }) => {
		const chat = gatewayModel("gpt-7.1-sol");
		chat.litellmAudit = { ...chat.litellmAudit!, capability: "chat" };
		available.push(chat);
		expect(await discoverLiteLLMFamilyModels(registry, session.sessionId, openaiFamily)).toEqual(models);
		available.splice(available.indexOf(models.utility), 1);
		await expect(discoverLiteLLMFamilyModels(registry, session.sessionId, openaiFamily)).rejects.toThrow("Luna");
		expect(session.model).toBe(base);
	});
});

test("uses the newest agent-qualified Terra and reports its series when no eligible route remains", async () => {
	await withFamilyFixture(async ({ registry, session, available }) => {
		const terra = gatewayModel("gpt-6.1-terra");
		const unaudited = { ...gatewayModel("gpt-6.10-terra"), litellmAudit: undefined };
		const expired = gatewayModel("gpt-7-terra");
		expired.litellmAudit!.expiresAt = 0;
		const chat = gatewayModel("gpt-8-terra");
		chat.litellmAudit!.capability = "chat";
		available.push(terra, unaudited, expired, chat);
		expect((await previewLiteLLMFamilyModels(registry, session.sessionId, openaiFamily)).models.balanced).toBe(terra);
		available.splice(available.indexOf(terra), 1);
		expect((await previewLiteLLMFamilyModels(registry, session.sessionId, openaiFamily)).models.balanced).toBe(
			models.balanced,
		);
		available.splice(available.indexOf(models.balanced), 1);
		expect(await previewLiteLLMFamilyModels(registry, session.sessionId, openaiFamily)).toMatchObject({
			unavailable: ["balanced"],
			error: expect.stringContaining("Terra"),
		});
	});
});

test("commits the family and restores exact journaled routes on resume", async () => {
	await withFamilyFixture(async ({ session, settings, registry, manager }) => {
		await session.applyModelFamily(openaiFamily, { models }, true);
		expect(session.model).toBe(models.balanced);
		expect(settings.get("routing.defaultModelFamily")).toBe(openaiFamily);
		const resumed = new AgentSession({
			agent: new Agent({ initialState: { model: base, tools: [], messages: [] } }),
			sessionManager: await SessionManager.open(manager.getSessionFile()!),
			settings,
			modelRegistry: registry,
		});
		try {
			await resumed.initializeModelFamily();
			expect(resumed.getModelPickerStatus().family).toBe(openaiFamily);
			expect(resumed.resolveRoleModel("smol")).toBe(models.utility);
			expect(resumed.model).toBe(models.balanced);
		} finally {
			await resumed.dispose();
		}
	});
});

test("resume waits for discovery and keeps an unavailable committed family", async () => {
	await withFamilyFixture(async ({ session, settings, registry, available, manager }) => {
		await session.applyModelFamily(openaiFamily, { models }, true);
		const resumed = new AgentSession({
			agent: new Agent({ initialState: { model: base, tools: [], messages: [] } }),
			requireModelFamily: true,
			allowSavedModelFamily: true,
			sessionManager: await SessionManager.open(manager.getSessionFile()!),
			settings,
			modelRegistry: registry,
		});
		try {
			available.splice(available.indexOf(models.utility), 1);
			const resume = Promise.withResolvers<void>();
			vi.spyOn(registry, "refreshProvider").mockImplementation(async provider => {
				if (provider === "litellm") await resume.promise;
			});
			const discovery = resumed.initializeModelFamily();
			expect(resumed.getModelPickerStatus()).toMatchObject({ familyDiscovering: true });
			expect(settings.get("routing.defaultModelFamily")).toBe(openaiFamily);
			resume.resolve();
			await discovery;
			expect(resumed.getModelPickerStatus()).toMatchObject({
				family: undefined,
				savedFamily: openaiFamily,
				familyAction: "/model",
			});
			expect(resumed.committedModelFamily).toBe(openaiFamily);
			await expect(resumed.prompt("Explain DNS.")).rejects.toThrow("committed family route");
			await resumed.setModelFamily(anthropicFamily);
			expect(resumed.model).toBe(claude.balanced);
		} finally {
			await resumed.dispose();
		}
	});
});

test.each([0, 1, 2])("fresh interactive admission handles %i qualified families", async count => {
	await withFamilyFixture(async ({ settings, registry, available, cwd }) => {
		if (count < 2) available.splice(available.indexOf(claude.utility), 1);
		if (count === 0) available.splice(available.indexOf(models.utility), 1);
		const session = new AgentSession({
			agent: new Agent({ initialState: { model: base, tools: [], messages: [] } }),
			requireModelFamily: true,
			allowSavedModelFamily: true,
			sessionManager: SessionManager.inMemory(cwd),
			settings,
			modelRegistry: registry,
		});
		try {
			const calls: Model[] = [];
			session.agent.streamFn = captureAnswers(calls);
			await session.initializeModelFamily();
			expect(session.getModelPickerStatus()).toMatchObject({
				family: undefined,
				savedFamily: "none",
				familyAction: "/model",
			});
			await expect(session.prompt("Define DNS TTL.")).rejects.toThrow("/model");
			expect(calls).toEqual([]);
		} finally {
			await session.dispose();
		}
	});
});

test("obsolete settings, slash commands, and legacy family state cannot opt into a routing policy", async () => {
	expect(getBuiltinSlashCommandInventory().some(command => command.name === "route")).toBe(false);
	for (const key of ["routing.mode", "routing.profile", "routing.holmesReads", "routing.pools", "routing.delegation"])
		expect(Object.hasOwn(SETTINGS_SCHEMA, key)).toBe(false);
	await withFamilyFixture(async ({ session, manager, registry, settings }) => {
		manager.appendCustomEntry("routing_event", {
			type: "routing_family_state",
			state: {
				liteLLMOpenAITiers: {
					utility: models.utility.id,
					balanced: models.balanced.id,
					frontier: models.frontier.id,
				},
			},
		});
		const reopened = new AgentSession({
			agent: new Agent({ initialState: { model: base, tools: [], messages: [] } }),
			sessionManager: manager,
			settings,
			modelRegistry: registry,
		});
		try {
			const answers: Model[] = [];
			reopened.agent.streamFn = captureAnswers(answers);
			await reopened.prompt("Compare these.");
			expect(answers).toEqual([base]);
			expect(reopened.getModelPickerStatus().family).toBeUndefined();
			expect(session.getModelPickerStatus().family).toBeUndefined();
		} finally {
			await reopened.dispose();
		}
	});
});

test("authorization and persistence failures preserve the prior conversation and saved selection", async () => {
	await withFamilyFixture(async ({ session, settings, registry, manager }) => {
		vi.spyOn(registry, "getApiKey").mockResolvedValueOnce(undefined);
		await expect(session.applyModelFamily(openaiFamily, { models }, true)).rejects.toThrow("Luna");
		const ensure = vi.spyOn(manager, "commitModelFamily").mockRejectedValueOnce(new Error("Synthetic write failure"));
		await expect(session.applyModelFamily(openaiFamily, { models }, true)).rejects.toThrow("Synthetic write failure");
		expect(session.model).toBe(base);
		expect(session.getModelPickerStatus().family).toBeUndefined();
		expect(settings.get("routing.defaultModelFamily")).toBe("none");
		ensure.mockRestore();
	});
});

test.each([
	{ qualified: "OpenAI only", includeOpenAI: true, includeAnthropic: false, expected: openaiFamily },
	{ qualified: "Anthropic only", includeOpenAI: false, includeAnthropic: true, expected: anthropicFamily },
	{ qualified: "both families", includeOpenAI: true, includeAnthropic: true, expected: "none" },
	{ qualified: "no families", includeOpenAI: false, includeAnthropic: false, expected: "none" },
])(
	"provider setup with $qualified saves or asks for a choice as needed",
	async ({ includeOpenAI, includeAnthropic, expected }) => {
		await initTheme();
		await withFamilyFixture(async ({ session, settings, registry, available, cwd }) => {
			settings.set("modelProviderAllowlist", ["litellm"]);
			const removeModels = available.filter(model =>
				model.provider === "litellm" ? !includeOpenAI : !includeAnthropic,
			);
			for (const model of removeModels) available.splice(available.indexOf(model), 1);

			let connected = false;
			const getAccess = registry.getProviderAccessState.bind(registry);
			vi.spyOn(registry, "getProviderAccessState").mockImplementation(provider => ({
				...getAccess(provider),
				configured: connected,
				credentialSource: connected ? "configuration" : undefined,
				status: connected ? "connected" : "unconfigured",
				catalogFreshness: connected ? "fresh" : "none",
				selectable: connected,
			}));
			vi.spyOn(registry, "refresh").mockResolvedValue(undefined);
			vi.spyOn(registry, "refreshProviders").mockResolvedValue(undefined);
			const probe = vi.spyOn(autoConfig, "probeLiteLLMConnection").mockImplementation(async () => {
				connected = true;
				return { reachable: true, models: available.map(model => model.id) };
			});
			const previousAgentDir = getAgentDir();
			const previousAgentEnv = process.env.PI_CODING_AGENT_DIR;
			const complete = Promise.withResolvers<"composer" | "picker">();
			let active: Component;
			const showError = vi.fn();
			const controller = new SelectorController({
				session,
				settings,
				editor: { render: () => [] },
				editorContainer: {
					clear() {},
					addChild: (component: Component) => {
						active = component;
						if (component instanceof ModelFamilySelectorComponent) complete.resolve("picker");
					},
				},
				chatContainer: { addChild: vi.fn() },
				ui: { terminal: { rows: 24 }, requestRender: vi.fn(), setFocus: vi.fn() },
				statusLine: { invalidate: vi.fn() },
				updateEditorBorderColor: vi.fn(),
				setHookStatus: vi.fn(),
				showStatus: vi.fn(),
				showWarning: vi.fn(),
				showError,
			} as unknown as InteractiveModeContext);
			const render = () => Bun.stripANSI(active.render(100).join("\n"));
			const press = (key: string) => active.handleInput?.(key);
			try {
				setAgentDir(cwd);
				await controller.showModelSetup(() => complete.resolve("composer"));
				expect(render()).toContain("Add Model Provider");
				press("\r");
				expect(render()).toContain("LiteLLM Base URL");
				press(`\x1b[200~${baseUrl}\x1b[201~`);
				press("\r");
				await Bun.sleep(0);
				expect(render()).toContain("LiteLLM API Key");
				press("\x1b[200~synthetic-test-key\x1b[201~");
				press("\r");

				const outcome = await complete.promise;
				expect(probe).toHaveBeenCalledTimes(1);
				expect(showError.mock.calls).toEqual([]);
				expect(outcome).toBe(expected === "none" ? "picker" : "composer");
				expect(settings.get("routing.defaultModelFamily")).toBe(expected);
				if (expected !== "none") {
					expect(session.getModelPickerStatus().family).toBe(expected);
					expect(render()).toBe("");
				} else {
					expect(render()).toContain("Model families");
				}
			} finally {
				setAgentDir(previousAgentDir);
				if (previousAgentEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = previousAgentEnv;
				probe.mockRestore();
			}
		});
	},
);

test("the controller shows the committed family and saved default across answer-model changes and pending apply", async () => {
	await initTheme();
	await withFamilyFixture(async ({ session, settings, registry, manager }) => {
		const getAccess = registry.getProviderAccessState.bind(registry);
		vi.spyOn(registry, "getProviderAccessState").mockImplementation(provider => {
			const access = getAccess(provider);
			if (provider !== "litellm" && provider !== "anthropic") return access;
			return {
				...access,
				credentialSource: "runtime",
				status: "connected",
				catalogFreshness: "fresh",
				selectable: true,
			};
		});
		await session.applyModelFamily(anthropicFamily, claudeReview, true);
		settings.set("routing.defaultModelFamily", openaiFamily);
		let active: Component;
		const setHookStatus = vi.fn((_key: string, message: string) => {
			if (message === "Model family saved.")
				expect(session.getModelPickerStatus()).toMatchObject({ family: openaiFamily, pending: false });
		});
		const controller = new SelectorController({
			session,
			settings,
			editor: { render: () => [] },
			editorContainer: {
				clear() {},
				addChild: (component: Component) => {
					active = component;
				},
			},
			ui: { terminal: { rows: 24 }, requestRender: vi.fn(), setFocus: vi.fn() },
			statusLine: { invalidate: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			setHookStatus,
			showWarning: vi.fn(),
			showError: vi.fn(),
		} as unknown as InteractiveModeContext);
		const render = () => Bun.stripANSI(active.render(100).join("\n"));
		const press = (key: string) => active.handleInput?.(key);
		const open = () => {
			controller.showModelSelector();
			expect(render()).toContain("Add Model Provider");
			press("\r");
		};
		const close = () => {
			press("\x1b");
			press("\x1b");
		};
		open();
		expect(render()).toContain("Current · Anthropic · LiteLLM");
		expect(render()).toContain("Default · OpenAI · LiteLLM");
		close();
		await session.setModelTemporary(claude.frontier);
		open();
		expect(render()).toContain("Current · Anthropic · LiteLLM");
		expect(render()).toContain("LiteLLM");
		close();
		open();
		expect(render()).toContain("Current · Anthropic · LiteLLM");
		press("\x1b[B");
		expect(render()).toContain("litellm/gpt-6.2-sol");
		expect(render()).toContain("Enter: select family");

		Object.defineProperty(session, "isStreaming", { value: true, configurable: true });
		try {
			press("\r");
			await Bun.sleep(0);
			expect(setHookStatus).toHaveBeenLastCalledWith("model-family", "Model family will save after this turn.");
			open();
			expect(render()).toContain("Current · Anthropic · LiteLLM");
			expect(render()).toContain("Model family change pending");
		} finally {
			Reflect.deleteProperty(session, "isStreaming");
		}

		const enteredCommit = Promise.withResolvers<void>();
		const finishCommit = Promise.withResolvers<void>();
		const commitModelFamily = manager.commitModelFamily.bind(manager);
		vi.spyOn(manager, "commitModelFamily").mockImplementationOnce(async (...args) => {
			enteredCommit.resolve();
			await finishCommit.promise;
			await commitModelFamily(...args);
		});
		const applyPending = session.waitForIdle();
		try {
			await enteredCommit.promise;
			expect(render()).toContain("Current · Anthropic · LiteLLM");
			expect(render()).toContain("Model family change pending");
		} finally {
			finishCommit.resolve();
			await applyPending;
		}
		expect(setHookStatus).toHaveBeenLastCalledWith("model-family", "Model family saved.");
		expect(render()).toContain("Current and default · OpenAI · LiteLLM");
		expect(render()).not.toContain("Model family change pending");
		close();
	});
});

test("an explicit launch choice and scoped models suppress a restored family", async () => {
	await withFamilyFixture(async ({ session, settings, registry, manager }) => {
		await session.applyModelFamily(openaiFamily, { models }, true);
		for (const config of [
			{ modelResolutionSource: "launch-flag" as const },
			{ scopedModels: [{ model: base }] },
			{ launchModelScope: ["litellm/unavailable"] },
		]) {
			const reopened = await SessionManager.open(manager.getSessionFile()!);
			const explicit = new AgentSession({
				...config,
				agent: new Agent({ initialState: { model: base, tools: [], messages: [] } }),
				sessionManager: reopened,
				settings,
				modelRegistry: registry,
			});
			try {
				expect(explicit.getModelPickerStatus().family).toBeUndefined();
				expect(explicit.model).toBe(base);
				if ("scopedModels" in config || "launchModelScope" in config) {
					await expect(explicit.applyModelFamily(openaiFamily, { models }, true)).rejects.toThrow("scope");
				} else {
					await explicit.applyModelFamily(openaiFamily, { models }, true);
					await explicit.newSession();
					expect(explicit.getModelPickerStatus()).toMatchObject({ family: openaiFamily, launchModel: false });
				}
			} finally {
				await explicit.dispose();
			}
		}
	});
});

test("Anthropic family uses only current agent audits for the configured Messages route", async () => {
	await withFamilyFixture(async ({ registry, session, available }) => {
		const newer = gatewayClaude("claude-haiku-5-10");
		const expired = gatewayClaude("claude-haiku-6-2");
		expired.litellmAudit!.expiresAt = 0;
		const direct = { ...gatewayClaude("claude-haiku-7-2"), baseUrl: "https://api.anthropic.com" };
		const unaudited = { ...gatewayClaude("claude-haiku-8-2"), litellmAudit: undefined };
		const wrongTransport = { ...gatewayClaude("claude-haiku-9-2"), api: "openai-completions" as const };
		available.push(newer, expired, direct, unaudited, wrongTransport);
		expect(await discoverLiteLLMFamilyModels(registry, session.sessionId, anthropicFamily)).toEqual({
			...claude,
			utility: newer,
		});
		available.splice(available.indexOf(claude.utility), 1);
		available.splice(available.indexOf(newer), 1);
		await expect(discoverLiteLLMFamilyModels(registry, session.sessionId, anthropicFamily)).rejects.toThrow("Haiku");
		expect(session.model).toBe(base);
	});
});

test("Anthropic family supports Messages on a unified LiteLLM provider", async () => {
	await withFamilyFixture(async ({ registry, session, available }) => {
		vi.spyOn(registry, "getLiteLLMAnthropicMessagesRoute").mockReturnValue({
			provider: "litellm",
			baseUrl: `${baseUrl}/anthropic`,
		});
		const unified = {
			utility: { ...claude.utility, provider: "litellm" },
			balanced: { ...claude.balanced, provider: "litellm" },
			frontier: { ...claude.frontier, provider: "litellm" },
		};
		available.push(...Object.values(unified));
		expect(await discoverLiteLLMFamilyModels(registry, session.sessionId, anthropicFamily)).toEqual(unified);
	});
});

test("Anthropic reviews a qualified Opus fallback and keeps that Plan assignment until reapplying", async () => {
	await withFamilyFixture(async ({ session, registry, available }) => {
		available.splice(available.indexOf(fablePlan), 1);
		const fallback = await reviewModelFamily(registry, session.sessionId, anthropicFamily);
		expect(fallback).toEqual({ models: claude, plan: claude.frontier, fallback: ["plan"] });
		await session.applyModelFamily(anthropicFamily, fallback, false);
		await session.setPlanModeState({ enabled: true });
		await session.applyPlanModeModel();
		expect(session.resolveRoleModelWithThinking("plan")).toMatchObject({
			model: claude.frontier,
			thinkingLevel: "high",
		});
		available.push(fablePlan);
		expect((await reviewModelFamily(registry, session.sessionId, anthropicFamily)).plan).toBe(fablePlan);
		const answers: Model[] = [];
		const answer = captureAnswers(answers);
		session.agent.streamFn = async (model, context, options) => {
			const auth = await session.authorizeFamilyAnswerRequest(model, context.messages);
			expect(auth).toMatchObject({ model: claude.frontier, planEffort: "high" });
			return answer(model, context, options);
		};
		await session.prompt("Plan a sample report.");
		expect(answers).toEqual([claude.frontier]);
		await session.leavePlanMode();
		expect(session.model).toBe(claude.balanced);
		expect((await session.authorizeFamilyAnswerRequest(claude.frontier, [])).planEffort).toBeUndefined();
	});
});

test("a committed Fable assignment requires another review when Fable loses access", async () => {
	await withFamilyFixture(async ({ session, registry, available }) => {
		await session.applyModelFamily(anthropicFamily, claudeReview, false);
		await session.setPlanModeState({ enabled: true });
		available.splice(available.indexOf(fablePlan), 1);
		expect((await reviewModelFamily(registry, session.sessionId, anthropicFamily)).plan).toBe(claude.frontier);
		const answers: Model[] = [];
		session.agent.streamFn = captureAnswers(answers);
		await expect(session.prompt("Plan a sample report.")).rejects.toThrow("Review and apply the family in /model");
		expect(answers).toEqual([]);
	});
});

test("Anthropic family revalidates previewed routes and rolls back to the preceding family", async () => {
	await withFamilyFixture(async ({ session, settings, registry, manager, available }) => {
		await session.applyModelFamily(openaiFamily, { models }, true);
		const preview = await reviewModelFamily(registry, session.sessionId, anthropicFamily);
		available.splice(available.indexOf(claude.frontier), 1);
		await expect(session.applyModelFamily(anthropicFamily, preview, true)).rejects.toThrow("Opus");
		available.push(claude.frontier);
		const committing = Promise.withResolvers<void>();
		const fail = Promise.withResolvers<void>();
		const onApplied = vi.fn();
		vi.spyOn(manager, "commitModelFamily").mockImplementationOnce(async () => {
			committing.resolve();
			await fail.promise;
			throw new Error("Synthetic write failure");
		});
		const rejection = expect(
			session.scheduleModelSelection(
				() => session.applyModelFamily(anthropicFamily, preview, true),
				undefined,
				onApplied,
			),
		).rejects.toThrow("Synthetic write failure");
		try {
			await committing.promise;
			expect(session.model).toBe(claude.balanced);
			expect(session.getModelPickerStatus()).toMatchObject({
				model: models.balanced,
				family: openaiFamily,
				pending: true,
			});
		} finally {
			fail.resolve();
			await rejection;
		}
		expect(onApplied).not.toHaveBeenCalled();
		expect(session.getModelPickerStatus()).toMatchObject({
			model: models.balanced,
			family: openaiFamily,
			pending: false,
		});
		expect(session.model).toBe(models.balanced);
		expect(session.getModelPickerStatus().family).toBe(openaiFamily);
		expect(settings.get("routing.defaultModelFamily")).toBe(openaiFamily);
	});
});

test("saved Anthropic defaults pick current tiers for a fresh conversation and resume exact journaled tiers", async () => {
	await withFamilyFixture(async ({ session, settings, registry, manager, available, cwd }) => {
		await session.applyModelFamily(anthropicFamily, claudeReview, true);
		const newer = gatewayClaude("claude-sonnet-5-10");
		available.push(newer);
		const makeSession = (sessionManager: SessionManager) =>
			new AgentSession({
				agent: new Agent({ initialState: { model: base, tools: [], messages: [] } }),
				sessionManager,
				settings,
				modelRegistry: registry,
				allowSavedModelFamily: true,
			});
		const resumed = makeSession(await SessionManager.open(manager.getSessionFile()!));
		const { session: fresh } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.create(cwd, join(cwd, "fresh")),
			authStorage: registry.authStorage,
			modelRegistry: registry,
			settings,
			useDefaultContext: false,
			disableExtensionDiscovery: true,
			contextFiles: [],
			skills: [],
			rules: [],
			promptTemplates: [],
			slashCommands: [],
			toolNames: [],
		});
		const requests: Model[] = [];
		try {
			resumed.agent.streamFn = captureAnswers(requests);
			fresh.agent.streamFn = captureAnswers(requests);
			await resumed.prompt("List the configured origins.");
			await fresh.prompt("List the configured origins.");
			expect(resumed.getModelPickerStatus().family).toBe(anthropicFamily);
			expect(fresh.getModelPickerStatus().family).toBe(anthropicFamily);
			expect(requests).toEqual([claude.balanced, newer]);
		} finally {
			await resumed.dispose();
			await fresh.dispose();
		}
	});
});

test("ChatGPT reviews entitled policy routes, commits the family, and resumes the exact defaults", async () => {
	await withFamilyFixture(async ({ session, settings, registry, manager, available }) => {
		const family = "openai-codex/openai";
		const codex = (id: string): Model => ({
			...base,
			provider: "openai-codex",
			api: "openai-codex-responses",
			id,
		});
		const sol = codex("gpt-6.2-sol");
		const terra = codex("gpt-6.1-terra");
		const luna = codex("gpt-6-luna");
		const astra: Model = {
			...codex("gpt-6.3-astra"),
			thinking: createThinkingConfig([Effort.Low, Effort.Medium, Effort.XHigh], "effort", Effort.Medium),
		};
		const access = registry.getProviderAccessState.bind(registry);
		vi.spyOn(registry, "getProviderAccessState").mockImplementation(provider =>
			provider === "openai-codex"
				? { ...access(provider), configured: true, selectable: true, credentialSource: "stored-oauth" }
				: access(provider),
		);
		available.push(sol, codex("gpt-6-astra"));
		expect((await reviewModelFamily(registry, session.sessionId, family)).error).toContain("approved OpenAI default");
		available.push(terra);
		const unavailableTerra = codex("gpt-6.10-terra");
		available.push(unavailableTerra);
		vi.spyOn(registry, "getProviderDiscoveryState").mockImplementation(
			provider =>
				({
					provider,
					status: "ok",
					stale: false,
					optional: false,
					models: available
						.filter(model => model.provider === provider && model !== unavailableTerra)
						.map(model => model.id),
				}) satisfies ProviderDiscoveryState,
		);
		expect((await reviewModelFamily(registry, session.sessionId, family)).unavailable).toEqual(["plan"]);
		available.push(astra);
		const limited = await reviewModelFamily(registry, session.sessionId, family);
		expect(limited.fallback).toEqual(["utility"]);
		expect(limited.models).toEqual({ utility: terra, balanced: terra, frontier: sol });
		available.push(luna);
		await expect(session.applyModelFamily(family, limited, true)).rejects.toThrow("routes changed");
		expect(session.model).toBe(base);
		const review = await reviewModelFamily(registry, session.sessionId, family);
		const flush = vi.spyOn(settings, "flush").mockRejectedValueOnce(new Error("Settings write failed"));
		await expect(session.applyModelFamily(family, review, true)).rejects.toThrow("Settings write failed");
		expect(settings.get("routing.defaultModelFamily")).toBe("none");
		expect(manager.getBranch()).toHaveLength(0);
		flush.mockRestore();
		await session.applyModelFamily(family, review, true);
		expect(session.getModelPickerStatus()).toMatchObject({ family });
		expect(session.resolveRoleModel("smol")).toBe(luna);
		expect(session.resolveRoleModelWithThinking("plan")).toMatchObject({ model: astra, thinkingLevel: "medium" });
		await session.setPlanModeState({ enabled: true });
		await session.applyPlanModeModel();
		const authorized = await session.authorizeFamilyAnswerRequest(astra, []);
		const body = await transformRequestBody({ model: astra.id }, authorized.model, {
			reasoningEffort: authorized.planEffort,
		});
		expect(body).toMatchObject({ model: astra.id, reasoning: { effort: "medium" } });
		await session.leavePlanMode();
		const answered: Model[] = [];
		session.agent.streamFn = captureAnswers(answered);
		await session.prompt("Define DNS TTL.");
		expect(answered).toEqual([luna]);
		{
			available.push(codex("gpt-7-sol"), codex("gpt-6.11-terra"));
			const reopened = await SessionManager.open(manager.getSessionFile()!);
			const resumed = new AgentSession({
				agent: new Agent({ initialState: { model: base, tools: [], messages: [] } }),
				sessionManager: reopened,
				settings,
				modelRegistry: registry,
			});
			const fresh = new AgentSession({
				agent: new Agent({ initialState: { model: base, tools: [], messages: [] } }),
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry: registry,
				allowSavedModelFamily: true,
			});
			try {
				await resumed.initializeModelFamily();
				await fresh.initializeModelFamily();
				expect(resumed.model).toBe(terra);
				expect(resumed.resolveRoleModel("plan")).toBe(astra);
				expect(fresh.model?.id).toBe("gpt-6.11-terra");
				expect(fresh.resolveRoleModel("plan")).toBe(astra);
			} finally {
				await resumed.dispose();
				await fresh.dispose();
			}
		}
	});
});

test("a queued follow-up chooses its own tier after the deferred family save", async () => {
	await withFamilyFixture(async ({ session }) => {
		await session.applyModelFamily(openaiFamily, { models }, true);
		const answers: Model[] = [];
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const ordinary = captureAnswers(answers);
		session.agent.streamFn = async (model, context, options) => {
			if (answers.length === 0) {
				entered.resolve();
				await release.promise;
			}
			return ordinary(model, context, options);
		};
		const current = session.prompt("List the configured origins.");
		try {
			await entered.promise;
			await session.followUp("Define DNS TTL.");
			expect(
				await session.scheduleModelSelection(() => session.applyModelFamily(anthropicFamily, claudeReview, true)),
			).toBe("pending");
			expect(session.getModelPickerStatus().family).toBe(openaiFamily);
		} finally {
			release.resolve();
			await current;
		}
		expect(answers).toEqual([models.balanced, claude.utility]);
		expect(session.getModelPickerStatus()).toMatchObject({ family: anthropicFamily, pending: false });
		expect(session.getQueuedMessages().followUp).toEqual([]);
	});
});

test("the picker reports a saved fixed default only when the user has configured one", async () => {
	await withFamilyFixture(async ({ session, settings }) => {
		expect(session.getModelPickerStatus().savedModel).toBeUndefined();
		settings.setModelRole("default", "openai-codex/gpt-6-sol");
		expect(session.getModelPickerStatus().savedModel).toBe("openai-codex/gpt-6-sol");
	});
});
