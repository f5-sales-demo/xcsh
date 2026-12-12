import { beforeAll, describe, expect, it } from "bun:test";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { StartupContextGuidance } from "../src/modes/components/startup-context";
import { initTheme } from "../src/modes/theme/theme";
import type { ContextStatus, ContextTarget } from "../src/services/xcsh-context";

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
const demo = { name: "demo", source: "local" } as const;
const staging = { name: "staging", source: "global" } as const;
const selected: ContextStatus = {
	...unselected,
	activeContextName: demo.name,
	activeContextSource: demo.source,
	credentialSource: "context",
	authStatus: "connected",
	isConfigured: true,
};

function render(status: ContextStatus, choices: readonly ContextTarget[] | undefined, unavailable = false) {
	return new StartupContextGuidance(() => status, status.activationGeneration, choices, unavailable)
		.render(100)
		.map(line => Bun.stripANSI(line).trim());
}

beforeAll(async () => {
	await initTheme();
});

describe("startup context guidance", () => {
	it("directs fresh users to API-token setup", () => {
		expect(render(unselected, [])).toEqual(["Connect with an API token", "/context wizard"]);
	});

	it("lists saved contexts in picker order", () => {
		expect(render(unselected, [demo, staging])).toEqual(["Choose a saved context · demo, staging", "/context"]);
	});

	it("shows the selected context and only lists alternatives", () => {
		expect(render(selected, [demo, staging])).toEqual(["demo selected (connected) · Switch to staging", "/context"]);
		expect(render(selected, [demo])).toEqual(["demo selected (connected)", "/context"]);
	});

	it("directs users with an unavailable selection to existing alternatives or setup", () => {
		expect(render(unselected, [staging], true)).toEqual(["Saved selection unavailable · Choose staging", "/context"]);
		expect(render(unselected, [], true)).toEqual([
			"Saved selection unavailable · Set up an API token",
			"/context wizard",
		]);
	});

	it("qualifies both scopes of a duplicate name and keeps the unselected duplicate available", () => {
		const choices = [demo, { ...demo, source: "global" }, staging] as const;
		expect(render(unselected, choices)).toEqual([
			"Choose a saved context · demo (local), demo (global), staging",
			"/context",
		]);
		expect(render(selected, choices)).toEqual([
			"demo (local) selected (connected) · Switch to demo (global), staging",
			"/context",
		]);
	});

	it("distinguishes a failed lookup from an empty list", () => {
		expect(render(unselected, undefined)).toEqual(["Saved context availability unknown", "/context"]);
		expect(render(unselected, undefined, true)).toEqual([
			"Saved selection unavailable · Saved context availability unknown",
			"/context",
		]);
		expect(render(selected, undefined)).toEqual([
			"demo selected (connected) · Saved context availability unknown",
			"/context",
		]);
	});

	it("updates connection status until the activation changes", () => {
		let status: ContextStatus = { ...selected, authStatus: "unknown" };
		const guidance = new StartupContextGuidance(() => status, status.activationGeneration, [demo], false);
		const description = () => Bun.stripANSI(guidance.render(100)[0]).trim();
		expect(description()).toBe("demo selected (checking)");
		status = { ...status, authCheckedAt: 1 };
		expect(description()).toBe("demo selected (unchecked)");
		status = { ...status, authStatus: "connected" };
		expect(description()).toBe("demo selected (connected)");
		status = { ...status, authStatus: "auth_error" };
		expect(description()).toBe("demo selected (credentials rejected)");
		status = { ...status, authStatus: "offline" };
		expect(description()).toBe("demo selected (unreachable)");
		status = { ...status, activationGeneration: 2 };
		expect(guidance.render(100)).toEqual([]);
	});

	it("truncates the description and keeps the command whole at width boundaries", () => {
		const guidance = new StartupContextGuidance(() => unselected, unselected.activationGeneration, [], false);
		for (const [width, command] of [
			[15, "/context wizard"],
			[14, "/context"],
			[8, "/context"],
		] as const) {
			const lines = guidance.render(width);
			expect(lines).toHaveLength(2);
			expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
			expect(Bun.stripANSI(lines[0])).toContain("…");
			expect(Bun.stripANSI(lines[1]).trim()).toBe(command);
		}
		expect(guidance.render(7)).toEqual([]);
	});
});
