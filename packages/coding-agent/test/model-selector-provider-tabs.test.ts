import { beforeAll, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import {
	ABLITERATION_ROUTE_IDS,
	ABLITERATION_ROUTES,
	createThinkingConfig,
	Effort,
	type Model,
	ReasoningEffort,
} from "@f5-sales-demo/pi-ai";
import { type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import type { ModelRegistry, ProviderDiscoveryState } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import {
	buildProviderModelGroups,
	filterCurrentBrowserModels,
	ModelSelectorComponent,
} from "../src/modes/components/model-selector";
import { initTheme, theme } from "../src/modes/theme/theme";

const model = (provider: string, id: string, metadata: Partial<Model> = {}): Model =>
	({
		provider,
		id,
		name: metadata.name ?? id,
		...metadata,
	}) as Model;

const state = (
	provider: string,
	status: ProviderDiscoveryState["status"] = "ok",
	stale = false,
): ProviderDiscoveryState => ({ provider, status, stale, optional: false, models: [] });

beforeAll(() => initTheme());

describe("authenticated provider model groups", () => {
	it("groups both LiteLLM transports into one tab with all seven OpenAI interaction models", () => {
		const ids = ["gpt-6-luna", "gpt-5.6-terra", "gpt-6-sol", "gpt-6-astra", "gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.5"];
		const claudeIds = ["claude-haiku-4-5", "claude-sonnet-5", "claude-opus-5-5", "claude-opus-5"];
		const metadata = (provider: string) => ({
			groupId: "litellm",
			groupLabel: "LiteLLM",
			sectionLabel: provider === "litellm" ? "OpenAI" : "Anthropic",
		});
		const groups = buildProviderModelGroups(
			[...ids.map(id => model("litellm", id)), ...claudeIds.map(id => model("anthropic", id))],
			provider => state(provider),
			[],
			"litellm",
			() => true,
			true,
			["litellm", "anthropic"],
			metadata,
			provider => ({
				provider,
				configured: true,
				credentialSource: "configuration",
				status: "connected",
				catalogFreshness: "fresh",
				selectable: true,
			}),
		);
		expect(groups).toHaveLength(1);
		expect(groups[0]?.label).toBe("LiteLLM");
		expect(groups[0]?.providers).toEqual(["litellm", "anthropic"]);
		expect(groups[0]?.stale).toBe(false);
		expect(groups[0]?.models).toHaveLength(10);
		expect(groups[0]?.models.map(item => item.selector).sort()).toEqual(
			[
				"litellm/gpt-6-luna",
				"litellm/gpt-5.6-terra",
				"litellm/gpt-6-sol",
				"litellm/gpt-6-astra",
				"litellm/gpt-5.6-luna",
				"litellm/gpt-5.6-sol",
				"litellm/gpt-5.5",
				"anthropic/claude-haiku-4-5",
				"anthropic/claude-sonnet-5",
				"anthropic/claude-opus-5-5",
			].sort(),
		);
		expect(groups[0]?.models.some(item => item.selector === "anthropic/claude-opus-5")).toBe(false);
		expect(groups[0]?.models.some(item => item.selector === "litellm/gpt-6-astra")).toBe(true);
		expect(Object.values(Settings.isolated().getModelRoles()).some(role => role?.includes("gpt-6-astra"))).toBe(
			false,
		);
		expect(new Set(groups[0]?.models.map(item => item.sectionLabel))).toEqual(new Set(["OpenAI", "Anthropic"]));
	});

	it("keeps only current GPT and per-lineage Gemini families in the browser", () => {
		const filtered = filterCurrentBrowserModels([
			model("openai-codex", "gpt-5.5"),
			model("openai-codex", "gpt-5.6-terra"),
			model("openai-codex", "gpt-5.6-luna"),
			model("openai-codex", "gpt-6-astra"),
			model("openai-codex", "gpt-6-luna"),
			model("openai-codex", "gpt-6-sol"),
			model("anthropic", "claude-opus-5"),
			model("anthropic", "claude-opus-5-5"),
			model("google-vertex", "gemini-2.5-flash"),
			model("google-vertex", "gemini-3.8-flash"),
			model("google-antigravity", "gemini-3.6-flash-tiered"),
			model("google-antigravity", "gemini-3.7-flash-tiered"),
			model("google-antigravity", "gemini-3-pro-high"),
			model("google-antigravity", "gemini-3.1-pro-high"),
			model("google-vertex", "gemini-3-pro-preview"),
			model("google-vertex", "gemini-4-argon-preview"),
			model("google-antigravity", "gemini-4-argon"),
			model("google-vertex", "gemini-3.1-pro-preview"),
			model("google-vertex", "gemini-3.1-pro-preview-customtools"),
			model("google-antigravity", "claude-sonnet-4-5-thinking"),
			model("google-antigravity", "claude-sonnet-4-6"),
			model("google-antigravity", "claude-sonnet-4-6-thinking"),
			model("google-antigravity", "gpt-oss-120b-medium"),
			model("google-antigravity", "tab_flash_lite_preview"),
			model("github-copilot", "gpt-5.4"),
			model("github-copilot", "gpt-5.6-sol"),
		]);
		expect(filtered.map(item => `${item.provider}/${item.id}`)).toEqual([
			"openai-codex/gpt-5.5",
			"openai-codex/gpt-5.6-terra",
			"openai-codex/gpt-5.6-luna",
			"openai-codex/gpt-6-astra",
			"openai-codex/gpt-6-luna",
			"openai-codex/gpt-6-sol",
			"anthropic/claude-opus-5-5",
			"google-vertex/gemini-3.8-flash",
			"google-antigravity/gemini-3.7-flash-tiered",
			"google-antigravity/gemini-3.1-pro-high",
			"google-vertex/gemini-3.1-pro-preview",
			"google-vertex/gemini-3.1-pro-preview-customtools",
			"google-antigravity/claude-sonnet-4-6",
			"google-antigravity/claude-sonnet-4-6-thinking",
			"google-antigravity/gpt-oss-120b-medium",
			"github-copilot/gpt-5.6-sol",
		]);
	});

	it("preserves historical models when an explicit --models scope requests them", () => {
		const groups = buildProviderModelGroups(
			[model("openai-codex", "gpt-5.5")],
			provider => state(provider),
			[],
			"openai-codex",
			() => true,
			false,
		);
		expect(groups[0]?.models.map(item => item.selector)).toEqual(["openai-codex/gpt-5.5"]);
	});

	it("admits successful and cached authenticated catalogs, retains failures, and separates local runtimes", () => {
		const models = [
			model("openai-codex", "gpt-6-sol"),
			model("google-vertex", "gemini-3.8-flash"),
			model("google-antigravity", "gemini-3.7-flash-tiered"),
			model("anthropic", "claude-sonnet-4-6"),
			model("ollama", "qwen3:8b"),
			model("vllm", "local-gpt"),
		];
		const states = new Map([
			["openai-codex", state("openai-codex")],
			["google-vertex", state("google-vertex", "cached", true)],
			["google-antigravity", state("google-antigravity", "cached", true)],
			["anthropic", state("anthropic", "unavailable", true)],
			["ollama", state("ollama")],
			["vllm", state("vllm", "cached", true)],
		]);

		const groups = buildProviderModelGroups(
			models,
			provider => states.get(provider),
			[],
			"google-vertex",
			provider => provider !== "google-antigravity",
		);
		expect(groups.map(group => group.id)).toEqual(["google-vertex", "anthropic", "openai-codex", "local-providers"]);
		expect(groups[0]?.label).toBe("Google Vertex AI");
		expect(groups[0]?.stale).toBe(true);
		expect(groups[3]?.models.map(item => item.provider)).toEqual(["ollama", "vllm"]);
		expect(groups[3]?.discoveryStatus).toBe("cached");
		expect(groups[3]?.stale).toBe(true);
		expect(groups.flatMap(group => group.models).some(item => item.provider === "anthropic")).toBe(true);
		expect(groups.flatMap(group => group.models).some(item => item.provider === "google-antigravity")).toBe(false);
	});

	it("uses configured-provider order before display-name order when the current provider is absent", () => {
		const models = [
			model("openai-codex", "gpt-6-sol"),
			model("google-vertex", "gemini-3.8-flash"),
			model("anthropic", "claude-sonnet-4-6"),
		];
		const groups = buildProviderModelGroups(models, provider => state(provider), ["google-vertex"]);
		expect(groups.map(group => group.id)).toEqual(["google-vertex", "anthropic", "openai-codex"]);
		expect(groups[1]?.label).toBe("Anthropic");
	});
});

function selectorHarness(
	currentModel?: Model,
	options: {
		staleVertex?: boolean;
		antigravity?: boolean;
		staticAnthropic?: boolean;
		refreshProvider?: () => Promise<void>;
		availabilityChecking?: () => boolean;
		providerAllowlist?: string[];
		ubuntuProviders?: boolean;
	} = {},
) {
	const sol = model("openai-codex", "gpt-6-sol", {
		name: "GPT-6 Sol",
		publisher: "OpenAI",
		family: "GPT-6",
		tier: "Sol",
		reasoning: true,
		thinking: createThinkingConfig([
			ReasoningEffort.None,
			Effort.Low,
			Effort.Medium,
			Effort.High,
			Effort.XHigh,
			Effort.Max,
		]),
	});
	const terra = model("openai-codex", "gpt-5.6-terra", {
		name: "GPT-5.6-Terra",
		publisher: "OpenAI",
		family: "GPT-5.6",
		tier: "Terra",
	});
	const luna = model("openai-codex", "gpt-6-luna", {
		name: "GPT-6 Luna",
		publisher: "OpenAI",
		family: "GPT-6",
		tier: "Luna",
	});
	const astra = model("openai-codex", "gpt-6-astra", {
		name: "GPT-6 Astra",
		publisher: "OpenAI",
		family: "GPT-6",
		tier: "Astra",
	});
	const vertex = model("google-vertex", "gemini-3.8-flash", {
		name: "Gemini 3.8 Flash",
		reasoning: true,
		thinking: createThinkingConfig([Effort.Low, Effort.Medium, Effort.High]),
	});
	const ollama = model("ollama", "qwen3:8b", { name: "Qwen 3 8B", publisher: "Qwen", family: "Qwen 3" });
	const claude = model("anthropic", "claude-sonnet-5", { name: "Claude Sonnet 5" });
	const vllm = model("vllm", "local-tool-model", { name: "Local Tool Model" });
	const models = [
		sol,
		terra,
		luna,
		astra,
		model("openai-codex", "gpt-5.5", { name: "GPT-5.5" }),
		vertex,
		model("google-vertex", "gemini-2.5-flash", { name: "Gemini 2.5 Flash" }),
		model("google-antigravity", "gemini-3.1-pro-high-vertex", {
			name: "Gemini 3.1 Pro High (Vertex, Antigravity)",
		}),
		...(options.ubuntuProviders ? [claude, vllm] : []),
		ollama,
	];
	const states = new Map([
		["openai-codex", state("openai-codex")],
		["google-vertex", state("google-vertex", options.staleVertex ? "cached" : "ok", options.staleVertex ?? false)],
		["google-antigravity", state("google-antigravity")],
		["anthropic", state("anthropic")],
		["vllm", state("vllm")],
		["ollama", state("ollama")],
	]);
	if (options.staticAnthropic) states.delete("anthropic");
	const refreshProvider = vi.fn(options.refreshProvider ?? (async () => undefined));
	const registry = {
		authStorage: { hasAuth: (provider: string) => provider !== "google-antigravity" || options.antigravity === true },
		refresh: vi.fn(async () => undefined),
		refreshProvider,
		getError: () => undefined,
		getAll: () => models,
		getAvailable: () => models,
		getProviderDiscoveryState: (provider: string) => states.get(provider),
		getProviderAccessState: (provider: string) => ({
			provider,
			configured: true,
			credentialSource: provider === "ollama" || provider === "vllm" ? "keyless" : "stored-oauth",
			status: provider === "google-vertex" && options.staleVertex ? "unreachable" : "connected",
			catalogFreshness: provider === "google-vertex" && options.staleVertex ? "stale" : "fresh",
			selectable: !(provider === "google-vertex" && options.staleVertex) && !options.availabilityChecking?.(),
		}),
	} as unknown as ModelRegistry;
	const onSelect = vi.fn();
	const selector = new ModelSelectorComponent(
		{ requestRender: vi.fn() } as unknown as TUI,
		currentModel ?? sol,
		Settings.isolated({ modelProviderAllowlist: options.providerAllowlist ?? [] }),
		registry,
		[],
		onSelect,
		() => {},
		{ temporaryOnly: true },
	);
	return { selector, onSelect, refreshProvider };
}

describe("provider-tab model selector", () => {
	for (const width of [40, 100]) {
		it(`pages complete selected-model details and provider errors at width ${width}`, async () => {
			const provider = "synthetic-provider-with-a-long-identifier";
			const providerLabel = "Synthetic Provider With A Deliberately Long Display Name";
			const selectorValue = `${provider}/model-with-a-long-café-東京-selector`;
			const description =
				"This ANSI café 東京 model description must remain complete across every narrow terminal detail page. DESCRIPTION-END";
			const providerError =
				"Synthetic provider status explains every recovery action without dropping words. STATUS-END";
			const selectedModel = model(provider, "model-with-a-long-café-東京-selector", {
				name: "Synthetic Model With A Deliberately Long Café 東京 Display Name",
				description: `\u001b[33m${description}\u001b[39m`,
			});
			const registry = {
				getAll: () => [selectedModel],
				getAvailable: () => [selectedModel],
				getError: () => undefined,
				getProviderInventory: () => [provider],
				getProviderPickerMetadata: () => ({ groupId: provider, groupLabel: providerLabel }),
				getProviderDiscoveryState: () => ({
					...state(provider, "unavailable", true),
					error: providerError,
					models: [selectedModel.id],
				}),
			} as unknown as ModelRegistry;
			const selector = new ModelSelectorComponent(
				{ requestRender: vi.fn(), terminal: { rows: 18 } } as unknown as TUI,
				selectedModel,
				Settings.isolated(),
				registry,
				[],
				vi.fn(),
				vi.fn(),
			);
			await Bun.sleep(0);

			const pages: string[] = [];
			const detailLines: string[] = [];
			for (let page = 0; page < 16; page += 1) {
				const rendered = selector.render(width);
				expect(rendered.every(line => visibleWidth(line) === width)).toBe(true);
				const content = rendered.map(line => Bun.stripANSI(line).slice(1, -1).trim());
				const plain = content.join("\n");
				expect(plain).toContain("Synthetic Model");
				pages.push(plain);
				const paging = plain.match(/details (\d+)–(\d+) of (\d+)/u);
				const detailsIndex = content.indexOf("Details");
				const actionsIndex = content.indexOf("Actions");
				expect(detailsIndex).toBeGreaterThan(content.findIndex(line => line.includes("❯")));
				expect(actionsIndex).toBeGreaterThan(detailsIndex);
				detailLines.push(...content.slice(detailsIndex + 1, actionsIndex).filter(Boolean));
				if (!paging || paging[2] === paging[3]) break;
				selector.handleInput("\x1b[6~");
			}
			const reconstructed = detailLines.join("").replace(/\s+/gu, "");
			for (const expected of [selectorValue, description, providerError]) {
				expect(reconstructed).toContain(expected.replace(/\s+/gu, ""));
			}
			if (width === 40) {
				expect(pages.some(page => page.includes("details"))).toBe(true);
				expect(reconstructed).toContain("Model:SyntheticModelWithADeliberatelyLongCafé東京DisplayName");
				expect(reconstructed).toContain(providerLabel.replace(/\s+/gu, ""));
			} else {
				expect(reconstructed).not.toContain("Model:SyntheticModel");
			}
		});
	}

	it("labels a connected static provider without suggesting an ineffective refresh", async () => {
		const { selector } = selectorHarness(undefined, {
			ubuntuProviders: true,
			providerAllowlist: ["anthropic"],
			staticAnthropic: true,
		});
		await Bun.sleep(0);

		const rendered = Bun.stripANSI(selector.render(180).join("\n"));
		expect(rendered).toContain("Connected");
		expect(rendered).not.toContain("Anthropic: Connected");
		expect(rendered).not.toContain("availability unverified");
	});

	it("renders Claude tier labels, role badges, and canonical thinking choices", async () => {
		const haiku = model("anthropic", "claude-haiku-4-5-20251001", {
			name: "Claude Haiku 4.5",
			reasoning: true,
			thinking: createThinkingConfig([Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]),
		});
		const sonnet = model("anthropic", "claude-sonnet-5", {
			name: "Claude Sonnet 5",
			reasoning: true,
			thinking: createThinkingConfig([
				Effort.Minimal,
				Effort.Low,
				Effort.Medium,
				Effort.High,
				Effort.XHigh,
				Effort.Max,
			]),
		});
		const opus = model("anthropic", "claude-opus-5-5", {
			name: "Claude Opus 5.5",
			reasoning: true,
			thinking: createThinkingConfig([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]),
		});
		const models = [haiku, sonnet, opus];
		const settings = Settings.isolated({
			modelRoles: {
				smol: "anthropic/claude-haiku-4-5-20251001:low",
				default: "anthropic/claude-sonnet-5:medium",
				slow: "anthropic/claude-opus-5-5:high",
				plan: "anthropic/claude-opus-5-5:high",
			},
		});
		const registry = {
			authStorage: { hasAuth: () => true },
			refresh: vi.fn(async () => undefined),
			refreshProvider: vi.fn(async () => undefined),
			getError: () => undefined,
			getAll: () => models,
			getAvailable: () => models,
			getProviderDiscoveryState: () => state("anthropic"),
		} as unknown as ModelRegistry;
		const selector = new ModelSelectorComponent(
			{ requestRender: vi.fn() } as unknown as TUI,
			sonnet,
			settings,
			registry,
			[],
			vi.fn(),
			() => {},
			{ temporaryOnly: true },
		);
		await Bun.sleep(0);
		let rendered = Bun.stripANSI(selector.render(180).join("\n"));
		expect(rendered).toContain("Models:   Anthropic");
		expect(rendered).toContain("Assignment");
		expect(rendered).toContain("Claude Haiku 4.5");
		expect(rendered).toContain("Claude Sonnet 5");
		expect(rendered).toContain("Claude Opus 5.5");
		expect(rendered).not.toContain("Claude Opus 5\n");
		expect(rendered).toContain("Fast");
		expect(rendered).toContain("Default");
		expect(rendered).toContain("Thinking");
		expect(rendered).toContain("Architect");

		for (const character of "sonnet") selector.handleInput(character);
		selector.handleInput("\r");
		rendered = Bun.stripANSI(selector.render(100).join("\n"));
		for (const effort of ["Minimal", "Low", "Medium", "High", "Extra high", "Maximum"]) {
			expect(rendered).toContain(effort);
		}
		expect(rendered).not.toContain("Off");
	});

	it("renders provider hierarchy and exact ChatGPT tier selectors without legacy tabs", async () => {
		const { selector } = selectorHarness();
		await Bun.sleep(0);
		const rendered = Bun.stripANSI(selector.render(180).join("\n"));
		expect(rendered).not.toContain("Only showing models from configured providers");
		expect(rendered).toContain("ChatGPT");
		expect(rendered).toContain("Assignment");
		expect(rendered).not.toContain("OpenAI › GPT-5.6");
		expect(rendered).toContain("GPT-6 Sol");
		expect(rendered).toContain("GPT-5.6 Terra");
		expect(rendered).toContain("GPT-6 Luna");
		expect(rendered).toContain("GPT-6 Astra");
		expect(rendered).not.toContain("GPT-5.6 Sol");
		expect(rendered).not.toContain("GPT-5.6 Luna");
		expect(rendered).not.toContain("QUICK");
		expect(rendered).not.toContain("ALL MODELS");
		expect(rendered).not.toContain("Gemini 3.8 Flash");
	});

	it("applies the normal picker allowlist without changing explicit model resolution", async () => {
		const { selector } = selectorHarness(undefined, { providerAllowlist: ["google-vertex"] });
		await Bun.sleep(0);
		const rendered = Bun.stripANSI(selector.render(180).join("\n"));
		expect(rendered).toContain("Models:   Google Vertex AI");
		expect(rendered).not.toContain("ChatGPT");
		expect(rendered).not.toContain("Only showing models from configured providers");
	});

	it("renders the Ubuntu allowlist as four groups with only vLLM in Local Providers", async () => {
		const { selector } = selectorHarness(undefined, {
			ubuntuProviders: true,
			providerAllowlist: ["anthropic", "openai-codex", "google-vertex", "vllm"],
		});
		await Bun.sleep(0);

		let rendered = Bun.stripANSI(selector.render(180).join("\n"));
		const header = rendered
			.split("\n")
			.find(line => line.includes("Models:"))
			?.trim();
		expect(header).toContain("Models:");
		expect(header).toContain("Google Vertex AI");
		expect(rendered).toContain("Local Providers");
		expect(rendered).not.toContain("Only showing models from configured providers");

		selector.handleInput("\t");
		selector.handleInput("\t");
		selector.handleInput("\t");
		await Bun.sleep(0);
		rendered = Bun.stripANSI(selector.render(180).join("\n"));
		expect(rendered).toContain("Local Providers");
		expect(rendered).toContain("vllm/local-tool-model");
		expect(rendered).not.toContain("[ollama/");
	});

	it("searches globally, groups providers, and clearing restores the active provider", async () => {
		const { selector } = selectorHarness();
		await Bun.sleep(0);
		for (const character of "gemini") selector.handleInput(character);
		let rendered = Bun.stripANSI(selector.render(180).join("\n"));
		expect(rendered).toContain("Gemini 3.8 Flash");
		expect(rendered).toContain("google-vertex/gemini-3.8-flash");
		for (let index = 0; index < 6; index += 1) selector.handleInput("\x7f");
		rendered = Bun.stripANSI(selector.render(180).join("\n"));
		expect(rendered).toContain("GPT-6 Sol");
		expect(rendered).not.toContain("Gemini 3.8 Flash");
	});

	it("uses each layout to show provider identity once in mixed search and recovers the local backend", async () => {
		const { selector } = selectorHarness(undefined, { antigravity: true });
		await Bun.sleep(0);
		for (const character of "gemini") selector.handleInput(character);
		const wide = Bun.stripANSI(selector.render(100).join("\n"));
		expect(wide).toContain("Gemini 3.1 Pro High (Vertex, Antigravity)");
		expect(wide).toContain("Google Vertex AI");
		expect(wide).not.toContain("Provider: Google Vertex AI");
		const compact = Bun.stripANSI(selector.render(60).join("\n"));
		expect(compact).toContain("Provider: Google Vertex AI");
		selector.handleInput("\x1b[A");
		expect(Bun.stripANSI(selector.render(100).join("\n"))).toContain("Provider: Antigravity");

		selector.handleInput("\x1b");
		selector.handleInput("\t");
		selector.handleInput("\t");
		selector.handleInput("\t");
		await Bun.sleep(0);
		const local = Bun.stripANSI(selector.render(60).join("\n"));
		expect(local).toContain("Local Providers");
		expect(local).toContain("Provider: Ollama");
		expect(local.match(/Tab: provider/g)).toHaveLength(1);
		expect(local).not.toContain("(tab to cycle)");
	});

	it("allows exact provider selectors containing the secondary-role shortcut", async () => {
		const { selector } = selectorHarness(undefined, { antigravity: true });
		await Bun.sleep(0);
		for (const character of "google-vertex/gemini-3.8-flash") selector.handleInput(character);
		const rendered = Bun.stripANSI(selector.render(180).join("\n"));
		expect(selector.getSearchInput().getValue()).toBe("google-vertex/gemini-3.8-flash");
		expect(rendered).toContain("Gemini 3.8 Flash");
		expect(rendered).not.toContain("Action for:");
		expect(rendered).not.toContain("google-antigravity/");
	});

	it("does not return non-current catalog versions through global search", async () => {
		const { selector } = selectorHarness();
		await Bun.sleep(0);
		for (const character of "gemini-2.5-flash") selector.handleInput(character);
		const rendered = Bun.stripANSI(selector.render(180).join("\n"));
		expect(rendered).toContain("No matching models");
		expect(rendered).not.toContain("google-vertex/gemini-2.5-flash");
	});

	it("describes retained cached inventory and refreshes it with Ctrl+R", async () => {
		const current = model("google-vertex", "gemini-3.8-flash");
		let finishRefresh: (() => void) | undefined;
		const pendingRefresh = new Promise<void>(resolve => {
			finishRefresh = resolve;
		});
		const { selector, refreshProvider } = selectorHarness(current, {
			staleVertex: true,
			refreshProvider: () => pendingRefresh,
		});
		await Bun.sleep(0);
		let rendered = Bun.stripANSI(selector.render(120).join("\n"));
		expect(rendered).toContain("Google Vertex AI");
		expect(rendered).not.toContain("Google Vertex AI (stale)");
		expect(rendered).toContain("Refreshing Google Vertex AI model list");
		expect(rendered).not.toContain("Unavailable · reconnect");
		expect(rendered).toContain("Ctrl+R: refresh");

		selector.handleInput("\x12");
		await Bun.sleep(0);
		expect(refreshProvider).toHaveBeenCalledWith("google-vertex", "online");
		rendered = Bun.stripANSI(selector.render(120).join("\n"));
		expect(rendered).toContain("Refreshing Google Vertex AI model list");
		expect(rendered).not.toContain("Unavailable · reconnect");

		finishRefresh?.();
		await Bun.sleep(0);
	});

	it("never activates a stale disabled row", async () => {
		const current = model("google-vertex", "gemini-3.8-flash");
		const { selector, onSelect } = selectorHarness(current, { staleVertex: true });
		await Bun.sleep(0);
		const rendered = Bun.stripANSI(selector.render(120).join("\n"));
		expect(rendered).toContain("Gemini 3.8 Flash");
		expect(rendered).toContain("Unavailable");
		expect(rendered).toContain("refresh this provider.");
		expect(Bun.stripANSI(selector.render(60).join("\n"))).toContain("Unavailable");

		selector.handleInput("\r");
		selector.handleInput("\r");
		selector.handleInput("\r");
		await Bun.sleep(0);

		expect(onSelect).not.toHaveBeenCalled();
		expect(Bun.stripANSI(selector.render(120).join("\n"))).not.toContain("Action for:");
	});

	it("supports keyboard tab navigation and narrow rendering", async () => {
		const { selector, refreshProvider } = selectorHarness();
		await Bun.sleep(0);
		selector.handleInput("\t");
		await Bun.sleep(0);
		const vertex = Bun.stripANSI(selector.render(52).join("\n"));
		expect(vertex).toContain("Gemini 3.8 Flash");
		expect(vertex).not.toContain("GPT-5.6 Sol");
		expect(refreshProvider).toHaveBeenCalledWith("google-vertex", "online");

		selector.handleInput("\t");
		await Bun.sleep(0);
		const local = Bun.stripANSI(selector.render(52).join("\n"));
		expect(local).toContain("Local Providers");
		expect(local).toContain("Qwen 3");
		expect(local).toContain("ollama/qwen3:8b");
	});

	it("uses Gemini's provider-specific thinking levels instead of the OpenAI effort ladder", async () => {
		const { selector } = selectorHarness();
		await Bun.sleep(0);
		selector.handleInput("\t");
		await Bun.sleep(0);
		selector.handleInput("\r");
		const picker = Bun.stripANSI(selector.render(100).join("\n"));
		expect(picker).not.toContain("Minimal");
		expect(picker).toContain("Low");
		expect(picker).toContain("Medium");
		expect(picker).toContain("High");
		expect(picker).not.toContain("Off");
		expect(picker).not.toContain("xHigh");
		expect(picker).not.toContain("Maximum");
	});

	it("keeps exact reasoning metadata when selecting Sol", async () => {
		const { selector, onSelect } = selectorHarness();
		await Bun.sleep(0);
		for (const character of "sol") selector.handleInput(character);
		selector.handleInput("\r");
		for (let index = 0; index < 5; index += 1) selector.handleInput("\x1b[B");
		selector.handleInput("\r");
		selector.handleInput("\r");
		selector.handleInput("\r");
		expect(onSelect).toHaveBeenCalledWith(
			expect.objectContaining({
				model: expect.objectContaining({ id: "gpt-6-sol" }),
				scope: "conversation",
				thinkingLevel: Effort.XHigh,
				selector: "openai-codex/gpt-6-sol",
			}),
		);
	});
});

it("keeps model rows and panel height fixed while the refresh spinner advances and settles", async () => {
	let pending: Promise<void> | undefined;
	const { selector } = selectorHarness(undefined, {
		refreshProvider: async () => {
			await pending;
			pending = undefined;
		},
		availabilityChecking: () => pending !== undefined,
	});
	await Bun.sleep(20);
	const before = new Map([52, 120].map(width => [width, Bun.stripANSI(selector.render(width).join("\n"))]));
	const gate = Promise.withResolvers<void>();
	pending = gate.promise;
	selector.handleInput("\x12");
	await Bun.sleep(10);
	const first = Bun.stripANSI(selector.render(120).join("\n"));
	await Bun.sleep(120);
	const second = Bun.stripANSI(selector.render(120).join("\n"));
	try {
		expect(first).not.toBe(second);
		for (const [width, idle] of before) {
			const refreshing = Bun.stripANSI(selector.render(width).join("\n"));
			expect(refreshing.split("\n").length).toBe(idle.split("\n").length);
			expect(refreshing.split("\n").findIndex(line => line.includes("GPT-5.6 Sol"))).toBe(
				idle.split("\n").findIndex(line => line.includes("GPT-5.6 Sol")),
			);
		}
	} finally {
		gate.resolve();
	}
	await Bun.sleep(20);
	for (const [width, idle] of before) {
		expect(Bun.stripANSI(selector.render(width).join("\n"))).toBe(idle);
	}
});

async function abliterationHarness(
	options: {
		active?: string;
		defaultRole?: string;
		providerAllowlist?: string[];
		hidden?: string;
		unavailable?: string[];
		scoped?: string[];
		search?: string;
	} = {},
) {
	const models = [
		["abliterated-model-large", "Abliterated Large"],
		["abliterated-model", "Abliterated Model"],
		["abliterated-model-large-flash", "Abliterated Large Flash"],
		["abliterated-model-large-v2", "Abliterated Large v2"],
	].flatMap(([id, name]) =>
		ABLITERATION_ROUTE_IDS.map(provider =>
			model(provider, id, {
				name,
				api: ABLITERATION_ROUTES[provider].api,
				input: id.endsWith("flash") || id === "abliterated-model" ? ["text", "image"] : ["text"],
				contextWindow: id.endsWith("flash") ? 1_048_576 : 1_000_000,
				cost: {
					input: 0.5,
					output: 2,
					cacheRead: Number("0.0000001") * 1_000_000,
					cacheWrite: 0.5,
					pricingKnown: true,
				},
				visibility: options.hidden === `${provider}/${id}` ? "hide" : undefined,
				reasoning: true,
				thinking: createThinkingConfig(
					provider === "abliteration-responses" && id === "abliterated-model"
						? [ReasoningEffort.None, Effort.Low, Effort.High]
						: [ReasoningEffort.None, Effort.Low, Effort.High, Effort.Max],
					"effort",
					id.endsWith("v2") ? Effort.Max : Effort.High,
				),
			}),
		),
	);
	const exact = (candidate: Model) => `${candidate.provider}/${candidate.id}`;
	const unavailable = new Set(options.unavailable);
	const registry = {
		getError: () => undefined,
		getAll: () => models,
		getAvailable: () => models,
		getProviderAccessState: (provider: string) => ({ selectable: !unavailable.has(provider) }),
		getProviderDiscoveryState: (provider: string) => state(provider),
		getProviderPickerMetadata: (provider: keyof typeof ABLITERATION_ROUTES) => ({
			groupId: "abliteration",
			groupLabel: "Abliteration",
			sectionLabel: ABLITERATION_ROUTES[provider].label,
		}),
	} as unknown as ModelRegistry;
	const onSelect = vi.fn();
	const selector = new ModelSelectorComponent(
		{ terminal: { rows: 32 }, requestRender: vi.fn() } as unknown as TUI,
		models.find(candidate => exact(candidate) === options.active),
		Settings.isolated({
			modelProviderAllowlist: options.providerAllowlist ?? [],
			...(options.defaultRole ? { modelRoles: { default: options.defaultRole } } : {}),
		}),
		registry,
		models.filter(candidate => options.scoped?.includes(exact(candidate))).map(model => ({ model })),
		onSelect,
		vi.fn(),
		{ initialSearchInput: options.search, currentThinkingLevel: ThinkingLevel.Low },
	);
	await Bun.sleep(0);
	const press = (...keys: string[]) => {
		for (const key of keys) selector.handleInput(key);
	};
	const rows = (width = 110) => selector.render(width).map(Bun.stripANSI);
	const focus = () => rows().find(row => row.includes(theme.nav.cursor));
	const choose = (label: string) => {
		for (let i = 0; i < 10; i++) {
			if (focus()?.includes(label)) {
				press("\r");
				return;
			}
			press("\x1b[B");
		}
		throw new Error(`Could not find ${label} in ${rows().join("\n")}`);
	};
	return { selector, press, rows, focus, choose, onSelect, unavailable };
}

describe("Abliteration model picker", () => {
	it.each([undefined, "abliterated"])("groups models in catalog order in tab or search (%p)", async search => {
		const { rows, press } = await abliterationHarness({ search });
		const names = rows().flatMap(
			row =>
				row.match(
					/^│\s*(?:❯ )?(Abliterated (?:Large v2|Large Flash|Model|Large · Legacy · deprecated))(?=\s{2,})/,
				)?.[1] ?? [],
		);
		expect(names).toEqual(["Abliterated Large v2", "Abliterated Large Flash", "Abliterated Model"]);
		const wide = rows().join("\n");
		expect(wide).toContain("Coding and long text");
		expect(wide).not.toContain("Model: Abliterated Large v2");
		expect(wide).not.toContain("Provider: Abliteration");
		expect(wide).not.toContain("Assignments: Unassigned");
		const compact = rows(60).join("\n");
		expect(compact).toContain("Assignments: Unassigned");
		if (search) expect(compact).toContain("Provider: Abliteration");
		else expect(compact).not.toContain("Provider: Abliteration");
		press("\x1b[B");
		expect(rows().join("\n")).toContain("Screenshots and long text-and-image inputs");
		expect(rows().join("\n")).toContain("Text, images");
		expect(rows().join("\n")).toContain("1,048,576 tokens");
		expect(rows().join("\n")).toContain("$0.5 input · $2 output · $0.1 cached input");
		for (const row of rows(40)) expect(visibleWidth(row)).toBeLessThanOrEqual(40);
	});

	it("preselects High for new models and exposes the provider default and trace behavior", async () => {
		const { press, rows, focus } = await abliterationHarness();
		press("\r");
		expect(focus()).toContain("High");
		const screen = rows().join("\n");
		expect(screen).toContain("Standard · Chat Completions");
		expect(screen).toContain("Low · hide trace");
		expect(screen).toContain("Provider default · Maximum");
		expect(screen).toContain("Starting point for multi-step work");
		const narrow = rows(40);
		expect(narrow.map(row => row.replace(/^│|│$/g, "").trim()).join(" ")).toContain("Standard · Chat Completions");
		expect(narrow.join("\n")).toContain("Advanced connection options");
		for (const row of narrow) expect(visibleWidth(row)).toBeLessThanOrEqual(40);
	});

	it("keeps the active route and valid effort ahead of the saved route", async () => {
		const { press, rows, focus } = await abliterationHarness({
			active: "abliteration-messages/abliterated-model-large-v2",
			defaultRole: "abliteration-responses/abliterated-model-large-v2:max",
		});
		press("\r");
		expect(rows().join("\n")).toContain("Connection: Messages");
		expect(focus()).toContain("Low");
	});

	it("uses the available saved connection and its reasoning when the active connection is unavailable", async () => {
		const { press, rows, focus } = await abliterationHarness({
			active: "abliteration-messages/abliterated-model-large-v2",
			defaultRole: "abliteration-responses/abliterated-model-large-v2:max",
			unavailable: ["abliteration-messages"],
		});
		press("\r");
		expect(rows().join("\n")).toContain("Connection: Responses");
		expect(focus()).toContain("Maximum");
	});

	it("leaves an exact retired route search empty", async () => {
		const { press, rows, onSelect } = await abliterationHarness({
			search: "abliteration-messages/abliterated-model-large",
		});
		expect(rows().join("\n")).toContain("No matching models");
		press("\r");
		expect(onSelect).not.toHaveBeenCalled();
	});

	it("keeps the saved route and effort for that model", async () => {
		const { press, rows, focus } = await abliterationHarness({
			defaultRole: "abliteration-responses/abliterated-model-large-v2:max",
		});
		press("\r");
		expect(rows().join("\n")).toContain("Connection: Responses");
		expect(focus()).toContain("Maximum");
		expect(rows().join("\n")).not.toContain("Reasoning: Maximum");
		expect(rows().join("\n")).toContain("For difficult work where response time matters less.");
		press("\r");
		expect(rows().join("\n")).toContain("Future conversations keep their saved default.");
		expect(rows().join("\n")).not.toContain("Changes only this conversation");
	});

	it("keeps qualified search exact and recalculates effort after changing connection", async () => {
		const { press, rows, focus, choose, onSelect } = await abliterationHarness({
			search: "abliteration/abliterated-model",
			defaultRole: "abliteration/abliterated-model:max",
		});
		press("\r");
		expect(focus()).toContain("Maximum");
		choose("Advanced connection options");
		press("\x1b[A");
		expect(
			rows(40)
				.map(row => row.replace(/^│|│$/g, "").trim())
				.join(" "),
		).toContain("Native URL fetch and input-token counting");
		choose("Responses");
		expect(rows().join("\n")).toContain("Connection: Responses");
		expect(rows().join("\n")).not.toContain("Maximum");
		expect(focus()).toContain("High");
		press("\r", "\r");
		expect(onSelect).toHaveBeenCalledWith(
			expect.objectContaining({
				selector: "abliteration-responses/abliterated-model",
				scope: "conversation",
				thinkingLevel: "high",
			}),
		);
	});

	it("keeps an exact available route ahead of the normal route preference", async () => {
		const { press, onSelect } = await abliterationHarness({
			search: "abliteration-messages/abliterated-model-large-v2",
		});
		press("\r", "\r", "\r");
		expect(onSelect).toHaveBeenCalledWith(
			expect.objectContaining({
				selector: "abliteration-messages/abliterated-model-large-v2",
			}),
		);
	});

	it("applies the allowlist and visibility before offering connections", async () => {
		const { press, rows, choose } = await abliterationHarness({
			providerAllowlist: ["abliteration", "abliteration-responses"],
			hidden: "abliteration/abliterated-model-large-v2",
		});
		press("\r");
		expect(rows().join("\n")).toContain("Connection: Responses");
		choose("Advanced connection options");
		const screen = rows().join("\n");
		expect(screen).not.toContain("Chat Completions");
		expect(screen).not.toContain("Messages");
	});

	it("does not offer routes outside the explicit models scope", async () => {
		const { press, rows, choose } = await abliterationHarness({
			scoped: ["abliteration-messages/abliterated-model-large-v2"],
		});
		press("\r");
		expect(rows().join("\n")).toContain("Connection: Messages");
		choose("Advanced connection options");
		expect(rows().join("\n")).not.toContain("Chat Completions");
	});

	it("recovers from a stale selected route without applying it or changing the assignment on Escape", async () => {
		const { press, rows, choose, onSelect, unavailable } = await abliterationHarness();
		press("\r");
		choose("Advanced connection options");
		choose("Messages");
		press("\r");
		unavailable.add("abliteration-messages");
		press("\r");
		expect(rows().join("\n")).toContain("Messages · Unavailable");
		expect(onSelect).not.toHaveBeenCalled();
		choose("Standard");
		press("\x1b", "\x1b");
		expect(onSelect).not.toHaveBeenCalled();
	});
});
