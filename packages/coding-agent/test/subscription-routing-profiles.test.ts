import { describe, expect, it } from "bun:test";
import { applySubscriptionProfileRoles, SUBSCRIPTION_ROUTING_PROFILES } from "../src/routing/subscription-profiles";

describe("subscription routing profiles", () => {
	it("defines the reviewed Google Antigravity role profile", () => {
		expect(SUBSCRIPTION_ROUTING_PROFILES["google-antigravity"]?.roles).toEqual({
			smol: "google-antigravity/gemini-3.6-flash-high:high",
			default: "google-antigravity/gemini-3.6-flash-high:high",
			slow: "google-antigravity/gemini-3.1-pro-high-vertex:high",
			plan: "google-antigravity/gemini-3.1-pro-high-vertex:high",
		});
	});

	it("defines the reviewed OpenAI Codex role profile and tier pool", () => {
		const profile = SUBSCRIPTION_ROUTING_PROFILES["openai-codex"];
		expect(profile?.roles).toEqual({
			smol: "openai-codex/gpt-6-luna:low",
			default: "openai-codex/latest-sol:medium",
			slow: "openai-codex/latest-sol:high",
			plan: "openai-codex/latest-sol:high",
		});
		expect(profile?.pool).toMatchObject({
			id: "openai-codex/gpt-6",
			provider: "openai-codex",
			tiers: { utility: "gpt-6-luna", balanced: "gpt-5.6-terra", frontier: "gpt-6-sol" },
		});
	});

	it("defines the Claude subscription role profile and escalation pool", () => {
		const profile = SUBSCRIPTION_ROUTING_PROFILES.anthropic;
		expect(profile?.roles).toEqual({
			smol: "anthropic/latest-haiku:low",
			default: "anthropic/latest-sonnet:medium",
			slow: "anthropic/latest-opus:high",
			plan: "anthropic/latest-opus:high",
		});
		expect(profile?.pool).toMatchObject({
			id: "anthropic/claude",
			tiers: { utility: "claude-haiku-5-5", balanced: "claude-sonnet-5-5", frontier: "claude-opus-5-5" },
			effortPolicy: {
				byTier: { utility: "low", balanced: "medium", frontier: "high" },
				frontierEscalation: { effort: "xhigh", minimumComplexityScore: 90 },
			},
		});
	});

	it("accepts a dated Haiku entitlement while requiring all Claude tiers", () => {
		const result = applySubscriptionProfileRoles(
			"anthropic",
			{ vision: "google/vision", reviewer: "custom/reviewer" },
			["anthropic/claude-haiku-5-5-20251001", "anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5"],
		);
		expect(result.applied).toBe(true);
		expect(result.roles).toMatchObject({
			smol: "anthropic/latest-haiku:low",
			default: "anthropic/latest-sonnet:medium",
			slow: "anthropic/latest-opus:high",
			plan: "anthropic/latest-opus:high",
			vision: "google/vision",
			reviewer: "custom/reviewer",
		});
	});

	it("does not apply a profile without any entitled Sonnet", () => {
		const current = { default: "openai/gpt-5.6-sol:high" };
		const result = applySubscriptionProfileRoles("anthropic", current, [
			"anthropic/claude-haiku-5-5",
			"anthropic/claude-opus-5",
		]);
		expect(result.applied).toBe(false);
		expect(result.roles).toEqual(current);
		expect(result.missingModels).toContain("anthropic/latest-sonnet");
	});

	it("fails closed without changing roles when a required entitlement is absent", () => {
		const current = { default: "anthropic/claude-sonnet-4-6:high", commit: "pi/smol" };
		const result = applySubscriptionProfileRoles("google-antigravity", current, [
			"google-antigravity/gemini-3.6-flash-high",
		]);

		expect(result.applied).toBe(false);
		expect(result.roles).toEqual(current);
		expect(result.missingModels).toEqual(["google-antigravity/gemini-3.1-pro-high-vertex"]);
	});

	it("atomically replaces only managed roles after every model is entitled", () => {
		const result = applySubscriptionProfileRoles(
			"openai-codex",
			{ default: "old/default", vision: "google/vision", custom: "custom/model" },
			["openai-codex/gpt-6-luna", "openai-codex/gpt-5.6-terra", "openai-codex/gpt-6.1-sol"],
		);

		expect(result.applied).toBe(true);
		expect(result.missingModels).toEqual([]);
		expect(result.roles).toMatchObject({
			vision: "google/vision",
			custom: "custom/model",
			default: "openai-codex/latest-sol:medium",
		});
	});

	it("requires Luna and Sol before changing any OpenAI role", () => {
		const current = { default: "anthropic/claude-sonnet-4-6:high", vision: "google/vision" };
		const result = applySubscriptionProfileRoles("openai-codex", current, [
			"openai-codex/gpt-6-luna",
			"openai-codex/gpt-5.6-terra",
		]);

		expect(result.applied).toBe(false);
		expect(result.roles).toEqual(current);
		expect(result.missingModels).toEqual(["openai-codex/latest-sol"]);
	});
});

it("does not apply a profile without any entitled Haiku", () => {
	const previous = { default: "custom/retained", review: "custom/reviewer" };
	const result = applySubscriptionProfileRoles("anthropic", previous, [
		"anthropic/claude-sonnet-5-5",
		"anthropic/claude-opus-5-5",
	]);
	expect(result.applied).toBe(false);
	expect(result.roles).toEqual(previous);
	expect(result.missingModels).toContain("anthropic/latest-haiku");
});
