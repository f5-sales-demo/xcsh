import { beforeAll, expect, test, vi } from "bun:test";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import type { Component } from "@f5-sales-demo/pi-tui";
import { Settings } from "../../../src/config/settings";
import { SelectorController } from "../../../src/modes/controllers/selector-controller";
import { initTheme } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";

beforeAll(() => initTheme());

test("a launch scope is visible and read-only in the provider picker", () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const settings = Settings.isolated();
	let active: Component | undefined;
	const editor = { render: () => [], invalidate: () => {} };
	const refreshProvider = vi.fn();
	const controller = new SelectorController({
		editor,
		editorContainer: {
			clear: () => {
				active = undefined;
			},
			addChild: (component: Component) => {
				active = component;
			},
		},
		ui: { terminal: { rows: 14, columns: 55 }, requestRender: vi.fn(), setFocus: vi.fn() },
		settings,
		session: {
			scopedModels: [{ model }],
			getModelPickerStatus: () => ({ launchModel: true, model, savedFamily: "none" }),
			modelRegistry: {
				getProviderAccessState: () => ({ configured: false }),
				getLiteLLMAnthropicMessagesRoute: () => undefined,
				refreshProvider,
			},
		},
	} as unknown as InteractiveModeContext);
	controller.showModelSelector();
	const selector = active!;
	const render = () => Bun.stripANSI(selector.render(55).join("\n"));
	expect(render()).toContain("Launch restriction · --models");
	expect(render()).toContain("anthropic/claude-sonnet-4-5");
	selector.handleInput?.("\x1b[B");
	selector.handleInput?.("\r");
	expect(active).toBe(selector);
	expect(refreshProvider).not.toHaveBeenCalled();
	selector.handleInput?.("\x1b");
	expect(active).toBe(editor);
});
