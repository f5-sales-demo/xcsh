import { afterEach, expect, test, vi } from "bun:test";
import { Container, Loader } from "@f5-sales-demo/pi-tui";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { ReadToolGroupComponent } from "../src/modes/components/read-tool-group";
import { EventController } from "../src/modes/controllers/event-controller";
import { getThemeByName, setThemeInstance } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";

afterEach(() => {
	_resetSettingsForTest();
	vi.restoreAllMocks();
});

test("terminal recovery failures without a stream component are shown once", async () => {
	const add = vi.fn();
	const controller = new EventController({
		isInitialized: true,
		session: { thinkingLevel: "off" },
		statusLine: { invalidate: vi.fn() },
		updateEditorTopBorder: vi.fn(),
		ui: { requestRender: vi.fn() },
		addMessageToChat: add,
	} as unknown as InteractiveModeContext);
	const message = {
		role: "assistant",
		content: [],
		stopReason: "error",
		recoveryId: "same-sampling",
		errorMessage: "Provider credentials unavailable",
		timestamp: 1,
	} as unknown as import("@f5-sales-demo/pi-ai").AssistantMessage;
	try {
		await controller.handleEvent({ type: "message_end", message });
		await controller.handleEvent({ type: "message_end", message });
		expect(add).toHaveBeenCalledTimes(1);
	} finally {
		controller.dispose();
	}
});

test("discarding a provisional read preserves the confirmed read result", async () => {
	await Settings.init({ inMemory: true });
	setThemeInstance((await getThemeByName("xcsh-dark"))!);
	const group = new ReadToolGroupComponent();
	group.updateArgs({ path: "confirmed.txt" }, "confirmed");
	group.updateArgs({ path: "unfinished.txt" }, "unfinished");
	group.updateResult({ content: [{ type: "text", text: "Confirmed" }] }, false, "confirmed");
	group.removeCall("unfinished");
	expect(group.isEmpty).toBe(false);
	expect(group.hasPending).toBe(false);
	expect(Bun.stripANSI(group.render(100).join("\n"))).not.toContain("unfinished.txt");
});

test("unset retry settings match Codex and explicit existing settings survive", async () => {
	_resetSettingsForTest();
	const defaults = await Settings.init({ inMemory: true });
	expect(defaults.getGroup("retry")).toMatchObject({
		enabled: true,
		maxRetries: 5,
		requestMaxRetries: 4,
		baseDelayMs: 200,
		unboundedConnectionRetries: true,
	});
	_resetSettingsForTest();
	const explicit = await Settings.init({
		inMemory: true,
		overrides: { "retry.enabled": false, "retry.maxRetries": 3, "retry.baseDelayMs": 2000 },
	});
	expect(explicit.getGroup("retry")).toMatchObject({ enabled: false, maxRetries: 3, baseDelayMs: 2000 });
});

test("reconnection updates one working status and restores the previous header without changing draft or binding", async () => {
	const ui = { requestRender: vi.fn() };
	const loader = new Loader(
		ui as never,
		text => text,
		text => text,
		"Inspecting confirmed work",
	);
	const editor = { onEscape: vi.fn(), draft: "Unsubmitted draft" };
	const warning = vi.fn();
	const error = vi.fn();
	const context = {
		updateEditorTopBorder: vi.fn(),
		statusLine: { invalidate: vi.fn() },
		isInitialized: true,
		session: { thinkingLevel: "off" },
		ui,
		loadingAnimation: loader,
		editor,
		ensureLoadingAnimation: vi.fn(),
		setWorkingMessage: (text?: string) => loader.setMessage(text ?? "Working"),
		showWarning: warning,
		showError: error,
		statusContainer: new Container(),
		pendingTools: new Map(),
	} as unknown as InteractiveModeContext;
	const controller = new EventController(context);
	const binding = editor.onEscape;
	try {
		for (let attempt = 1; attempt <= 105; attempt++)
			await controller.handleEvent({
				type: "recovery_status",
				status: { id: "same-sampling", phase: "waiting", layer: "connection", attempt },
			});
		expect(loader.getMessage()).toBe("Reconnecting... waiting for network");
		expect(error).not.toHaveBeenCalled();
		expect(editor.onEscape).toBe(binding);
		expect(editor.draft).toBe("Unsubmitted draft");
		await controller.handleEvent({
			type: "recovery_status",
			status: { id: "same-sampling", phase: "resumed", layer: "connection", attempt: 105 },
		});
		expect(loader.getMessage()).toBe("Inspecting confirmed work");
		await controller.handleEvent({
			type: "auto_retry_end",
			recoveryId: "same-sampling",
			success: false,
			attempt: 5,
			finalError: "exhausted",
		});
		expect(error).not.toHaveBeenCalled();
	} finally {
		loader.stop();
		controller.dispose();
	}
});

test("bounded status includes concise details and fallback warning is emitted once", async () => {
	const warning = vi.fn();
	const header = vi.fn();
	const controller = new EventController({
		updateEditorTopBorder: vi.fn(),
		statusLine: { invalidate: vi.fn() },
		isInitialized: true,
		session: { thinkingLevel: "off" },
		ensureLoadingAnimation: vi.fn(),
		setWorkingMessage: header,
		showWarning: warning,
		ui: { requestRender: vi.fn() },
	} as unknown as InteractiveModeContext);
	try {
		await controller.handleEvent({
			type: "recovery_status",
			status: {
				id: "bounded",
				phase: "waiting",
				layer: "stream",
				attempt: 2,
				limit: 5,
				reason: "Response stream interrupted",
			},
		});
		expect(header).toHaveBeenLastCalledWith("Reconnecting... 2/5 — Response stream interrupted");
		for (let i = 0; i < 2; i++)
			await controller.handleEvent({
				type: "recovery_status",
				status: {
					id: "bounded",
					phase: "fallback",
					layer: "stream",
					attempt: 2,
					reason: "Falling back from WebSockets to HTTPS transport.",
				},
			});
		expect(warning).toHaveBeenCalledTimes(1);
	} finally {
		controller.dispose();
	}
});
