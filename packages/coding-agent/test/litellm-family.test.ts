import { expect, test, vi } from "bun:test";
import { join } from "node:path";
import { Agent, type StreamFn, ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { type AssistantMessage, getBundledModel, type Model } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import type { Component, TUI } from "@f5-sales-demo/pi-tui";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { ModelRegistry, type ProviderDiscoveryState } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { ModelSelectorComponent } from "../src/modes/components/model-selector";
import { applyModelSelection } from "../src/modes/controllers/model-selection";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import { initTheme, theme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { RoutingCoordinator } from "../src/routing/coordinator";
import {
	discoverLiteLLMFamilyModels,
	type LiteLLMFamilyModels,
	previewLiteLLMFamilyModels,
} from "../src/routing/litellm-family";
import { reviewModelFamily } from "../src/routing/model-families";
import { BUILTIN_ROUTING_PRESETS } from "../src/routing/presets";
import { createAgentSession } from "../src/sdk";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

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
	const settings = Settings.isolated();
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
	const available = [base, ...Object.values(models), ...Object.values(claude), gatewayModel("gpt-6.1-sol")];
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

test("persists the family, restores the tiers, and scopes mode changes away from global routing", async () => {
	await withFamilyFixture(async ({ session, settings, registry, manager }) => {
		await session.applyModelFamily(openaiFamily, { models }, true);
		manager.appendCustomEntry("routing_event", {
			type: "routing_family_state",
			state: {
				currentTier: "balanced",
				liteLLMOpenAITiers: {
					utility: models.utility.id,
					balanced: models.balanced.id,
					frontier: models.frontier.id,
				},
			},
		});
		await manager.flush();
		expect(session.model).toBe(models.balanced);
		expect(settings.get("routing.defaultModelFamily")).toBe("litellm/openai");
		session.setRoutingMode("shadow");
		expect(settings.get("routing.mode")).toBe("off");
		expect(session.getRoutingStatus()).toMatchObject({ profile: "litellm/openai", mode: "shadow" });
		const reopened = await SessionManager.open(manager.getSessionFile()!);
		const resumed = new AgentSession({
			agent: new Agent({ initialState: { model: models.balanced, tools: [], messages: [] } }),
			sessionManager: reopened,
			settings,
			modelRegistry: registry,
		});
		try {
			expect(resumed.getRoutingState().modelFamily).toEqual({
				id: openaiFamily,
				tiers: {
					utility: `litellm/${models.utility.id}`,
					balanced: `litellm/${models.balanced.id}`,
					frontier: `litellm/${models.frontier.id}`,
				},
			});
			await applyModelSelection(resumed, {
				model: base,
				selector: `anthropic/${base.id}`,
				scope: "conversation",
				thinkingLevel: ThinkingLevel.Medium,
			});
			expect(resumed.getRoutingStatus().manualPin).toBe(`anthropic/${base.id}`);
			expect(settings.get("routing.defaultModelFamily")).toBe("litellm/openai");
			await applyModelSelection(resumed, {
				model: base,
				selector: `anthropic/${base.id}`,
				scope: "default",
				thinkingLevel: ThinkingLevel.Medium,
			});
			expect(settings.get("routing.defaultModelFamily")).toBe("none");
		} finally {
			await resumed.dispose();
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
		expect(session.getRoutingState().modelFamily).toBeUndefined();
		expect(settings.get("routing.defaultModelFamily")).toBe("none");
		ensure.mockRestore();
	});
});

test("the model picker previews exact routes and cancellation leaves the model untouched", async () => {
	await initTheme();
	const apply = vi.fn(async () => {});
	await withFamilyFixture(async ({ registry, settings, session, available }) => {
		const terminal = { rows: 12 };
		const selector = new ModelSelectorComponent(
			{ terminal, requestRender: vi.fn() } as unknown as TUI,
			base,
			settings,
			registry,
			[],
			vi.fn(),
			vi.fn(),
			{
				familyPicker: {
					getStatus: () => session.getModelPickerStatus(),
					isConfigured: () => true,
					prepare: family => previewLiteLLMFamilyModels(registry, session.sessionId, family),
					apply,
				},
			},
		);
		try {
			const entry = selector.render(55);
			const choice = Bun.stripANSI(entry.join("\n"));
			expect(entry.length).toBeLessThanOrEqual(12);
			expect(choice).toContain("This conversation");
			expect(choice).toContain("Saved for new conversations");
			expect(choice).toContain("Anthropic · LiteLLM");
			expect(choice).toContain("OpenAI · LiteLLM");
			expect(choice).toContain("Browse individual models…");
			terminal.rows = 7;
			selector.handleInput("\x1b[A");
			expect(Bun.stripANSI(selector.render(55).join("\n"))).toContain(
				`${theme.nav.cursor} Browse individual models…`,
			);
			selector.handleInput("\x1b[B");
			terminal.rows = 30;
			selector.handleInput("\r");
			await Bun.sleep(0);
			const preview = Bun.stripANSI(selector.render(100).join("\n"));
			for (const model of Object.values(claude)) expect(preview).toContain(`anthropic/${model.id}`);
			expect(preview).toContain("anthropic-messages");
			expect(preview).toContain("Haiku");
			expect(preview).toContain("Classify intent when needed");
			expect(preview).toContain("Apply to this conversation and save as default");
			selector.handleInput("\x1b");
			expect(apply).not.toHaveBeenCalled();
			selector.handleInput("\x1b[B");
			selector.handleInput("\r");
			await Bun.sleep(0);
			const openaiPreview = Bun.stripANSI(selector.render(100).join("\n"));
			expect(openaiPreview).toContain("litellm/gpt-6.2-sol");
			expect(openaiPreview).toContain("openai-completions");
			selector.handleInput("\r");
			await Bun.sleep(0);
			expect(apply).toHaveBeenCalledWith(openaiFamily, models);

			selector.handleInput("\x1b");
			available.splice(available.indexOf(models.utility), 1);
			selector.handleInput("\r");
			await Bun.sleep(0);
			const rejected = Bun.stripANSI(selector.render(100).join("\n"));
			expect(rejected).toContain("Luna · Handle quick requests");
			expect(rejected).toContain("No qualified route");
			expect(rejected).toContain("litellm/gpt-6.2-sol");
			expect(rejected).toContain("Check routes again");
			selector.handleInput("\r");
			await Bun.sleep(0);
			expect(apply).toHaveBeenCalledTimes(1);
			selector.handleInput("\x1b");
			selector.handleInput("\x1b[B");
			selector.handleInput("\r");
			await Bun.sleep(0);
			selector.handleInput("\t");
			for (const key of "sonnet") selector.handleInput(key);
			const context = selector.getNavigationContext();
			selector.handleInput("\x06");
			expect(Bun.stripANSI(selector.render(100).join("\n"))).toContain("Browse individual models…");
			selector.handleInput("\x1b[A");
			selector.handleInput("\r");
			expect(selector.getNavigationContext()).toEqual(context);
			selector.handleInput("\x1b");
			expect(Bun.stripANSI(selector.render(100).join("\n"))).toContain("Saved for new conversations");
		} finally {
			selector.dispose();
		}
	});
});

test("the controller shows the committed family and saved default across answer-model changes and pending apply", async () => {
	await initTheme();
	await withFamilyFixture(async ({ session, settings, manager }) => {
		await session.applyModelFamily(anthropicFamily, { models: claude }, true);
		settings.set("routing.defaultModelFamily", openaiFamily);
		let active: Component;
		const showStatus = vi.fn((message: string) => {
			if (message.endsWith("applied and saved as default."))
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
			showStatus,
			showError: vi.fn(),
		} as unknown as InteractiveModeContext);
		const render = () => Bun.stripANSI(active.render(100).join("\n"));
		const press = (key: string) => active.handleInput?.(key);
		const open = () => controller.showModelSelector();
		open();
		expect(render()).toContain("This conversation · Anthropic · LiteLLM · Auto");
		expect(render()).toContain("Saved for new conversations · OpenAI · LiteLLM");
		press("\x1b");
		await session.setModelTemporary(claude.frontier);
		session.setRoutingMode("shadow");
		open();
		expect(render()).toContain("This conversation · Anthropic · LiteLLM · Shadow");
		expect(render()).toContain("LiteLLM");
		press("\x1b");
		session.setRoutingMode("off");
		open();
		expect(render()).toContain("This conversation · Anthropic · LiteLLM · Off");
		press("\r");
		press("\x1b[B");
		press("\r");
		await Bun.sleep(0);
		expect(render()).toContain("Routing mode · Auto");

		Object.defineProperty(session, "isStreaming", { value: true, configurable: true });
		try {
			press("\r");
			await Bun.sleep(0);
			expect(showStatus).toHaveBeenLastCalledWith("OpenAI · LiteLLM will apply after this turn.");
			open();
			expect(render()).toContain("This conversation · Anthropic · LiteLLM · Off");
			expect(render()).toContain("A model family change is pending");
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
			expect(render()).toContain("This conversation · Anthropic · LiteLLM · Off");
			expect(render()).toContain("A model family change is pending");
		} finally {
			finishCommit.resolve();
			await applyPending;
		}
		expect(showStatus).toHaveBeenLastCalledWith("OpenAI · LiteLLM applied and saved as default.");
		expect(render()).toContain("This conversation · OpenAI · LiteLLM · Auto");
		expect(render()).not.toContain("A model family change is pending");
		press("\x1b");
		await applyModelSelection(session, {
			model: base,
			selector: `anthropic/${base.id}`,
			scope: "conversation",
			thinkingLevel: ThinkingLevel.Inherit,
		});
		open();
		expect(render()).toContain(`This conversation · anthropic/${base.id}`);
		expect(render()).toContain("Saved for new conversations · OpenAI · LiteLLM");
		expect(render()).toContain("Open /login");
		press("\x1b");
	});
});

test("family routing uses prior evidence without a classifier or speculative state changes", async () => {
	const coordinator = new RoutingCoordinator();
	const pool = {
		...BUILTIN_ROUTING_PRESETS["litellm/openai"],
		tiers: {
			utility: models.utility.id,
			balanced: models.balanced.id,
			frontier: models.frontier.id,
		},
	};
	const callClassifier = vi.fn(async () => "{}");
	const evaluate = (prompt: string, toolFailed = false) =>
		coordinator.evaluateTurn({
			anchorModel: `litellm/${models.balanced.id}`,
			mode: "auto",
			prompt,
			family: { pool, context: { previousUserText: "Diagnose the origin.", previousTier: "frontier", toolFailed } },
			availableModels: Object.values(models).map(model => `litellm/${model.id}`),
			runRoutingClassifier: callClassifier,
		});
	expect((await evaluate("And that?", true)).selectedModel).toBe("litellm/gpt-6.2-sol");
	expect((await evaluate("New topic: Define DNS TTL.")).selectedModel).toBe("litellm/gpt-6-luna");
	expect((await evaluate("List configured origins.")).selectedModel).toBe("litellm/gpt-5.6-terra");
	expect(coordinator.getState().currentTier).toBeUndefined();
	expect(callClassifier).not.toHaveBeenCalled();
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
				expect(explicit.getRoutingStatus().profile).toBe("none");
				expect(explicit.getRoutingModeSetting()).toBe("routing.mode");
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

test("family routes respect a configured high effort across the available models", async () => {
	const coordinator = new RoutingCoordinator();
	const pool = {
		...BUILTIN_ROUTING_PRESETS["litellm/openai"],
		tiers: { utility: models.utility.id, balanced: models.balanced.id, frontier: models.frontier.id },
	};
	for (const prompt of ["Define DNS TTL.", "List configured origins.", "Diagnose the origin failure."]) {
		const decision = await coordinator.evaluateTurn({
			anchorModel: `litellm/${models.balanced.id}`,
			mode: "auto",
			prompt,
			family: { pool, context: {} },
			availableModels: Object.values(models).map(model => `litellm/${model.id}`),
			tierEffort: { utility: "high", balanced: "high", frontier: "high" },
		});
		expect(decision.selectedEffort).toBe("high");
	}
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

test("Anthropic family revalidates previewed routes and rolls back to the preceding family", async () => {
	await withFamilyFixture(async ({ session, settings, registry, manager, available }) => {
		await session.applyModelFamily(openaiFamily, { models }, true);
		const preview = await discoverLiteLLMFamilyModels(registry, session.sessionId, anthropicFamily);
		available.splice(available.indexOf(claude.frontier), 1);
		await expect(session.applyModelFamily(anthropicFamily, { models: preview }, true)).rejects.toThrow("Opus");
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
				() => session.applyModelFamily(anthropicFamily, { models: preview }, true),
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
		expect(session.getRoutingStatus().profile).toBe(openaiFamily);
		expect(settings.get("routing.defaultModelFamily")).toBe(openaiFamily);
	});
});

test("saved Anthropic defaults pick current tiers for a fresh conversation and resume exact journaled tiers", async () => {
	await withFamilyFixture(async ({ session, settings, registry, manager, available, cwd }) => {
		await session.applyModelFamily(anthropicFamily, { models: claude }, true);
		const initial = session.getRoutingState().modelFamily;
		expect(initial).toEqual({
			id: anthropicFamily,
			tiers: {
				utility: `anthropic/${claude.utility.id}`,
				balanced: `anthropic/${claude.balanced.id}`,
				frontier: `anthropic/${claude.frontier.id}`,
			},
		});
		const newer = gatewayClaude("claude-sonnet-5-10");
		available.push(newer);
		const makeSession = (sessionManager: SessionManager) =>
			new AgentSession({
				agent: new Agent({ initialState: { model: base, tools: [], messages: [] } }),
				sessionManager,
				settings,
				modelRegistry: registry,
				allowSavedRoutingFamily: true,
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
			await resumed.prompt("Define DNS TTL.");
			expect(resumed.getRoutingState().modelFamily).toEqual(initial);
			expect(fresh.sessionManager.getBranch().some(entry => entry.type === "thinking_level_change")).toBe(true);
			await fresh.prompt("Define DNS TTL.");
			expect(fresh.getRoutingState().modelFamily?.tiers.balanced).toBe(`anthropic/${newer.id}`);
			expect(requests.map(model => model.id)).toEqual([claude.balanced.id, newer.id]);
			await fresh.prompt("Diagnose the failure.");
			await fresh.prompt("And what about that?");
			expect(requests.slice(2)).toEqual([claude.frontier, claude.frontier]);
			await applyModelSelection(fresh, {
				model: base,
				selector: `anthropic/${base.id}`,
				scope: "conversation",
				thinkingLevel: ThinkingLevel.Medium,
			});
			await fresh.prompt("Diagnose the other failure.");
			expect(requests.at(-1)).toBe(base);
			expect(settings.get("routing.defaultModelFamily")).toBe(anthropicFamily);

			resumed.setRoutingMode("off");
			await resumed.prompt("Diagnose a failure.");
			expect(requests.at(-1)).toBe(claude.balanced);
			expect(settings.get("routing.mode")).toBe("off");
			expect(settings.get("routing.litellmOpenAiMode")).toBe("auto");
			expect(settings.get("routing.holmesReads")).toBe(false);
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
		const sol = codex("gpt-6-sol");
		const luna = codex("gpt-6-luna");
		const access = registry.getProviderAccessState.bind(registry);
		vi.spyOn(registry, "getProviderAccessState").mockImplementation(provider =>
			provider === "openai-codex"
				? { ...access(provider), configured: true, selectable: true, credentialSource: "stored-oauth" }
				: access(provider),
		);
		available.push(codex("gpt-6-astra"));
		expect((await reviewModelFamily(registry, session.sessionId, family)).error).toContain("approved OpenAI default");
		available.push(sol);
		const limited = await reviewModelFamily(registry, session.sessionId, family);
		expect(limited.fallback).toEqual(["utility"]);
		expect(limited.models).toEqual({ utility: sol, balanced: sol, frontier: sol });
		available.push(luna);
		await expect(session.applyModelFamily(family, limited, true)).rejects.toThrow("routes changed");
		expect(session.model).toBe(base);
		const review = await reviewModelFamily(registry, session.sessionId, family);
		const flush = vi.spyOn(settings, "flush").mockRejectedValueOnce(new Error("Settings write failed"));
		await expect(session.applyModelFamily(family, review, true)).rejects.toThrow("Settings write failed");
		expect(settings.get("routing.defaultModelFamily")).toBe("none");
		expect(manager.getBranch()).toHaveLength(0);
		flush.mockRestore();
		settings.set("routing.mode", "auto");
		await session.applyModelFamily(family, review, true);
		expect(session.getRoutingStatus()).toMatchObject({ family, mode: "auto" });
		expect(session.resolveRoleModel("smol")).toBe(luna);
		expect(session.resolveRoleModel("plan")).toBe(sol);
		const answered: Model[] = [];
		session.agent.streamFn = captureAnswers(answered);
		await session.prompt("Define DNS TTL.");
		expect(answered).toEqual([luna]);
		{
			available.push(codex("gpt-7-sol"));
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
				allowSavedRoutingFamily: true,
			});
			try {
				await resumed.initializeModelFamily();
				await fresh.initializeModelFamily();
				expect(resumed.model).toBe(sol);
				expect(resumed.resolveRoleModel("plan")).toBe(sol);
				expect(fresh.model?.id).toBe("gpt-7-sol");
			} finally {
				await resumed.dispose();
				await fresh.dispose();
			}
		}
	});
});

test("the picker reports a saved fixed default only when the user has configured one", async () => {
	await withFamilyFixture(async ({ session, settings }) => {
		expect(session.getModelPickerStatus().savedModel).toBeUndefined();
		settings.setModelRole("default", "openai-codex/gpt-6-sol");
		expect(session.getModelPickerStatus().savedModel).toBe("openai-codex/gpt-6-sol");
	});
});
