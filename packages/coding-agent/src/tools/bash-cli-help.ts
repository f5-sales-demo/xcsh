import { builtInHelpPath } from "../cli/built-in-help";
import { lexShellCommand } from "./shell-lex";

/** Recognize literal help requests without running any part of the compound shell command. */
export function findXcshHelpRoutes(command: string): string[] {
	const lexed = lexShellCommand(command);
	if (lexed.unterminated) return [];
	const routes = new Set<string>();
	for (const part of lexed.commands) {
		if (part.name !== "xcsh") continue;
		const operands = part.words.slice(part.operandStart).filter(word => !word.redirect);
		const help = operands.findIndex(word => word.literal && ["--", "-h", "--help"].includes(word.text));
		if (help < 0 || operands[help].text === "--") continue;
		const prefix = operands.slice(0, help);
		if (!prefix.every(word => word.literal)) continue;
		const path = builtInHelpPath(prefix.map(word => word.text));
		if (path !== undefined) routes.add(`xcsh://cli/${path}`);
	}
	return [...routes];
}
