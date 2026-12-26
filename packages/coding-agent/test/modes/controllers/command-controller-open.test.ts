import { beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import { registerLocales } from "@f5-sales-demo/pi-utils";
import { locales } from "../../../src/locales";
import { CommandController } from "../../../src/modes/controllers/command-controller";
import { setTheme } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";

registerLocales(locales);
beforeAll(async () => setTheme("xcsh-dark"));

function user(content: string): AgentMessage {
	return { role: "user", content, timestamp: 1 };
}

function harness(messages: AgentMessage[]) {
	let currentMessages = messages;
	const showError = vi.fn();
	const showWarning = vi.fn();
	const showStatus = vi.fn();
	const showHookCustom = vi.fn(() => {
		throw new Error("Browser navigation must use no review overlay");
	});
	const session = {
		get messages() {
			return currentMessages;
		},
	};
	const ctx = {
		session,
		sessionManager: { getSessionId: () => "open-session" },
		showError,
		showWarning,
		showStatus,
		showHookCustom,
	} as unknown as InteractiveModeContext;
	const controller = new CommandController(ctx);
	return {
		controller,
		showError,
		showWarning,
		showStatus,
		showHookCustom,
		setMessages: (next: AgentMessage[]) => {
			currentMessages = next;
		},
	};
}

describe("CommandController /open", () => {
	it("rejects arguments without invoking the opener", async () => {
		const state = harness([user("https://example.test/latest")]);
		const opener = vi.spyOn(state.controller, "openHttpUrl");
		await state.controller.handleOpenCommand("/tmp/file");
		expect(opener).not.toHaveBeenCalled();
		expect(state.showError).toHaveBeenCalledWith("Usage: /open");
	});

	it("opens only the latest transcript HTTP(S) link directly", async () => {
		const state = harness([
			user("[file](file:///tmp/no) [old](https://example.test/old)"),
			user("javascript:alert(1) then https://example.test/latest"),
		]);
		const opener = vi.spyOn(state.controller, "openHttpUrl").mockResolvedValue({ ok: true });
		await state.controller.handleOpenCommand("");
		expect(opener).toHaveBeenCalledTimes(1);
		expect(opener).toHaveBeenCalledWith("https://example.test/latest");
		expect(state.showStatus).toHaveBeenCalledWith("Opened latest transcript link.");
		expect(state.showHookCustom).not.toHaveBeenCalled();
	});

	it("ignores duplicate commands while the first launch is pending", async () => {
		const state = harness([user("https://example.test/first")]);
		const result = Promise.withResolvers<{ ok: true }>();
		const opener = vi.spyOn(state.controller, "openHttpUrl").mockReturnValue(result.promise);
		const pending = state.controller.handleOpenCommand("");
		state.setMessages([user("https://example.test/second")]);
		await state.controller.handleOpenCommand("");
		expect(opener).toHaveBeenCalledTimes(1);
		expect(opener).toHaveBeenCalledWith("https://example.test/first");
		expect(state.showWarning).toHaveBeenCalledWith("Another link launch is already active.");
		result.resolve({ ok: true });
		await pending;
		await state.controller.handleOpenCommand("");
		expect(opener).toHaveBeenNthCalledWith(2, "https://example.test/second");
	});

	it("reports launcher failure inline and accepts a fresh command", async () => {
		const state = harness([user("https://example.test/retry")]);
		const opener = vi
			.spyOn(state.controller, "openHttpUrl")
			.mockResolvedValueOnce({ ok: false, error: "Synthetic launcher failure" })
			.mockResolvedValueOnce({ ok: true });
		await state.controller.handleOpenCommand("");
		expect(state.showError).toHaveBeenCalledWith("Could not open link: Synthetic launcher failure");
		expect(state.showStatus).not.toHaveBeenCalled();
		await state.controller.handleOpenCommand("");
		expect(opener).toHaveBeenCalledTimes(2);
		expect(opener).toHaveBeenNthCalledWith(2, "https://example.test/retry");
		expect(state.showStatus).toHaveBeenCalledTimes(1);
		expect(state.showHookCustom).not.toHaveBeenCalled();
	});

	it("opens a painted browser link directly", async () => {
		const state = harness([]);
		const opener = vi.spyOn(state.controller, "openHttpUrl").mockResolvedValue({ ok: true });
		await state.controller.handlePaintedLink("https://example.test/painted");
		expect(opener).toHaveBeenCalledWith("https://example.test/painted");
		expect(state.showHookCustom).not.toHaveBeenCalled();
	});

	it("keeps arbitrary non-HTTP links closed", async () => {
		const state = harness([user("[file](file:///tmp/no) [script](javascript:alert(1))")]);
		const opener = vi.spyOn(state.controller, "openHttpUrl");
		await state.controller.handleOpenCommand();
		expect(opener).not.toHaveBeenCalled();
		expect(state.showWarning).toHaveBeenCalledWith("No HTTP(S) link found in the transcript.");
	});
});
