import { beforeAll, describe, expect, it } from "bun:test";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { StartupContextGuidance } from "../src/modes/components/startup-context";
import { initTheme } from "../src/modes/theme/theme";
import type {
	ContextChoiceListing,
	ContextStatus,
	ContextTarget,
	TokenValidationResult,
} from "../src/services/xcsh-context";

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

const choose = "Type /context to choose the tenant and credentials xcsh will use.";
const setup = "Type /context wizard to set up your first connection.";
const switchConnection = "Type /context to switch connections.";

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
		expect(output.slice(0, 3)).toEqual(["F5 Distributed Cloud", "Active context   None selected", ""]);
		expect(output.slice(3, 9).map(row => row.split(/ {2,}/))).toEqual([
			["Saved context", "Tenant", "Saved in"],
			...rows.choices.map(({ target }, i) => [
				target.name,
				tenants[i],
				target.source === "local" ? "Project" : "Global",
			]),
		]);
		expect(new Set(output.slice(3, 9).map(line => line.search(/Saved in|Project|Global/))).size).toBe(1);
		expect(output.at(-1)).toBe(choose);
	});

	it("shows an unknown tenant for an unrecognized URL and skips unreadable profiles", () => {
		const rows = listing([demo, staging]);
		rows.choices[1].context!.apiUrl = "https://192.0.2.1";
		rows.choices.push({ target: { name: "broken", source: "local" }, error: "Unreadable" });
		const output = lines(unselected, rows).join("\n");
		expect(output.match(/Unknown/g)).toHaveLength(2);
		expect(output).not.toMatch(/example\.test|192\.0\.2|fixture|broken/);
	});

	it("identifies the active duplicate and shows only other saved contexts", () => {
		const output = lines(selected, listing([demo, { ...demo, source: "global" }, staging]));
		expect(output[1]).toMatch(/Active context +demo \(Project\) · connected/);
		expect(output.join("\n")).toMatch(/Other saved contexts +Tenant +Saved in\ndemo +Unknown +Global\nstaging/);
		expect(output.at(-1)).toBe(switchConnection);
		expect(lines(selected, listing([demo])).join("\n")).not.toContain("Other saved contexts");
	});

	for (const environment of [undefined, "partial", "complete"] as const) {
		for (const unavailable of [false, true]) {
			it(`describes credentials and saved choices (environment=${environment}, unavailable=${unavailable})`, () => {
				for (const hasChoices of [true, false]) {
					const output = lines(unselected, listing(hasChoices ? [demo] : []), { environment, unavailable });
					expect(output.includes("Saved selection unavailable")).toBe(unavailable);
					if (environment) {
						expect(output).toContain(
							`F5 XC environment credentials ${environment === "partial" ? "incomplete" : "configured"}`,
						);
					}
					expect(output.includes("No saved contexts yet")).toBe(!hasChoices);
					if (!hasChoices && environment === "complete") expect(output.join("\n")).not.toContain("/context");
					else
						expect(output.at(-1)).toBe(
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
		const output = lines(selected, listing([staging], [...sources]));
		expect(output).toContain(`Cannot read ${location}`);
		expect(output.at(-1)).toBe("Check directory access.");
		expect(output.join("\n")).not.toMatch(/wizard|\/context|No saved contexts/);
		expect(output[1]).toContain("connected");
	});

	it("updates validation and retires the complete block on activation change", async () => {
		let status: ContextStatus = { ...selected, authStatus: "unknown" };
		const validation = Promise.withResolvers<TokenValidationResult>();
		const guidance = new StartupContextGuidance(() => status, status.activationGeneration, listing([demo]), {
			validation: validation.promise,
		});
		const state = () => Bun.stripANSI(guidance.render(100)[1]).trim();
		expect(state()).toEndWith("demo · checking");
		validation.resolve({ status: "unknown" });
		await validation.promise;
		expect(state()).toEndWith("demo · not checked");
		for (const [authStatus, label] of [
			["connected", "connected"],
			["auth_error", "credentials rejected"],
			["offline", "validation failed"],
			["unknown", "validation failed"],
		] as const) {
			status = { ...status, authStatus, authCheckedAt: 1 };
			expect(state()).toEndWith(`demo · ${label}`);
		}
		status = { ...status, activationGeneration: 2 };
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
		expect(lines(unselected, rows, {}, 18)).toContain("2 saved contexts");
		for (let width = 8; width <= 110; width++) {
			for (const [choices, command] of [
				[rows, "/context"],
				[listing([]), width < 15 ? "/context" : "/context wizard"],
			] as const) {
				const output = new StartupContextGuidance(() => unselected, 1, choices, {}).render(width);
				expect(output.every(row => visibleWidth(row) <= width)).toBe(true);
				expect(Bun.stripANSI(output.at(-1)!)).toContain(command);
			}
		}
		expect(lines(unselected, rows, {}, 7)).toEqual([]);
	});
});
