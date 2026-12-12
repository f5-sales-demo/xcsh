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

describe("startup context guidance", () => {
	const cases: Array<{
		active?: boolean;
		targets?: readonly ContextTarget[];
		failures?: ContextChoiceListing["unreadable"];
		unavailable?: boolean;
		environment?: "complete" | "partial";
		description: string;
		command?: string;
	}> = [
		{ description: "For F5 XC, set up an API token", command: "/context wizard" },
		{
			targets: [demo, staging],
			description: "For F5 XC, choose a saved context · demo, staging",
			command: "/context",
		},
		{
			active: true,
			targets: [demo, staging],
			description: "demo selected (connected) · Switch to staging",
			command: "/context",
		},
		{ active: true, targets: [demo], description: "demo selected (connected)", command: "/context" },
		{ environment: "complete", description: "F5 XC environment credentials configured" },
		{
			environment: "complete",
			targets: [staging],
			description: "F5 XC environment credentials configured · Switch to staging",
			command: "/context",
		},
		{
			environment: "partial",
			targets: [staging],
			description: "F5 XC environment credentials incomplete · Choose staging",
			command: "/context",
		},
		{
			environment: "partial",
			description: "F5 XC environment credentials incomplete · Set up an API token",
			command: "/context wizard",
		},
		{
			unavailable: true,
			targets: [staging],
			description: "Saved selection unavailable · Choose staging",
			command: "/context",
		},
		{
			unavailable: true,
			description: "Saved selection unavailable · Set up an API token",
			command: "/context wizard",
		},
		{
			unavailable: true,
			environment: "complete",
			description: "Saved selection unavailable · F5 XC environment credentials configured",
		},
		{
			unavailable: true,
			environment: "complete",
			targets: [staging],
			description: "Saved selection unavailable · F5 XC environment credentials configured · Switch to staging",
			command: "/context",
		},
		{
			unavailable: true,
			environment: "partial",
			targets: [staging],
			description: "Saved selection unavailable · F5 XC environment credentials incomplete · Choose staging",
			command: "/context",
		},
		{
			unavailable: true,
			environment: "partial",
			description: "Saved selection unavailable · F5 XC environment credentials incomplete · Set up an API token",
			command: "/context wizard",
		},
		{ failures: ["local"], targets: [staging], description: "Cannot read project contexts · Check directory access" },
		{
			failures: ["global"],
			active: true,
			description: "Cannot read global contexts · Check directory access · demo selected (connected)",
		},
		{
			failures: ["local", "global"],
			unavailable: true,
			environment: "partial",
			description:
				"Cannot read saved contexts · Check directory access · Saved selection unavailable · F5 XC environment credentials incomplete",
		},
	];

	it.each(cases)(
		"shows $description",
		({ active, targets, failures, unavailable, environment, description, command }) => {
			const status = active ? selected : unselected;
			const guidance = new StartupContextGuidance(
				() => status,
				status.activationGeneration,
				listing(targets ?? [], failures),
				{
					unavailable,
					environment,
				},
			);
			expect(guidance.render(180).map(line => Bun.stripANSI(line).trim())).toEqual(
				command ? [description, command] : [description],
			);
		},
	);

	it("qualifies duplicate scopes in picker order and excludes unreadable profiles", () => {
		const choices = listing([demo, { ...demo, source: "global" }, staging]);
		choices.choices.push({ target: { name: "broken", source: "local" }, error: "Unreadable" });
		const guidance = new StartupContextGuidance(() => selected, selected.activationGeneration, choices, {});
		expect(guidance.render(100).map(line => Bun.stripANSI(line).trim())).toEqual([
			"demo (local) selected (connected) · Switch to demo (global), staging",
			"/context",
		]);
	});

	it("updates connection status until the activation changes", async () => {
		let status: ContextStatus = { ...selected, authStatus: "unknown" };
		const validation = Promise.withResolvers<TokenValidationResult>();
		const guidance = new StartupContextGuidance(() => status, status.activationGeneration, listing([demo]), {
			validation: validation.promise,
		});
		const description = () => Bun.stripANSI(guidance.render(100)[0]).trim();
		expect(description()).toBe("demo selected (checking)");
		validation.resolve({ status: "unknown" });
		await validation.promise;
		expect(description()).toBe("demo selected (not checked)");
		status = { ...status, authStatus: "connected", authCheckedAt: 1 };
		expect(description()).toBe("demo selected (connected)");
		status = { ...status, authStatus: "auth_error" };
		expect(description()).toBe("demo selected (credentials rejected)");
		status = { ...status, authStatus: "offline" };
		expect(description()).toBe("demo selected (validation failed)");
		status = { ...status, activationGeneration: 2 };
		expect(guidance.render(100)).toEqual([]);
	});

	it("truncates the description and keeps the command whole at width boundaries", () => {
		const guidance = new StartupContextGuidance(() => unselected, unselected.activationGeneration, listing([]), {});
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
