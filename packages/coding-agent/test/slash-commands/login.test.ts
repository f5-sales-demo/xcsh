import { expect, it } from "bun:test";
import { registerLocales } from "@f5-sales-demo/pi-utils";
import { commands } from "../../src/cli/built-in-commands";
import { builtInHelpPath } from "../../src/cli/built-in-help";
import { flagSpec } from "../../src/cli/flag-spec";
import { locales } from "../../src/locales/index";
import type { InteractiveModeContext } from "../../src/modes/types";
import {
	BUILTIN_SLASH_COMMAND_DEFS,
	completeSubcommands,
	executeBuiltinSlashCommand,
	isBuiltinSlashCommand,
} from "../../src/slash-commands/builtin-registry";

registerLocales(locales);

it("dispatches provider management through /model and removes the standalone spellings", async () => {
	const seen: string[] = [];
	const runtime = {
		ctx: {
			editor: { setText() {} },
			handleModelCommand: async (args: string) => {
				seen.push(args);
			},
		} as unknown as InteractiveModeContext,
		handleBackgroundCommand: () => {},
	};
	expect(await executeBuiltinSlashCommand("/model", runtime)).toBe(true);
	expect(await executeBuiltinSlashCommand("/model login openai --device-auth", runtime)).toBe(true);
	expect(seen).toEqual(["", "login openai --device-auth"]);
	for (const name of ["login", "logout"]) {
		expect(isBuiltinSlashCommand(`/${name}`)).toBe(false);
		expect(await executeBuiltinSlashCommand(`/${name} openai`, runtime)).toBe(false);
		expect(commands.some(command => command.name === name)).toBe(false);
		expect(builtInHelpPath([name])).toBeUndefined();
		expect(flagSpec(name)).toBeUndefined();
	}
});

it("completes model actions, registered families, providers, and provider options", () => {
	const model = BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "model")!;
	const values = (text: string) => completeSubcommands(model.subcommands!, text)?.map(item => item.value);
	expect(values("")).toEqual(["list ", "login ", "refresh ", "apply ", "remove "]);
	expect(values("login op")).toEqual(["login openai"]);
	expect(values("login openai --d")).toEqual(["login openai --device-auth"]);
	expect(values("apply google")).toEqual(["apply google-vertex/gemini"]);
	expect(values("remove litellm --c")).toEqual(["remove litellm --confirm"]);
});
