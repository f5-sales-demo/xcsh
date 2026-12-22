import { beforeAll, expect, test, vi } from "bun:test";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import type { ProviderAccessState } from "../src/config/model-registry";
import { ModelFamilySelectorComponent } from "../src/modes/components/model-family-selector";
import { initTheme } from "../src/modes/theme/theme";
import { listModelFamilyProviders, MODEL_FAMILY_PROVIDERS } from "../src/routing/model-families";

beforeAll(() => initTheme());

const extra = {
	id: "fixture-subscription",
	label: "Synthetic subscription",
	families: ["openai-codex/openai"],
	subscription: true,
} as const;
const sol = getBundledModel("openai-codex", "gpt-6-sol") ?? getBundledModel("anthropic", "claude-sonnet-4-5")!;

function setup(configured: string[], initialProvider?: string, rows = 30) {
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
		[...MODEL_FAMILY_PROVIDERS, extra],
	);
	const prepare = vi.fn(async () => ({
		models: { balanced: sol, utility: sol, frontier: sol },
		plan: sol,
		fallback: ["utility"] as const,
	}));
	const apply = vi.fn(async () => {});
	const onCancel = vi.fn();
	const selector = new ModelFamilySelectorComponent(
		{
			terminal: { rows } as never,
			requestRender: vi.fn(),
		},
		{
			providers,
			initialProvider,
			scope: [],
			getStatus: () => ({ mode: "auto", savedFamily: "none", launchModel: false, pending: false }),
			getMode: () => "auto",
			prepare,
			apply,
			onLogin: vi.fn(),
			onCancel,
		},
	);
	return {
		selector,
		render: () => Bun.stripANSI(selector.render(100).join("\n")),
		prepare,
		apply,
		onCancel,
		providers,
	};
}

test("VPN gateway shows one provider with exactly two families", async () => {
	const h = setup(["litellm", "anthropic"]);
	expect(h.providers.map(provider => provider.id)).toEqual(["litellm"]);
	expect(h.render()).toContain("Open /login");
	expect(h.render()).not.toContain("ChatGPT Plus/Pro");
	expect(h.prepare).not.toHaveBeenCalled();
	h.selector.handleInput("\r");
	expect(h.render()).toContain("Anthropic");
	expect(h.render()).toContain("OpenAI");
	expect(h.render()).not.toContain("individual models");
	expect(h.prepare).not.toHaveBeenCalled();
	h.selector.handleInput("\x1b[B");
	h.selector.handleInput("\r");
	await Bun.sleep(0);
	expect(h.prepare).toHaveBeenCalledWith("litellm/openai");
});

test("one ChatGPT row opens its review and cancellation preserves selection", async () => {
	const h = setup(["openai-codex"], "openai-codex");
	await Bun.sleep(0);
	expect(h.providers.map(provider => provider.id)).toEqual(["openai-codex"]);
	expect(h.render()).toContain("OpenAI · ChatGPT Plus/Pro");
	expect(h.render()).toContain("Reduced coverage");
	expect(h.render()).toContain("Handle quick requests · Uses default");
	h.selector.handleInput("\x1b");
	expect(h.onCancel).toHaveBeenCalledTimes(1);
	expect(h.apply).not.toHaveBeenCalled();
});

test("two subscriptions have distinct rows alongside the grouped gateway", () => {
	const h = setup(["litellm", "anthropic", "openai-codex", extra.id], undefined, 12);
	expect(h.providers.map(provider => provider.id)).toEqual(["litellm", "openai-codex", extra.id]);
	expect(h.render()).toContain("This conversation");
	expect(h.render()).toContain("Saved for new conversations");
	h.selector.handleInput("\x1b[B");
	h.selector.handleInput("\x1b[B");
	expect(h.render()).toContain("Synthetic subscription");
	expect(h.prepare).not.toHaveBeenCalled();
});
