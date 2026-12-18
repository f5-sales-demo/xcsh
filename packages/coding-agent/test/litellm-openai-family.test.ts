import { expect, test, vi } from "bun:test";
import { join } from "node:path";
import { Agent, ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { getBundledModel, type Model } from "@f5-sales-demo/pi-ai";
import type { TUI } from "@f5-sales-demo/pi-tui";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { ModelRegistry, type ProviderDiscoveryState } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { ModelSelectorComponent } from "../src/modes/components/model-selector";
import { applyModelSelection } from "../src/modes/controllers/model-selection";
import { initTheme } from "../src/modes/theme/theme";
import { RoutingCoordinator } from "../src/routing/coordinator";
import { discoverLiteLLMOpenAIModels, type LiteLLMOpenAIModels } from "../src/routing/litellm-openai-family";
import { BUILTIN_ROUTING_PRESETS } from "../src/routing/presets";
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
} satisfies LiteLLMOpenAIModels;

async function withFamilyFixture(
	run: (fixture: {
		session: AgentSession;
		settings: Settings;
		registry: ModelRegistry;
		manager: SessionManager;
		available: Model[];
	}) => Promise<void>,
) {
	const tmp = TempDir.createSync("xcsh-litellm-family-");
	const auth = await AuthStorage.create(join(tmp.path(), "auth.db"));
	const settings = Settings.isolated();
	const registry = new ModelRegistry(auth, join(tmp.path(), "models.yml"));
	const available = [base, ...Object.values(models), gatewayModel("gpt-6.1-sol")];
	vi.spyOn(registry, "refreshProvider").mockResolvedValue(undefined);
	vi.spyOn(registry, "getAvailable").mockImplementation(() => available);
	vi.spyOn(registry, "getProviderDiscoveryState").mockImplementation(
		() =>
			({
				provider: "litellm",
				status: "ok",
				stale: false,
				optional: false,
				models: available.filter(model => model.provider === "litellm").map(model => model.id),
			}) satisfies ProviderDiscoveryState,
	);
	vi.spyOn(registry, "getApiKey").mockResolvedValue("synthetic-test-key");
	const manager = SessionManager.create(tmp.path(), join(tmp.path(), "sessions"));
	const session = new AgentSession({
		agent: new Agent({ initialState: { model: base, tools: [], messages: [] } }),
		sessionManager: manager,
		settings,
		modelRegistry: registry,
	});
	try {
		await run({ session, settings, registry, manager, available });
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
		expect(await discoverLiteLLMOpenAIModels(registry, session.sessionId)).toEqual(models);
		available.splice(available.indexOf(models.utility), 1);
		await expect(discoverLiteLLMOpenAIModels(registry, session.sessionId)).rejects.toThrow("Luna");
		expect(session.model).toBe(base);
	});
});

test("persists the family, restores the tiers, and scopes mode changes away from global routing", async () => {
	await withFamilyFixture(async ({ session, settings, registry, manager }) => {
		await session.applyLiteLLMOpenAIFamily(models, true);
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
			expect(resumed.getRoutingState().liteLLMOpenAITiers).toEqual({
				utility: models.utility.id,
				balanced: models.balanced.id,
				frontier: models.frontier.id,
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
		await expect(session.applyLiteLLMOpenAIFamily(models, true)).rejects.toThrow("Luna");
		const ensure = vi.spyOn(manager, "ensureOnDisk").mockRejectedValueOnce(new Error("Synthetic write failure"));
		await expect(session.applyLiteLLMOpenAIFamily(models, true)).rejects.toThrow("Synthetic write failure");
		expect(session.model).toBe(base);
		expect(session.getRoutingState().liteLLMOpenAITiers).toBeUndefined();
		expect(settings.get("routing.defaultModelFamily")).toBe("none");
		ensure.mockRestore();
	});
});

test("the model picker previews exact routes and cancellation leaves the model untouched", async () => {
	await initTheme();
	const apply = vi.fn(async () => {});
	await withFamilyFixture(async ({ registry, settings }) => {
		const selector = new ModelSelectorComponent(
			{ terminal: { rows: 30 }, requestRender: vi.fn() } as unknown as TUI,
			base,
			settings,
			registry,
			[],
			vi.fn(),
			vi.fn(),
			{ familyPicker: { prepare: async () => models, apply } },
		);
		try {
			await Bun.sleep(0);
			selector.handleInput("\x06");
			await Bun.sleep(0);
			const preview = Bun.stripANSI(selector.render(100).join("\n"));
			expect(preview).toContain("litellm/gpt-6.2-sol");
			expect(preview).toContain("openai-completions");
			selector.handleInput("\x1b");
			expect(apply).not.toHaveBeenCalled();
			selector.handleInput("\x06");
			await Bun.sleep(0);
			selector.handleInput("\r");
			await Bun.sleep(0);
			expect(apply).toHaveBeenCalledWith(models);
		} finally {
			selector.dispose();
		}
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
		await session.applyLiteLLMOpenAIFamily(models, true);
		for (const config of [{ modelResolutionSource: "launch-flag" as const }, { scopedModels: [{ model: base }] }]) {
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
				if ("scopedModels" in config) {
					await expect(explicit.applyLiteLLMOpenAIFamily(models, true)).rejects.toThrow("scope");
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
