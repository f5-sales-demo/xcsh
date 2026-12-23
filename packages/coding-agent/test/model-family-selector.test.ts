import { beforeAll, expect, test, vi } from "bun:test";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import type { ProviderAccessState } from "../src/config/model-registry";
import { ModelFamilySelectorComponent } from "../src/modes/components/model-family-selector";
import { initTheme } from "../src/modes/theme/theme";
import {
	listModelFamilyProviders,
	MODEL_FAMILY_PROVIDERS,
	type ModelFamilyReview,
} from "../src/routing/model-families";

beforeAll(() => initTheme());

const extra = {
	id: "fixture-subscription",
	label: "Synthetic subscription",
	families: ["openai-codex/openai"],
	subscription: true,
} as const;
const sol = getBundledModel("openai-codex", "gpt-6-sol") ?? getBundledModel("anthropic", "claude-sonnet-4-5")!;

function setup(configured: string[], initialProvider?: string, rows = 30, width = 100) {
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
	const prepare = vi.fn(
		async (): Promise<ModelFamilyReview> => ({
			models: { balanced: sol, utility: sol, frontier: sol },
			plan: sol,
			fallback: ["utility"] as const,
		}),
	);
	const apply = vi.fn(async () => {});
	const onCancel = vi.fn();
	const onLogin = vi.fn();
	const selector = new ModelFamilySelectorComponent(
		{
			terminal: { rows } as never,
			requestRender: vi.fn(),
		},
		{
			providers,
			initialProvider,
			scope: [],
			getStatus: () => ({ mode: "auto", savedFamily: "none", launchModel: false, pending: false, fastMode: false }),
			getMode: () => "auto",
			prepare,
			apply,
			onLogin,
			onCancel,
		},
	);
	return {
		selector,
		render: () => Bun.stripANSI(selector.render(width).join("\n")),
		prepare,
		apply,
		onCancel,
		onLogin,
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
	expect(h.render()).toContain("Handle quick requests and classify intent · Uses default");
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

test("compact provider choices advertise navigation and an always available login shortcut", () => {
	const h = setup(["litellm", "anthropic"], undefined, 11, 64);
	const screen = h.render();
	expect(screen).toContain("LiteLLM");
	expect(screen).toContain("move");
	expect(screen).toContain("Enter: select");
	expect(screen).toContain("Esc: close");
	expect(screen).toContain("Ctrl+L: Open /login");
	h.selector.handleInput("\x0c");
	expect(h.onLogin).toHaveBeenCalledOnce();
});

test("a compact family review pages to Apply and always describes the available keys", async () => {
	const h = setup(["openai-codex"], "openai-codex", 11, 64);
	await Bun.sleep(0);
	const first = h.render();
	expect(first).toContain("Review more");
	expect(first).toMatch(/PgUp\/PgDn|Pageup\/Pagedown/);
	expect(first).not.toContain("Apply to this conversation");
	for (let n = 0; n < 20; n++) {
		const screen = h.render();
		if (screen.includes("Apply")) break;
		expect(screen.split("\n").length).toBeLessThanOrEqual(8);
		h.selector.handleInput("\r");
		expect(h.apply).not.toHaveBeenCalled();
	}
	expect(h.render()).toContain("Apply");
	h.selector.handleInput("\r");
	expect(h.apply).toHaveBeenCalledOnce();
});

test("a compact failed review exposes its reason and login recovery", async () => {
	const h = setup(["openai-codex"], undefined, 11, 64);
	h.prepare.mockResolvedValueOnce({ models: {}, error: "The approved default is unavailable." });
	h.render();
	h.selector.handleInput("\r");
	await Bun.sleep(0);
	const screen = h.render();
	expect(screen).toContain("The approved default is unavailable.");
	expect(screen).toContain("Check routes again");
	expect(screen).toContain("Ctrl+L: Open /login");
	h.selector.handleInput("\x0c");
	expect(h.onLogin).toHaveBeenCalledOnce();
});

test("Abliteration opens one curated review from the provider or login handoff", async () => {
	const h = setup(["abliteration"], "abliteration");
	await Bun.sleep(0);
	expect(h.providers.map(provider => provider.id)).toEqual(["abliteration"]);
	expect(h.prepare).toHaveBeenCalledWith("abliteration/abliteration");
	h.selector.handleInput("\x1b");
	expect(h.apply).not.toHaveBeenCalled();
});
