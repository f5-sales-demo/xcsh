import { describe, expect, it, vi } from "bun:test";
import { Container } from "@f5-sales-demo/pi-tui";
import { Settings } from "../src/config/settings";
import { InputController } from "../src/modes/controllers/input-controller";
import type { InteractiveModeContext } from "../src/modes/types";

type FakeEditor = {
	onEscape?: () => void;
	shouldBypassAutocompleteOnEscape?: () => boolean;
	onClear?: () => void;
	onExit?: () => void;
	onSuspend?: () => void;
	onCycleThinkingLevel?: () => void;
	onCycleModelForward?: () => void;
	onCycleModelBackward?: () => void;
	onSelectModelTemporary?: () => void;
	onSelectModel?: () => void;
	onHistorySearch?: () => void;
	onShowHotkeys?: () => void;
	onPasteImage?: () => Promise<boolean>;
	onCopyPrompt?: () => void;
	onExpandTools?: () => void;
	onToggleThinking?: () => void;
	onExternalEditor?: () => void;
	onDequeue?: () => void;
	onChange?: (text: string) => void;
	setText(text: string): void;
	getText(): string;
	addToHistory(text: string): void;
	setActionKeys(action: string, keys: string[]): void;
	setCustomKeyHandler(key: string, handler: () => void): void;
	clearCustomKeyHandlers(): void;
};

async function createContext() {
	let editorText = "";
	const keyMap: Record<string, string[]> = {
		"app.model.selectTemporary": ["ctrl+y"],
		"app.model.select": ["ctrl+l"],
	};
	const setActionKeys = vi.fn();
	const showModelSelector = vi.fn();
	const editor: FakeEditor = {
		setText(text: string) {
			editorText = text;
		},
		getText() {
			return editorText;
		},
		addToHistory: vi.fn(),
		setActionKeys,
		setCustomKeyHandler: vi.fn(),
		clearCustomKeyHandlers: vi.fn(),
	};
	const ctx = {
		editor: editor as unknown as InteractiveModeContext["editor"],
		ui: {} as InteractiveModeContext["ui"],
		loadingAnimation: undefined,
		autoCompactionLoader: undefined,
		retryLoader: undefined,
		autoCompactionEscapeHandler: undefined,
		retryEscapeHandler: undefined,
		session: {
			isStreaming: false,
			isCompacting: false,
			isGeneratingHandoff: false,
			isBashRunning: false,
			isPythonRunning: false,
			extensionRunner: undefined,
		} as InteractiveModeContext["session"],
		keybindings: {
			getKeys(action: string) {
				return keyMap[action] ? [...keyMap[action]] : [];
			},
		} as InteractiveModeContext["keybindings"],
		pendingImages: [],
		isBashMode: false,
		isPythonMode: false,
		handleHotkeysCommand: vi.fn(),
		handlePlanModeCommand: vi.fn(),
		handleClearCommand: vi.fn(),
		showTreeSelector: vi.fn(),
		showUserMessageSelector: vi.fn(),
		showSessionSelector: vi.fn(),
		handleSTTToggle: vi.fn(),
		showDebugSelector: vi.fn(),
		showHistorySearch: vi.fn(),
		toggleThinkingBlockVisibility: vi.fn(),
		showModelSelector,
		updateEditorBorderColor: vi.fn(),
		hasActiveBtw: vi.fn(() => false),
	} as unknown as InteractiveModeContext;

	return {
		InputController,
		ctx,
		editor,
		spies: {
			setActionKeys,
			showModelSelector,
		},
	};
}

describe("InputController keybinding setup", () => {
	it("toggles the active provider's thinking preference without rebuilding the transcript", async () => {
		const { ctx, editor } = await createContext();
		const store = Settings.isolated();
		const chat = new Container();
		const activeTool = { invalidate: vi.fn(), unmount: vi.fn(), render: () => [] };
		chat.addChild(activeTool);
		const model = { provider: "abliteration" };
		Object.assign(ctx, {
			settings: store,
			chatContainer: chat,
			showStatus: vi.fn(),
			rebuildChatFromMessages: vi.fn(),
		});
		Object.assign(ctx.session, { model });
		const controller = new InputController(ctx);
		ctx.toggleThinkingBlockVisibility = () => controller.toggleThinkingBlockVisibility();
		controller.setupKeyHandlers();

		store.set("display.abliterationThinkingBlocks", "follow-profile");
		editor.onToggleThinking?.();
		expect(store.get("display.abliterationThinkingBlocks")).toBe("show");
		expect(store.get("hideThinkingBlock")).toBe(true);
		editor.onToggleThinking?.();
		expect(store.get("display.abliterationThinkingBlocks")).toBe("hide");

		model.provider = "openai-codex";
		editor.onToggleThinking?.();
		expect(store.get("hideThinkingBlock")).toBe(false);
		expect(store.get("display.abliterationThinkingBlocks")).toBe("hide");
		expect(chat.children).toEqual([activeTool]);
		expect(activeTool.unmount).not.toHaveBeenCalled();
		expect(ctx.rebuildChatFromMessages).not.toHaveBeenCalled();
	});

	it("opens the family picker from every model shortcut", async () => {
		const { InputController, ctx, editor, spies } = await createContext();
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();

		expect(spies.setActionKeys).toHaveBeenCalledWith("app.model.selectTemporary", ["ctrl+y"]);
		expect(spies.setActionKeys).toHaveBeenCalledWith("app.model.select", ["ctrl+l"]);
		expect(editor.onSelectModelTemporary).toBeDefined();
		expect(editor.onSelectModel).toBeDefined();
		expect(editor.onCycleModelForward).toBeDefined();
		expect(editor.onCycleModelBackward).toBeDefined();

		editor.onSelectModelTemporary?.();
		editor.onSelectModel?.();
		editor.onCycleModelForward?.();
		editor.onCycleModelBackward?.();

		expect(spies.showModelSelector.mock.calls).toEqual([[], [], [], []]);
	});
});
