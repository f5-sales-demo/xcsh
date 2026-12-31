import type { AutocompleteItem } from "@f5-sales-demo/pi-tui";
import { parseFrontmatter, prompt } from "@f5-sales-demo/pi-utils";
import { slashCommandCapability } from "../capability/slash-command";
import { appendInlineArgsFallback, templateUsesInlineArgPlaceholders } from "../config/prompt-templates";
import type { SlashCommand } from "../discovery";
import { loadCapability } from "../discovery";
import type { NamespaceController } from "../modes/controllers/namespace-controller";
import type { TenantSelectionController } from "../modes/controllers/tenant-selection-controller";
import type { SlashCommandDiscoveryCandidate } from "../modes/slash-command-discovery";
import { builtinCommandNeedsContext } from "../routing/builtin-command-classifications";
import {
	BUILTIN_SLASH_COMMAND_DEFS,
	type BuiltinSlashCommand,
	completeSubcommands,
	type SubcommandDef,
} from "../slash-commands/builtin-registry";
import { completeInventoryArguments } from "../slash-commands/inventory-navigation";
import { EMBEDDED_COMMAND_TEMPLATES } from "../task/commands";
import { parseCommandArgs, substituteArgs } from "../utils/command-args";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export type SlashCommandLocation = "user" | "project" | "path";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	location?: SlashCommandLocation;
	path?: string;
}

export type { BuiltinSlashCommand, SubcommandDef } from "../slash-commands/builtin-registry";

/** @internal Test-only named export. Do not import outside `test/`. */
export const buildArgumentCompletionsForTest = (subcommands: SubcommandDef[]) => (prefix: string) =>
	completeSubcommands(subcommands, prefix);

/**
 * Build getInlineHint from declarative subcommand definitions.
 * Shows remaining completion + usage as dim ghost text after cursor.
 */
function buildSubcommandInlineHint(subcommands: SubcommandDef[]): (argumentText: string) => string | null {
	return (argumentText: string) => {
		const trimmed = argumentText.trimStart();
		const spaceIndex = trimmed.indexOf(" ");

		if (spaceIndex === -1) {
			// Still typing subcommand name — show remaining chars + usage
			const prefix = trimmed.toLowerCase();
			if (prefix.length === 0) return null;
			const match = subcommands.find(s => s.name.startsWith(prefix));
			if (!match) return null;
			const remaining = match.name.slice(prefix.length);
			return remaining + (match.usage ? ` ${match.usage}` : "");
		}

		// Subcommand typed — show remaining usage params
		const subName = trimmed.slice(0, spaceIndex).toLowerCase();
		const afterSub = trimmed.slice(spaceIndex + 1);
		const sub = subcommands.find(s => s.name === subName);
		if (sub?.subcommands) return buildSubcommandInlineHint(sub.subcommands)(afterSub);
		if (!sub?.usage) return null;

		if (afterSub.length > 0) {
			const usageParts = sub.usage.split(" ");
			const inputParts = afterSub.trim().split(/\s+/);
			const remaining = usageParts.slice(inputParts.length);
			return remaining.length > 0 ? remaining.join(" ") : null;
		}

		return sub.usage;
	};
}

/**
 * Build getInlineHint for commands with a simple static hint string.
 * Shows the hint only when no arguments have been typed yet.
 */
function buildStaticInlineHint(hint: string): (argumentText: string) => string | null {
	return (argumentText: string) => (argumentText.trim().length === 0 ? hint : null);
}

/**
 * Materialized builtin slash commands with completion functions derived from
 * declarative subcommand/hint definitions.
 */
export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<
	BuiltinSlashCommand & {
		getArgumentCompletions?: (prefix: string) => AutocompleteItem[] | null;
		getInlineHint?: (argumentText: string) => string | null;
	}
> = BUILTIN_SLASH_COMMAND_DEFS.map(cmd => {
	const subcommands = cmd.subcommands;
	if (subcommands) {
		return {
			...cmd,
			getArgumentCompletions: cmd.getArgumentCompletions ?? (prefix => completeSubcommands(subcommands, prefix)),
			getInlineHint: buildSubcommandInlineHint(subcommands),
		};
	}
	if (cmd.inlineHint) {
		return {
			...cmd,
			getInlineHint: buildStaticInlineHint(cmd.inlineHint),
		};
	}
	return cmd;
});

/** Native slash-command candidates for the editor discovery menu. */
export function getBuiltinSlashCommandDiscoveryCandidates(
	tenant?: Pick<TenantSelectionController, "available" | "complete">,
	namespace?: Pick<NamespaceController, "complete">,
	inventoryStatus?: () => { activeManagedTenant?: unknown; activeContextNamespace?: string | null } | undefined,
	chromeDiagnostics?: () => boolean,
	contextReady: () => boolean = () => false,
): SlashCommandDiscoveryCandidate[] {
	return BUILTIN_SLASH_COMMANDS.map(command => ({
		...command,
		...(builtinCommandNeedsContext(command.name) && { isAvailable: contextReady }),
		...(command.name === "tenant" && {
			isAvailable: () => contextReady() && tenant?.available === true,
			getArgumentCompletions: (prefix: string, signal?: AbortSignal) => tenant?.complete(prefix, signal) ?? null,
		}),
		...(command.name === "chrome" &&
			chromeDiagnostics && {
				getArgumentCompletions: (prefix: string) =>
					completeSubcommands(
						[
							...(command.subcommands ?? []),
							...(chromeDiagnostics()
								? [{ name: "diagnostics", description: "Capture and inspect browser evidence" }]
								: []),
						],
						prefix,
					),
			}),
		...(command.name === "namespace" &&
			namespace && {
				getArgumentCompletions: (prefix: string, signal?: AbortSignal) => namespace.complete(prefix, signal),
			}),
		...(command.name === "inventory" && {
			getArgumentCompletions: (prefix: string) => {
				const status = inventoryStatus?.();
				return completeInventoryArguments(prefix, {
					mode: status?.activeManagedTenant ? "managed_support" : "direct",
					namespace: status?.activeContextNamespace,
				});
			},
		}),
		...(command.name === "console" && {
			getInlineHint: (args: string) =>
				contextReady() ? (command.getInlineHint?.(args) ?? null) : args.trim() ? null : "search <text>",
		}),
		...(command.name === "backup" && {
			getArgumentCompletions: (prefix: string) =>
				contextReady()
					? (command.getArgumentCompletions?.(prefix) ?? null)
					: completeSubcommands(command.subcommands?.filter(item => item.name === "verify") ?? [], prefix),
			getInlineHint: (args: string) =>
				builtinCommandNeedsContext(command.name, args) && !contextReady()
					? null
					: (command.getInlineHint?.(args) ?? null),
		}),
		...(command.name === "ai-assistant" && {
			getInlineHint: (args: string) =>
				contextReady() ? (command.getInlineHint?.(args) ?? null) : args.trim() ? null : "help | reset | details",
		}),
		caseInsensitive: true,
		requiresExplicitSelection: command.name === "exit",
		discovery: { behavior: "execution", provenance: "xcsh built-in", scope: "native" },
	}));
}

/**
 * Represents a custom slash command loaded from a file
 */
export interface FileSlashCommand {
	name: string;
	description: string;
	content: string;
	source: string; // e.g., "via xcsh (User)"
	/** Source metadata for display */
	_source?: { providerName: string; level: "user" | "project" | "native"; path: string };
	/** Lower-precedence prompt definitions hidden by this active command. */
	shadowedSources?: string[];
}

/** A slash command as a CLIENT sees it: enough to render a menu entry, nothing more. */
export interface SlashCommandSummary {
	name: string;
	description: string;
}

/**
 * Project loaded slash commands onto the client-facing summary.
 *
 * `FileSlashCommand` also carries `content` — the prompt template, which can run to
 * hundreds of lines — plus `source` and `_source`, the operator's on-disk layout. A UI
 * surface needs only the name and description to populate its `/` menu, so this is the
 * one place that decides what crosses the boundary. Shared by every transport (the
 * `list_commands` bridge frame and the `list_commands` RPC command) so they can't drift
 * into leaking different amounts. Mirrors `toSkillSummaries` in `./skills`.
 */
export function toSlashCommandSummaries(commands: readonly FileSlashCommand[]): SlashCommandSummary[] {
	return commands.map(c => ({ name: c.name, description: c.description }));
}

const EMBEDDED_SLASH_COMMANDS = EMBEDDED_COMMAND_TEMPLATES;

function parseCommandTemplate(
	content: string,
	options: { source: string; level?: "off" | "warn" | "fatal" },
): { description: string; body: string } {
	const { frontmatter, body } = parseFrontmatter(content, options);
	const frontmatterDesc = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";

	// Get description from frontmatter or first non-empty line
	let description = frontmatterDesc;
	if (!description) {
		const firstLine = body.split("\n").find(line => line.trim());
		if (firstLine) {
			description = firstLine.slice(0, 60);
			if (firstLine.length > 60) description += "...";
		}
	}

	return { description, body };
}

export interface LoadSlashCommandsOptions {
	/** Working directory for project-local commands. Default: getProjectDir() */
	cwd?: string;
}

/**
 * Load all custom slash commands using the capability API.
 * Loads from all registered providers (builtin, user, project).
 */
export async function loadSlashCommands(options: LoadSlashCommandsOptions = {}): Promise<FileSlashCommand[]> {
	const result = await loadCapability<SlashCommand>(slashCommandCapability.id, { cwd: options.cwd });
	const shadowedByName = new Map<string, string[]>();
	for (const command of result.all) {
		if (!command._shadowed) continue;
		const sources = shadowedByName.get(command.name) ?? [];
		sources.push(`${command._source.providerName} (${command.level} prompt expansion)`);
		shadowedByName.set(command.name, sources);
	}

	const fileCommands: FileSlashCommand[] = result.items.map(cmd => {
		const { description, body } = parseCommandTemplate(cmd.content, {
			source: cmd.path ?? `slash-command:${cmd.name}`,
			level: cmd.level === "native" ? "fatal" : "warn",
		});

		// Format source label: "via ProviderName Level"
		const capitalizedLevel = cmd.level.charAt(0).toUpperCase() + cmd.level.slice(1);
		const sourceStr = `via ${cmd._source.providerName} ${capitalizedLevel}`;

		return {
			name: cmd.name,
			description,
			content: body,
			source: sourceStr,
			_source: { providerName: cmd._source.providerName, level: cmd.level, path: cmd._source.path },
			...(shadowedByName.has(cmd.name) ? { shadowedSources: shadowedByName.get(cmd.name) } : {}),
		};
	});

	const seenNames = new Set(fileCommands.map(cmd => cmd.name));
	for (const cmd of EMBEDDED_SLASH_COMMANDS) {
		const name = cmd.name.replace(/\.md$/, "");
		if (seenNames.has(name)) {
			const active = fileCommands.find(command => command.name === name);
			if (active) {
				active.shadowedSources = [...(active.shadowedSources ?? []), "xcsh bundled (native prompt expansion)"];
			}
			continue;
		}

		const { description, body } = parseCommandTemplate(cmd.content, {
			source: `embedded:${cmd.name}`,
			level: "fatal",
		});
		fileCommands.push({
			name,
			description,
			content: body,
			source: "bundled",
			_source: { providerName: "xcsh", level: "native", path: `embedded:${cmd.name}` },
		});
		seenNames.add(name);
	}

	return fileCommands;
}

/**
 * Expand a slash command if it matches a file-based command.
 * Returns the expanded content or the original text if not a slash command.
 */
export function expandSlashCommand(text: string, fileCommands: FileSlashCommand[]): string {
	if (!text.startsWith("/")) return text;

	const spaceIndex = text.indexOf(" ");
	const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
	const argsString = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

	const fileCommand = fileCommands.find(cmd => cmd.name === commandName);
	if (fileCommand) {
		const args = parseCommandArgs(argsString);
		const argsText = args.join(" ");
		const usesInlineArgPlaceholders = templateUsesInlineArgPlaceholders(fileCommand.content);
		const substituted = substituteArgs(fileCommand.content, args);
		const rendered = prompt.render(substituted, { args, ARGUMENTS: argsText, arguments: argsText });
		return appendInlineArgsFallback(rendered, argsText, usesInlineArgPlaceholders);
	}

	return text;
}
