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
import { ReviewedActionDialog } from "../../../src/modes/components/reviewed-action-dialog";
import { prepareModelSelection } from "../../../src/modes/controllers/model-selection";
import { SelectorController } from "../../../src/modes/controllers/selector-controller";
import { initTheme } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";
import { RoutingCoordinator } from "../../../src/routing/coordinator";
import type { AgentSession } from "../../../src/session/agent-session";

beforeAll(() => initTheme());

test("model selection is cancel-first, preserves browse context, persists only after review, and skips exact no-ops", async () => {
	const current = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const target = getBundledModel("google-vertex", "gemini-2.5-pro")!;
	const settings = Settings.isolated();
	settings.set("modelRoles", { default: "anthropic/claude-sonnet-4-5:inherit" });
	const settingsFlush = vi.spyOn(settings, "flush");
	const routingCoordinator = new RoutingCoordinator();
	const appendCustomEntry = vi.fn();
	const sessionFlush = vi.fn(async () => {});
	const ensureOnDisk = vi.fn(async () => {});
	const setModelTemporary = vi.fn(async (model, thinkingLevel) => {
		session.model = model;
		session.thinkingLevel = thinkingLevel;
	});
	const session = {
		agent: { anthropicControls: {} },
		model: current,
		thinkingLevel: ThinkingLevel.Inherit,
		sessionId: "model-review-session",
		settings,
		routingCoordinator,
		modelRegistry: {
			getAll: () => [current, target],
			getApiKey: vi.fn(async () => "synthetic-runtime-key"),
		},
		scopedModels: [
			{ model: current, thinkingLevel: ThinkingLevel.Inherit },
			{ model: target, thinkingLevel: ThinkingLevel.Inherit },
		],
		sessionManager: { appendCustomEntry, ensureOnDisk, flush: sessionFlush },
		setModelTemporary,
		getRoutingState: () => routingCoordinator.getStateMachine().getState(),
		restoreRoutingState: vi.fn(),
	};
	let active: Component | undefined;
	let confirm = false;
	const reviews: string[] = [];
	const showStatus = vi.fn();
	const ctx = {
		editor: { render: () => [] },
		editorContainer: {
			clear: () => {
				active = undefined;
			},
			addChild: (component: Component) => {
				active = component;
			},
		},
		ui: { terminal: { rows: 24, columns: 80 }, requestRender: vi.fn(), setFocus: vi.fn() },
		settings,
		session,
		sessionManager: { getSessionId: () => "model-review-session" },
		statusLine: { invalidate: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		showStatus,
		showWarning: vi.fn(),
		showError: vi.fn(),
		showHookCustom: (
			factory: (ui: unknown, theme: unknown, keys: unknown, done: (value: unknown) => void) => Component,
		) =>
			new Promise(resolve => {
				const component = factory(ctx.ui, {}, {}, resolve);
				reviews.push(Bun.stripANSI(component.render(80).join("\n")));
				if (confirm) component.handleInput?.("\x1b[B");
				component.handleInput?.("\r");
			}),
	} as unknown as InteractiveModeContext;
	const controller = new SelectorController(ctx);
	controller.showModelSelector();
	await Bun.sleep(0);
	const selector = active!;
	for (const character of "gemini") selector.handleInput?.(character);

	const chooseConversation = () => {
		selector.handleInput?.("\r");
		selector.handleInput?.("\r");
		selector.handleInput?.("\r");
	};
	chooseConversation();
	await Bun.sleep(0);

	expect(reviews[0]).toContain("Review model selection");
	expect(reviews[0]).toContain("google-vertex/gemini-2.5-pro · Provider default");
	expect(reviews[0].match(/google-vertex\/gemini-2\.5-pro/g)).toHaveLength(1);
	expect(reviews[0]).toContain("This conversation: anthropic/claude-sonnet-4-5 → selected model");
	expect(reviews[0]).toContain("Manual routing pin: None → selected model");
	expect(setModelTemporary).not.toHaveBeenCalled();
	expect(sessionFlush).not.toHaveBeenCalled();
	expect(active).toBe(selector);
	expect(Bun.stripANSI(selector.render(80).join("\n"))).toContain("gemini");

	confirm = true;
	chooseConversation();
	for (let index = 0; index < 100 && setModelTemporary.mock.calls.length === 0; index++) await Bun.sleep(1);
	expect(setModelTemporary).toHaveBeenCalledTimes(1);
	expect(sessionFlush).toHaveBeenCalledTimes(1);
	expect(ensureOnDisk).toHaveBeenCalledTimes(1);
	expect(appendCustomEntry).toHaveBeenCalledWith("routing_event", expect.any(Object));
	expect(routingCoordinator.getStateMachine().getState().manualPin).toBe("google-vertex/gemini-2.5-pro");
	expect(settingsFlush).not.toHaveBeenCalled();
	expect(showStatus).toHaveBeenCalledWith("This conversation: google-vertex/gemini-2.5-pro · reasoning inherit");

	controller.showModelSelector({ initialSearchInput: "gemini", initialSelector: "google-vertex/gemini-2.5-pro" });
	await Bun.sleep(0);
	const noOpSelector = active!;
	noOpSelector.handleInput?.("\r");
	noOpSelector.handleInput?.("\r");
	noOpSelector.handleInput?.("\r");
	await Bun.sleep(0);
	expect(reviews).toHaveLength(2);
	expect(setModelTemporary).toHaveBeenCalledTimes(1);
	expect(sessionFlush).toHaveBeenCalledTimes(1);
	expect(ensureOnDisk).toHaveBeenCalledTimes(1);
	expect(showStatus).toHaveBeenLastCalledWith(
		"google-vertex/gemini-2.5-pro is already applied at this scope. Nothing changed.",
	);
});

test("Abliteration review shows the selected route and refuses it when that exact connection becomes unavailable", async () => {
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
	const proposal = prepareModelSelection(session, choice, "test");
	expect(proposal?.target.model).toBe(model);
	expect(proposal?.review.changes).toContainEqual({
		field: "Active model / reasoning",
		before: "None",
		after: `${selector} · Low · hide trace`,
	});
	const high = prepareModelSelection(session, { ...choice, thinkingLevel: ThinkingLevel.High }, "test");
	expect(high?.review.changes[0].after).toBe(`${selector} · High`);
	expect(proposal?.target.thinkingLevel).toBe(ThinkingLevel.Off);
	for (const scope of ["conversation", "default", "role"] as const) {
		const selection = {
			...choice,
			scope,
			role: scope === "role" ? "smol" : undefined,
			thinkingLevel: ThinkingLevel.High,
		};
		const resolve = async () => prepareModelSelection(session, selection, "test");
		const prepared = (await resolve())!;
		const execute = vi.fn(async () => {});
		const done = vi.fn();
		const dialog = new ReviewedActionDialog(
			"model selection",
			{ review: prepared.review, resolve, execute },
			done,
			undefined,
			() => 32,
		);
		for (const width of [60, 100]) {
			const rendered = dialog
				.render(width)
				.map(line => Bun.stripANSI(line).slice(1, -1).trim())
				.join(" ");
			expect(rendered.split(selector)).toHaveLength(2);
			expect(rendered).toContain(`${selector} · High`);
			if (scope !== "role") {
				expect(rendered).toContain("This conversation: None → selected model");
				expect(rendered).toContain("Manual routing pin: None → selected model");
			}
			if (scope === "default") expect(rendered).toContain("Saved default: litellm/default:medium → selected model");
			if (scope === "role") expect(rendered).toContain("Specialist role smol: litellm/fast:low → selected model");
		}
		if (scope === "conversation") {
			selectable = false;
			dialog.handleInput("\x1b[B");
			dialog.handleInput("\r");
			await Bun.sleep(0);
			expect(Bun.stripANSI(dialog.render(100).join("\n"))).toContain("The target changed or is unavailable");
			expect(execute).not.toHaveBeenCalled();
			dialog.handleInput("\r");
			expect(done).toHaveBeenCalledWith("cancelled");
			selectable = true;
		}
	}
});
