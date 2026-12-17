import { type ParseArgsConfig, parseArgs } from "node:util";
import type { AutocompleteItem } from "@f5-sales-demo/pi-tui";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { parseCommandArgs } from "../utils/command-args";
import upstream from "./upstream-endpoints.generated.json";

const string = Type.String({ minLength: 1, maxLength: 4096, pattern: "^[^\\u0000-\\u001f\\u007f]+$" });
const filters = Type.Optional(Type.Array(string, { maxItems: 256 }));
const output = {
	output: Type.Optional(string),
	format: Type.Optional(Type.Union([Type.Literal("json"), Type.Literal("yaml")])),
	dryRun: Type.Optional(Type.Boolean()),
};
const dependencies = { includeDependencies: Type.Optional(Type.Boolean()) };
const closed = { additionalProperties: false };
export const backupRequestSchema = Type.Union([
	Type.Object({ mode: Type.Literal("full"), ...output }, closed),
	Type.Object(
		{
			mode: Type.Literal("partial"),
			namespaces: filters,
			kinds: filters,
			excludeNamespaces: filters,
			excludeKinds: filters,
			...output,
			...dependencies,
		},
		closed,
	),
	Type.Object(
		{
			mode: Type.Literal("resource"),
			kind: string,
			name: string,
			namespace: Type.Optional(string),
			...output,
			...dependencies,
		},
		closed,
	),
	Type.Object({ mode: Type.Literal("verify"), directory: string }, closed),
]);

export type BackupRequest = Static<typeof backupRequestSchema>;
export type CaptureRequest = Exclude<BackupRequest, { mode: "verify" }>;

export const backupSubcommands = [
	{
		name: "full",
		description: "Capture eligible tenant configuration",
		usage: "--output <directory> [--format json|yaml] [--dry-run]",
	},
	{
		name: "partial",
		description: "Capture a filtered selection",
		usage: "[--namespace NAME] [--kind KIND] [--exclude-namespace NAME] [--exclude-kind KIND] [--include-dependencies] --output <directory> [--format json|yaml] [--dry-run]",
	},
	{
		name: "resource",
		description: "Capture one object",
		usage: "<kind> <name> [--namespace NAME] [--include-dependencies] --output <directory> [--format json|yaml] [--dry-run]",
	},
	{ name: "verify", description: "Verify a backup directory offline", usage: "<directory>" },
];

export function checkBackupRequest(input: unknown): BackupRequest {
	if (!Value.Check(backupRequestSchema, input)) throw new Error("Invalid /backup arguments. See /backup help.");
	if (input.mode !== "verify" && !input.dryRun && !input.output)
		throw new Error("Capture requires --output <directory> or --dry-run.");
	if (
		input.mode === "partial" &&
		![input.namespaces, input.kinds, input.excludeNamespaces, input.excludeKinds].some(v => v?.length)
	)
		throw new Error("Partial capture requires at least one namespace or kind filter.");
	return input;
}

const captureOptions = {
	output: { type: "string" },
	format: { type: "string" },
	"dry-run": { type: "boolean" },
} as const;
const partialOptions = {
	namespace: { type: "string", multiple: true },
	kind: { type: "string", multiple: true },
	"exclude-namespace": { type: "string", multiple: true },
	"exclude-kind": { type: "string", multiple: true },
} as const;

export function parseBackupCommand(args: string): BackupRequest {
	if (!/^(?:[^"']|"[^"]*"|'[^']*')*$/.test(args)) throw new Error("Unclosed quote in /backup arguments.");
	const argv = parseCommandArgs(args);
	const mode = argv.shift();
	const options = { ...captureOptions, "include-dependencies": { type: "boolean" } } as const;
	const selectedOptions: ParseArgsConfig["options"] =
		mode === "partial"
			? { ...options, ...partialOptions }
			: mode === "resource"
				? { ...options, namespace: { type: "string" } }
				: mode === "full"
					? captureOptions
					: {};
	const { values, positionals } = parseArgs({ args: argv, options: selectedOptions, allowPositionals: true });
	if (mode === "verify" && positionals.length === 1) return checkBackupRequest({ mode, directory: positionals[0] });
	const capture = { mode, output: values.output, format: values.format, dryRun: values["dry-run"] };
	if (mode === "full" && positionals.length === 0) return checkBackupRequest(capture);
	const includeDependencies = values["include-dependencies"];
	if (mode === "partial" && positionals.length === 0)
		return checkBackupRequest({
			...capture,
			includeDependencies,
			namespaces: values.namespace,
			kinds: values.kind,
			excludeNamespaces: values["exclude-namespace"],
			excludeKinds: values["exclude-kind"],
		});
	if (mode === "resource" && positionals.length === 2)
		return checkBackupRequest({
			...capture,
			includeDependencies,
			kind: positionals[0],
			name: positionals[1],
			namespace: values.namespace,
		});
	throw new Error("Use /backup full, partial, resource, or verify. See /backup help.");
}

export function completeBackupArguments(prefix: string): AutocompleteItem[] | null {
	const words = prefix.split(/\s+/);
	const current = words.pop() ?? "";
	const stem = prefix.slice(0, prefix.length - current.length);
	const mode = words[0];
	const previous = words.at(-1);
	const kinds = [
		...Object.keys(upstream.resources),
		"tenant_settings",
		"identity_settings",
		"active_alert_policies",
		"active_network_policies",
		"active_service_policies",
	].sort();
	let options: string[] = [];
	if (!mode) options = [...backupSubcommands.map(command => command.name), "help"];
	else if ((mode === "resource" && words.length === 1) || previous === "--kind" || previous === "--exclude-kind")
		options = kinds;
	else if (previous === "--format") options = ["json", "yaml"];
	else if (mode === "full" || mode === "partial" || mode === "resource") {
		options = Object.keys(captureOptions).map(key => `--${key}`);
		if (mode !== "full") options.push("--include-dependencies", "--namespace");
		if (mode === "partial") options.push("--kind", "--exclude-namespace", "--exclude-kind");
	}
	const matches = options.filter(value => value.startsWith(current)).slice(0, 30);
	return matches.length ? matches.map(label => ({ value: `${stem + label} `, label })) : null;
}
