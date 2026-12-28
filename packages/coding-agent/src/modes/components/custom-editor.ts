import type { SgrMouseEvent } from "@f5-sales-demo/pi-tui";
import {
	Editor,
	isKeyRepeat,
	type KeyId,
	matchesKey,
	parseKittySequence,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import type { AppKeybinding } from "../../config/keybindings";
import { theme } from "../theme/theme";
import type { AsyncQuestionComponent } from "./async-question";

const COMMAND_CENTER_LABEL = "← Command Center";

type ConfigurableEditorAction = Extract<
	AppKeybinding,
	| "app.interrupt"
	| "app.clear"
	| "app.exit"
	| "app.suspend"
	| "app.thinking.cycle"
	| "app.model.cycleForward"
	| "app.model.cycleBackward"
	| "app.model.select"
	| "app.model.selectTemporary"
	| "app.tools.expand"
	| "app.thinking.toggle"
	| "app.editor.external"
	| "app.history.search"
	| "app.message.dequeue"
	| "app.question.next"
	| "app.clipboard.pasteImage"
	| "app.images.inspect"
	| "app.clipboard.copyPrompt"
>;

const DEFAULT_ACTION_KEYS: Record<ConfigurableEditorAction, KeyId[]> = {
	"app.interrupt": ["ctrl+c"],
	"app.clear": ["ctrl+c"],
	"app.exit": ["ctrl+d"],
	"app.suspend": ["ctrl+z"],
	"app.thinking.cycle": ["alt+."],
	"app.model.cycleForward": ["ctrl+p"],
	"app.model.cycleBackward": ["shift+ctrl+p"],
	"app.model.select": ["ctrl+l"],
	"app.model.selectTemporary": ["alt+p"],
	"app.tools.expand": ["ctrl+o"],
	"app.thinking.toggle": ["ctrl+t"],
	"app.editor.external": ["ctrl+g"],
	"app.history.search": ["ctrl+r"],
	"app.message.dequeue": ["alt+up"],
	"app.question.next": ["shift+left", "alt+up"],
	"app.clipboard.pasteImage": ["ctrl+v"],
	"app.images.inspect": ["alt+i"],
	"app.clipboard.copyPrompt": ["alt+shift+c"],
};

/**
 * Custom editor that handles configurable app-level shortcuts for coding-agent.
 */
export class CustomEditor extends Editor {
	override inlineMouseTracking = true;
	#prefixRows = 0;
	#showCommandCenter = false;
	#commandCenterPressed = false;
	commandCenterTrigger?: { available: () => boolean; open: () => void };
	onInput?: (data: string) => boolean;
	onEscape?: () => void;
	onNavigateBack?: () => void;
	shouldBypassAutocompleteOnEscape?: () => boolean;
	onClear?: () => void;
	onExit?: () => void;
	onCycleThinkingLevel?: () => void;
	/** Called by the fixed Shift+Tab Plan mode shortcut. */
	onCyclePlanMode?: () => void;
	onCycleModelForward?: () => void;
	onCycleModelBackward?: () => void;
	onSelectModel?: () => void;
	onExpandTools?: () => void;
	onToggleThinking?: () => void;
	onExternalEditor?: () => void;
	onHistorySearch?: () => void;
	onSuspend?: () => void;
	onShowHotkeys?: () => void;
	onSelectModelTemporary?: () => void;
	/** Called when the configured copy-prompt shortcut is pressed. */
	onCopyPrompt?: () => void;
	/** Called when the configured image-paste shortcut is pressed. */
	onPasteImage?: () => Promise<boolean>;
	onInspectImages?: () => void;
	/** Called when the configured dequeue shortcut is pressed. */
	onDequeue?: () => void;
	onOpenQuestion?: () => boolean;
	inlineQuestion?: AsyncQuestionComponent;
	questionHint?: string;
	/** Called when Caps Lock is pressed. */
	onCapsLock?: () => void;

	/** Custom key handlers from extensions and non-built-in app actions. */
	#customKeyHandlers = new Map<KeyId, () => void>();
	#lastInputWasQuestion = false;
	#actionKeys = new Map<ConfigurableEditorAction, KeyId[]>(
		Object.entries(DEFAULT_ACTION_KEYS).map(([action, keys]) => [action as ConfigurableEditorAction, [...keys]]),
	);

	setActionKeys(action: ConfigurableEditorAction, keys: KeyId[]): void {
		this.#actionKeys.set(action, [...keys]);
	}

	#matchesAction(data: string, action: ConfigurableEditorAction): boolean {
		const keys = this.#actionKeys.get(action);
		if (!keys) return false;
		for (const key of keys) {
			if (matchesKey(data, key)) return true;
		}
		return false;
	}

	/**
	 * Register a custom key handler. Extensions use this for shortcuts.
	 */
	setCustomKeyHandler(key: KeyId, handler: () => void): void {
		this.#customKeyHandlers.set(key, handler);
	}

	/**
	 * Remove a custom key handler.
	 */
	removeCustomKeyHandler(key: KeyId): void {
		this.#customKeyHandlers.delete(key);
	}

	/**
	 * Clear all custom key handlers.
	 */
	clearCustomKeyHandlers(): void {
		this.#customKeyHandlers.clear();
	}

	override render(width: number): string[] {
		this.#showCommandCenter =
			!this.inlineQuestion && width > visibleWidth(COMMAND_CENTER_LABEL) && !!this.commandCenterTrigger?.available();
		if (this.inlineQuestion) return this.inlineQuestion.render(width, this.focused);
		const prompt = super.render(width);
		const hint = this.questionHint ? wrapTextWithAnsi(theme.fg("muted", this.questionHint), width) : [];
		if (this.#showCommandCenter) hint.push(` ${theme.fg("accent", COMMAND_CENTER_LABEL)}`);
		this.#prefixRows = hint.length;
		return [...hint, ...prompt];
	}

	override get hasMouseCapture(): boolean {
		return this.#commandCenterPressed || super.hasMouseCapture;
	}

	override cancelMouseInteraction(): void {
		this.#commandCenterPressed = false;
		super.cancelMouseInteraction();
	}

	override routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		if (this.inlineQuestion) return;
		const hit =
			this.#showCommandCenter &&
			row === this.#prefixRows - 1 &&
			col > 0 &&
			col <= visibleWidth(COMMAND_CENTER_LABEL);
		if (this.#commandCenterPressed) {
			if (event.release) {
				this.#commandCenterPressed = false;
				if (hit && event.button === 0 && this.commandCenterTrigger?.available()) this.commandCenterTrigger.open();
			}
			return;
		}
		if (hit && event.leftClick && event.button === 0) {
			this.#commandCenterPressed = true;
			return;
		}
		super.routeMouse(event, row - this.#prefixRows, col);
	}

	override invalidate(): void {
		super.invalidate();
		this.inlineQuestion?.invalidate();
	}

	handleInput(data: string): void {
		if (this.onInput?.(data)) return;
		if (this.inlineQuestion) {
			this.#lastInputWasQuestion = true;
			this.inlineQuestion.handleInput(data);
			return;
		}
		// A held submission key must not submit the prompt revealed by the answer.
		if (this.#lastInputWasQuestion && isKeyRepeat(data)) return;
		this.#lastInputWasQuestion = false;
		if (this.isHandlingPaste(data)) {
			super.handleInput(data);
			return;
		}
		if (
			this.isShowingSlashCommandMenu() &&
			(matchesKey(data, "ctrl+p") ||
				matchesKey(data, "ctrl+n") ||
				matchesKey(data, "up") ||
				matchesKey(data, "down") ||
				matchesKey(data, "escape"))
		) {
			super.handleInput(data);
			return;
		}
		const questionShortcut = this.#matchesAction(data, "app.question.next");
		const dequeueShortcut = this.#matchesAction(data, "app.message.dequeue");
		if (questionShortcut || dequeueShortcut) {
			if (this.isShowingAutocomplete()) {
				super.handleInput(data);
				return;
			}
			if (isKeyRepeat(data) || (questionShortcut && this.onOpenQuestion?.())) return;
		}
		if (this.#matchesAction(data, "app.images.inspect") && this.onInspectImages) {
			this.onInspectImages();
			return;
		}
		// Fixed and handled before configurable editor actions. Ignore Kitty repeats.
		if (
			matchesKey(data, "shift+tab") &&
			!isKeyRepeat(data) &&
			!this.isShowingAutocomplete() &&
			this.onCyclePlanMode
		) {
			this.onCyclePlanMode();
			return;
		}

		const parsed = parseKittySequence(data);
		if (parsed && (parsed.modifier & 64) !== 0 && this.onCapsLock) {
			// Caps Lock is modifier bit 64
			this.onCapsLock();
			return;
		}

		// Intercept configured image paste (async - fires and handles result)
		if (this.#matchesAction(data, "app.clipboard.pasteImage") && this.onPasteImage) {
			void this.onPasteImage();
			return;
		}

		// Intercept configured external editor shortcut
		if (this.#matchesAction(data, "app.editor.external") && this.onExternalEditor) {
			this.onExternalEditor();
			return;
		}

		// Intercept configured temporary model selector shortcut
		if (this.#matchesAction(data, "app.model.selectTemporary") && this.onSelectModelTemporary) {
			this.onSelectModelTemporary();
			return;
		}

		// Intercept configured suspend shortcut
		if (this.#matchesAction(data, "app.suspend") && this.onSuspend) {
			this.onSuspend();
			return;
		}

		// Intercept configured thinking block visibility toggle
		if (this.#matchesAction(data, "app.thinking.toggle") && this.onToggleThinking) {
			this.onToggleThinking();
			return;
		}

		// Intercept configured model selector shortcut
		if (this.#matchesAction(data, "app.model.select") && this.onSelectModel) {
			this.onSelectModel();
			return;
		}

		// Intercept configured history search shortcut
		if (this.#matchesAction(data, "app.history.search") && this.onHistorySearch) {
			this.onHistorySearch();
			return;
		}

		// Intercept configured tool output expansion shortcut
		if (this.#matchesAction(data, "app.tools.expand") && this.onExpandTools) {
			this.onExpandTools();
			return;
		}

		// Intercept configured backward model cycling (check before forward cycling)
		if (this.#matchesAction(data, "app.model.cycleBackward") && this.onCycleModelBackward) {
			this.onCycleModelBackward();
			return;
		}

		// Intercept configured forward model cycling
		if (this.#matchesAction(data, "app.model.cycleForward") && this.onCycleModelForward) {
			this.onCycleModelForward();
			return;
		}

		// Intercept configured thinking level cycling
		if (this.#matchesAction(data, "app.thinking.cycle") && this.onCycleThinkingLevel) {
			this.onCycleThinkingLevel();
			return;
		}

		// Intercept configured interrupt shortcut.
		// Default behavior keeps autocomplete dismissal, but parent can prioritize global interrupt handling.
		if (this.#matchesAction(data, "app.interrupt") && this.onEscape) {
			if (!this.isShowingAutocomplete() || this.shouldBypassAutocompleteOnEscape?.()) {
				this.onEscape();
				return;
			}
		}

		// Intercept configured clear shortcut
		if (matchesKey(data, "escape") && !this.isShowingAutocomplete() && this.onNavigateBack) {
			this.onNavigateBack();
			return;
		}
		if (this.#matchesAction(data, "app.clear") && this.onClear) {
			this.onClear();
			return;
		}

		// Intercept configured exit shortcut (only when editor is empty)
		if (this.#matchesAction(data, "app.exit")) {
			if (this.getText().length === 0 && this.onExit) {
				this.onExit();
			}
			// Always consume exit shortcut (don't pass to parent)
			return;
		}

		// Intercept configured dequeue shortcut (restore queued message to editor)
		if (dequeueShortcut && this.onDequeue) {
			this.onDequeue();
			return;
		}

		// Intercept configured copy-prompt shortcut
		if (this.#matchesAction(data, "app.clipboard.copyPrompt") && this.onCopyPrompt) {
			this.onCopyPrompt();
			return;
		}

		// Intercept ? when editor is empty to show hotkeys
		if (data === "?" && this.getText().length === 0 && this.onShowHotkeys) {
			this.onShowHotkeys();
			return;
		}

		// Check custom key handlers (extensions)
		for (const [keyId, handler] of this.#customKeyHandlers) {
			if (matchesKey(data, keyId)) {
				handler();
				return;
			}
		}

		// Pass to parent for normal handling
		super.handleInput(data);
	}
}
