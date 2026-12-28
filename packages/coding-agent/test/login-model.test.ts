import { describe, expect, it, test, vi } from "bun:test";
import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { createThinkingConfig, Effort, getBundledModel, type Model, ReasoningEffort } from "@f5-sales-demo/pi-ai";
import {
	applyModelAfterLogin,
	applyOAuthLoginModel,
	formatLoginThinkingState,
	GOOGLE_ANTIGRAVITY_LOGIN_MODEL_CHOICE,
	getAvailableLiteLLMLoginModelChoices,
	getLiteLLMLoginModelRoles,
	getLoginRecommendation,
	getVllmLoginModelChoices,
	LITELLM_LOGIN_MODEL_CHOICES,
	OPENAI_CODEX_LOGIN_MODEL_CHOICE,
} from "../src/modes/controllers/login-model";

function makeSession(opts: {
	model?: { id: string; provider: string };
	models: Array<{
		id: string;
		provider: string;
		reasoning?: boolean;
		thinking?: ReturnType<typeof createThinkingConfig>;
	}>;
	thinkingLevel?: ThinkingLevel;
}) {
	let modelRoles: Record<string, string> = { vision: "google/vision" };
	const session: any = {
		model: opts.model,
		thinkingLevel: opts.thinkingLevel ?? ThinkingLevel.High,
		modelRegistry: { getAll: () => opts.models },
		settings: {
			getModelRoles: () => modelRoles,
			set: (key: string, value: any) => {
				if (key === "modelRoles") modelRoles = value;
			},
		},
	};
	const setModel = vi.fn(async (model: { id: string; provider: string }, _role: string, _opts?: unknown) => {
		session.model = model;
	});
	const setModelTemporary = vi.fn(async (model: { id: string; provider: string }, thinkingLevel?: ThinkingLevel) => {
		session.model = model;
		if (thinkingLevel !== undefined) session.thinkingLevel = thinkingLevel;
	});
	const setThinkingLevel = vi.fn((level: ThinkingLevel) => {
		session.thinkingLevel = level;
	});
	session.setModel = setModel;
	session.setModelTemporary = setModelTemporary;
	session.setThinkingLevel = setThinkingLevel;
	return {
		session,
		setModel,
		setModelTemporary,
		setThinkingLevel,
		getModelRoles: () => modelRoles,
		getThinkingLevel: () => session.thinkingLevel,
	};
}
const M = (id: string, provider = "litellm") => ({
	id,
	provider,
	...(provider === "openai-codex" && { api: "openai-codex-responses" }),
});
const GPT_CHOICE = LITELLM_LOGIN_MODEL_CHOICES.find(choice => choice.modelId === "gpt-6.1-terra")!;
const SONNET_CHOICE = LITELLM_LOGIN_MODEL_CHOICES.find(choice => choice.modelId === "claude-sonnet-5-6")!;

describe("applyModelAfterLogin", () => {
	it("persists the selected model and medium thinking", async () => {
		const { session, setModel, setThinkingLevel } = makeSession({
			model: undefined,
			models: [M("gpt-6.1-terra")],
		});
		const applied = await applyModelAfterLogin(session as never, GPT_CHOICE);
		expect(applied).toBe(true);
		expect(setModel).toHaveBeenCalledTimes(1);
		expect(setModel.mock.calls[0][0]).toMatchObject({ id: "gpt-6.1-terra", provider: "litellm" });
		expect(setModel.mock.calls[0][1]).toBe("default");
		expect(setModel.mock.calls[0][2]).toEqual({
			selector: "litellm/gpt-6.1-terra",
			thinkingLevel: ThinkingLevel.Medium,
		});
		expect(setThinkingLevel).not.toHaveBeenCalled();
	});

	it("applies an explicit post-login choice over the existing session model", async () => {
		const { session, setModel } = makeSession({
			model: M("existing"),
			models: [M("claude-sonnet-5-6", "anthropic")],
		});
		const applied = await applyModelAfterLogin(session as never, SONNET_CHOICE);
		expect(applied).toBe(true);
		expect(setModel).toHaveBeenCalledWith(
			M("claude-sonnet-5-6", "anthropic"),
			"default",
			expect.objectContaining({ selector: "anthropic/claude-sonnet-5-6" }),
		);
	});

	it("requires the selected provider and model pair to resolve", async () => {
		const { session, setModel } = makeSession({
			model: undefined,
			models: [M("claude-sonnet-5-6", "litellm")],
		});
		const applied = await applyModelAfterLogin(session as never, SONNET_CHOICE);
		expect(applied).toBe(false);
		expect(setModel).not.toHaveBeenCalled();
	});

	it("resolves a missing vLLM choice level to provider-default thinking", async () => {
		const model = M("metadata-free", "vllm");
		const { session, setModel, setThinkingLevel } = makeSession({ models: [model] });
		const [choice] = getVllmLoginModelChoices([{ id: "metadata-free" }]);

		await expect(applyModelAfterLogin(session as never, choice!)).resolves.toBe(true);
		expect(setModel).toHaveBeenCalledWith(model, "default", {
			selector: "vllm/metadata-free",
			thinkingLevel: ThinkingLevel.Inherit,
		});
		expect(setThinkingLevel).not.toHaveBeenCalled();
	});

	it("resolves a missing vLLM choice level to off only when canonical metadata supports none", async () => {
		const model = {
			...M("explicit-off", "vllm"),
			reasoning: true,
			thinking: createThinkingConfig([ReasoningEffort.None, Effort.High]),
		};
		const { session, setModel } = makeSession({ models: [model] });
		const [choice] = getVllmLoginModelChoices([{ id: "explicit-off" }]);

		await expect(applyModelAfterLogin(session as never, choice!)).resolves.toBe(true);
		expect(setModel).toHaveBeenCalledWith(model, "default", {
			selector: "vllm/explicit-off",
			thinkingLevel: ThinkingLevel.Off,
		});
	});

	it("preserves explicit reasoning and compatibility metadata while inheriting provider thinking", async () => {
		const model = {
			...M("reasoning-default", "vllm"),
			reasoning: true,
			thinking: createThinkingConfig([Effort.Low, Effort.High], "effort", Effort.High),
			compat: { supportsReasoningEffort: true, supportsTemperature: false },
		};
		const { session, setModel } = makeSession({ models: [model] });
		const [choice] = getVllmLoginModelChoices([{ id: "reasoning-default" }]);

		await expect(applyModelAfterLogin(session as never, choice!)).resolves.toBe(true);
		expect(setModel.mock.calls[0]?.[0]).toBe(model);
		expect(setModel.mock.calls[0]?.[2]).toEqual({
			selector: "vllm/reasoning-default",
			thinkingLevel: ThinkingLevel.Inherit,
		});
		expect(model).toMatchObject({
			thinking: createThinkingConfig([Effort.Low, Effort.High], "effort", Effort.High),
			compat: { supportsReasoningEffort: true, supportsTemperature: false },
		});
	});
});

describe("getAvailableLiteLLMLoginModelChoices", () => {
	it("returns only curated models advertised by the authenticated catalog", () => {
		const choices = getAvailableLiteLLMLoginModelChoices(["gpt-6.1-terra", "unrelated-model"]);
		expect(choices).toEqual([GPT_CHOICE]);
	});

	it("puts the vision-capable production default first in the stable display order", () => {
		const choices = getAvailableLiteLLMLoginModelChoices(["claude-sonnet-5-6", "gpt-6.1-terra"]);
		expect(choices).toEqual([GPT_CHOICE, SONNET_CHOICE]);
	});

	it("returns no choices when neither curated model is advertised", () => {
		expect(getAvailableLiteLLMLoginModelChoices(["gpt-6.2-sol", "claude-opus-5-6"])).toEqual([]);
	});
});

test("recommends Terra only from the fresh eligible gateway or subscription catalog", () => {
	for (const [provider, api] of [
		["litellm", "openai-responses"],
		["openai-codex", "openai-codex-responses"],
	] as const) {
		let stale = false;
		const model = (id: string): Model => ({
			...getBundledModel("openai-codex", "gpt-6-luna")!,
			id,
			provider,
			api,
			name: id,
			litellmAudit:
				provider === "litellm"
					? { capability: "agent", credential: "fixture", expiresAt: Date.now() + 10_000 }
					: undefined,
		});
		const older = model("gpt-6.2-terra");
		const newer = model("gpt-6.10-terra");
		const hidden = { ...model("gpt-7-terra"), visibility: "hide" as const };
		const registry = {
			getAll: () => [older, newer, hidden, model("gpt-8-terra")],
			getProviderDiscoveryState: () => ({ status: "ok", stale, models: [older.id, newer.id, hidden.id] }),
		};
		expect(getLoginRecommendation(registry, provider)?.modelId).toBe(newer.id);
		if (newer.litellmAudit) {
			newer.litellmAudit.capability = "chat";
			expect(getLoginRecommendation(registry, provider)?.modelId).toBe(older.id);
		}
		stale = true;
		expect(getLoginRecommendation(registry, provider)).toBeUndefined();
	}
});

describe("getLiteLLMLoginModelRoles", () => {
	it("maps only the latest GPT-6 tier defaults onto the LiteLLM provider", () => {
		expect(getLiteLLMLoginModelRoles(GPT_CHOICE)).toEqual({
			smol: "litellm/latest-luna:low",
			default: "litellm/latest-terra:medium",
			slow: "litellm/latest-sol:high",
			plan: "litellm/latest-sol:high",
		});
	});

	it("maps only the latest Claude tier defaults onto the Anthropic proxy provider", () => {
		expect(getLiteLLMLoginModelRoles(SONNET_CHOICE)).toEqual({
			smol: "anthropic/latest-haiku:low",
			default: "anthropic/latest-sonnet:medium",
			slow: "anthropic/latest-opus:high",
			plan: "anthropic/latest-opus:high",
		});
	});
});

describe("getVllmLoginModelChoices", () => {
	it("creates provider-scoped choices from only the discovered vLLM catalog", () => {
		expect(getVllmLoginModelChoices([{ id: "local-tool-model", contextWindow: 32_768 }, { id: "compact" }])).toEqual([
			{
				label: "local-tool-model",
				description: "32,768 token context",
				provider: "vllm",
				modelId: "local-tool-model",
			},
			{
				label: "compact",
				description: "Context limit not advertised; using compatibility defaults",
				provider: "vllm",
				modelId: "compact",
			},
		]);
	});
});

describe("formatLoginThinkingState", () => {
	it("distinguishes provider-default, off, and explicit thinking", () => {
		expect(formatLoginThinkingState(undefined)).toBe("provider default thinking");
		expect(formatLoginThinkingState(ThinkingLevel.Inherit)).toBe("provider default thinking");
		expect(formatLoginThinkingState(ThinkingLevel.Off)).toBe("thinking off");
		expect(formatLoginThinkingState(ThinkingLevel.High)).toBe("thinking high");
	});
});

describe("applyOAuthLoginModel", () => {
	it("persists Gemini 3.6 Flash High after Google Antigravity login", async () => {
		const { session, setModel, setThinkingLevel, getModelRoles } = makeSession({
			model: M("gpt-6.1-sol"),
			models: [
				M("gemini-3.6-flash-high", "google-antigravity"),
				M("gemini-3.1-pro-high-vertex", "google-antigravity"),
			],
		});

		const applied = await applyOAuthLoginModel(session as never, "google-antigravity");

		expect(applied).toEqual(GOOGLE_ANTIGRAVITY_LOGIN_MODEL_CHOICE);
		expect(setModel).toHaveBeenCalledWith(M("gemini-3.6-flash-high", "google-antigravity"), "default", {
			selector: "google-antigravity/gemini-3.6-flash-high",
			thinkingLevel: ThinkingLevel.High,
		});
		expect(setThinkingLevel).not.toHaveBeenCalled();
		expect(getModelRoles()).toEqual({ vision: "google/vision" });
	});

	it("does not apply the generic Gemini profile after enterprise login", async () => {
		const { session, setModel, setThinkingLevel } = makeSession({
			model: M("gpt-6.1-sol"),
			models: [
				M("gemini-3.6-flash-high", "google-antigravity"),
				M("gemini-3.1-pro-high-vertex", "google-antigravity"),
			],
		});

		const applied = await applyOAuthLoginModel(session as never, "google-antigravity-enterprise");

		expect(applied).toBeUndefined();
		expect(setModel).not.toHaveBeenCalled();
		expect(setThinkingLevel).not.toHaveBeenCalled();
	});

	it("does not replace the current model when the preferred provider model is unavailable", async () => {
		const { session, setModel, setThinkingLevel } = makeSession({
			model: M("gpt-6.1-sol"),
			models: [M("gemini-3-flash", "google-antigravity")],
		});

		const applied = await applyOAuthLoginModel(session as never, "google-antigravity");

		expect(applied).toBeUndefined();
		expect(setModel).not.toHaveBeenCalled();
		expect(setThinkingLevel).not.toHaveBeenCalled();
	});

	it("does not apply a subscription profile from stale entitlement discovery", async () => {
		const { session, setModel, getModelRoles } = makeSession({
			models: [
				M("gemini-3.6-flash-high", "google-antigravity"),
				M("gemini-3.1-pro-high-vertex", "google-antigravity"),
			],
		});
		(session.modelRegistry as any).getProviderDiscoveryState = () => ({ status: "cached", stale: true });

		const result = await applyOAuthLoginModel(session as never, "google-antigravity");

		expect(result).toBeUndefined();
		expect(setModel).not.toHaveBeenCalled();
		expect(getModelRoles()).toEqual({ vision: "google/vision" });
	});

	it("applies the discovered Anthropic default", async () => {
		const { session, setModel, getModelRoles } = makeSession({
			model: M("gpt-6.1-sol"),
			models: [
				M("claude-haiku-5-5-20261007", "anthropic"),
				M("claude-sonnet-5-5", "anthropic"),
				M("claude-opus-5-5", "anthropic"),
			],
		});
		(session.modelRegistry as any).getProviderDiscoveryState = () => ({
			status: "ok",
			stale: false,
			models: ["claude-haiku-5-5-20261007", "claude-sonnet-5-5", "claude-opus-5-5"],
		});

		const applied = await applyOAuthLoginModel(session as never, "anthropic");

		expect(applied).toMatchObject({
			provider: "anthropic",
			modelId: "claude-sonnet-5-5",
			thinkingLevel: ThinkingLevel.Medium,
		});
		expect(setModel).toHaveBeenCalledWith(M("claude-sonnet-5-5", "anthropic"), "default", {
			selector: "anthropic/claude-sonnet-5-5",
			thinkingLevel: ThinkingLevel.Medium,
		});
		expect(getModelRoles()).toEqual({ vision: "google/vision" });
	});

	it("keeps the prior state when Anthropic inventory is stale or incomplete", async () => {
		const previousModel = M("existing", "openai");
		const { session, setModel, getModelRoles } = makeSession({
			model: previousModel,
			models: [M("claude-haiku-5-5", "anthropic"), M("claude-opus-5-5", "anthropic")],
		});
		(session.modelRegistry as any).getProviderDiscoveryState = () => ({
			status: "ok",
			stale: false,
			models: ["claude-haiku-5-5", "claude-opus-5-5"],
		});
		await expect(applyOAuthLoginModel(session as never, "anthropic")).resolves.toBeUndefined();
		expect(session.model).toBe(previousModel);
		expect(setModel).not.toHaveBeenCalled();
		expect(getModelRoles()).toEqual({ vision: "google/vision" });
	});

	it("applies the discovered OpenAI Codex default", async () => {
		const { session, setModel, getModelRoles } = makeSession({
			model: undefined,
			models: [
				M("gpt-6-luna", "openai-codex"),
				M("gpt-5.6-terra", "openai-codex"),
				M("gpt-6.1-terra", "openai-codex"),
			],
		});

		const applied = await applyOAuthLoginModel(session as never, "openai-codex");

		expect(applied).toEqual(OPENAI_CODEX_LOGIN_MODEL_CHOICE);
		expect(OPENAI_CODEX_LOGIN_MODEL_CHOICE).toMatchObject({
			label: "GPT-6.1 Terra",
			modelId: "gpt-6.1-terra",
			thinkingLevel: ThinkingLevel.Medium,
		});
		expect(setModel).toHaveBeenCalledWith(M("gpt-6.1-terra", "openai-codex"), "default", {
			selector: "openai-codex/gpt-6.1-terra",
			thinkingLevel: ThinkingLevel.Medium,
		});
		expect(getModelRoles()).toEqual({ vision: "google/vision" });
	});

	it("leaves the model and roles unchanged when Terra is missing", async () => {
		const previousModel = M("existing", "anthropic");
		const { session, setModel, getModelRoles } = makeSession({
			model: previousModel,
			models: [M("gpt-6-luna", "openai-codex"), M("gpt-6.2-sol", "openai-codex")],
		});

		await expect(applyOAuthLoginModel(session as never, "openai-codex")).resolves.toBeUndefined();
		expect(session.model).toBe(previousModel);
		expect(setModel).not.toHaveBeenCalled();
		expect(getModelRoles()).toEqual({ vision: "google/vision" });
	});

	it("preserves the prior model when authenticated discovery is stale", async () => {
		const previousModel = M("existing", "anthropic");
		const { session, setModel, getModelRoles } = makeSession({
			model: previousModel,
			models: [
				M("gpt-6-luna", "openai-codex"),
				M("gpt-5.6-terra", "openai-codex"),
				M("gpt-6.1-terra", "openai-codex"),
			],
		});
		(session.modelRegistry as any).getProviderDiscoveryState = () => ({ status: "cached", stale: true });

		await expect(applyOAuthLoginModel(session as never, "openai-codex")).resolves.toBeUndefined();
		expect(session.model).toBe(previousModel);
		expect(setModel).not.toHaveBeenCalled();
		expect(getModelRoles()).toEqual({ vision: "google/vision" });
	});

	it("rolls the model and roles back when the Terra model cannot be persisted", async () => {
		const previousModel = M("existing", "anthropic");
		const { session, setModelTemporary, getModelRoles, getThinkingLevel } = makeSession({
			model: previousModel,
			thinkingLevel: ThinkingLevel.Low,
			models: [
				M("gpt-6-luna", "openai-codex"),
				M("gpt-5.6-terra", "openai-codex"),
				M("gpt-6.1-terra", "openai-codex"),
			],
		});
		(session as any).setModel = vi.fn(async (model: { id: string; provider: string }) => {
			session.model = model;
			session.thinkingLevel = ThinkingLevel.Medium;
			throw new Error("persistence failed");
		});

		await expect(applyOAuthLoginModel(session as never, "openai-codex")).rejects.toThrow("persistence failed");
		expect(session.model).toBe(previousModel);
		expect(getThinkingLevel()).toBe(ThinkingLevel.Low);
		expect(setModelTemporary).toHaveBeenCalledWith(previousModel, ThinkingLevel.Low);
		expect(getModelRoles()).toEqual({ vision: "google/vision" });
	});
});
