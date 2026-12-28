import { beforeAll, describe, expect, it } from "bun:test";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import {
	renderModelSetup,
	StartupContextGuidance,
	StartupGuidance,
	StartupModelBanner,
	type StartupModelState,
} from "../src/modes/components/startup-context";
import { initTheme } from "../src/modes/theme/theme";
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

	it("renders only the committed family and separates its connection when they do not fit", () => {
		const state: StartupModelState = { state: "ready", familyLabel: "OpenAI", connection: "ChatGPT Plus/Pro" };
		const banner = new StartupModelBanner(() => state);
		expect(plain(banner.render(76))).toEqual(["OpenAI · ChatGPT Plus/Pro"]);
		expect(plain(banner.render(23))).toEqual(["OpenAI", "ChatGPT Plus/Pro"]);
		expect(banner.render(5)).toEqual([]);
	});

	it("keeps model recovery and XC guidance distinct", () => {
		let state: StartupModelState = {
			state: "recover",
			problem: "The gateway configuration no longer qualifies.",
			action: "/model",
		};
		const guidance = new StartupGuidance(() => state, new StartupContextGuidance(() => unselected, 1, {}));
		expect(guidance.render(76)).toEqual([]);
		expect(plain(renderModelSetup(76, state))).toEqual(["The gateway configuration no longer qualifies.", "/model"]);
		expect(plain(renderModelSetup(23, state))).toEqual(["Check model providers", "/model"]);
		state = { state: "ready", familyLabel: "OpenAI", connection: "LiteLLM" };
		expect(plain(guidance.render(76))).toEqual(setup);
		expect(renderModelSetup(76, state)).toEqual([]);
	});
});
