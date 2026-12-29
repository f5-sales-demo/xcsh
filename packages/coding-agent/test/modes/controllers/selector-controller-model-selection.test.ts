import { beforeAll, expect, test, vi } from "bun:test";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import type { Component } from "@f5-sales-demo/pi-tui";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { Settings } from "../../../src/config/settings";
import { SelectorController } from "../../../src/modes/controllers/selector-controller";
import { initTheme } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";

beforeAll(() => initTheme());

test("a launch scope is visible and read-only from the provider panel", async () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	using profile = TempDir.createSync("xcsh-provider-scope-");
	const settings = await Settings.open({ agentDir: profile.path(), inMemory: true });
	let active: Component | undefined;
	const editor = { render: () => [], invalidate: () => {} };
	const refreshProvider = vi.fn();
	const showWarning = vi.fn();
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
		showWarning,
		session: {
			scopedModels: [{ model }],
			getModelPickerStatus: () => ({ launchModel: true, model, savedFamily: "none" }),
			modelRegistry: {
				authStorage: { listPersistedProviderIds: () => [] },
				getProviderAccessState: () => ({ configured: false, status: "unconfigured" }),
				getLiteLLMAnthropicMessagesRoute: () => undefined,
				refreshProvider,
			},
		},
	} as unknown as InteractiveModeContext);
	controller.showModelSelector();
	const render = () => Bun.stripANSI(active?.render(55).join("\n") ?? "");
	expect(render()).toContain("Model providers");
	expect(showWarning).not.toHaveBeenCalled();
	active?.handleInput?.("\r");
	const selector = active!;
	expect(render()).toContain("Launch restriction · --models");
	expect(render()).toContain("anthropic/claude-sonnet-4-5");
	selector.handleInput?.("\x1b[B");
	selector.handleInput?.("\r");
	expect(active).toBe(selector);
	expect(refreshProvider).not.toHaveBeenCalled();
	selector.handleInput?.("\x1b");
	expect(render()).toContain("Model providers");
	active?.handleInput?.("\x1b");
	expect(active).toBe(editor);
});
