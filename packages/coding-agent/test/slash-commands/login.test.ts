import { expect, it } from "bun:test";
import { registerLocales } from "@f5-sales-demo/pi-utils";
import { locales } from "../../src/locales/index";
import type { InteractiveModeContext } from "../../src/modes/types";
import {
	executeBuiltinSlashCommand,
	getBuiltinSlashCommandInventory,
	isBuiltinSlashCommand,
} from "../../src/slash-commands/builtin-registry";

registerLocales(locales);

it("exposes model setup and logout without a login slash command", async () => {
	const runtime = { ctx: {} as InteractiveModeContext, handleBackgroundCommand: () => {} };
	expect(isBuiltinSlashCommand("/model")).toBe(true);
	expect(isBuiltinSlashCommand("/logout")).toBe(true);
	expect(isBuiltinSlashCommand("/login")).toBe(false);
	expect(getBuiltinSlashCommandInventory().some(command => command.name === "login")).toBe(false);
	expect(await executeBuiltinSlashCommand("/login openai-codex", runtime)).toBe(false);
});
