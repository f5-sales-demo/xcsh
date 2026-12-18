import * as path from "node:path";
import type { SlashCommand } from "@f5-sales-demo/pi-tui";
import { isRetiredSlashCommandName } from "../slash-commands/retired-commands";

export type SlashCommandBehavior = "execution" | "prompt expansion";
export type SlashCommandScope = "native" | "session" | "project" | "user" | "path";

export interface SlashCommandDiscoveryCandidate extends SlashCommand {
	discovery: {
		behavior: SlashCommandBehavior;
		provenance: string;
		scope: SlashCommandScope;
		/** Human-readable identities already shadowed within this source. */
		shadowed?: string[];
	};
}

function describeIdentity(candidate: SlashCommandDiscoveryCandidate): string {
	return `${candidate.discovery.provenance} (${candidate.discovery.scope} ${candidate.discovery.behavior})`;
}

/**
 * Resolve the same precedence the runtime uses and retain losing identities
 * as metadata on the winner. Autocomplete therefore has one unambiguous row per
 * command name instead of several identical labels with different behavior.
 */
export function resolveSlashCommandDiscovery(candidates: readonly SlashCommandDiscoveryCandidate[]): SlashCommand[] {
	const winners = new Map<string, { candidate: SlashCommandDiscoveryCandidate; shadowed: string[] }>();

	for (const candidate of candidates) {
		if (isRetiredSlashCommandName(candidate.name)) continue;
		const canonical = winners.get(candidate.name.toLowerCase());
		const winner = (canonical?.candidate.caseInsensitive ? canonical : undefined) ?? winners.get(candidate.name);
		if (!winner) {
			winners.set(candidate.name, {
				candidate,
				shadowed: [...(candidate.discovery.shadowed ?? [])],
			});
			continue;
		}
		winner.shadowed.push(describeIdentity(candidate), ...(candidate.discovery.shadowed ?? []));
	}

	return [...winners.values()].map(({ candidate, shadowed }) => ({
		name: candidate.name,
		description: candidate.description?.trim() || undefined,
		...(candidate.caseInsensitive ? { caseInsensitive: true } : {}),
		...(candidate.requiresExplicitSelection ? { requiresExplicitSelection: true } : {}),
		...(candidate.name.startsWith("skill:")
			? { detail: `${candidate.discovery.scope} skill · ${candidate.discovery.provenance}` }
			: {}),
		// Preserve provenance and collision data for diagnostics without placing
		// it in every ordinary suggestion row.
		discovery: { ...candidate.discovery, shadowed },
		...(candidate.isAvailable ? { isAvailable: candidate.isAvailable } : {}),
		...(candidate.getArgumentCompletions ? { getArgumentCompletions: candidate.getArgumentCompletions } : {}),
		...(candidate.getInlineHint ? { getInlineHint: candidate.getInlineHint } : {}),
	}));
}

function isInside(parent: string, child: string): boolean {
	const relative = path.relative(path.resolve(parent), path.resolve(child));
	return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..");
}

/** Infer extension scope without changing the first- or third-party plugin API. */
export function inferSlashCommandScope(sourcePath: string, cwd: string, home: string): SlashCommandScope {
	if (/^(?:bundled|native):/.test(sourcePath)) return "native";
	if (!path.isAbsolute(sourcePath)) return "path";
	if (isInside(cwd, sourcePath)) return "project";
	if (isInside(home, sourcePath)) return "user";
	return "path";
}
