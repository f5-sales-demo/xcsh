import { expect, test, vi } from "bun:test";
import { getBuiltinSlashCommandDiscoveryCandidates } from "../../src/extensibility/slash-commands";
import type { InteractiveModeContext } from "../../src/modes/types";
import { executeBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";

test("Chrome diagnostics completion follows extension state and typed commands show setup status", async () => {
	const handler = vi.fn(async () => {});
	let enabled = false;
	const commandContext = {};
	const showStatus = vi.fn();
	const ctx = {
		editor: { setText() {} },
		session: {
			extensionRunner: {
				getCommand: (name: string) => (enabled && name === "chrome-diagnostics" ? { handler } : undefined),
				createCommandContext: () => commandContext,
			},
		},
		showStatus,
	} as unknown as InteractiveModeContext;
	const completion = getBuiltinSlashCommandDiscoveryCandidates(undefined, undefined, undefined, () => enabled).find(
		entry => entry.name === "chrome",
	)?.getArgumentCompletions;
	expect(completion?.("diag")).toBeNull();
	const runtime = { ctx, handleBackgroundCommand() {} };
	expect(await executeBuiltinSlashCommand("/chrome diagnostics status", runtime)).toBe(true);
	expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("Install or enable the Chrome Marketplace plugin"));
	expect(handler).not.toHaveBeenCalled();
	enabled = true;
	expect(completion?.("diag")).toMatchObject([{ label: "diagnostics" }]);
	expect(await executeBuiltinSlashCommand("/chrome diagnostics status", runtime)).toBe(true);
	expect(handler).toHaveBeenCalledWith("status", commandContext);
	enabled = false;
	expect(completion?.("diag")).toBeNull();
	expect(completion?.("stat")).toMatchObject([{ label: "status" }]);
});
