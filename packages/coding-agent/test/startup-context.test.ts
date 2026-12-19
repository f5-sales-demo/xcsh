import { beforeAll, describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import {
	StartupContextGuidance,
	StartupGuidance,
	StartupModelBanner,
	type StartupModelState,
} from "../src/modes/components/startup-context";
import { initTheme, theme } from "../src/modes/theme/theme";
import type { ContextStatus, EnvironmentCredentialState } from "../src/services/xcsh-context";

const unselected: ContextStatus = {
	activeContextName: null,
	activationGeneration: 1,
	activeContextUrl: null,
	activeContextTenant: null,
	activeContextNamespace: null,
	credentialSource: "none",
	authStatus: "unknown",
	isConfigured: false,
};
const demo = { name: "demo" } as const;
const selected: ContextStatus = {
	...unselected,
	activeContextName: demo.name,
	credentialSource: "context",
	authStatus: "connected",
	isConfigured: true,
};

beforeAll(async () => {
	await initTheme();
});

const setup = ["Optional F5 XC setup · /context"];
const plain = (lines: string[]) => lines.map(line => Bun.stripANSI(line).trim());

describe("startup context guidance", () => {
	it("offers optional setup in one line without reading the profile store", () => {
		expect(plain(new StartupContextGuidance(() => unselected, 1, {}).render(36))).toEqual(setup);
	});

	it.each(["unknown", "connected", "auth_error", "offline"] as const)(
		"omits setup with an applied profile and auth status %s",
		authStatus => {
			expect(new StartupContextGuidance(() => ({ ...selected, authStatus }), 1, {}).render(36)).toEqual([]);
		},
	);

	it.each([
		["url-only", "Set XCSH_API_TOKEN to use the configured tenant URL."],
		["token-only", "Set XCSH_API_URL to use the configured token."],
		["invalid-url", "Set XCSH_API_URL to a valid tenant API URL."],
		["invalid-token", "Set XCSH_API_TOKEN to a valid API token."],
		["rejected", "The tenant rejected XCSH_API_TOKEN. Check the token and its permissions for XCSH_API_URL."],
	] satisfies [EnvironmentCredentialState, string][])("shows one %s diagnostic", (environment, diagnostic) => {
		const guidance = new StartupContextGuidance(
			() => unselected,
			1,
			{},
			() => environment,
		);
		expect(plain(guidance.render(120))).toEqual([diagnostic, ...setup]);
	});

	it("prioritizes a failed restore when environment configuration is also invalid", () => {
		const guidance = new StartupContextGuidance(
			() => unselected,
			1,
			{ unavailable: true, unavailableProfile: "staging" },
			() => "invalid-token",
		);
		expect(plain(guidance.render(120))).toEqual([
			"Saved profile “staging” is unavailable. Choose another profile.",
			...setup,
		]);
	});

	it("retires the startup hint when a profile is applied or a turn has completed", () => {
		let status = unselected;
		const guidance = new StartupContextGuidance(() => status, status.activationGeneration, {});
		expect(plain(guidance.render(36))).toEqual(setup);
		status = { ...selected, activationGeneration: 2 };
		expect(guidance.render(36)).toEqual([]);
		status = { ...unselected, activationGeneration: 3 };
		expect(guidance.render(36)).toEqual([]);

		const fresh = new StartupContextGuidance(() => status, status.activationGeneration, {});
		fresh.retire();
		expect(fresh.render(36)).toEqual([]);
	});

	it("keeps the shortcut intact at narrow widths", () => {
		const guidance = new StartupContextGuidance(() => unselected, 1, {});
		for (let width = 8; width <= 36; width++) {
			const output = guidance.render(width);
			expect(output.every(row => visibleWidth(row) <= width)).toBe(true);
			expect(plain(output).at(-1)).toEndWith("/context");
		}
		expect(guidance.render(7)).toEqual([]);
	});

	it.each([
		["GPT-6.2 Sol", "gpt-6.2-sol", "GPT-6.2-Sol"],
		[undefined, "gpt-6.2-sol", "GPT-6.2-Sol"],
		["gpt-6.2-TERRA", "alternate-id", "GPT-6.2-Terra"],
		["GPT-6 Luna", "alternate-id", "GPT-6-Luna"],
		["My GPT-6.2 Sol", "gpt-6.2-sol", "My GPT-6.2 Sol"],
		["Custom\nmodel\x07", "alternate-id", "Custom model"],
		["   ", "alternate-id", "alternate-id"],
	])("renders model name %s or falls back to ID %s", (name, id, label) => {
		const banner = new StartupModelBanner(() => ({ state: "ready", model: { name, id }, fastMode: false }));
		expect(banner.render(76)).toEqual([` ${theme.fg("text", label)}`]);
	});

	it("renders the startup settings in muted text and keeps XC guidance separate", () => {
		let state: Extract<StartupModelState, { state: "ready" }> = {
			state: "ready",
			model: { name: "GPT-6.2 Sol", id: "gpt-6.2-sol" },
			thinkingLevel: ThinkingLevel.High,
			fastMode: true,
		};
		const context = new StartupContextGuidance(() => unselected, 1, {});
		const guidance = new StartupGuidance(() => state, context);
		expect(guidance.render(76).map(line => Bun.stripANSI(line).trim())).toEqual(setup);
		const banner = new StartupModelBanner(() => state);
		expect(banner.render(76)[0]).toBe(` ${theme.fg("text", "GPT-6.2-Sol")}${theme.fg("muted", " high fast")}`);
		const text = () => Bun.stripANSI(new StartupModelBanner(() => state).render(76)[0]).trim();
		state = { ...state, thinkingLevel: ThinkingLevel.Off };
		expect(text()).toBe("GPT-6.2-Sol fast");
		state = { ...state, thinkingLevel: ThinkingLevel.Inherit, fastMode: false };
		expect(text()).toBe("GPT-6.2-Sol");
	});

	it("wraps the full display name and suffixes within the terminal width", () => {
		const model = { id: `long-${"model".repeat(24)}` };
		const banner = new StartupModelBanner(() => ({
			state: "ready",
			model,
			thinkingLevel: ThinkingLevel.High,
			fastMode: true,
		}));
		for (let width = 6; width <= 120; width++) {
			const output = banner.render(width);
			expect(output.every(line => visibleWidth(line) <= width)).toBe(true);
			expect(Bun.stripANSI(output.join("")).replace(/\s/g, "")).toBe(`${model.id}highfast`);
		}
		expect(banner.render(5)).toEqual([]);
	});
});
