import { afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getKeybindings, setKeybindings, type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { hookFetch } from "@f5-sales-demo/pi-utils";
import { KeybindingsManager } from "../src/config/keybindings";
import { ModelRegistry } from "../src/config/model-registry";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { ModelSelectorComponent } from "../src/modes/components/model-selector";
import { initTheme } from "../src/modes/theme/theme";
import { AuthStorage } from "../src/session/auth-storage";

const vertexDescriptions = [
	["argon", "Deep reasoning for complex coding and analysis. Cloud GA Oct 13, 2026."],
	[
		"carbon",
		"Frontier reasoning for difficult coding and document-heavy work. Cloud GA Nov 10, 2026. Available to verified enterprises in select regions.",
	],
	["hydrogen", "Fast, efficient everyday coding and agent workflows. Cloud GA Nov 12, 2026."],
	["neon", "Low-latency coding, multi-step reasoning, and multimodal analysis. Cloud GA Nov 18, 2026."],
] as const;

beforeAll(() => initTheme());
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const close of cleanup.splice(0).reverse()) close();
});

async function harness(extraProviders: Record<string, unknown> = {}, rows = 24) {
	const dir = mkdtempSync(join(tmpdir(), "selector-registry-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const auth = await AuthStorage.create(join(dir, "auth.db"));
	cleanup.push(() => auth.close());
	auth.setRuntimeApiKey("google-vertex", "test-token");
	auth.setRuntimeApiKey("test-cloud", "test-token");
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({
			providers: {
				"test-cloud": {
					baseUrl: "http://test.invalid/v1",
					api: "openai-completions",
					discovery: { type: "openai-compat" },
				},
				...extraProviders,
				ollama: {
					baseUrl: "http://local.invalid/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "openai-compat" },
				},
			},
		}),
	);
	const response = { ids: ["test-model"], fail: false, wait: undefined as Promise<void> | undefined };
	const unhook = hookFetch(async () => {
		const ids = [...response.ids];
		if (response.wait) await response.wait;
		if (response.fail) throw new Error("controlled outage");
		return Response.json({ data: ids.map(id => ({ id })) });
	});
	cleanup.push(() => unhook[Symbol.dispose]());
	const registry = new ModelRegistry(auth, join(dir, "models.json"));
	await registry.refreshProvider("google-vertex");
	await registry.refreshProvider("test-cloud");
	const onSelect = vi.fn();
	const selector = new ModelSelectorComponent(
		{ requestRender: vi.fn(), terminal: { rows } } as unknown as TUI,
		registry.find("google-vertex", "gemini-3.8-flash"),
		Settings.isolated({ modelProviderOrder: ["test-cloud"] }),
		registry,
		[],
		onSelect,
		() => {},
	);
	await Bun.sleep(20);
	return { registry, selector, response, auth, onSelect, dir };
}

describe("real registry and provider picker", () => {
	test("renders and finds every bundled Gemini 4 model in the authenticated Vertex picker", async () => {
		const { registry, selector } = await harness();
		const render = () => Bun.stripANSI(selector.render(180).join("\n"));
		const detailText = (frame: string) => frame.replace(/[│\n]/gu, " ").replace(/\s+/gu, " ");
		const initial = render();
		expect(initial).toContain("Google Vertex AI");
		expect(initial).toContain("Gemini 3.8 Flash");
		expect(initial).toContain("Gemini 3.1 Pro Preview");
		expect(initial).toContain("Selector: google-vertex/gemini-3.8-flash");
		expect(initial).not.toContain("Description:");

		for (const [family, description] of vertexDescriptions) {
			const model = registry.find("google-vertex", `gemini-4-${family}`);
			if (!model) throw new Error(`Gemini 4 ${family} missing from the bundled registry`);
			selector.handleInput("\x1b[B");
			const highlighted = render();
			expect(highlighted.split("\n").find(line => line.includes("❯"))).toContain(model.name);
			expect(detailText(highlighted)).toContain(`Description: ${description}`);
		}
		for (const [family, description] of vertexDescriptions) {
			const query = `google-vertex/gemini-4-${family}`;
			for (const character of query) selector.handleInput(character);
			const found = detailText(render());
			const descriptionIndex = found.indexOf(`Description: ${description}`);
			expect(descriptionIndex).toBeGreaterThan(-1);
			expect(found.indexOf(`Selector: ${query}`)).toBeGreaterThan(descriptionIndex);
			for (const _character of query) selector.handleInput("\x7f");
		}
	});

	test.each([false, true])("pages the full Carbon description at 40 columns (remapped keys: %s)", async remapped => {
		if (remapped) {
			const original = getKeybindings();
			setKeybindings(
				KeybindingsManager.inMemory({
					"tui.select.pageUp": "ctrl+alt+shift+up",
					"tui.select.pageDown": "ctrl+alt+shift+down",
				}),
			);
			cleanup.push(() => setKeybindings(original));
		}
		const { selector } = await harness({}, 18);
		for (const character of "google-vertex/gemini-4-carbon") selector.handleInput(character);

		const width = 40;
		const detailLines: string[] = [];
		const compact = (text: string) => text.replace(/\s+/gu, "");
		let last = 0;
		let total = 0;
		do {
			const frame = selector.render(width);
			expect(frame.every(line => visibleWidth(line) === width)).toBe(true);
			const lines = frame.map(line => Bun.stripANSI(line).slice(1, -1).trim());
			const pagination = lines.join(" ").match(/details (\d+)–(\d+) of (\d+)/u);
			if (!pagination) throw new Error("Expected paginated Carbon details");
			expect(Number(pagination[1])).toBe(last + 1);
			last = Number(pagination[2]);
			total = Number(pagination[3]);
			const selected = lines.findIndex(line => line.includes("❯"));
			expect(selected).toBeGreaterThan(-1);
			const details = lines.indexOf("Details");
			const actions = lines.indexOf("Actions");
			expect(details).toBeGreaterThan(selected);
			expect(actions).toBeGreaterThan(details);
			const page = lines.slice(details + 1, actions).filter(Boolean);
			expect(page).toHaveLength(last - Number(pagination[1]) + 1);
			detailLines.push(...page);
			selector.handleInput(remapped ? "\x1b[1;8B" : "\x1b[6~");
		} while (last < total);
		const reconstructed = compact(detailLines.join(""));
		expect(reconstructed).toContain(`Description:${compact(vertexDescriptions[1][1])}`);
		expect(reconstructed.indexOf("Selector:google-vertex/gemini-4-carbon")).toBeGreaterThan(
			reconstructed.indexOf("Description:"),
		);
	});

	test("retains unrelated live discovery state through repeated cloud and local refreshes", async () => {
		const { registry, selector } = await harness();
		await registry.refreshProvider("google-vertex");
		const before = registry.getProviderDiscoveryState("google-vertex");
		const model = registry.find("google-vertex", "gemini-3.8-flash");
		for (let i = 0; i < 3; i++) {
			await registry.refreshProvider("test-cloud");
			await registry.refreshProvider("ollama");
			expect(registry.getProviderDiscoveryState("google-vertex")).toEqual(before);
			expect(registry.find("google-vertex", "gemini-3.8-flash")).toBe(model);
			selector.handleInput("\t");
			await Bun.sleep(20);
			expect(Bun.stripANSI(selector.render(160).join("\n"))).toContain("Google Vertex");
		}
	});
});

test("ordered overlapping refreshes cannot restore an older catalog; empty results remove stale models", async () => {
	const { registry, response } = await harness();
	const gate = Promise.withResolvers<void>();
	response.wait = gate.promise;
	response.ids = ["old-model"];
	const older = registry.refreshProvider("test-cloud");
	await Bun.sleep(10);
	response.ids = ["new-model"];
	const newer = registry.refreshProvider("test-cloud");
	gate.resolve();
	response.wait = undefined;
	await Promise.all([older, newer]);
	expect(registry.getProviderDiscoveryState("test-cloud")?.models).toEqual(["new-model"]);
	expect(registry.find("test-cloud", "old-model")).toBeUndefined();
	response.ids = [];
	await registry.refreshProvider("test-cloud");
	expect(registry.getProviderDiscoveryState("test-cloud")).toMatchObject({ status: "ok", models: [] });
	expect(registry.find("test-cloud", "new-model")).toBeUndefined();
});
test("failed discovery retains cached models and reports the failure", async () => {
	const { registry, response } = await harness();
	await registry.refreshProvider("test-cloud");
	response.fail = true;
	await registry.refreshProvider("test-cloud");
	expect(registry.getProviderDiscoveryState("test-cloud")).toMatchObject({
		status: "cached",
		stale: true,
		error: "controlled outage",
	});
	expect(registry.find("test-cloud", "test-model")).toBeDefined();
});

test("configured provider survives logout and discovers models after authentication without restart", async () => {
	const { registry, auth } = await harness();
	auth.removeRuntimeApiKey("test-cloud");
	await registry.refreshProvider("test-cloud");
	expect(registry.getProviderInventory()).toContain("test-cloud");
	expect(registry.getProviderDiscoveryState("test-cloud")?.status).toBe("unauthenticated");
	auth.setRuntimeApiKey("test-cloud", "new-test-key");
	await registry.refreshProvider("test-cloud");
	expect(registry.getProviderDiscoveryState("test-cloud")?.status).toBe("ok");
	expect(registry.find("test-cloud", "test-model")).toBeDefined();
});

test("refresh cannot change the exact model held by an open confirmation", async () => {
	const { registry, selector, response, onSelect } = await harness();
	selector.handleInput("\t");
	await registry.refreshProvider("test-cloud");
	await Bun.sleep(10);
	selector.handleInput("\r");
	const gate = Promise.withResolvers<void>();
	response.wait = gate.promise;
	response.ids = ["replacement-model"];
	const refresh = registry.refreshProvider("test-cloud");
	gate.resolve();
	response.wait = undefined;
	await refresh;
	await Bun.sleep(10);
	selector.handleInput("\r");
	selector.handleInput("\r");
	expect(onSelect).toHaveBeenCalledWith(
		expect.objectContaining({ selector: "test-cloud/test-model", scope: "conversation" }),
	);
});

test("disabled providers are excluded from inventory and cannot be refreshed", async () => {
	const { registry, dir } = await harness();
	_resetSettingsForTest();
	cleanup.push(_resetSettingsForTest);
	const settings = await Settings.init({ cwd: dir, agentDir: dir });
	settings.set("disabledProviders", ["google-vertex"]);
	const state = registry.getProviderDiscoveryState("google-vertex");
	expect(registry.getProviderInventory()).not.toContain("google-vertex");
	expect(registry.getAvailable().some(model => model.provider === "google-vertex")).toBe(false);
	await registry.refreshProvider("google-vertex");
	expect(registry.getProviderDiscoveryState("google-vertex")).toEqual(state);
	await settings.flush();
});

test("absent optional local probes do not become configured inventory or picker errors", async () => {
	const { registry, response } = await harness();
	response.fail = true;
	await registry.refreshProvider("llama.cpp");
	await registry.refreshProvider("lm-studio");
	expect(registry.getProviderDiscoveryState("llama.cpp")?.error).toBe("controlled outage");
	expect(registry.getProviderInventory()).not.toContain("llama.cpp");
	expect(registry.getProviderInventory()).not.toContain("lm-studio");
	expect(registry.getProviderAccessState("lm-studio")).toMatchObject({
		configured: false,
		credentialSource: undefined,
		status: "unconfigured",
		selectable: false,
	});
	expect(registry.getProviderAccessState("lm-studio").lastCheckedAt).toBeNumber();
	response.fail = false;
	await registry.refreshProvider("ollama");
	const selector = new ModelSelectorComponent(
		{ requestRender: vi.fn() } as unknown as TUI,
		registry.find("ollama", "test-model"),
		Settings.isolated(),
		registry,
		[],
		() => {},
		() => {},
	);
	await Bun.sleep(30);
	const text = Bun.stripANSI(selector.render(160).join("\n"));
	expect(text).toContain("Local Providers");
	expect(text).not.toContain("llama.cpp:");
	expect(text).not.toContain("LM Studio:");
	expect(text).not.toContain("Cached model list");
});

test("a stale implicit local cache does not keep an absent runtime relevant", async () => {
	const { registry, response } = await harness();
	await registry.refreshProvider("lm-studio");
	expect(registry.getProviderInventory()).toContain("lm-studio");
	response.fail = true;
	await registry.refreshProvider("lm-studio");
	expect(registry.getProviderInventory()).not.toContain("lm-studio");
	expect(registry.getProviderDiscoveryState("lm-studio")).toMatchObject({
		status: "cached",
		error: "controlled outage",
	});
	expect(registry.getProviderAccessState("lm-studio")).toMatchObject({
		configured: false,
		status: "unconfigured",
		selectable: false,
	});
});

test("explicitly configured unavailable local runtimes remain visible but disabled", async () => {
	const { registry, response } = await harness({
		"lm-studio": {
			baseUrl: "http://configured.invalid/v1",
			api: "openai-completions",
			auth: "none",
			discovery: { type: "openai-compat" },
		},
	});
	response.fail = true;
	await registry.refreshProvider("lm-studio");
	expect(registry.getProviderInventory()).toContain("lm-studio");
	const onSelect = vi.fn();
	const selector = new ModelSelectorComponent(
		{ requestRender: vi.fn() } as unknown as TUI,
		undefined,
		Settings.isolated(),
		registry,
		[],
		onSelect,
		() => {},
	);
	await Bun.sleep(30);
	selector.handleInput("\x1b[Z");
	await Bun.sleep(1200);
	const text = Bun.stripANSI(selector.render(160).join("\n"));
	expect(text).toContain("LM Studio: controlled outage");
	expect(text).toContain("Ctrl+R: retry");
	expect(text).toContain("Cached model list");
	expect(text).toContain("lm-studio/test-model");
	expect(text).toContain("Unavailable");
	selector.handleInput("\r");
	expect(onSelect).not.toHaveBeenCalled();
});

test("stored but unusable cloud credentials report authentication required after refresh", async () => {
	const { registry, auth } = await harness();
	const key = vi.spyOn(auth, "getApiKey").mockResolvedValue(undefined);
	try {
		await registry.refreshProvider("google-vertex");
		expect(registry.getProviderInventory()).toContain("google-vertex");
		expect(registry.getProviderDiscoveryState("google-vertex")?.status).toBe("unauthenticated");
	} finally {
		key.mockRestore();
	}
	await registry.refreshProvider("google-vertex");
	expect(registry.getProviderDiscoveryState("google-vertex")?.status).toBe("ok");
});
