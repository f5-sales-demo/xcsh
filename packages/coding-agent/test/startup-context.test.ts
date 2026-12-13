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

const choose = ["Choose a connection", "/context"];
const setup = ["Create an XC tenant authentication profile", "/context wizard"];
const switchConnection = ["Switch connections", "/context"];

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
			["Saved context", "Tenant", "Saved in"],
			...rows.choices.map(({ target }, i) => [
				target.name,
				tenants[i],
				target.source === "local" ? "Project" : "Global",
			]),
		]);
		expect(new Set(output.slice(0, 6).map(line => line.search(/Saved in|Project|Global/))).size).toBe(1);
		expect(output.slice(-2)).toEqual(choose);
	});

	it("shows an unknown tenant for an unrecognized URL and skips unreadable profiles", () => {
		const rows = listing([demo, staging]);
		rows.choices[1].context!.apiUrl = "https://192.0.2.1";
		rows.choices.push({ target: { name: "broken", source: "local" }, error: "Unreadable" });
		const output = lines(unselected, rows).join("\n");
		expect(output.match(/Unknown/g)).toHaveLength(2);
		expect(output).not.toMatch(/example\.test|192\.0\.2|fixture|broken/);
	});

	it.each(["unknown", "connected", "auth_error", "offline"] as const)(
		"renders zero context lines with an applied context and auth status %s",
		authStatus => {
			const status = { ...selected, authStatus };
			expect(lines(status, listing([demo, { ...demo, source: "global" }, staging], ["local"]))).toEqual([]);
		},
	);

	for (const environment of [undefined, "partial", "complete"] as const) {
		for (const unavailable of [false, true]) {
			it(`describes credentials and saved choices (environment=${environment}, unavailable=${unavailable})`, () => {
				for (const hasChoices of [true, false]) {
					const output = lines(unselected, listing(hasChoices ? [demo] : []), { environment, unavailable });
					expect(output.includes("Saved selection unavailable")).toBe(unavailable);
					if (environment) {
						expect(output).toContain(
							environment === "partial" ? "Incomplete environment credentials" : "Using environment credentials",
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

	it.each([
		[["local"], "project contexts"],
		[["global"], "global contexts"],
		[["local", "global"], "project and global contexts"],
	] as const)("identifies unreadable directories %j before giving recovery guidance", (sources, location) => {
		const output = lines(unselected, listing([staging], [...sources]));
		expect(output).toEqual([`Check read access to ${location}.`]);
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
		expect(lines(unselected, rows, {}, 18)[0]).toBe("2 saved contexts");
		expect(lines(unselected, listing([]), {}, 34)).toEqual(["Create an XC auth profile", "/context wizard"]);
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
						? /^Choose( a connection)?$/
						: /^Create(?: an XC tenant authentication profile| an XC auth profile| profile)?$/,
				);
			}
		}
		expect(lines(unselected, rows, {}, 7)).toEqual([]);
	});
});
