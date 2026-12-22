import { beforeAll, expect, test, vi } from "bun:test";
import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import {
	ABLITERATION_DEFAULT_MODEL,
	ABLITERATION_ROUTES,
	createThinkingConfig,
	getBundledModel,
	type Model,
} from "@f5-sales-demo/pi-ai";
import type { Component } from "@f5-sales-demo/pi-tui";
import { Settings } from "../../../src/config/settings";
import { prepareModelSelection } from "../../../src/modes/controllers/model-selection";
import { SelectorController } from "../../../src/modes/controllers/selector-controller";
import { initTheme } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";
import { RoutingCoordinator } from "../../../src/routing/coordinator";
import type { AgentSession } from "../../../src/session/agent-session";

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

test("Abliteration selection resolves the exact route and refuses an unavailable connection", () => {
	const model = {
		...getBundledModel("anthropic", "claude-sonnet-4-5")!,
		...ABLITERATION_ROUTES["abliteration-messages"],
		provider: "abliteration-messages",
		id: ABLITERATION_DEFAULT_MODEL,
		thinking: createThinkingConfig(["none", "low", "high", "max"], "effort", "max"),
	} as Model;
	const alternate = { ...model, ...ABLITERATION_ROUTES.abliteration, provider: "abliteration" } as Model;
	const routingCoordinator = new RoutingCoordinator();
	let selectable = true;
	const session = {
		settings: Settings.isolated({ modelRoles: { default: "litellm/default:medium", smol: "litellm/fast:low" } }),
		modelRegistry: {
			getAll: () => [model, alternate],
			getAvailable: () => [model, alternate],
			getProviderAccessState: (provider: string) => ({ selectable: provider === alternate.provider || selectable }),
		},
		scopedModels: [],
		getRoutingState: () => routingCoordinator.getStateMachine().getState(),
	} as unknown as AgentSession;
	const selector = `${model.provider}/${model.id}`;
	const choice = { scope: "conversation" as const, model, selector, thinkingLevel: ThinkingLevel.Off };
	for (const scope of ["conversation", "default", "role"] as const) {
		const selection = { ...choice, scope, role: scope === "role" ? "smol" : undefined };
		const prepared = prepareModelSelection(session, selection);
		expect(prepared?.target.model).toBe(model);
		expect(prepared?.target.thinkingLevel).toBe(ThinkingLevel.Off);
		expect(prepared?.hasChanges).toBe(true);
		selectable = false;
		expect(prepareModelSelection(session, selection)).toBeUndefined();
		selectable = true;
	}
});
