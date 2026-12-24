import { beforeAll, expect, test, vi } from "bun:test";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import { parseSgrMouse, setKittyProtocolActive } from "@f5-sales-demo/pi-tui";
import type { ModelRegistry, ProviderAccessState } from "../src/config/model-registry";
import { ModelFamilySelectorComponent } from "../src/modes/components/model-family-selector";
import { initTheme } from "../src/modes/theme/theme";
import {
	inspectModelFamily,
	inspectModelFamilyPicker,
	listModelFamilyProviders,
	type ModelFamilyId,
	type ModelFamilyPickerState,
	type ModelFamilyReview,
} from "../src/routing/model-families";

beforeAll(() => initTheme());

const sol = getBundledModel("openai-codex", "gpt-6-sol") ?? getBundledModel("anthropic", "claude-sonnet-4-5")!;
const ordinary = { models: { balanced: sol, utility: sol, frontier: sol }, plan: sol };
const enter = "\r";
const down = "\x1b[B";
const esc = "\x1b";

function setup(
	configured: string[],
	options: { initialProvider?: string; rows?: number; width?: number; scope?: string[] } = {},
) {
	const { initialProvider, rows = 30, width = 100, scope = [] } = options;
	const providers = listModelFamilyProviders(
		{
			getLiteLLMAnthropicMessagesRoute: () => ({
				provider: "anthropic",
				baseUrl: "https://gateway.example.test/anthropic",
			}),
			getProviderAccessState: (provider: string): ProviderAccessState => ({
				provider,
				configured: configured.includes(provider),
				selectable: configured.includes(provider),
				credentialSource: provider === "litellm" || provider === "anthropic" ? "configuration" : "stored-oauth",
				catalogFreshness: "none",
				status: configured.includes(provider) ? "configured-unverified" : "unconfigured",
			}),
		},
		[],
	).filter(provider => configured.includes(provider.id));
	const inspect = vi.fn((id: ModelFamilyId): ModelFamilyReview => {
		if (id === "openai-codex/openai") return { ...ordinary, fallback: ["utility"] };
		const model = { ...sol, id, provider: "fixture" };
		return { models: { balanced: model, utility: model, frontier: model } };
	});
	const prepare = vi.fn(async (id: ModelFamilyId) => inspect(id));
	const apply = vi.fn(async (_id: ModelFamilyId, _review: ModelFamilyReview) => {});
	const onCancel = vi.fn();
	const onLogin = vi.fn();
	const refresh = vi.fn(async () => {});
	const recovery = vi.fn((_id: ModelFamilyId): ModelFamilyPickerState["recovery"] => undefined);
	const selector = new ModelFamilySelectorComponent(
		{ terminal: { rows, columns: width } as never, requestRender: vi.fn() },
		{
			providers: () => providers,
			initialProvider,
			scope,
			getStatus: () => ({ savedFamily: "none", launchModel: false, pending: false, fastMode: false }),
			inspect: id => ({ review: inspect(id), recovery: recovery(id) }),
			prepare,
			apply,
			refresh,
			onLogin,
			onCancel,
		},
	);
	return {
		selector,
		render: () => Bun.stripANSI(selector.render(width).join("\n")),
		inspect,
		prepare,
		apply,
		refresh,
		onCancel,
		onLogin,
		recovery,
	};
}

test("family navigation updates details and Enter applies the displayed family once", async () => {
	const h = setup(["litellm", "anthropic"]);
	expect(h.render()).toContain("fixture/litellm/anthropic");
	expect(h.render()).toContain("OpenAI");
	h.selector.handleInput(down);
	expect(h.render()).toContain("fixture/litellm/openai");
	expect(h.render()).not.toContain("fixture/litellm/anthropic");
	expect(h.prepare).not.toHaveBeenCalled();
	expect(h.apply).not.toHaveBeenCalled();
	const verification = Promise.withResolvers<ModelFamilyReview>();
	h.prepare.mockReturnValueOnce(verification.promise);
	h.selector.handleInput(enter);
	h.selector.handleInput(enter);
	expect(h.render()).toContain("Checking qualified routes");
	expect(h.prepare).toHaveBeenCalledTimes(1);
	verification.resolve(h.inspect("litellm/openai"));
	await Bun.sleep(0);
	expect(h.apply).toHaveBeenCalledTimes(1);
	expect(h.apply).toHaveBeenCalledWith("litellm/openai", h.inspect("litellm/openai"));
	h.selector.handleInput(enter);
	expect(h.apply).toHaveBeenCalledTimes(1);
});

test("provider focus, fallback, paging and cancellation do not verify or save", () => {
	const h = setup(["openai-codex", "litellm"], { initialProvider: "openai-codex", width: 60, rows: 20 });
	expect(h.render()).toContain("ChatGPT Plus/Pro");
	expect(h.render()).toContain("Uses default");
	expect(h.render()).toContain("Enter: apply and save");
	expect(h.render()).not.toContain("Preview");
	h.selector.handleInput("\x1b[6~");
	h.selector.handleInput(esc);
	expect(h.onCancel).toHaveBeenCalledTimes(1);
	expect(h.prepare).not.toHaveBeenCalled();
	expect(h.apply).not.toHaveBeenCalled();
});

test("changed assignments appear inline and require a fresh Enter", async () => {
	const h = setup(["litellm", "anthropic"]);
	const replacement = { ...sol, id: "newly-qualified" };
	h.render();
	const changed = { models: { balanced: replacement, utility: sol, frontier: sol } };
	h.prepare.mockResolvedValue(changed);
	h.selector.handleInput(enter);
	await Bun.sleep(0);
	expect(h.render()).toContain("Assignments changed");
	expect(h.render()).toContain("newly-qualified");
	expect(h.apply).not.toHaveBeenCalled();
	h.selector.handleInput(enter);
	await Bun.sleep(0);
	expect(h.apply).toHaveBeenCalledTimes(1);
	expect(h.apply).toHaveBeenCalledWith("litellm/anthropic", changed);
});

test("verification failure stays inline and refresh and login are separate actions", async () => {
	const h = setup(["litellm", "anthropic"]);
	h.prepare.mockResolvedValueOnce({ models: {}, error: "Gateway verification failed." });
	h.render();
	h.selector.handleInput(enter);
	await Bun.sleep(0);
	expect(h.render()).toContain("Gateway verification failed");
	h.selector.handleInput(down);
	h.selector.handleInput(down);
	expect(h.render()).toContain("fixture/litellm/openai");
	h.selector.handleInput("\t");
	h.selector.handleInput(down);
	h.selector.handleInput(enter);
	await Bun.sleep(0);
	expect(h.refresh).toHaveBeenCalledTimes(1);
	expect(h.apply).not.toHaveBeenCalled();
	h.selector.handleInput("\x1b[A");
	h.selector.handleInput(enter);
	expect(h.onLogin).toHaveBeenCalledTimes(1);
});

test("unqualified Abliteration and restricted --models scope cannot apply", () => {
	const h = setup(["abliteration"], { initialProvider: "abliteration" });
	h.inspect.mockReturnValue({ models: {}, error: "A fresh Abliteration project catalog is unavailable." });
	h.recovery.mockReturnValue({ kind: "refresh", provider: "abliteration" });
	expect(h.render()).toContain("Abliteration · Refresh catalog");
	expect(h.render()).toContain("fresh Abliteration project catalog");
	h.selector.handleInput(enter);
	expect(h.refresh).toHaveBeenCalledWith("abliteration/abliteration");
	expect(h.prepare).not.toHaveBeenCalled();

	const restricted = setup(["litellm"], { scope: ["fixture/only"] });
	expect(restricted.render()).toContain("Launch restriction · --models");
	expect(restricted.render()).toContain("fixture/only");
	restricted.selector.handleInput(enter);
	restricted.selector.handleInput("\x0c");
	expect(restricted.prepare).not.toHaveBeenCalled();
	expect(restricted.onLogin).not.toHaveBeenCalled();
});

test("cached LiteLLM details exclude unqualified models without discovery or authorization", () => {
	const makeModel = (id: string, capability: string) => ({
		...sol,
		id,
		provider: "litellm",
		api: "openai-responses",
		litellmAudit: { capability, expiresAt: Date.now() + 10_000 },
	});
	const models = [
		makeModel("gpt-6-luna", "agent"),
		makeModel("gpt-6-terra", "agent"),
		makeModel("gpt-6-sol", "agent"),
		makeModel("gpt-7-terra", "chat"),
	];
	const registry = {
		getProviderAccessState: () => ({ configured: true }),
		getProviderDiscoveryState: () => ({ status: "ok", models: models.map(model => model.id) }),
		getAvailable: () => models,
		getApiKey: vi.fn(),
		refreshProvider: vi.fn(),
	};
	const review = inspectModelFamily(registry as unknown as ModelRegistry, "litellm/openai");
	expect(review.models.balanced?.id).toBe("gpt-6-terra");
	expect(registry.getApiKey).not.toHaveBeenCalled();
	expect(registry.refreshProvider).not.toHaveBeenCalled();
});

test("groups render headings only for multiple matching families", () => {
	const h = setup(["litellm", "openai-codex", "abliteration"], { rows: 40, width: 120 });
	expect(h.render().match(/ChatGPT Plus\/Pro/g)).toHaveLength(1);
	expect(h.render().match(/Abliteration/g)).toHaveLength(1);
	expect(h.render()).toMatch(/│\s+LiteLLM\s+│/);
	h.selector.handleInput("openai");
	expect(h.render()).not.toMatch(/│\s+LiteLLM\s+│/);
	expect(h.render()).toContain("ChatGPT Plus/Pro");
	expect(h.render()).toMatch(/│\s+❯ OpenAI\s+│/);
});

test("a blocked ChatGPT row opens its setup from Enter and a rendered mouse click", () => {
	for (const keyboard of [true, false]) {
		const h = setup(["litellm", "openai-codex"], { rows: 14, width: 36 });
		h.inspect.mockImplementation(id =>
			id === "openai-codex/openai" ? { models: {}, error: "Sign in or update the connection." } : ordinary,
		);
		h.recovery.mockImplementation(id =>
			id === "openai-codex/openai" ? { kind: "login", provider: "openai-codex" } : undefined,
		);
		h.selector.handleInput("chatgpt");
		const lines = h.render().split("\n");
		const row = lines.findIndex(line => line.includes("Login Required"));
		expect(row).toBeGreaterThan(-1);
		expect(lines.join("\n")).toContain("Enter: sign in");
		expect(lines.join("\n")).not.toContain("No qualified route");
		for (const [button, end] of [
			[0, "m"],
			[32, "M"],
			[64, "M"],
		] as const) {
			const ignored = parseSgrMouse(`\x1b[<${button};5;${row + 1}${end}`)!;
			h.selector.routeMouse(ignored, row, 4);
		}
		setKittyProtocolActive(true);
		try {
			h.selector.handleInput("\x1b[13;1:2u");
		} finally {
			setKittyProtocolActive(false);
		}
		expect(h.onLogin).not.toHaveBeenCalled();
		if (keyboard) h.selector.handleInput(enter);
		else h.selector.routeMouse(parseSgrMouse(`\x1b[<0;5;${row + 1}M`)!, row, 4);
		expect(h.onLogin).toHaveBeenCalledTimes(1);
		expect(h.onLogin).toHaveBeenCalledWith(
			{ query: "chatgpt", cursor: 7, family: "openai-codex/openai" },
			"openai-codex",
		);
		expect(h.prepare).not.toHaveBeenCalled();
		expect(h.refresh).not.toHaveBeenCalled();
		expect(h.apply).not.toHaveBeenCalled();
	}
});

test("clicking a ready family highlights it and only a fresh Enter after rendering can apply", async () => {
	const h = setup(["litellm"], { rows: 32 });
	const row = h
		.render()
		.split("\n")
		.findIndex(line => /│\s+OpenAI\s+│/.test(line));
	expect(row).toBeGreaterThan(-1);
	h.selector.routeMouse(parseSgrMouse(`\x1b[<0;5;${row + 1}M`)!, row, 4);
	h.selector.handleInput(enter);
	expect(h.prepare).not.toHaveBeenCalled();
	expect(h.render()).toContain("fixture/litellm/openai");
	h.selector.handleInput(enter);
	await Bun.sleep(0);
	expect(h.apply).toHaveBeenCalledWith("litellm/openai", h.inspect("litellm/openai"));
});

test("refresh runs once for the selected provider and keeps partial assignments", async () => {
	const h = setup(["abliteration"], { rows: 32 });
	h.inspect.mockReturnValue({ models: { utility: sol }, error: "The catalog is missing the default assignment." });
	h.recovery.mockReturnValue({ kind: "unqualified", provider: "abliteration" });
	const pending = Promise.withResolvers<void>();
	h.refresh.mockReturnValue(pending.promise);
	const row = h
		.render()
		.split("\n")
		.findIndex(line => line.includes("No approved route"));
	expect(row).toBeGreaterThan(-1);
	expect(h.render()).toContain("Utility · ");
	expect(h.render()).not.toContain("No qualified route");
	h.selector.handleInput(enter);
	h.selector.routeMouse(parseSgrMouse(`\x1b[<0;5;${row + 1}M`)!, row, 4);
	h.selector.handleInput(enter);
	expect(h.refresh).toHaveBeenCalledTimes(1);
	expect(h.refresh).toHaveBeenCalledWith("abliteration/abliteration");
	expect(h.prepare).not.toHaveBeenCalled();
	expect(h.apply).not.toHaveBeenCalled();
	pending.resolve();
	await Bun.sleep(0);
	expect(h.render()).toContain("No approved route");
});

test("picker diagnosis distinguishes credentials, catalog states and a fresh unqualified subscription", () => {
	const access: ProviderAccessState = {
		provider: "openai-codex",
		status: "unconfigured",
		configured: false,
		selectable: false,
		catalogFreshness: "none",
	};
	const getAvailable = vi.fn(() => []);
	const hasOAuth = vi.fn(() => false);
	const refreshProvider = vi.fn();
	const registry = {
		getProviderAccessState: () => access,
		getProviderDiscoveryState: () => ({ status: "ok", stale: false, models: [] }),
		getLiteLLMAnthropicMessagesRoute: () => undefined,
		getAvailable,
		authStorage: { hasOAuth },
		refreshProvider,
	};
	const inspect = () => inspectModelFamilyPicker(registry as unknown as ModelRegistry, "openai-codex/openai");
	expect(listModelFamilyProviders(registry, ["abliteration"]).map(group => group.id)).toEqual([
		"litellm",
		"openai-codex",
		"google-vertex",
	]);
	expect(inspect().recovery?.kind).toBe("login");
	Object.assign(access, { configured: true, status: "connected", credentialSource: "stored-oauth" });
	expect(inspect().recovery?.kind).toBe("login");
	hasOAuth.mockReturnValue(true);
	access.status = "reauth-required";
	expect(inspect().recovery?.kind).toBe("login");
	access.status = "checking";
	expect(inspect().recovery?.kind).toBe("checking");
	access.status = "configured-unverified";
	expect(inspect().recovery?.kind).toBe("refresh");
	access.status = "unreachable";
	access.catalogFreshness = "stale";
	expect(inspect().recovery?.kind).toBe("refresh");
	expect(getAvailable).not.toHaveBeenCalled();
	access.status = "connected";
	access.catalogFreshness = "fresh";
	expect(inspect().recovery?.kind).toBe("unqualified");
	expect(inspect().review.error).toContain("missing the approved OpenAI default");
	expect(refreshProvider).not.toHaveBeenCalled();
});

test.each([
	[50, 12],
	[60, 20],
	[80, 24],
	[120, 40],
])("keeps the Actions boundary and frame stable at %i×%i", (width, rows) => {
	const h = setup(["litellm", "openai-codex", "abliteration"], { width, rows });
	const geometry = (frame: string) => {
		const lines = frame.split("\n");
		const actions = lines.findIndex(line => line.includes("Actions"));
		expect(actions).toBeGreaterThan(0);
		expect(lines.length).toBeLessThanOrEqual(rows);
		if (rows === 12) expect(lines[actions]).toMatch(/^├.*Actions.*┤$/);
		else expect(lines[actions - 1]).toMatch(/^│\s+│$/);
		return { actions, rows: lines.length, first: lines[0], last: lines.at(-1) };
	};
	const initial = h.render();
	const expected = geometry(initial);
	expect(initial).toContain("Open /login");
	h.selector.handleInput(down);
	const selected = h.render();
	expect(geometry(selected)).toEqual(expected);
	expect(selected).toContain("❯ OpenAI");
	h.selector.handleInput("\t");
	expect(h.render()).toContain("❯ Open /login");
	expect(geometry(h.render())).toEqual(expected);
	h.selector.handleInput(down);
	expect(h.render()).toContain("❯ Refresh provider catalog");
	h.selector.handleInput("\x1b[Z");
	expect(h.render()).toContain("❯ OpenAI");
	expect(geometry(h.render())).toEqual(expected);
	h.selector.handleInput("no-such-family");
	expect(geometry(h.render())).toEqual(expected);
	expect(h.render()).toContain("No matching families.");
	h.selector.handleInput(esc);
	expect(geometry(h.render())).toEqual(expected);
	expect(h.render()).toContain("❯ OpenAI");
});
