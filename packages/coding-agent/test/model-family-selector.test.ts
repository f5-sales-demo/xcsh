import { beforeAll, expect, test, vi } from "bun:test";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import type { ModelRegistry, ProviderAccessState } from "../src/config/model-registry";
import { ModelFamilySelectorComponent } from "../src/modes/components/model-family-selector";
import { initTheme } from "../src/modes/theme/theme";
import {
	inspectModelFamily,
	listModelFamilyProviders,
	type ModelFamilyId,
	type ModelFamilyReview,
} from "../src/routing/model-families";

beforeAll(() => initTheme());

const sol = getBundledModel("openai-codex", "gpt-6-sol") ?? getBundledModel("anthropic", "claude-sonnet-4-5")!;
const ordinary = { models: { balanced: sol, utility: sol, frontier: sol }, plan: sol };
const enter = "\r";
const down = "\x1b[B";
const esc = "\x1b";

function setup(
	configured: string[],
	options: { initialProvider?: string; rows?: number; width?: number; scope?: string[] } = {},
) {
	const { initialProvider, rows = 30, width = 100, scope = [] } = options;
	const providers = listModelFamilyProviders(
		{
			getLiteLLMAnthropicMessagesRoute: () => ({
				provider: "anthropic",
				baseUrl: "https://gateway.example.test/anthropic",
			}),
			getProviderAccessState: (provider: string): ProviderAccessState => ({
				provider,
				configured: configured.includes(provider),
				selectable: configured.includes(provider),
				credentialSource: provider === "litellm" || provider === "anthropic" ? "configuration" : "stored-oauth",
				catalogFreshness: "none",
				status: configured.includes(provider) ? "configured-unverified" : "unconfigured",
			}),
		},
		[],
	);
	const inspect = vi.fn((id: ModelFamilyId): ModelFamilyReview => {
		if (id === "openai-codex/openai") return { ...ordinary, fallback: ["utility"] };
		const model = { ...sol, id, provider: "fixture" };
		return { models: { balanced: model, utility: model, frontier: model } };
	});
	const prepare = vi.fn(async (id: ModelFamilyId) => inspect(id));
	const apply = vi.fn(async (_id: ModelFamilyId, _review: ModelFamilyReview) => {});
	const onCancel = vi.fn();
	const onLogin = vi.fn();
	const refresh = vi.fn(async () => {});
	const selector = new ModelFamilySelectorComponent(
		{ terminal: { rows } as never, requestRender: vi.fn() },
		{
			providers: () => providers,
			initialProvider,
			scope,
			getStatus: () => ({ savedFamily: "none", launchModel: false, pending: false, fastMode: false }),
			inspect,
			prepare,
			apply,
			refresh,
			onLogin,
			onCancel,
		},
	);
	return {
		selector,
		render: () => Bun.stripANSI(selector.render(width).join("\n")),
		inspect,
		prepare,
		apply,
		refresh,
		onCancel,
		onLogin,
	};
}

test("family navigation updates details and Enter applies the displayed family once", async () => {
	const h = setup(["litellm", "anthropic"]);
	expect(h.render()).toContain("fixture/litellm/anthropic");
	expect(h.render()).toContain("OpenAI");
	h.selector.handleInput(down);
	expect(h.render()).toContain("fixture/litellm/openai");
	expect(h.render()).not.toContain("fixture/litellm/anthropic");
	expect(h.prepare).not.toHaveBeenCalled();
	expect(h.apply).not.toHaveBeenCalled();
	const verification = Promise.withResolvers<ModelFamilyReview>();
	h.prepare.mockReturnValueOnce(verification.promise);
	h.selector.handleInput(enter);
	h.selector.handleInput(enter);
	expect(h.render()).toContain("Checking qualified routes");
	expect(h.prepare).toHaveBeenCalledTimes(1);
	verification.resolve(h.inspect("litellm/openai"));
	await Bun.sleep(0);
	expect(h.apply).toHaveBeenCalledTimes(1);
	expect(h.apply).toHaveBeenCalledWith("litellm/openai", h.inspect("litellm/openai"));
	h.selector.handleInput(enter);
	expect(h.apply).toHaveBeenCalledTimes(1);
});

test("provider focus, fallback, paging and cancellation do not verify or save", () => {
	const h = setup(["openai-codex", "litellm"], { initialProvider: "openai-codex", width: 60, rows: 20 });
	expect(h.render()).toContain("ChatGPT Plus/Pro");
	expect(h.render()).toContain("Uses default");
	expect(h.render()).toContain("Enter: apply and save");
	expect(h.render()).not.toContain("Preview");
	h.selector.handleInput("\x1b[6~");
	h.selector.handleInput(esc);
	expect(h.onCancel).toHaveBeenCalledTimes(1);
	expect(h.prepare).not.toHaveBeenCalled();
	expect(h.apply).not.toHaveBeenCalled();
});

test("changed assignments appear inline and require a fresh Enter", async () => {
	const h = setup(["litellm", "anthropic"]);
	const replacement = { ...sol, id: "newly-qualified" };
	h.render();
	const changed = { models: { balanced: replacement, utility: sol, frontier: sol } };
	h.prepare.mockResolvedValue(changed);
	h.selector.handleInput(enter);
	await Bun.sleep(0);
	expect(h.render()).toContain("Assignments changed");
	expect(h.render()).toContain("newly-qualified");
	expect(h.apply).not.toHaveBeenCalled();
	h.selector.handleInput(enter);
	await Bun.sleep(0);
	expect(h.apply).toHaveBeenCalledTimes(1);
	expect(h.apply).toHaveBeenCalledWith("litellm/anthropic", changed);
});

test("verification failure stays inline and refresh and login are separate actions", async () => {
	const h = setup(["litellm", "anthropic"]);
	h.prepare.mockResolvedValueOnce({ models: {}, error: "Gateway verification failed." });
	h.render();
	h.selector.handleInput(enter);
	await Bun.sleep(0);
	expect(h.render()).toContain("Gateway verification failed");
	h.selector.handleInput(down);
	h.selector.handleInput(down);
	expect(h.render()).toContain("fixture/litellm/openai");
	h.selector.handleInput("\t");
	h.selector.handleInput(down);
	h.selector.handleInput(enter);
	await Bun.sleep(0);
	expect(h.refresh).toHaveBeenCalledTimes(1);
	expect(h.apply).not.toHaveBeenCalled();
	h.selector.handleInput("\x1b[A");
	h.selector.handleInput(enter);
	expect(h.onLogin).toHaveBeenCalledTimes(1);
});

test("unqualified Abliteration and restricted --models scope cannot apply", () => {
	const h = setup(["abliteration"], { initialProvider: "abliteration" });
	h.inspect.mockReturnValue({ models: {}, error: "A fresh Abliteration project catalog is unavailable." });
	expect(h.render()).toContain("Abliteration · Unavailable");
	expect(h.render()).toContain("fresh Abliteration project catalog");
	h.selector.handleInput(enter);
	expect(h.prepare).not.toHaveBeenCalled();

	const restricted = setup(["litellm"], { scope: ["fixture/only"] });
	expect(restricted.render()).toContain("Launch restriction · --models");
	expect(restricted.render()).toContain("fixture/only");
	restricted.selector.handleInput(enter);
	restricted.selector.handleInput("\x0c");
	expect(restricted.prepare).not.toHaveBeenCalled();
	expect(restricted.onLogin).not.toHaveBeenCalled();
});

test("cached LiteLLM details exclude unqualified models without discovery or authorization", () => {
	const makeModel = (id: string, capability: string) => ({
		...sol,
		id,
		provider: "litellm",
		api: "openai-responses",
		litellmAudit: { capability, expiresAt: Date.now() + 10_000 },
	});
	const models = [
		makeModel("gpt-6-luna", "agent"),
		makeModel("gpt-6-terra", "agent"),
		makeModel("gpt-6-sol", "agent"),
		makeModel("gpt-7-terra", "chat"),
	];
	const registry = {
		getProviderAccessState: () => ({ configured: true }),
		getProviderDiscoveryState: () => ({ status: "ok", models: models.map(model => model.id) }),
		getAvailable: () => models,
		getApiKey: vi.fn(),
		refreshProvider: vi.fn(),
	};
	const review = inspectModelFamily(registry as unknown as ModelRegistry, "litellm/openai");
	expect(review.models.balanced?.id).toBe("gpt-6-terra");
	expect(registry.getApiKey).not.toHaveBeenCalled();
	expect(registry.refreshProvider).not.toHaveBeenCalled();
});
