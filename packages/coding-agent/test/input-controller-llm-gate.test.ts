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
		getExpandedText(): string;
		submit(): Promise<void> | undefined;
		addToHistory: ReturnType<typeof vi.fn>;
	} = {
		historyScope: { cwd: "/a" },
		setText(text: string) {
			editorText = text;
		},
		getText() {
			return editorText;
		},
		getExpandedText() {
			return editorText;
		},
		submit() {
			return this.onSubmit?.(editorText);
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

	it("sends natural-language Support questions through the chat input", async () => {
		const { ctx, editor, spies } = createContext({ hasProvider: true });
		const showHookCustom = vi.fn();
		Object.assign(ctx, { showHookCustom });
		new InputController(ctx).setupEditorSubmitHandler();

		await editor.onSubmit?.("Are there any open tickets?");

		expect(spies.onInputCallback).toHaveBeenCalledTimes(1);
		expect(showHookCustom).not.toHaveBeenCalled();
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

it.each([
	["/models", "Unknown slash command"],
	["/STATUS", "Unknown slash command"],
	["/bg", "Unknown slash command"],
	["/autoresearch", "Unknown slash command"],
	["/autoresearch clear", "Unknown slash command"],
	["/autoresearch optimize startup", "Unknown slash command"],
	["/experiment", "Unknown slash command"],
	["/experiment clear", "Unknown slash command"],
	["/quit", "Unknown slash command"],
	["/plugin setup demo", "Unknown slash command"],
	["/marketplace add demo", "Unknown slash command"],
	["/skill:unregistered", "Unknown slash command"],
	["/custom:unregistered", "Unknown slash command"],
	["/ssh rm demo", "Usage: /ssh"],
	["/plugins add demo", "Usage: /plugins"],
	["/plugins installed", "Usage: /plugins"],
	["/plugins marketplace rm demo", "Usage: /plugins marketplace"],
	["/browser hidden", "Usage: /browser"],
	["/browser headful", "Usage: /browser"],
	["/memory reset", "Usage: /memory"],
	["/memory rebuild", "Usage: /memory"],
	["/context env add PASSWORD=SYNTHETIC_SECRET", "Usage: /context env"],
	["/context env list PASSWORD=SYNTHETIC_SECRET", "Usage: /context env"],
	["/context env set invalid PASSWORD=SYNTHETIC_SECRET", "Usage: /context env"],
	["/context env PASSWORD=SYNTHETIC_SECRET", "Usage: /context env"],
	["/context PASSWORD=SYNTHETIC_SECRET", "Usage: /context"],
	["/context add PASSWORD=SYNTHETIC_SECRET", "Usage: /context"],
	["/context activate PASSWORD=SYNTHETIC_SECRET", "Usage: /context activate"],
	["/context create URL SYNTHETIC_SECRET", "Usage: /context create"],
	["/context demo", "Usage: /context"],
])("rejects %s locally on submit and follow-up", async (input, warning) => {
	const { ctx, editor, spies } = createContext({ hasProvider: true });
	const emitInput = vi.fn();
	const recordSlashCommand = vi.fn();
	Object.assign(ctx.session, { isStreaming: true, extensionRunner: { hasHandlers: () => true, emitInput } });
	Object.assign(ctx, { historyStorage: { recordSlashCommand } });
	const controller = new InputController(ctx);
	controller.setupEditorSubmitHandler();
	await editor.onSubmit?.(input);
	expect(spies.showWarning).toHaveBeenLastCalledWith(expect.stringContaining(warning));
	editor.setText(input);
	await controller.handleFollowUp();
	expect(spies.showWarning).toHaveBeenCalledTimes(2);
	expect(spies.showWarning).toHaveBeenLastCalledWith(expect.stringContaining(warning));
	expect(spies.showWarning).not.toHaveBeenCalledWith(expect.stringContaining("SYNTHETIC_SECRET"));
	expect(emitInput).not.toHaveBeenCalled();
	expect(spies.onInputCallback).not.toHaveBeenCalled();
	expect(spies.prompt).not.toHaveBeenCalled();
	expect(recordSlashCommand).not.toHaveBeenCalled();
	expect(editor.addToHistory).not.toHaveBeenCalled();
});

it.each(["/models argument", "/example:custom", "/file-command value", "/tmp", "/tmp/example.txt", "/new-file.txt"])(
	"keeps registered commands and absolute paths eligible for their existing dispatch: %s",
	async input => {
		const { ctx, editor, spies } = createContext({ hasProvider: true });
		Object.assign(ctx.session, {
			extensionRunner: {
				getCommand: (name: string) => ["models", "example:custom"].includes(name),
				hasHandlers: () => false,
			},
		});
		Object.assign(ctx, { fileSlashCommands: new Set(["file-command"]) });
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		await editor.onSubmit?.(input);
		expect(spies.onInputCallback).toHaveBeenCalledWith(expect.objectContaining({ text: input }));

		Object.assign(ctx.session, { isStreaming: true });
		editor.setText(input);
		await controller.handleFollowUp();
		expect(spies.prompt).toHaveBeenCalledWith(input, { streamingBehavior: "followUp" });
		expect(spies.showWarning).not.toHaveBeenCalled();
	},
);

it("expands a registered skill locally", async () => {
	const directory = TempDir.createSync("@xcsh-skill-command-");
	try {
		const skill = path.join(directory.path(), "SKILL.md");
		await Bun.write(skill, "Synthetic skill content");
		const { ctx, editor, spies } = createContext({ hasProvider: true });
		const promptCustomMessage = vi.fn();
		Object.assign(ctx, { skillCommands: new Map([["skill:fixture", skill]]) });
		Object.assign(ctx.session, { promptCustomMessage });
		new InputController(ctx).setupEditorSubmitHandler();
		await editor.onSubmit?.("/skill:fixture fixture argument");
		expect(promptCustomMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				content: expect.stringContaining("Synthetic skill content"),
				details: expect.objectContaining({ name: "fixture", args: "fixture argument" }),
			}),
			{ streamingBehavior: "followUp" },
		);
		expect(spies.onInputCallback).not.toHaveBeenCalled();
	} finally {
		directory.removeSync();
	}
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
	const handleModelCommand = vi.fn();
	Object.assign(ctx, { historyStorage: { recordSlashCommand }, handleModelCommand });
	new InputController(ctx).setupEditorSubmitHandler();
	await editor.onSubmit?.("/MODEL");
	expect(handleModelCommand).toHaveBeenCalledWith("");
	expect(recordSlashCommand.mock.calls).toEqual([["model"]]);
});

it("keeps a built-in name reserved when an extension or template shares it", async () => {
	const { ctx, editor, spies } = createContext({ hasProvider: true });
	const emitInput = vi.fn();
	const handleModelCommand = vi.fn();
	Object.assign(ctx, { handleModelCommand });
	Object.assign(ctx.session, { extensionRunner: { hasHandlers: () => true, emitInput } });
	const controller = new InputController(ctx);
	controller.setupEditorSubmitHandler();
	await editor.onSubmit?.("/MODEL extra");
	expect(handleModelCommand).toHaveBeenCalledWith("extra");
	expect(emitInput).not.toHaveBeenCalled();
	expect(spies.onInputCallback).not.toHaveBeenCalled();
});
