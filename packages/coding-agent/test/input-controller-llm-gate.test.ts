import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { registerLocales, TempDir } from "@f5-sales-demo/pi-utils";
import { locales } from "../src/locales";
import { InputController } from "../src/modes/controllers/input-controller";
import type { InteractiveModeContext } from "../src/modes/types";

registerLocales(locales);

function createContext(opts: { hasProvider: boolean; block?: string }) {
	let editorText = "";
	const showWarning = vi.fn();
	const prompt = vi.fn();
	const endAIAssistantCarryover = vi.fn();
	const onInputCallback = vi.fn();
	const handleBashCommand = vi.fn(async () => {});
	const hasActiveLlmProvider = vi.fn(() => opts.hasProvider);
	const editor: {
		onSubmit?: (text: string) => Promise<void>;
		historyScope: { cwd: string };
		setText(text: string): void;
		getText(): string;
		addToHistory: ReturnType<typeof vi.fn>;
	} = {
		historyScope: { cwd: "/a" },
		setText(text: string) {
			editorText = text;
		},
		getText() {
			return editorText;
		},
		addToHistory: vi.fn(),
	};
	const ctx = {
		editor,
		ui: { requestRender: vi.fn() },
		session: {
			isStreaming: false,
			isCompacting: false,
			isBashRunning: false,
			isPythonRunning: false,
			queuedMessageCount: 0,
			messages: [],
			extensionRunner: undefined,
			prompt,
			endAIAssistantCarryover,
		},
		sessionManager: { getSessionName: () => "existing session" },
		pendingImages: [],
		isBashMode: false,
		isPythonMode: false,
		onInputCallback,
		hasActiveLlmProvider,
		getModelPromptBlock: () =>
			opts.block ?? (opts.hasProvider ? undefined : "Connect a model provider with /login, then submit again."),
		showWarning,
		handleBashCommand,
		flushPendingBashComponents: vi.fn(),
		startPendingSubmission: vi.fn((input: { text: string }) => ({
			text: input.text,
			images: undefined,
			cancelled: false,
			started: false,
		})),
		updatePendingMessagesDisplay: vi.fn(),
		updateEditorBorderColor: vi.fn(),
	} as unknown as InteractiveModeContext;
	return {
		ctx,
		editor,
		spies: { showWarning, endAIAssistantCarryover, prompt, onInputCallback, handleBashCommand, hasActiveLlmProvider },
	};
}

describe("InputController LLM readiness gate", () => {
	it("preserves natural-language input and reuses the model hint", async () => {
		const { ctx, editor, spies } = createContext({ hasProvider: false });
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		editor.setText("hello there");
		await editor.onSubmit?.("hello there");

		expect(spies.showWarning).not.toHaveBeenCalled();
		expect(spies.endAIAssistantCarryover).toHaveBeenCalledTimes(1);
		expect(spies.onInputCallback).not.toHaveBeenCalled();
		expect(spies.prompt).not.toHaveBeenCalled();
		// Input is preserved so the user doesn't lose their message.
		expect(editor.getText()).toBe("hello there");
	});

	it.each([
		"Choose a model with /model, then submit again.",
		"Checking for available models. Submit again when discovery finishes.",
	])("preserves the draft and shows the model readiness message %s", async block => {
		const { ctx, editor, spies } = createContext({ hasProvider: true, block });
		new InputController(ctx).setupEditorSubmitHandler();
		await editor.onSubmit?.("  first line\nsecond line  ");
		expect(editor.getText()).toBe("  first line\nsecond line  ");
		expect(spies.showWarning).not.toHaveBeenCalled();
		expect(ctx.ui.requestRender).toHaveBeenCalled();
		expect(spies.onInputCallback).not.toHaveBeenCalled();
	});

	it("admits a Support list before checking model readiness", async () => {
		const { ctx, editor, spies } = createContext({ hasProvider: false });
		const modelGate = vi.fn(() => "Choose a model");
		const tryInteractiveSupportList = vi.fn(async () => true);
		Object.assign(ctx.session, { tryInteractiveSupportList });
		ctx.getModelPromptBlock = modelGate;
		new InputController(ctx).setupEditorSubmitHandler();

		const prompt = "Show me the most recent support cases.";
		await editor.onSubmit?.(prompt);

		expect(tryInteractiveSupportList).toHaveBeenCalledWith(prompt, prompt, expect.any(Function));
		expect(modelGate).not.toHaveBeenCalled();
		expect(spies.onInputCallback).not.toHaveBeenCalled();
	});

	it("applies family admission to Assistant questions", async () => {
		const { ctx, editor, spies } = createContext({ hasProvider: false });
		const emitInput = vi.fn();
		Object.assign(ctx.session, { extensionRunner: { hasHandlers: () => true, emitInput } });
		new InputController(ctx).setupEditorSubmitHandler();

		await editor.onSubmit?.("Ask the F5 XC AI Assistant: How do I investigate HTTP request logs?");

		expect(spies.onInputCallback).not.toHaveBeenCalled();
		expect(spies.showWarning).not.toHaveBeenCalled();
		expect(emitInput).not.toHaveBeenCalled();
	});

	it("allows natural-language input when a provider is configured", async () => {
		const { ctx, editor, spies } = createContext({ hasProvider: true });
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		editor.setText("hello there");
		await editor.onSubmit?.("hello there");

		expect(spies.showWarning).not.toHaveBeenCalled();
		expect(spies.onInputCallback).toHaveBeenCalledTimes(1);
	});

	it("captures the workspace before waiting on submission processing", async () => {
		const { ctx, editor } = createContext({ hasProvider: true });
		new InputController(ctx).setupEditorSubmitHandler();

		const submitted = editor.onSubmit?.("folder A prompt");
		editor.historyScope = { cwd: "/b" };
		await submitted;

		expect(editor.addToHistory).toHaveBeenCalledWith("folder A prompt", "/a");
	});

	it("does not gate bash commands even when no provider is configured", async () => {
		const { ctx, editor, spies } = createContext({ hasProvider: false });
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		editor.setText("!echo hi");
		await editor.onSubmit?.("!echo hi");

		expect(spies.handleBashCommand).toHaveBeenCalledWith("echo hi", false);
		expect(spies.showWarning).not.toHaveBeenCalled();
	});

	it("blocks a follow-up submission when no provider is configured", async () => {
		const { ctx, editor, spies } = createContext({ hasProvider: false });
		const controller = new InputController(ctx);

		editor.setText("follow up text");
		await controller.handleFollowUp();

		expect(spies.showWarning).not.toHaveBeenCalled();
		expect(spies.prompt).not.toHaveBeenCalled();
	});
});

it("keeps media local when the model is incompatible or a stream is active", async () => {
	const directory = TempDir.createSync("@xcsh-media-draft-");
	try {
		const file = path.join(directory.path(), "test audio.wav");
		await Bun.write(file, "fixture");
		const { ctx, editor, spies } = createContext({ hasProvider: true });
		const showStatus = vi.fn();
		const showError = vi.fn();
		Object.assign(ctx, { keybindings: { getKeys: () => [] }, showStatus, showError });
		Object.assign(ctx.sessionManager, { getCwd: () => directory.path(), getSessionId: () => "fixture" });
		Object.assign(editor, {
			setActionKeys: vi.fn(),
			clearCustomKeyHandlers: vi.fn(),
			insertText: (fragment: string) => editor.setText(editor.getText() + fragment),
		});
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		controller.setupEditorSubmitHandler();
		expect(ctx.editor.onPaste?.(JSON.stringify(file))).toBe(true);
		expect(showStatus).toHaveBeenCalledWith("Switch to GPT-6.3 Astra on the OpenAI API to attach WAV, MP3, or MP4.");
		expect(editor.getText()).toBe("");

		Object.assign(ctx.session, {
			model: {
				api: "openai-responses",
				provider: "openai",
				id: "gpt-6.3-astra",
				baseUrl: "https://api.openai.com/v1",
			},
			isStreaming: true,
		});
		editor.setText("Describe the attachment. ");
		expect(ctx.editor.onPaste?.(JSON.stringify(file))).toBe(true);
		const draft = editor.getText();
		expect(draft).toContain("[Audio #1: test audio.wav]");
		await editor.onSubmit?.(draft);
		expect(showError).toHaveBeenCalledWith("Send media attachments in a model message when the session is idle.");
		expect(editor.getText()).toBe(draft);
		expect(spies.onInputCallback).not.toHaveBeenCalled();
		expect(spies.prompt).not.toHaveBeenCalled();
	} finally {
		await directory.remove();
	}
});

const marketplaceRetirements = ["marketplace", "plugins"].flatMap(command =>
	["add", "remove", "rm", "update"].map(
		action => [`/${command} ${action} demo`, `/plugins marketplace ${action === "rm" ? "remove" : action}`] as const,
	),
);
const environmentRetirements = [
	...["set", "add"].map(action => [`/context ${action} PASSWORD=synthetic`, "/context env set KEY=VALUE"] as const),
	...["unset", "remove", "clear"].map(action => [`/context ${action} PASSWORD`, "/context env unset KEY"] as const),
	...["remove", "delete", "clear"].map(
		action => [`/context env ${action} PASSWORD`, "/context env unset KEY"] as const,
	),
];

it.each([
	["/models", "/model"],
	["/STATUS", "/extensions"],
	["/bg", "/background"],
	["/quit", "/exit"],
	["/plugin", "/plugins"],
	["/plugin setup demo", "/plugins setup"],
	["/marketplace", "/plugins"],
	...marketplaceRetirements,
	["/plugins marketplace rm demo", "/plugins marketplace remove"],
	["/plugins installed", "/plugins list"],
	["/browser hidden", "/browser headless"],
	["/browser show", "/browser visible"],
	["/browser headful", "/browser visible"],
	["/memory reset", "/memory clear"],
	["/memory rebuild", "/memory enqueue"],
	["/ssh rm demo", "/ssh remove"],
	...environmentRetirements,
	["/context env add PASSWORD=synthetic", "/context env set KEY=VALUE"],
	["/context PASSWORD=synthetic", "/context env set KEY=VALUE"],
	["/context env PASSWORD=synthetic", "/context env set KEY=VALUE"],
	["/context demo", "/context activate NAME"],
	["/export --copy", "/dump"],
	["/export clipboard", "/dump"],
	["/export copy", "/dump"],
])("routes retired syntax %s to local guidance for %s", async (input, replacement) => {
	const { ctx, editor, spies } = createContext({ hasProvider: true });
	const emitInput = vi.fn();
	const recordSlashCommand = vi.fn();
	Object.assign(ctx.session, { extensionRunner: { hasHandlers: () => true, emitInput } });
	Object.assign(ctx, { historyStorage: { recordSlashCommand } });
	const controller = new InputController(ctx);
	controller.setupEditorSubmitHandler();
	await editor.onSubmit?.(input);
	expect(spies.showWarning).toHaveBeenLastCalledWith(`Use ${replacement}.`);
	editor.setText(input);
	await controller.handleFollowUp();
	expect(spies.showWarning).toHaveBeenCalledTimes(2);
	expect(spies.showWarning).toHaveBeenLastCalledWith(`Use ${replacement}.`);
	expect(emitInput).not.toHaveBeenCalled();
	expect(spies.onInputCallback).not.toHaveBeenCalled();
	expect(spies.prompt).not.toHaveBeenCalled();
	expect(recordSlashCommand).not.toHaveBeenCalled();
	expect(editor.addToHistory).not.toHaveBeenCalled();
});

it("dispatches the previous-context shortcut locally without a provider", async () => {
	const { ContextCommandController } = await import("../src/modes/controllers/context-command-controller");
	const handle = vi.spyOn(ContextCommandController.prototype, "handle").mockResolvedValue(undefined);
	try {
		const { ctx, editor, spies } = createContext({ hasProvider: false });
		new InputController(ctx).setupEditorSubmitHandler();
		await editor.onSubmit?.("/context -");
		expect(handle).toHaveBeenCalledWith(expect.objectContaining({ name: "context", args: "-" }));
		expect(spies.showWarning).not.toHaveBeenCalled();
		expect(spies.prompt).not.toHaveBeenCalled();
	} finally {
		handle.mockRestore();
	}
});

it("records the canonical command name once when opening a picker", async () => {
	const { ctx, editor } = createContext({ hasProvider: true });
	const recordSlashCommand = vi.fn();
	const showModelSelector = vi.fn();
	Object.assign(ctx, { historyStorage: { recordSlashCommand }, showModelSelector });
	new InputController(ctx).setupEditorSubmitHandler();
	await editor.onSubmit?.("/MODEL");
	expect(showModelSelector).toHaveBeenCalledTimes(1);
	expect(recordSlashCommand.mock.calls).toEqual([["model"]]);
});

it("keeps a built-in name reserved when an extension or template shares it", async () => {
	const { ctx, editor, spies } = createContext({ hasProvider: true });
	const emitInput = vi.fn();
	Object.assign(ctx.session, { extensionRunner: { hasHandlers: () => true, emitInput } });
	const controller = new InputController(ctx);
	controller.setupEditorSubmitHandler();
	await editor.onSubmit?.("/MODEL extra");
	expect(spies.showWarning).toHaveBeenCalledWith("Use /model.");
	expect(emitInput).not.toHaveBeenCalled();
	expect(spies.onInputCallback).not.toHaveBeenCalled();
});
