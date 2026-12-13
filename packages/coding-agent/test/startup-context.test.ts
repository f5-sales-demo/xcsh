import { beforeAll, describe, expect, it } from "bun:test";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { StartupContextGuidance } from "../src/modes/components/startup-context";
import { initTheme } from "../src/modes/theme/theme";
import type { ContextChoiceListing, ContextStatus, ContextTarget } from "../src/services/xcsh-context";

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

function lines(status: ContextStatus, choices: ContextChoiceListing, options = {}, width = 100): string[] {
	return new StartupContextGuidance(() => status, status.activationGeneration, choices, options)
		.render(width)
		.map(line => Bun.stripANSI(line).trim());
}

const choose = ["Choose a saved profile", "/context"];
const setup = ["Create an XC tenant authentication profile", "/context wizard"];
const switchConnection = ["Switch profiles", "/context"];

describe("startup context guidance", () => {
	it("shows five saved connections in picker order, with tenant and scope in aligned columns", () => {
		const rows = listing([
			{ name: "checkout-dev", source: "local" },
			demo,
			{ name: "checkout-prod", source: "global" },
			{ ...demo, source: "global" },
			{ name: "training", source: "global" },
		]);
		const tenants = ["northwind-sandbox", "northwind-sandbox", "northwind", "partner-demo", "training-lab"];
		for (const [i, choice] of rows.choices.entries()) {
			choice.context!.apiUrl = `https://${tenants[i]}.console.ves.volterra.io`;
		}
		const output = lines(unselected, rows);
		expect(output.slice(0, 6).map(row => row.split(/ {2,}/))).toEqual([
			["Saved profile", "Tenant", "Saved in"],
			...rows.choices.map(({ target }, i) => [
				target.name,
				tenants[i],
				target.source === "local" ? "Project" : "Global",
			]),
		]);
		expect(new Set(output.slice(0, 6).map(line => line.search(/Saved in|Project|Global/))).size).toBe(1);
		expect(output.slice(-2)).toEqual(choose);
	});

	it("marks unrecognized tenants and identifies unreadable profiles separately", () => {
		const rows = listing([demo, staging]);
		rows.choices[1].context!.apiUrl = "https://192.0.2.1";
		rows.choices.push({ target: { name: "broken", source: "local" }, error: "Unreadable" });
		const output = lines(unselected, rows).join("\n");
		expect(output.match(/—/g)).toHaveLength(2);
		expect(output).toContain("Could not read project profile “broken”");
		expect(output).not.toMatch(/example\.test|192\.0\.2|fixture/);
	});

	it.each(["unknown", "connected", "auth_error", "offline"] as const)(
		"renders zero context lines with an applied context and auth status %s",
		authStatus => {
			const status = { ...selected, authStatus };
			expect(lines(status, listing([demo, { ...demo, source: "global" }, staging], ["local"]))).toEqual([]);
		},
	);

	for (const environment of [undefined, "url-only", "token-only", "complete"] as const) {
		for (const unavailable of [false, true]) {
			it(`describes credentials and saved choices (environment=${environment}, unavailable=${unavailable})`, () => {
				for (const hasChoices of [true, false]) {
					const output = lines(unselected, listing(hasChoices ? [demo] : []), { environment, unavailable });
					expect(output.includes("The saved profile selection could not be restored.")).toBe(unavailable);
					if (environment) {
						expect(output).toContain(
							environment === "url-only"
								? "Set XCSH_API_TOKEN to use the configured tenant URL."
								: environment === "token-only"
									? "Set XCSH_API_URL to use the configured token."
									: "Using environment credentials",
						);
					}
					if (!hasChoices && !environment && !unavailable) expect(output).toEqual(setup);
					if (!hasChoices && environment === "complete") expect(output.join("\n")).not.toContain("/context");
					else
						expect(output.slice(-2)).toEqual(
							hasChoices ? (environment === "complete" ? switchConnection : choose) : setup,
						);
				}
			});
		}
	}

	it("shows the directory path and still offers profiles from the readable location", () => {
		const rows = { ...listing([staging], ["local"]), unreadablePaths: { local: "/project/.xcsh/contexts" } };
		const output = lines(unselected, rows);
		expect(output[0]).toContain("/project/.xcsh/contexts");
		expect(output.join("\n")).toContain("staging");
		expect(output.slice(-2)).toEqual(choose);
		expect(lines(unselected, listing([], ["local", "global"])).join("\n")).not.toContain("/context wizard");
	});

	it("offers inspection for an invalid saved profile even when environment credentials are complete", () => {
		const choices = { choices: [{ target: demo, error: "Invalid profile" }], unreadable: [] };
		for (const environment of [undefined, "complete"] as const) {
			const output = lines(unselected, choices, { environment, unavailable: true, unavailableProfile: "staging" });
			expect(output).toContain("Saved profile “staging” is unavailable.");
			expect(output).toContain("Could not read project profile “demo”.");
			expect(output.slice(-2)).toEqual(["Inspect saved profiles", "/context"]);
		}
	});

	it("retires the picker hint when a saved context is applied", () => {
		let status = unselected;
		const guidance = new StartupContextGuidance(() => status, status.activationGeneration, listing([demo]), {});
		expect(
			guidance
				.render(100)
				.slice(-2)
				.map(line => Bun.stripANSI(line).trim()),
		).toEqual(choose);
		status = { ...selected, activationGeneration: 2 };
		expect(guidance.render(100)).toEqual([]);
		status = { ...unselected, activationGeneration: 3 };
		expect(guidance.render(100)).toEqual([]);
	});

	it("fits cells by terminal width and keeps the last command intact at every width", () => {
		const rows = listing([{ name: "界".repeat(35), source: "global" }, demo]);
		rows.choices[0].context!.apiUrl = `https://${"a".repeat(55)}.console.ves.volterra.io`;
		const wide = lines(unselected, rows, {}, 58);
		expect(wide.join("\n")).toMatch(/界+… +a+… +Global/);
		const narrow = lines(unselected, rows, {}, 28);
		expect(narrow.join("\n")).toMatch(/界+… +Global/);
		expect(narrow.join("\n")).not.toContain("Tenant");
		expect(lines(unselected, rows, {}, 18)[0]).toBe("2 saved profiles");
		expect(lines(unselected, listing([]), {}, 34)).toEqual(["Create an XC auth profile", "/context wizard"]);
		expect(lines(unselected, listing([]), {}, 8)).toEqual(["Profiles", "/context"]);
		expect(lines(unselected, listing([]), {}, 15)).toEqual(["Create profile", "/context wizard"]);
		for (let width = 8; width <= 110; width++) {
			for (const [choices, command] of [
				[rows, "/context"],
				[listing([]), width < 15 ? "/context" : "/context wizard"],
			] as const) {
				const output = new StartupContextGuidance(() => unselected, 1, choices, {}).render(width);
				expect(output.every(row => visibleWidth(row) <= width)).toBe(true);
				expect(Bun.stripANSI(output.at(-1)!).trim()).toBe(command);
				expect(Bun.stripANSI(output.at(-2)!).trim()).toMatch(
					choices.choices.length
						? /^Choose( a saved profile)?$/
						: /^(?:Profiles|Create(?: an XC tenant authentication profile| an XC auth profile| profile)?)$/,
				);
			}
		}
		expect(lines(unselected, rows, {}, 7)).toEqual([]);
	});
});
