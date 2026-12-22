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

async function harness() {
	const current = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const target = getBundledModel("google-vertex", "gemini-2.5-pro")!;
	const settings = Settings.isolated();
	settings.set("modelRoles", { default: "anthropic/claude-sonnet-4-5:inherit" });
	const settingsFlush = vi.spyOn(settings, "flush");
	const catalog = vi.fn(() => [current, target]);
	const getApiKey = vi.fn(async () => "synthetic-runtime-key");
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
		sessionId: "picker-session",
		settings,
		routingCoordinator,
		modelRegistry: {
			getAll: catalog,
			getApiKey,
		},
		scopedModels: [
			{ model: current, thinkingLevel: ThinkingLevel.Inherit },
			{ model: target, thinkingLevel: ThinkingLevel.Inherit },
		],
		sessionManager: { appendCustomEntry, ensureOnDisk, flush: sessionFlush },
		setModelTemporary,
		scheduleModelSelection: vi.fn(async (apply: () => Promise<void>): Promise<"applied" | "pending"> => {
			await apply();
			return "applied";
		}),
		getRoutingState: () => routingCoordinator.getStateMachine().getState(),
		getModelPickerStatus: () => ({
			model: session.model,
			manualPin: session.getRoutingState().manualPin,
			savedFamily: settings.inspectScopes("routing.defaultModelFamily").userValue,
			savedModel: settings.inspectScopes("modelRoles").userValue.default,
		}),
		restoreRoutingState: vi.fn(),
	};
	let active: Component | undefined;
	const showHookCustom = vi.fn();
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
		statusLine: { invalidate: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		showStatus,
		showWarning: vi.fn(),
		showError: vi.fn(),
		showHookCustom,
	} as unknown as InteractiveModeContext;
	const controller = new SelectorController(ctx);
	async function openPicker() {
		controller.showModelSelector({ initialSearchInput: "gemini", initialSelector: "google-vertex/gemini-2.5-pro" });
		await Bun.sleep(0);
		return active!;
	}
	const selector = await openPicker();
	const press = (...keys: string[]) => {
		for (const key of keys) selector.handleInput?.(key);
	};
	const render = () => Bun.stripANSI(selector.render(100).join("\n"));
	const chooseScope = () => {
		press(enter, enter);
		expect(render()).toContain("Pin this model for this conversation");
		expect(getApiKey).not.toHaveBeenCalled();
	};
	return {
		current,
		target,
		settings,
		settingsFlush,
		catalog,
		getApiKey,
		session,
		sessionFlush,
		ensureOnDisk,
		appendCustomEntry,
		setModelTemporary,
		showStatus,
		showHookCustom,
		controller,
		getActive: () => active!,
		openPicker,
		press,
		render,
		chooseScope,
		isPickerOpen: () => active === selector,
	};
}

const enter = "\r";
const down = "\x1b[B";
const escapeKey = "\x1b";

test("scoped launches keep the family screen and disable both family previews", async () => {
	const h = await harness();
	h.controller.showModelSelector();
	const selector = h.getActive();
	const render = () => Bun.stripANSI(selector.render(55).join("\n"));
	expect(render()).toContain("Anthropic · LiteLLM · Unavailable (--models)");
	expect(render()).toContain("OpenAI · LiteLLM · Unavailable (--models)");
	selector.handleInput?.(down);
	selector.handleInput?.(enter);
	expect(render()).toContain("Browse individual models…");
	selector.handleInput?.("\x1b[A");
	selector.handleInput?.(enter);
	await Bun.sleep(0);
	expect(render()).toContain("Showing models from --models scope");
	selector.handleInput?.("\x06");
	expect(render()).toContain("Search all providers");
	selector.handleInput?.(escapeKey);
	expect(render()).toContain("Saved for new conversations");
	selector.handleInput?.(escapeKey);
	expect(h.getActive()).not.toBe(selector);
});

test("the temporary picker opens directly on the individual catalog", async () => {
	const h = await harness();
	h.controller.showModelSelector({ temporaryOnly: true });
	const selector = h.getActive();
	await Bun.sleep(0);
	selector.handleInput?.("\x06");
	expect(Bun.stripANSI(selector.render(100).join("\n"))).toContain("Search all providers");
});

test.each([{ keys: [down] }, { keys: [down, down, enter] }])(
	"reviews the saved family from either default action",
	async ({ keys }) => {
		const h = await harness();
		h.settings.set("routing.defaultModelFamily", "litellm/anthropic");
		h.chooseScope();
		h.press(...keys, enter);
		expect(h.render()).toContain("Anthropic · LiteLLM is saved for new conversations");
		expect(h.getApiKey).not.toHaveBeenCalled();
		h.press(escapeKey);
		expect(h.settings.get("routing.defaultModelFamily")).toBe("litellm/anthropic");
		h.press(enter, enter);
		await Bun.sleep(0);
		expect(h.settings.get("routing.defaultModelFamily")).toBe("none");
		expect(h.settings.getModelRole("default")).toBe("google-vertex/gemini-2.5-pro");
	},
);

test("one conversation choice persists once and preserves saved roles", async () => {
	const h = await harness();
	const roles = { ...h.settings.getModelRoles() };
	h.chooseScope();
	h.press(escapeKey);
	expect(h.render()).toContain("Reasoning");
	expect(h.getApiKey).not.toHaveBeenCalled();
	h.press(enter);

	const auth = Promise.withResolvers<string>();
	h.getApiKey.mockImplementationOnce(() => auth.promise);
	h.press(enter, enter, enter);
	expect(h.getApiKey).toHaveBeenCalledTimes(1);
	expect(h.isPickerOpen()).toBe(true);
	expect(h.setModelTemporary).not.toHaveBeenCalled();
	auth.resolve("synthetic-runtime-key");
	await Bun.sleep(0);

	expect(h.isPickerOpen()).toBe(false);
	expect(h.setModelTemporary.mock.calls).toEqual([[h.target, ThinkingLevel.Inherit]]);
	expect(h.sessionFlush).toHaveBeenCalledTimes(1);
	expect(h.ensureOnDisk).toHaveBeenCalledTimes(1);
	expect(h.appendCustomEntry.mock.calls).toEqual([["routing_event", expect.any(Object)]]);
	expect(h.session.getRoutingState().manualPin).toBe("google-vertex/gemini-2.5-pro");
	expect(h.settingsFlush).not.toHaveBeenCalled();
	expect(h.settings.getModelRoles()).toEqual(roles);
	expect(h.showStatus.mock.calls).toEqual([["This conversation: google-vertex/gemini-2.5-pro · reasoning inherit"]]);
	expect(h.showHookCustom).not.toHaveBeenCalled();

	const picker = await h.openPicker();
	for (const key of [enter, enter, enter]) picker.handleInput?.(key);
	await Bun.sleep(0);
	expect(h.getApiKey).toHaveBeenCalledTimes(1);
	expect(h.sessionFlush).toHaveBeenCalledTimes(1);
	expect(h.showStatus).toHaveBeenLastCalledWith(
		"google-vertex/gemini-2.5-pro is already applied at this scope. Nothing changed.",
	);
});

test("the picker acknowledges a pending conversation choice and returns to the editor", async () => {
	const h = await harness();
	h.session.scheduleModelSelection.mockResolvedValueOnce("pending");
	h.chooseScope();
	h.press(enter);
	await Bun.sleep(0);

	expect(h.isPickerOpen()).toBe(false);
	expect(h.setModelTemporary).not.toHaveBeenCalled();
	expect(h.showStatus.mock.calls).toEqual([["After this turn: google-vertex/gemini-2.5-pro · reasoning inherit"]]);

	const [apply] = h.session.scheduleModelSelection.mock.calls[0];
	await apply();
	expect(h.session.model).toBe(h.target);
	expect(h.sessionFlush).toHaveBeenCalledTimes(1);
});

test("one default choice saves the role and switches the conversation", async () => {
	const h = await harness();
	h.chooseScope();
	h.press(down, enter);
	await Bun.sleep(0);

	expect(h.settingsFlush).toHaveBeenCalledTimes(1);
	expect(h.settings.getModelRole("default")).toBe("google-vertex/gemini-2.5-pro");
	expect(h.setModelTemporary.mock.calls).toEqual([[h.target, ThinkingLevel.Inherit]]);
	expect(h.sessionFlush).toHaveBeenCalledTimes(1);
	expect(h.showStatus.mock.calls).toEqual([["Saved default: google-vertex/gemini-2.5-pro · reasoning inherit"]]);
	expect(h.showHookCustom).not.toHaveBeenCalled();
	expect(h.isPickerOpen()).toBe(false);
});

test("one specialist role choice saves only that role and updates the badge after persistence", async () => {
	const h = await harness();
	h.chooseScope();
	h.press(down, down, enter);
	expect(h.render()).toContain("Set as SMOL (Fast)");
	h.press(escapeKey);
	expect(h.render()).toContain("Assign to role");
	expect(h.getApiKey).not.toHaveBeenCalled();
	h.press(enter, down);

	const flush = Promise.withResolvers<void>();
	h.settingsFlush.mockImplementationOnce(() => flush.promise);
	h.press(enter, enter);
	await Bun.sleep(0);
	expect(h.settingsFlush).toHaveBeenCalledTimes(1);
	expect(h.showStatus).not.toHaveBeenCalled();
	expect(h.render()).toContain("Choose a role");
	flush.resolve();
	await Bun.sleep(0);

	expect(h.settings.getModelRoles()).toEqual({
		default: "anthropic/claude-sonnet-4-5:inherit",
		smol: "google-vertex/gemini-2.5-pro",
	});
	expect(h.session.model).toBe(h.current);
	expect(h.setModelTemporary).not.toHaveBeenCalled();
	expect(h.sessionFlush).not.toHaveBeenCalled();
	expect(h.showStatus.mock.calls).toEqual([["Role smol: google-vertex/gemini-2.5-pro · reasoning inherit"]]);
	expect(h.showHookCustom).not.toHaveBeenCalled();
	expect(h.isPickerOpen()).toBe(true);
	expect(h.render()).toContain("Fast");
	expect(h.render()).not.toContain("Set as SMOL");
});

test("a removed model stays in the picker as an error without touching state", async () => {
	const h = await harness();
	h.chooseScope();
	h.catalog.mockReturnValue([h.current]);
	h.press(enter);
	await Bun.sleep(0);

	expect(h.render()).toContain("Model is no longer available: google-vertex/gemini-2.5-pro");
	expect(h.getApiKey).not.toHaveBeenCalled();
	expect(h.setModelTemporary).not.toHaveBeenCalled();
	expect(h.showStatus).not.toHaveBeenCalled();
	expect(h.isPickerOpen()).toBe(true);
});

test.each(["before selection", "during credential lookup"])("rejects a conversation change %s", async timing => {
	const h = await harness();
	h.chooseScope();
	const auth = Promise.withResolvers<string>();
	h.getApiKey.mockImplementationOnce(() => auth.promise);
	if (timing === "during credential lookup") h.press(down, enter);
	h.session.sessionId = "next-conversation";
	if (timing === "before selection") h.press(down, enter);
	auth.resolve("synthetic-runtime-key");
	await Bun.sleep(0);

	expect(h.render()).toContain("The conversation changed");
	expect(h.settingsFlush).not.toHaveBeenCalled();
	expect(h.setModelTemporary).not.toHaveBeenCalled();
	expect(h.showStatus).not.toHaveBeenCalled();
});

test("a failed default save rolls back and Enter retries the same scope", async () => {
	const h = await harness();
	const roles = { ...h.settings.getModelRoles() };
	h.chooseScope();
	h.settingsFlush.mockRejectedValueOnce(new Error("disk full"));
	h.press(down, enter);
	await Bun.sleep(0);

	expect(h.render()).toContain("Could not apply: disk full. Enter to retry.");
	expect(h.settings.getModelRoles()).toEqual(roles);
	expect(h.setModelTemporary).not.toHaveBeenCalled();
	expect(h.showStatus).not.toHaveBeenCalled();
	expect(h.isPickerOpen()).toBe(true);

	h.press(enter);
	await Bun.sleep(0);
	expect(h.settings.getModelRole("default")).toBe("google-vertex/gemini-2.5-pro");
	expect(h.setModelTemporary).toHaveBeenCalledTimes(1);
	expect(h.showStatus).toHaveBeenCalledTimes(1);
	expect(h.isPickerOpen()).toBe(false);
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
