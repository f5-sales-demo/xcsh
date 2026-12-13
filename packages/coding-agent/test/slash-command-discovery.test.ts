import { describe, expect, it } from "bun:test";
import { getBuiltinSlashCommandDiscoveryCandidates } from "../src/extensibility/slash-commands";
import {
	inferSlashCommandScope,
	resolveSlashCommandDiscovery,
	type SlashCommandDiscoveryCandidate,
} from "../src/modes/slash-command-discovery";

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

	it("exposes builtin aliases as native discovery candidates before extension commands", () => {
		const status = getBuiltinSlashCommandDiscoveryCandidates().find(command => command.name === "status");
		expect(status?.discovery).toEqual({
			behavior: "execution",
			provenance: "xcsh built-in",
			scope: "native",
		});
		expect(status?.aliasFor).toBe("extensions");
		expect(status?.description).toBe(
			getBuiltinSlashCommandDiscoveryCandidates().find(command => command.name === "extensions")?.description,
		);

		const [winner] = resolveSlashCommandDiscovery([
			status!,
			candidate("status", "prompt expansion", "MEDDPICC extension", "project"),
		]);
		expect(winner?.description).toBe(status?.description);
		expect((winner as SlashCommandDiscoveryCandidate).discovery.shadowed).toContain(
			"MEDDPICC extension (project prompt expansion)",
		);
	});

	it("classifies native, project, user, and external paths deterministically", () => {
		expect(inferSlashCommandScope("bundled:review", "/work/project", "/home/me")).toBe("native");
		expect(inferSlashCommandScope("/work/project/.xcsh/ext.ts", "/work/project", "/home/me")).toBe("project");
		expect(inferSlashCommandScope("/home/me/.xcsh/ext.ts", "/work/project", "/home/me")).toBe("user");
		expect(inferSlashCommandScope("/opt/xcsh/ext.ts", "/work/project", "/home/me")).toBe("path");
	});
});
