import { APP_NAME, VERSION } from "@f5-sales-demo/pi-utils";
import {
	type CliConfig,
	findEntry,
	formatCommandHelp,
	formatRootHelp,
	loadAllCommands,
} from "@f5-sales-demo/pi-utils/cli";
import { BLINDFOLD_CLI_OPERATIONS } from "../commands/blindfold-args";
import { commands } from "./built-in-commands";

/** Resolve only registered built-ins and explicitly supported subcommands. */
export function builtInHelpPath(words: readonly string[]): string | undefined {
	if (words.length === 0) return "";
	const name = findEntry(commands, words[0])?.name;
	if (!name) return undefined;
	const tail = words.slice(1);
	if (tail.length === 0) return name;
	if (
		name === "models" &&
		tail.length === 1 &&
		["list", "login", "refresh", "apply", "remove", "audit"].includes(tail[0])
	)
		return `models/${tail[0]}`;
	if (name === "context" && tail.length === 1 && tail[0] === "validate") return "context/validate";
	if (name === "blindfold" && tail.length === 1 && BLINDFOLD_CLI_OPERATIONS.some(op => op === tail[0]))
		return `blindfold/${tail[0]}`;
	if (
		name === "request" &&
		tail[0] === "secrets" &&
		(tail.length === 1 ||
			(tail.length === 2 && ["get-public-key", "get-policy-document", "encrypt"].includes(tail[1])))
	)
		return [name, ...tail].join("/");
	return undefined;
}

export async function formatXcshRootHelp(config: CliConfig): Promise<string> {
	const { getExtraHelpText } = await import("./args");
	const extra = getExtraHelpText();
	return formatRootHelp(config) + (extra.trim() ? `\n${extra}\n` : "");
}

export async function getBuiltInHelp(words: readonly string[]): Promise<string> {
	const path = builtInHelpPath(words);
	if (path === undefined) throw new Error("Unknown built-in xcsh command. Read xcsh://cli/ for available commands.");
	if (!path) return formatXcshRootHelp(await loadAllCommands({ bin: APP_NAME, version: VERSION, commands, argv: [] }));
	const [name] = path.split("/");
	if (name === "blindfold" || name === "request") {
		const { formatBlindfoldHelp } = await import("../commands/blindfold-help");
		return formatBlindfoldHelp(path.split("/"), APP_NAME);
	}
	if (name === "models") {
		const { formatModelsHelp } = await import("../commands/models");
		return formatModelsHelp(APP_NAME, path.split("/")[1]);
	}
	if (path === "context/validate") {
		const { ContextValidateHelp } = await import("../commands/context");
		return formatCommandHelp(APP_NAME, "context validate", ContextValidateHelp);
	}
	return formatCommandHelp(APP_NAME, name, await findEntry(commands, name)!.load());
}
