import { describe, expect, it } from "bun:test";
import { CombinedAutocompleteProvider } from "@f5-sales-demo/pi-tui";
import { Settings } from "../src/config/settings";
import { getBuiltinSlashCommandDiscoveryCandidates } from "../src/extensibility/slash-commands";
import {
	inferSlashCommandScope,
	resolveSlashCommandDiscovery,
	type SlashCommandDiscoveryCandidate,
} from "../src/modes/slash-command-discovery";
import type { InteractiveModeContext } from "../src/modes/types";
import { contextRequiredMessage } from "../src/routing/context-admission";
import { executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";

function candidate(
	name: string,
	behavior: "execution" | "prompt expansion",
	provenance: string,
	scope: "native" | "session" | "project" | "user" | "path",
	shadowed?: string[],
): SlashCommandDiscoveryCandidate {
	return {
		name,
		description: `${provenance} description`,
		discovery: { behavior, provenance, scope, shadowed },
	};
}

describe("slash command discovery", () => {
	it("shows action descriptions while retaining collision metadata", () => {
		const resolved = resolveSlashCommandDiscovery([
			candidate("deploy", "execution", "xcsh built-in", "native"),
			candidate("deploy", "execution", "extension /project/deploy.ts", "project"),
			candidate("deploy", "execution", "TypeScript /home/me/deploy.ts", "user"),
			candidate("deploy", "prompt expansion", "Codex prompt (/project/deploy.md)", "project", [
				"Claude (user prompt expansion)",
			]),
			candidate("skill:review", "prompt expansion", "skill xcsh (/project/SKILL.md)", "project"),
		]);

		expect(resolved).toHaveLength(2);
		expect(resolved[0]?.name).toBe("deploy");
		expect(resolved[0]?.description).toBe("xcsh built-in description");
		const metadata = (resolved[0] as SlashCommandDiscoveryCandidate).discovery;
		expect(metadata.scope).toBe("native");
		expect(metadata.shadowed).toEqual(
			expect.arrayContaining([
				"extension /project/deploy.ts (project execution)",
				"TypeScript /home/me/deploy.ts (user execution)",
				"Codex prompt (/project/deploy.md) (project prompt expansion)",
				"Claude (user prompt expansion)",
			]),
		);
		expect(resolved[1]?.description).toBe("skill xcsh (/project/SKILL.md) description");
		expect(resolved[1]?.detail).toContain("skill xcsh");
	});

	it("preserves argument completion and inline-hint behavior on the winning entry", () => {
		const getArgumentCompletions = () => [{ value: "status", label: "status" }];
		const getInlineHint = () => "status";
		const [resolved] = resolveSlashCommandDiscovery([
			{
				...candidate("route", "execution", "xcsh built-in", "native"),
				getArgumentCompletions,
				getInlineHint,
			},
		]);

		expect(resolved?.getArgumentCompletions).toBe(getArgumentCompletions);
		expect(resolved?.getInlineHint).toBe(getInlineHint);
	});

	it("discovers registered extensions and templates while keeping built-in precedence", () => {
		const builtins = getBuiltinSlashCommandDiscoveryCandidates();
		expect(builtins.find(command => command.name === "tenant-overview")?.discovery).toMatchObject({
			scope: "native",
			behavior: "execution",
		});
		const resolved = resolveSlashCommandDiscovery([
			...builtins,
			candidate("MODEL", "execution", "extension", "project"),
			candidate("model", "prompt expansion", "template", "project"),
			candidate("models", "execution", "extension", "project"),
			candidate("plugin", "prompt expansion", "template", "project"),
		]);
		expect(resolved).toHaveLength(builtins.length + 2);
		expect(resolved.find(command => command.name === "models")).toMatchObject({
			discovery: { provenance: "extension" },
		});
		expect(resolved.find(command => command.name === "plugin")).toMatchObject({
			discovery: { provenance: "template" },
		});
		const model = resolved.find(command => command.name === "model") as SlashCommandDiscoveryCandidate;
		expect(model.discovery).toMatchObject({
			scope: "native",
			shadowed: ["extension (project execution)", "template (project prompt expansion)"],
		});
	});

	it("discovers /quotas and routes the retired name through standard handling", async () => {
		const commands = getBuiltinSlashCommandDiscoveryCandidates();
		expect(commands.filter(command => command.name === "quotas")).toHaveLength(1);
		expect(commands.find(command => command.name === "quotas")?.getInlineHint?.("")).toContain("--last");
		expect(commands.some(command => command.name === "tenant-quotas")).toBe(false);

		const errors: string[] = [];
		const runtime = {
			ctx: {
				session: { hasAuthenticatedXcContext: () => true },
				editor: { addToHistory() {}, setText() {} },
				showError: (message: string) => errors.push(message),
			} as unknown as InteractiveModeContext,
			handleBackgroundCommand() {},
		};
		expect(await executeBuiltinSlashCommand("/tenant-quotas", runtime)).toBe(false);
		expect(await executeBuiltinSlashCommand("/quotas --unknown", runtime)).toBe(true);
		expect(errors).toEqual(["Usage: /quotas [KEY] [--category objects|resources|apis] [--count N]"]);
	});

	it("completes nested marketplace actions from the canonical registry", async () => {
		const plugins = getBuiltinSlashCommandDiscoveryCandidates().find(command => command.name === "plugins");
		expect((await plugins?.getArgumentCompletions?.("marketplace "))?.map(item => item.value)).toEqual(
			["add", "remove", "update", "enable", "disable", "list"].map(action => `marketplace ${action} `),
		);
		expect(plugins?.getArgumentCompletions?.("marketplace rm")).toBeNull();
	});

	it("classifies native, project, user, and external paths deterministically", () => {
		expect(inferSlashCommandScope("bundled:review", "/work/project", "/home/me")).toBe("native");
		expect(inferSlashCommandScope("/work/project/.xcsh/ext.ts", "/work/project", "/home/me")).toBe("project");
		expect(inferSlashCommandScope("/home/me/.xcsh/ext.ts", "/work/project", "/home/me")).toBe("user");
		expect(inferSlashCommandScope("/opt/xcsh/ext.ts", "/work/project", "/home/me")).toBe("path");
	});
});

it("keeps unbound inventory out of completion and rejects typed picker input before dispatch", async () => {
	let ready = false;
	const provider = new CombinedAutocompleteProvider(
		getBuiltinSlashCommandDiscoveryCandidates(undefined, undefined, undefined, undefined, () => ready),
	);
	const candidates = provider.getSlashNameSuggestions("/inven");
	expect(await provider.getSuggestions(["/inventory "], 0, 11)).toBeNull();
	expect(provider.getInlineHint(["/inventory "], 0, 11)).toBeNull();
	expect(provider.getInlineHint(["/console "], 0, 9)).toBe("search <text>");
	expect(provider.getSlashNameSuggestions("/docs")?.items[0]?.label).toBe("/docs");
	ready = true;
	expect(provider.getSlashNameSuggestions("/inven")?.items[0]?.label).toBe("/inventory");
	ready = false;
	const warnings: string[] = [];
	const dispatched: string[] = [];
	const ctx = {
		session: { hasAuthenticatedXcContext: () => ready },
		settings: Settings.isolated(),
		editor: { addToHistory() {}, setText() {} },
		showWarning: (message: string) => warnings.push(message),
	} as unknown as InteractiveModeContext;
	for (const command of ["/INVENTORY", "/get origin_pool", "/console link origin-pool", "/backup full"]) {
		expect(
			await executeBuiltinSlashCommand(command, {
				ctx,
				onAccepted: name => dispatched.push(name),
				handleBackgroundCommand() {},
			}),
		).toBe(true);
	}
	expect({ candidates, warnings, dispatched }).toEqual({
		candidates: null,
		warnings: Array(4).fill(contextRequiredMessage),
		dispatched: [],
	});
});
