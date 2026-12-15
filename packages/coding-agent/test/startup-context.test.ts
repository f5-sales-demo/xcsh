import { beforeAll, describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { ContextProfileList } from "../src/modes/components/context-profile-list";
import {
	StartupContextGuidance,
	StartupGuidance,
	type StartupModelState,
} from "../src/modes/components/startup-context";
import { initTheme, theme } from "../src/modes/theme/theme";
import type {
	ContextChoiceListing,
	ContextStatus,
	ContextTarget,
	EnvironmentCredentialState,
} from "../src/services/xcsh-context";
import { F5_TOOL_BORDER_COLOR } from "../src/tui/output-block";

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

function listing(targets: readonly ContextTarget[], failures: ContextChoiceListing["unreadable"] = []) {
	const choices: ContextChoiceListing["choices"] = targets.map(target => ({
		target,
		context: { name: target.name, apiUrl: "https://example.test", apiToken: "fixture", defaultNamespace: "system" },
	}));
	return { choices, unreadable: failures };
}

beforeAll(async () => {
	await initTheme();
});

function lines(
	status: ContextStatus,
	choices: ContextChoiceListing,
	options: { unavailable?: boolean; unavailableProfile?: string; environment?: EnvironmentCredentialState } = {},
	width = 100,
): string[] {
	return new StartupContextGuidance(
		() => status,
		status.activationGeneration,
		() => new ContextProfileList(choices, status),
		options,
		() => options.environment ?? "none",
	)
		.render(width)
		.map(line => Bun.stripANSI(line).trim());
}

const choose = ["Apply or create a new authentication profile", "/context <context-name>"];
const setup = ["Create an XC tenant authentication profile", "/context wizard"];

describe("startup context guidance", () => {
	it.each([
		[[demo]],
		[[staging]],
		[[demo, staging]],
		[[demo, { name: "sandbox", source: "local" }, { ...demo, source: "global" }, staging]],
	] satisfies [ContextTarget[]][])("offers the shared profile list for %j", targets => {
		const rows = listing(targets);
		const list = new ContextProfileList(rows, unselected);
		const output = lines(unselected, rows);
		expect(output.slice(0, 2)).toEqual(choose);
		expect(output.slice(2)).toEqual(list.render(100).map(line => Bun.stripANSI(line).trim()));
		const collision = targets.filter(target => target.name === demo.name).length === 2;
		expect(output.slice(2).filter(line => /\((Project|Global)\)/.test(line))).toHaveLength(collision ? 2 : 0);
		for (const target of targets) {
			const name =
				collision && target.name === demo.name
					? `${target.name} (${target.source === "local" ? "Project" : "Global"})`
					: target.name;
			expect(
				output.some(
					line =>
						line
							.split(theme.boxSharp.vertical)
							.slice(1, -1)
							.map(cell => cell.trim())
							.join("|") === `${name}|https://example.test|system`,
				),
			).toBe(true);
		}
	});

	it("uses the F5 tool border on the frame and rules while styling headings separately", () => {
		const list = new ContextProfileList(listing([demo, staging]), unselected);
		const rows = list.render(100);
		const brand = theme.getFgAnsi(F5_TOOL_BORDER_COLOR);
		const { topLeft, bottomLeft, teeRight, vertical } = theme.boxSharp;
		expect(rows[0]).toContain(brand + topLeft);
		expect(rows[2]).toContain(brand + teeRight);
		expect(rows[3].match(new RegExp(RegExp.escape(brand + vertical), "g"))).toHaveLength(4);
		expect(rows.at(-1)).toContain(brand + bottomLeft);
		expect(rows[3]).toContain(" demo ");
	});

	it("displays full saved URLs and identifies unreadable profiles separately", () => {
		const rows = listing([demo, staging]);
		rows.choices[1].context!.apiUrl = "https://192.0.2.1";
		rows.choices.push({ target: { name: "broken", source: "local" }, error: "Unreadable" });
		const output = lines(unselected, rows).join("\n");
		expect(output).toContain("Could not read project profile “broken”.");
		expect(output).toContain("https://example.test");
		expect(output).toContain("https://192.0.2.1");
		expect(output).not.toContain("fixture");
	});

	it.each(["unknown", "connected", "auth_error", "offline"] as const)(
		"renders zero context lines with an applied context and auth status %s",
		authStatus => {
			const status = { ...selected, authStatus };
			expect(lines(status, listing([demo, { ...demo, source: "global" }, staging], ["local"]))).toEqual([]);
		},
	);

	it.each([
		["url-only", "Set XCSH_API_TOKEN to use the configured tenant URL."],
		["token-only", "Set XCSH_API_URL to use the configured token."],
		["invalid-url", "Set XCSH_API_URL to a valid tenant API URL."],
		["invalid-token", "Set XCSH_API_TOKEN to a valid API token."],
		["rejected", "The tenant rejected XCSH_API_TOKEN. Check the token and its permissions for XCSH_API_URL."],
	] as const)("shows the %s diagnostic without credential values", (environment, diagnostic) => {
		for (const targets of [[], [demo]]) {
			const output = lines(unselected, listing(targets), { environment });
			expect(output[0]).toBe(diagnostic);
			expect(output.join("\n")).not.toContain("fixture");
			expect(output).toContain(targets.length ? "/context <context-name>" : "/context wizard");
		}
	});

	it("suppresses all XC hints for usable credentials even when profiles or restore errors exist", () => {
		expect(lines(unselected, listing([demo], ["local"]), { environment: "usable", unavailable: true })).toEqual([]);
		expect(lines(unselected, listing([]))).toEqual(setup);
	});

	it("shows the directory path and still offers profiles from the readable location", () => {
		const rows = { ...listing([staging], ["local"]), unreadablePaths: { local: "/project/.xcsh/contexts" } };
		const output = lines(unselected, rows);
		expect(output.join("\n")).toContain("/project/.xcsh/contexts");
		expect(output.join("\n")).toContain("staging");
		expect(output.slice(0, 2)).toEqual(["Inspect or choose a saved profile", "/context"]);
		expect(lines(unselected, listing([], ["local", "global"]))).toContain("/context");
	});

	it("names a missing restore and offers inspection for an invalid saved profile", () => {
		const choices = { choices: [{ target: demo, error: "Invalid profile" }], unreadable: [] };
		const output = lines(unselected, choices, { unavailable: true, unavailableProfile: "staging" });
		expect(output).toContain("Saved profile “staging” is unavailable.");
		expect(output).toContain("Could not read project profile “demo”. Invalid profile");
		expect(output).toContain("Inspect saved profiles");
		expect(output).toContain("/context");
	});

	it("retires the picker hint when a saved context is applied", () => {
		let status = unselected;
		const guidance = new StartupContextGuidance(
			() => status,
			status.activationGeneration,
			() => new ContextProfileList(listing([demo]), status),
			{},
		);
		expect(
			guidance
				.render(100)
				.slice(0, 2)
				.map(line => Bun.stripANSI(line).trim()),
		).toEqual(choose);
		status = { ...selected, activationGeneration: 2 };
		expect(guidance.render(100)).toEqual([]);
		status = { ...unselected, activationGeneration: 3 };
		expect(guidance.render(100)).toEqual([]);
	});

	it("wraps long values at narrow widths and keeps the command intact", () => {
		const rows = listing([demo]);
		const url = `https://${"a".repeat(55)}.console.ves.volterra.io`;
		rows.choices[0].context!.apiUrl = url;
		const list = new ContextProfileList(rows, unselected);
		for (const width of [30, 36, 58, 80]) {
			const output = list.render(width).map(line => Bun.stripANSI(line).trim());
			expect(output.join("\n")).not.toContain("…");
			expect(output.length).toBeGreaterThan(3);
			expect(output.join(" ")).toMatch(/Default[^a-z]*namespace/);
		}
		const wide = list.render(75).map(line => Bun.stripANSI(line));
		const continuation = wide.filter(line => line.includes(theme.boxSharp.vertical)).slice(1);
		expect(continuation.map(line => line.split(theme.boxSharp.vertical)[2].trim()).join("")).toBe(url);
		expect(lines(unselected, listing([]), {}, 34)).toEqual(["Create an XC auth profile", "/context wizard"]);
		expect(lines(unselected, listing([]), {}, 8)).toEqual(["Profiles", "/context"]);
		expect(lines(unselected, listing([]), {}, 15)).toEqual(["Create profile", "/context wizard"]);
		for (let width = 8; width <= 110; width++) {
			const output = new StartupContextGuidance(
				() => unselected,
				1,
				() => list,
				{},
			).render(width);
			expect(output.every(row => visibleWidth(row) <= width)).toBe(true);
			expect(Bun.stripANSI(output[1]).trim()).toBe(width >= choose[1].length ? choose[1] : "/context");
			expect(lines(unselected, listing([]), {}, width).at(-1)).toBe(width < 15 ? "/context" : "/context wizard");
		}
		expect(lines(unselected, rows, {}, 7)).toEqual([]);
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
		const guidance = new StartupGuidance(() => ({ state: "ready", model: { name, id }, fastMode: false }));
		expect(guidance.render(76)).toEqual([` ${theme.fg("text", label)}`]);
	});

	it("renders session settings in muted text and separates XC guidance by one blank line", () => {
		let state: Extract<StartupModelState, { state: "ready" }> = {
			state: "ready",
			model: { name: "GPT-6.2 Sol", id: "gpt-6.2-sol" },
			thinkingLevel: ThinkingLevel.High,
			fastMode: true,
		};
		const context = new StartupContextGuidance(
			() => unselected,
			1,
			() => new ContextProfileList(listing([]), unselected),
			{},
		);
		const guidance = new StartupGuidance(() => state, context);
		expect(guidance.render(76)[0]).toBe(` ${theme.fg("text", "GPT-6.2-Sol")}${theme.fg("muted", " high fast")}`);
		const text = () => guidance.render(76).map(line => Bun.stripANSI(line).trim());
		expect(text()).toEqual(["GPT-6.2-Sol high fast", "", ...setup]);
		state = { ...state, thinkingLevel: ThinkingLevel.Off };
		expect(text()[0]).toBe("GPT-6.2-Sol fast");
		state = { ...state, thinkingLevel: ThinkingLevel.Inherit, fastMode: false };
		expect(text()[0]).toBe("GPT-6.2-Sol");
		state = { ...state, model: { name: "Other Model", id: "other" }, thinkingLevel: ThinkingLevel.Low };
		expect(text()[0]).toBe("Other Model low");
	});

	it("wraps the full display name and suffixes within the terminal width", () => {
		const model = { id: `long-${"model".repeat(24)}` };
		const guidance = new StartupGuidance(() => ({
			state: "ready",
			model,
			thinkingLevel: ThinkingLevel.High,
			fastMode: true,
		}));
		for (let width = 6; width <= 120; width++) {
			const output = guidance.render(width);
			expect(output.every(line => visibleWidth(line) <= width)).toBe(true);
			expect(Bun.stripANSI(output.join("")).replace(/\s/g, "")).toBe(`${model.id}highfast`);
		}
		expect(guidance.render(5)).toEqual([]);
	});

	it("renders the wrapped collision table with F5-red borders at 36 columns", () => {
		const table = new ContextProfileList(listing([demo, { ...demo, source: "global" }, staging]), unselected);
		const rows = table.render(36);
		const { topLeft, bottomLeft } = theme.boxSharp;
		const brand = theme.getFgAnsi(F5_TOOL_BORDER_COLOR);
		expect(rows[0]).toContain(brand + topLeft);
		expect(rows.at(-1)).toContain(brand + bottomLeft);
		expect(rows.every(row => visibleWidth(row) <= 36)).toBe(true);
	});
});
