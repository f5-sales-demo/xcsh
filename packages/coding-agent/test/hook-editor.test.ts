import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { setKeybindings, type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { setKittyProtocolActive } from "@f5-sales-demo/pi-tui/keys";
import { KeybindingsManager } from "../src/config/keybindings";
import { CustomEditor } from "../src/modes/components/custom-editor";
import { HookEditorComponent } from "../src/modes/components/hook-editor";
import { RequestUserInputComponent } from "../src/modes/components/request-user-input";
import { ExtensionUiController } from "../src/modes/controllers/extension-ui-controller";
import { getEditorTheme, getThemeByName, setThemeInstance } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { UserInteractions } from "../src/session/user-interactions";

beforeAll(async () => {
	const theme = await getThemeByName("xcsh-dark");
	if (!theme) {
		throw new Error("Failed to load dark theme for tests");
	}
	setThemeInstance(theme);
});

afterEach(() => {
	setKeybindings(KeybindingsManager.inMemory());
	setKittyProtocolActive(false);
	vi.restoreAllMocks();
});

function createTui(): TUI {
	return {
		requestRender: vi.fn(),
		setFocus: vi.fn(),
		start: vi.fn(),
		stop: vi.fn(),
		terminal: { columns: 120, rows: 24 },
	} as unknown as TUI;
}

function renderText(component: HookEditorComponent, width = 120): string {
	return Bun.stripANSI(component.render(width).join("\n"));
}

function renderLines(component: HookEditorComponent, width = 120): string[] {
	return Bun.stripANSI(component.render(width).join("\n")).split("\n");
}

type TestContext = InteractiveModeContext & {
	editorContainer: {
		children: unknown[];
		clear: () => void;
		addChild: (child: unknown) => void;
	};
};

function createControllerContext() {
	const notifyUserPrompt = vi.fn();
	const events = new Set<(event: any) => void>();
	const editor = new CustomEditor(getEditorTheme());
	editor.setText("draft");
	editor.focused = true;
	vi.spyOn(editor, "setText");
	const editorContainer = {
		children: [editor] as unknown[],
		clear() {
			this.children = [];
		},
		addChild(child: unknown) {
			this.children.push(child);
		},
	};
	const ui = {
		requestRender: vi.fn(),
		setFocus: vi.fn(),
		start: vi.fn(),
		stop: vi.fn(),
		terminal: { columns: 120, rows: 24 },
		showOverlay(component: unknown) {
			const previous = [...editorContainer.children];
			editorContainer.clear();
			editorContainer.addChild(component);
			let hidden = false;
			return {
				hide() {
					if (hidden) return;
					hidden = true;
					editorContainer.clear();
					for (const child of previous) editorContainer.addChild(child);
				},
			};
		},
	} as unknown as TestContext["ui"] & {
		setFocus: ReturnType<typeof vi.fn>;
		requestRender: ReturnType<typeof vi.fn>;
	};
	const ctx = {
		session: {
			userInteractions: new UserInteractions(),
			notifyUserPrompt,
			abort: vi.fn(),
			subscribe: (listener: (event: any) => void) => {
				events.add(listener);
				return () => events.delete(listener);
			},
		},
		editor,
		editorContainer,
		ui,
		keybindings: KeybindingsManager.inMemory(),
		statusLine: { setHookStatus: vi.fn() },
		handleDequeue: vi.fn(),
		hookEditor: undefined,
	} as unknown as TestContext;

	return {
		ctx,
		editor,
		editorContainer,
		notifyUserPrompt,
		ui,
		emit: (event: any) => {
			for (const listener of events) listener(event);
		},
	};
}

describe("HookEditorComponent default (hook) mode", () => {
	it("bounds long drafts at all supported sizes without losing their submitted text", () => {
		const text = Array.from({ length: 60 }, (_, index) => `Synthetic draft line ${index}`).join("\n");
		for (const [columns, rows] of [
			[60, 20],
			[80, 24],
			[100, 32],
			[140, 40],
		]) {
			const tui = createTui();
			Object.assign(tui.terminal, { columns, rows });
			const submitted = vi.fn();
			const component = new HookEditorComponent(tui, "Edit synthetic draft", text, submitted, vi.fn());
			const lines = component.render(columns);
			expect(lines.length).toBeLessThanOrEqual(rows);
			expect(lines.every(line => visibleWidth(line) <= Math.min(columns, 100))).toBe(true);
			component.handleInput("\x1b[13;5u");
			component.handleInput("\x1b[13;5u");
			expect(submitted).toHaveBeenCalledTimes(1);
			expect(submitted).toHaveBeenCalledWith(text);
		}
	});
	it("Escape returns from question details before closing and preserves the draft", () => {
		const cancelled = vi.fn();
		const submitted = vi.fn();
		const tui = createTui();
		Object.assign(tui.terminal, { rows: 20 });
		const component = new HookEditorComponent(
			tui,
			"Long synthetic question. ".repeat(40),
			"draft",
			submitted,
			cancelled,
		);
		component.render(60);
		component.handleInput("\t");
		component.handleInput("\x1b[6~");
		component.handleInput("\x1b");
		expect(cancelled).not.toHaveBeenCalled();
		component.handleInput("\x1b[13;5u");
		expect(submitted).toHaveBeenCalledWith("draft");
	});
	it("inserts a newline on Enter instead of submitting immediately", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = new HookEditorComponent(createTui(), "Prompt", undefined, onSubmit, onCancel);

		component.handleInput("a");
		component.handleInput("b");
		component.handleInput("\n");

		expect(onSubmit).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();

		component.handleInput("c");
		component.handleInput("d");
		component.handleInput("\x1b[13;5u");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledWith("ab\ncd");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("submits the current text on Ctrl+Enter", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = new HookEditorComponent(createTui(), "Prompt", "line 1\nline 2", onSubmit, onCancel);

		component.handleInput("\x1b[13;5u");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledWith("line 1\nline 2");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("cancels on Escape", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = new HookEditorComponent(createTui(), "Prompt", "draft", onSubmit, onCancel);

		component.handleInput("\x1b");

		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(onSubmit).not.toHaveBeenCalled();
	});
});

describe("HookEditorComponent prompt-style mode", () => {
	it("submits on plain Enter", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = new HookEditorComponent(createTui(), "Prompt", undefined, onSubmit, onCancel, {
			promptStyle: true,
		});

		component.handleInput("a");
		component.handleInput("b");
		component.handleInput("\r");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledWith("ab");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("submits on alternate Enter encodings recognized by the key matcher", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = new HookEditorComponent(createTui(), "Prompt", undefined, onSubmit, onCancel, {
			promptStyle: true,
		});

		component.handleInput("a");
		component.handleInput("\x1bOM");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledWith("a");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("submits when a terminal reports plain Enter as LF", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = new HookEditorComponent(createTui(), "Prompt", undefined, onSubmit, onCancel, {
			promptStyle: true,
		});

		component.handleInput("a");
		component.handleInput("\n");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledWith("a");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("inserts newline on Shift+Enter instead of submitting", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = new HookEditorComponent(createTui(), "Prompt", undefined, onSubmit, onCancel, {
			promptStyle: true,
		});

		component.handleInput("a");
		component.handleInput("\x1b[13;2~");

		expect(onSubmit).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();

		component.handleInput("b");
		component.handleInput("\r");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledWith("a\nb");
	});

	it("treats Ctrl+Enter as newline in prompt-style mode", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = new HookEditorComponent(createTui(), "Prompt", undefined, onSubmit, onCancel, {
			promptStyle: true,
		});

		component.handleInput("x");
		component.handleInput("\x1b[13;5u");

		expect(onSubmit).not.toHaveBeenCalled();

		component.handleInput("y");
		component.handleInput("\r");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledWith("x\ny");
	});

	it("renders prompt-style editor in the shared bounded frame", () => {
		const component = new HookEditorComponent(createTui(), "Prompt", undefined, vi.fn(), vi.fn(), {
			promptStyle: true,
		});

		const rendered = renderText(component);
		const lines = renderLines(component);

		expect(lines[0]).toMatch(/^╭─+╮$/);
		expect(lines.at(-1)).toMatch(/^╰─+╯$/);
		expect(lines.some(line => line.includes("> "))).toBe(true);
		expect(rendered).not.toContain("enter submit");
		expect(rendered).toContain("Shift+Enter: newline");
		expect(rendered).toContain("Ctrl+G: external editor");
		expect(lines.every(line => visibleWidth(line) <= 100)).toBe(true);
	});

	it("keeps the prompt gutter visible after typing in prompt-style mode", () => {
		const component = new HookEditorComponent(createTui(), "Prompt", undefined, vi.fn(), vi.fn(), {
			promptStyle: true,
		});

		for (const char of "hello") {
			component.handleInput(char);
		}

		const lines = renderLines(component);
		expect(lines.some(line => line.includes("> hello"))).toBe(true);
	});

	it("aligns wrapped prompt-style continuation rows under the text column", () => {
		const component = new HookEditorComponent(createTui(), "Prompt", "abcdefghijklm", vi.fn(), vi.fn(), {
			promptStyle: true,
		});

		const lines = renderLines(component, 12);
		expect(lines[4]).toBe("│ > abcdef │");
		expect(lines[5]).toBe("│   ghijkl │");
		expect(lines[6]).toMatch(/^│ {3}m. *│$/);
	});

	it("cancels on Escape", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = new HookEditorComponent(createTui(), "Prompt", "draft", onSubmit, onCancel, {
			promptStyle: true,
		});

		component.handleInput("\x1b");

		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(onSubmit).not.toHaveBeenCalled();
	});

	it("uses remapped navigation, not app.interrupt, to close prompt-style input", () => {
		setKeybindings(
			KeybindingsManager.inMemory({
				"app.interrupt": "ctrl+c",
				"tui.select.cancel": "alt+x",
			}),
		);
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = new HookEditorComponent(createTui(), "Prompt", "draft", onSubmit, onCancel, {
			promptStyle: true,
		});

		component.handleInput("\x03");
		component.handleInput("\x1b");
		expect(onCancel).not.toHaveBeenCalled();
		component.handleInput("\x1bx");

		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(onSubmit).not.toHaveBeenCalled();
	});
});

describe("ExtensionUiController hook editor abort", () => {
	it.each(["select", "input", "editor"])("remote answers settle the actual %s widget", async kind => {
		const { ctx, editor, editorContainer } = createControllerContext();
		const controller = new ExtensionUiController(ctx);
		const result =
			kind === "select"
				? controller.showHookSelector("Fixture", ["Yes", "No"])
				: kind === "input"
					? controller.showHookInput("Fixture")
					: controller.showHookEditor("Fixture");
		await Bun.sleep(0);
		const pending = ctx.session.userInteractions.pending()[0];
		expect(pending).toBeDefined();
		expect(ctx.session.userInteractions.respond(pending.id, "Yes")).toBe(true);
		expect(await result).toBe("Yes");
		expect(editorContainer.children).toEqual([editor]);
		expect(ctx.session.userInteractions.pending()).toEqual([]);
	});

	it.each(["select", "input", "editor"])("late %s input cannot dismiss the next prompt", async kind => {
		const { ctx, editorContainer } = createControllerContext();
		const controller = new ExtensionUiController(ctx);
		const open = () =>
			kind === "select"
				? controller.showHookSelector("Fixture", ["Yes", "No"])
				: kind === "input"
					? controller.showHookInput("Fixture")
					: controller.showHookEditor("Fixture");
		const first = open();
		const oldWidget = (kind === "select" ? ctx.hookSelector : kind === "input" ? ctx.hookInput : ctx.hookEditor)!;
		ctx.session.userInteractions.respond(ctx.session.userInteractions.pending()[0].id, "Yes");
		await first;
		const second = open();
		const nextWidget = editorContainer.children[0];
		oldWidget.handleInput("\x1b");
		expect(editorContainer.children).toEqual([nextWidget]);
		expect(ctx.session.userInteractions.pending()).toHaveLength(1);
		ctx.session.userInteractions.cancelAll();
		expect(await second).toBeUndefined();
	});

	it.each(["select", "input", "editor"])(
		"terminal %s cancellation wins against an immediate remote answer",
		async kind => {
			const { ctx } = createControllerContext();
			const controller = new ExtensionUiController(ctx);
			const result =
				kind === "select"
					? controller.showHookSelector("Fixture", ["Yes", "No"])
					: kind === "input"
						? controller.showHookInput("Fixture")
						: controller.showHookEditor("Fixture");
			const widget = (kind === "select" ? ctx.hookSelector : kind === "input" ? ctx.hookInput : ctx.hookEditor)!;
			const id = ctx.session.userInteractions.pending()[0].id;
			widget.handleInput("\x1b");
			expect(ctx.session.userInteractions.respond(id, "Yes")).toBe(false);
			expect(await result).toBeUndefined();
		},
	);

	it("concurrent prompts queue terminal presentation while remaining answerable remotely", async () => {
		const { ctx, editorContainer, editor } = createControllerContext();
		const controller = new ExtensionUiController(ctx);
		const first = controller.showHookSelector("First", ["Yes", "No"]);
		const firstWidget = ctx.hookSelector;
		const second = controller.showHookInput("Second");
		const third = controller.showHookEditor("Third");
		const [a, b, c] = ctx.session.userInteractions.pending();
		expect(editorContainer.children).toEqual([firstWidget]);
		expect(ctx.session.userInteractions.respond(b.id, "remote queued answer")).toBe(true);
		expect(await second).toBe("remote queued answer");
		expect(editorContainer.children).toEqual([firstWidget]);
		ctx.session.userInteractions.respond(a.id, "No");
		expect(await first).toBe("No");
		expect(editorContainer.children).toEqual([ctx.hookEditor]);
		expect(ctx.hookEditor).toBeDefined();
		ctx.session.userInteractions.respond(c.id, "last answer");
		expect(await third).toBe("last answer");
		expect(editorContainer.children).toEqual([editor]);
	});

	it("a remote answer dismisses the terminal form and restores the draft", async () => {
		const { ctx, editorContainer, editor } = createControllerContext();
		const controller = new ExtensionUiController(ctx);
		controller.initializeInteractionPresenters();
		const result = ctx.session.userInteractions.requestInput({
			title: "Colors",
			inputQuestions: [
				{
					id: "color",
					header: "Color",
					question: "Color?",
					options: [{ label: "Blue", description: "Cool" }],
					isOther: true,
				},
			],
		});
		await Bun.sleep(0);
		const oldWidget = editorContainer.children[0] as RequestUserInputComponent;
		expect(oldWidget).toBeInstanceOf(RequestUserInputComponent);
		const pending = ctx.session.userInteractions.pending()[0];
		const answer = { answers: { color: { answers: ["Blue", "user_note: Keep it"] } } };
		expect(ctx.session.userInteractions.respond(pending.id, answer)).toBe(true);
		expect(await result).toEqual(answer);
		await Bun.sleep(0);
		expect(editorContainer.children).toEqual([editor]);
		oldWidget.handleInput("\r");
		expect(ctx.session.userInteractions.pending()).toEqual([]);
		expect(editor.setText).toHaveBeenCalledWith("draft");
	});

	it("terminal choices and notes commit through one request identity", async () => {
		const { ctx, editorContainer, editor } = createControllerContext();
		const controller = new ExtensionUiController(ctx);
		controller.initializeInteractionPresenters();
		const result = ctx.session.userInteractions.requestInput({
			title: "Question",
			inputQuestions: [
				{
					id: "color",
					header: "Color",
					question: "Color?",
					options: [{ label: "Blue", description: "Cool" }],
					isOther: true,
				},
			],
		});
		await Bun.sleep(0);
		const widget = editorContainer.children[0] as RequestUserInputComponent;
		widget.handleInput("\t");
		widget.handleInput("Local note");
		expect(ctx.session.userInteractions.pending()).toHaveLength(1);
		widget.handleInput("\r");
		expect(await result).toEqual({ answers: { color: { answers: ["Blue", "user_note: Local note"] } } });
		await Bun.sleep(0);
		expect(editorContainer.children).toEqual([editor]);
	});

	it("space commits an option without advancing and backspace or delete clears it", async () => {
		const { ctx, editorContainer } = createControllerContext();
		const controller = new ExtensionUiController(ctx);
		controller.initializeInteractionPresenters();
		const result = ctx.session.userInteractions.requestInput({
			title: "Question",
			inputQuestions: [
				{
					id: "color",
					header: "Color",
					question: "Color?",
					options: [{ label: "Blue", description: "Cool" }],
					isOther: true,
				},
			],
		});
		await Bun.sleep(0);
		const widget = editorContainer.children[0] as RequestUserInputComponent;

		widget.handleInput(" ");
		expect(widget.form.index).toBe(0);
		expect(widget.form.unanswered).toBe(0);
		widget.handleInput("\x7f");
		expect(widget.form.unanswered).toBe(1);
		widget.handleInput(" ");
		expect(widget.form.unanswered).toBe(0);
		widget.handleInput("\x1b[3~");
		expect(widget.form.unanswered).toBe(1);

		ctx.session.userInteractions.cancelAll();
		expect(await result).toBeUndefined();
	});

	it("masks secret free text without changing the submitted answer", async () => {
		const { ctx, editorContainer } = createControllerContext();
		const controller = new ExtensionUiController(ctx);
		controller.initializeInteractionPresenters();
		const result = ctx.session.userInteractions.requestInput({
			title: "Credential",
			inputQuestions: [
				{
					id: "token",
					header: "Token",
					question: "Enter the token",
					options: null,
					isSecret: true,
				},
			],
		});
		await Bun.sleep(0);
		const widget = editorContainer.children[0] as RequestUserInputComponent;
		widget.handleInput("sëcret-🙂");
		const rendered = Bun.stripANSI(widget.render(80).join("\n"));
		expect(rendered).not.toContain("sëcret-🙂");
		expect(rendered).toContain("********");
		widget.handleInput("\r");
		expect(await result).toEqual({ answers: { token: { answers: ["user_note: sëcret-🙂"] } } });
	});

	it("confirmation cancellation reaches the selector and never becomes consent", async () => {
		const { ctx, editor, editorContainer } = createControllerContext();
		const controller = new ExtensionUiController(ctx);
		const abort = new AbortController();
		const result = controller.showHookConfirm("Fixture", "Continue?", { signal: abort.signal });
		abort.abort();
		expect(await Promise.race([result, Bun.sleep(20).then(() => "pending")])).toBe(false);
		expect(editorContainer.children).toEqual([editor]);
		expect(ctx.session.userInteractions.pending()).toEqual([]);
	});

	it("hides the hook editor and resolves undefined when the caller aborts", async () => {
		const { ctx, editor, editorContainer, notifyUserPrompt, ui } = createControllerContext();
		const controller = new ExtensionUiController(ctx);
		const abortController = new AbortController();
		const controllerWithAbort = controller as unknown as {
			showHookEditor: (
				title: string,
				prefill?: string,
				dialogOptions?: { signal?: AbortSignal },
				editorOptions?: { promptStyle?: boolean },
			) => Promise<string | undefined>;
		};

		const promise = controllerWithAbort.showHookEditor("Prompt", "draft", { signal: abortController.signal });

		expect(editorContainer.children).toHaveLength(1);
		expect(ctx.hookEditor).toBeDefined();

		abortController.abort();
		await Bun.sleep(0);

		expect(editorContainer.children).toEqual([editor]);
		expect(ctx.hookEditor).toBeUndefined();
		expect(ui.setFocus).toHaveBeenLastCalledWith(editor);

		const pending = Symbol("pending");
		const result = await Promise.race([promise, Bun.sleep(20).then(() => pending)]);
		expect(result).toBeUndefined();
		expect(notifyUserPrompt.mock.calls).toEqual([
			["start", "input"],
			["end", "input"],
		]);
	});

	it("forwards editorOptions to HookEditorComponent", async () => {
		const { ctx, editorContainer } = createControllerContext();
		const controller = new ExtensionUiController(ctx);
		const controllerWithOptions = controller as unknown as {
			showHookEditor: (
				title: string,
				prefill?: string,
				dialogOptions?: { signal?: AbortSignal },
				editorOptions?: { promptStyle?: boolean },
			) => Promise<string | undefined>;
		};

		// Start the editor with promptStyle
		const promise = controllerWithOptions.showHookEditor("Ask prompt", undefined, undefined, {
			promptStyle: true,
		});

		expect(editorContainer.children).toHaveLength(1);
		expect(ctx.hookEditor).toBeDefined();

		// The component should be a HookEditorComponent in prompt-style mode.
		// Verify by sending Enter — it should submit, not insert newline.
		const hookEditor = ctx.hookEditor!;
		hookEditor.handleInput("test-text".split("").join(""));
		hookEditor.handleInput("\r");

		// The promise should resolve since Enter submits in prompt-style mode.
		const result = await promise;
		// Result depends on what the editor captured. The key thing is it resolved.
		expect(result).toBeDefined();
	});
});

it("async editor recovers typed drafts at live turn end and keeps the composer draft", async () => {
	const { ctx, editor, editorContainer, emit } = createControllerContext();
	const controller = new ExtensionUiController(ctx);
	controller.initializeInteractionPresenters();
	const answer = ctx.session.userInteractions.request({
		kind: "input",
		delivery: "async",
		title: "Audience?",
		questionId: "q",
	});
	const pending = ctx.session.userInteractions.pending()[0];
	expect(editorContainer.children).toEqual([editor]);
	ctx.session.userInteractions.presentAsync(pending.id);
	await Bun.sleep(0);
	const widget = editorContainer.children[0] as any;
	widget.handleInput("\x1b[200~Montréal 東京\n$(touch never)\x1b[201~");
	emit({ type: "agent_end" });
	await Bun.sleep(0);
	expect(ctx.session.userInteractions.pendingAsyncLocal()).toEqual([]);
	expect(ctx.session.userInteractions.respond(pending.id, "idle reply")).toBe(true);
	expect(await answer).toBe("idle reply");
	expect(editor.getText()).toBe("draft\n\n> Audience?\n\nMontréal 東京\n$(touch never)");
});

it("opens async questions from the composer and returns with its draft and cursor intact", async () => {
	const { ctx, editor, editorContainer } = createControllerContext();
	new ExtensionUiController(ctx).initializeInteractionPresenters();
	const owner = ctx.session.userInteractions;
	const first = owner.request({ kind: "input", delivery: "async", title: "First question?", options: ["One", "Two"] });
	const second = owner.request({ kind: "input", delivery: "async", title: "Second question?" });
	const largePaste = Array.from({ length: 12 }, (_, index) => `line ${index}`).join("\n");
	editor.handleInput(`\x1b[200~${largePaste}\x1b[201~`);
	editor.insertElement({ id: "attached-image", label: "[Image #1]", submissionText: "" });
	editor.handleInput("\x1b[D");
	const draft = editor.getSnapshot();

	expect(Bun.stripANSI(editor.render(80).join("\n"))).toContain("2 pending questions · Shift+Left to answer");
	editor.handleInput("\x1b[1;2D");
	await Bun.sleep(0);
	expect(Bun.stripANSI((editorContainer.children[0] as CustomEditor).render(80).join("\n"))).toContain(
		"First question?",
	);

	editor.handleInput("\x1b[B");
	editor.handleInput("\x1b[1;2D");
	expect(Bun.stripANSI(editor.render(80).join("\n"))).toContain("Second question?");
	editor.handleInput("\x1b[200~  Montréal\n東京  \x1b[201~");
	editor.handleInput("\x1b[1;2C");
	expect(Bun.stripANSI(editor.render(80).join("\n"))).toContain("First question?");
	editor.handleInput("\x1b[1;2C");
	expect(editor.getSnapshot()).toEqual(draft);
	expect(editor.getExpandedText()).toBe(`draft${largePaste}[Image #1]`);

	editor.handleInput("\x1b[1;3A");
	editor.handleInput("\r");
	expect(await first).toBe("Two");
	editor.handleInput("\x1b[1;2D");
	editor.handleInput("\t");
	expect(await second).toBe("  Montréal\n東京  ");
	expect(editor.getSnapshot()).toEqual(draft);
});

it("prioritizes questions over queued messages and reaches the queue from the last question", async () => {
	const { ctx, editor } = createControllerContext();
	new ExtensionUiController(ctx).initializeInteractionPresenters();
	editor.onDequeue = ctx.handleDequeue;
	const owner = ctx.session.userInteractions;
	const answer = owner.request({ kind: "input", delivery: "async", title: "Question?", options: ["First", "Second"] });
	editor.handleInput("\x1b[1;3A");
	expect(editor.inlineQuestion).toBeDefined();
	expect(ctx.handleDequeue).not.toHaveBeenCalled();
	editor.handleInput("\x1b[1;2D");
	expect(editor.inlineQuestion).toBeUndefined();
	expect(ctx.handleDequeue).toHaveBeenCalledTimes(1);
	expect(owner.pending()).toHaveLength(1);
	owner.close();
	expect(await answer).toBeUndefined();
});

it("retains a rejected answer and ignores repeated submission after acceptance", async () => {
	setKittyProtocolActive(true);
	const { ctx, editor } = createControllerContext();
	new ExtensionUiController(ctx).initializeInteractionPresenters();
	const owner = ctx.session.userInteractions;
	const answer = owner.request({ kind: "input", delivery: "async", title: "Question?" });
	const respond = vi.spyOn(owner, "respond").mockReturnValueOnce(false);
	editor.onSubmit = vi.fn();
	editor.handleInput("\x1b[1;2D");
	editor.handleInput("draft survives");
	editor.handleInput("\r");
	expect(editor.inlineQuestion).toBeDefined();
	expect(Bun.stripANSI(editor.render(110).join("\n"))).toContain("Answer was not accepted.");
	editor.handleInput("\x1b[13;1:2u");
	expect(respond).toHaveBeenCalledTimes(1);
	editor.handleInput("\r");
	editor.handleInput("\x1b[13;1:2u");
	expect(await answer).toBe("draft survives");
	expect(respond).toHaveBeenCalledTimes(2);
	expect(editor.onSubmit).not.toHaveBeenCalled();
});

it("shows the resolved shortcut and keeps the blocking questionnaire in focus", async () => {
	const { ctx, editor, editorContainer } = createControllerContext();
	ctx.keybindings = KeybindingsManager.inMemory({ "app.question.next": ["alt+j"] });
	editor.setActionKeys("app.question.next", ctx.keybindings.getKeys("app.question.next"));
	new ExtensionUiController(ctx).initializeInteractionPresenters();
	const owner = ctx.session.userInteractions;
	const plan = owner.requestInput({
		title: "Plan",
		inputQuestions: [{ id: "plan", header: "Plan", question: "Which plan?" }],
	});
	const answer = owner.request({ kind: "input", delivery: "async", title: "Question?" });
	await Bun.sleep(0);
	expect(editor.questionHint).toBe("1 pending question · Alt+J to answer");
	const dialog = editorContainer.children[0] as RequestUserInputComponent;
	expect(dialog).toBeInstanceOf(RequestUserInputComponent);
	dialog.handleInput("\x1bj");
	expect(editor.inlineQuestion).toBeUndefined();
	owner.close();
	await Promise.all([plan, answer]);
});

it("async answers expand large paste markers before delivery", async () => {
	const { ctx, editorContainer } = createControllerContext();
	const controller = new ExtensionUiController(ctx);
	controller.initializeInteractionPresenters();
	const result = ctx.session.userInteractions.request({
		kind: "input",
		delivery: "async",
		title: "Details?",
		questionId: "q",
	});
	ctx.session.userInteractions.presentAsync(ctx.session.userInteractions.pending()[0].id);
	await Bun.sleep(0);
	const text = Array.from({ length: 12 }, (_, index) => `line ${index}: Montréal 東京`).join("\n");
	const widget = editorContainer.children[0] as any;
	widget.handleInput(`\x1b[200~${text}\x1b[201~`);
	widget.handleInput("\r");
	expect(await result).toBe(text);
});

it("async Other retains its draft while Up/Down navigate choices", async () => {
	const { ctx, editorContainer } = createControllerContext();
	new ExtensionUiController(ctx).initializeInteractionPresenters();
	const result = ctx.session.userInteractions.request({
		kind: "input",
		delivery: "async",
		title: "Audience?",
		options: ["Engineers", "End users"],
	});
	ctx.session.userInteractions.presentAsync(ctx.session.userInteractions.pending()[0].id);
	await Bun.sleep(0);
	const widget = editorContainer.children[0] as any;
	widget.handleInput("j");
	widget.handleInput("ust text");
	widget.handleInput("\x1b[A");
	widget.render(120);
	widget.handleInput("\r");
	expect(await result).toBe("End users");
});

it("async explicit skip closes locally without delivering or rejecting another client", async () => {
	const { ctx, editor, editorContainer } = createControllerContext();
	new ExtensionUiController(ctx).initializeInteractionPresenters();
	const result = ctx.session.userInteractions.request({ kind: "input", delivery: "async", title: "Details?" });
	const request = ctx.session.userInteractions.pending()[0];
	ctx.session.userInteractions.presentAsync(request.id);
	await Bun.sleep(0);
	(editorContainer.children[0] as any).handleInput("\x1b[53;5u");
	await Bun.sleep(0);
	expect(editorContainer.children).toEqual([editor]);
	expect(ctx.session.userInteractions.presentAsync(request.id)).toBe(false);
	expect(ctx.session.userInteractions.respond(request.id, "External answer")).toBe(true);
	expect(await result).toBe("External answer");
});

it("async collapsed expiry skips locally and never chooses the recommendation", async () => {
	const { ctx, editorContainer, editor } = createControllerContext();
	let now = 1000;
	vi.spyOn(Date, "now").mockImplementation(() => now);
	new ExtensionUiController(ctx).initializeInteractionPresenters();
	const result = ctx.session.userInteractions.request({
		kind: "input",
		delivery: "async",
		title: "Audience?",
		options: ["Engineers", "End users"],
	});
	const request = ctx.session.userInteractions.pending()[0];
	now += 30001;
	await Bun.sleep(1100);
	expect(editorContainer.children).toEqual([editor]);
	expect(ctx.session.userInteractions.presentAsync(request.id)).toBe(false);
	expect(ctx.session.userInteractions.respond(request.id, "End users")).toBe(true);
	expect(await result).toBe("End users");
});

it("async navigation retains Other draft without pre-answering pending questions", async () => {
	const { ctx, editorContainer } = createControllerContext();
	new ExtensionUiController(ctx).initializeInteractionPresenters();
	const first = ctx.session.userInteractions.request({
		kind: "input",
		delivery: "async",
		title: "First?",
		options: ["One", "Two"],
	});
	const second = ctx.session.userInteractions.request({ kind: "input", delivery: "async", title: "Second?" });
	const pending = ctx.session.userInteractions.pending();
	ctx.session.userInteractions.presentAsync(pending[0].id);
	await Bun.sleep(0);
	(editorContainer.children[0] as any).handleInput("kept");
	(editorContainer.children[0] as any).handleInput("\x1b[1;3A");
	await Bun.sleep(0);
	(editorContainer.children[0] as any).handleInput("later");
	(editorContainer.children[0] as any).handleInput("\x1b[1;3B");
	await Bun.sleep(0);
	(editorContainer.children[0] as any).handleInput("\r");
	expect(await first).toBe("kept");
	expect(ctx.session.userInteractions.respond(pending[1].id, "external")).toBe(true);
	expect(await second).toBe("external");
});

it("async Esc interrupts the live turn and Ctrl+C clears text first", async () => {
	const { ctx, editorContainer } = createControllerContext();
	new ExtensionUiController(ctx).initializeInteractionPresenters();
	const result = ctx.session.userInteractions.request({ kind: "input", delivery: "async", title: "Details?" });
	ctx.session.userInteractions.presentAsync(ctx.session.userInteractions.pending()[0].id);
	await Bun.sleep(0);
	const widget = editorContainer.children[0] as any;
	widget.handleInput("kept");
	widget.handleInput("\x03");
	expect(ctx.session.abort).not.toHaveBeenCalled();
	widget.handleInput("\x1b");
	expect(ctx.session.abort).toHaveBeenCalledTimes(1);
	ctx.session.userInteractions.close();
	await result;
});

it("external async acceptance discards the corresponding unsent local draft", async () => {
	const { ctx, editorContainer, editor, emit } = createControllerContext();
	new ExtensionUiController(ctx).initializeInteractionPresenters();
	const result = ctx.session.userInteractions.request({ kind: "input", delivery: "async", title: "Details?" });
	const request = ctx.session.userInteractions.pending()[0];
	ctx.session.userInteractions.presentAsync(request.id);
	await Bun.sleep(0);
	(editorContainer.children[0] as any).handleInput("stale local draft");
	ctx.session.userInteractions.respond(request.id, "accepted elsewhere");
	await result;
	emit({ type: "agent_end" });
	await Bun.sleep(0);
	expect(editor.getText()).toBe("draft");
});

it("async numeric shortcuts select without submitting and long options can be reviewed and accepted", async () => {
	const { ctx, editorContainer } = createControllerContext();
	new ExtensionUiController(ctx).initializeInteractionPresenters();
	const options = Array.from({ length: 20 }, (_, index) => `Choice ${index + 1}`);
	options[8] += ` ${"Long option description ".repeat(10)}last words`;
	const result = ctx.session.userInteractions.request({ kind: "input", delivery: "async", title: "Choice?", options });
	const request = ctx.session.userInteractions.pending()[0];
	ctx.session.userInteractions.presentAsync(request.id);
	await Bun.sleep(0);
	const widget = editorContainer.children[0] as any;
	Object.assign(ctx.ui.terminal, { rows: 12 });
	widget.render(50);
	widget.handleInput("9");
	expect(ctx.session.userInteractions.pending()).toHaveLength(1);
	const lines = widget.render(50);
	expect(lines.length).toBeLessThanOrEqual(12);
	expect(Bun.stripANSI(lines.join("\n"))).toContain("9. Choice 9");
	for (let page = 0; page < 8; page++) widget.handleInput("\x1b[6~");
	expect(Bun.stripANSI(widget.render(50).join("\n"))).toContain("last words");
	widget.handleInput("\r");
	expect(await result).toBe(options[8]);
});

it("async countdown status clears when the editor opens", async () => {
	const { ctx, editor } = createControllerContext();
	let now = 1000;
	vi.spyOn(Date, "now").mockImplementation(() => now);
	new ExtensionUiController(ctx).initializeInteractionPresenters();
	const result = ctx.session.userInteractions.request({ kind: "input", delivery: "async", title: "Details?" });
	const request = ctx.session.userInteractions.pending()[0];
	now += 11000;
	await Bun.sleep(1100);
	expect(Bun.stripANSI(editor.render(100).join("\n"))).toContain("19s");
	ctx.session.userInteractions.presentAsync(request.id);
	await Bun.sleep(0);
	expect(Bun.stripANSI(editor.render(100).join("\n"))).not.toContain("19s");
	ctx.session.userInteractions.close();
	await result;
});
