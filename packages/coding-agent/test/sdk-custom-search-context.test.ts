import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { Model } from "@f5-sales-demo/pi-ai";
import type { ModelRegistry } from "../src/config/model-registry";
import type { Settings } from "../src/config/settings";
import { createCustomToolContext } from "../src/extensibility/custom-tools/context";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import type {
	ExtensionActions,
	ExtensionContextActions,
	ExtensionRuntime,
} from "../src/extensibility/extensions/types";
import type { SessionManager } from "../src/session/session-manager";
import { webSearchCustomTool } from "../src/web/search/index";
import { getSearchProvider } from "../src/web/search/provider";
import type { SearchParams } from "../src/web/search/providers/base";

function fixture(initialize = true) {
	const model = (provider: string, api: string, id: string) =>
		({
			provider,
			api,
			id,
			name: id,
			baseUrl: "https://gateway.example.invalid/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		}) as Model;
	const active = model("litellm", "openai-responses", "active-model");
	const override = model("anthropic", "anthropic-messages", "override-model");
	const values: Record<string, unknown> = {
		"providers.webSearch": "auto",
		"web_search.enabled": true,
		"web_search.mode": "live",
	};
	const settings = {
		get: (key: string) => values[key],
		getGroup: () => ({ low: 2048, high: 16384 }),
	} as unknown as Settings;
	const registry = {
		find: (provider: string, id: string) =>
			provider === override.provider && id === override.id ? override : undefined,
		getApiKey: async () => "synthetic-key",
	} as unknown as ModelRegistry;
	let thinking: "high" | "low" = "high";
	const runner = new ExtensionRunner(
		[],
		{} as ExtensionRuntime,
		"/fixture",
		{ getSessionId: () => "fixture-session" } as SessionManager,
		registry,
		settings,
	);
	if (initialize)
		runner.initialize(
			{ getThinkingLevel: () => thinking } as ExtensionActions,
			{
				getModel: () => active,
				isIdle: () => true,
				abort: () => {},
				hasPendingMessages: () => false,
				shutdown: () => {},
				getSystemPrompt: () => "",
			} as ExtensionContextActions,
		);
	const context = runner.createContext();
	return {
		values,
		context,
		active,
		setThinking: (value: "high" | "low") => {
			thinking = value;
		},
	};
}
const spies: Array<ReturnType<typeof spyOn>> = [];
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});
function intercept(provider: "openai" | "anthropic", calls: SearchParams[]) {
	const spy = spyOn(getSearchProvider(provider), "search").mockImplementation(async params => {
		calls.push(params);
		return {
			provider,
			model: params.context?.model.id,
			requestId: "fixture-response",
			answer: "Fixture result",
			sources: [{ title: "Fixture", url: "https://example.invalid/result" }],
		};
	});
	spies.push(spy);
}
describe("SDK custom search context", () => {
	it("has no reasoning value before session actions are bound", () => {
		expect(fixture(false).context.thinkingLevel).toBeUndefined();
	});
	it("enforces disabled session search before any provider call", async () => {
		const f = fixture();
		f.values["web_search.enabled"] = false;
		const calls: SearchParams[] = [];
		intercept("openai", calls);
		await expect(
			webSearchCustomTool.execute("disabled", { query: "fixture" }, undefined, createCustomToolContext(f.context)),
		).rejects.toThrow("disabled");
		expect(calls).toHaveLength(0);
	});
	it("preserves cached mode and live session reasoning across context reuse", async () => {
		const f = fixture();
		f.values["web_search.mode"] = "cached";
		const calls: SearchParams[] = [];
		intercept("openai", calls);
		await webSearchCustomTool.execute("cached", { query: "fixture" }, undefined, createCustomToolContext(f.context));
		expect(calls[0]?.mode).toBe("cached");
		expect(calls[0]?.context?.reasoning?.effort).toBe("high");
		f.setThinking("low");
		await webSearchCustomTool.execute("updated", { query: "fixture" }, undefined, createCustomToolContext(f.context));
		expect(calls[1]?.context?.reasoning?.effort).toBe("low");
	});
	it("routes an explicit registered Claude override without changing the chat model", async () => {
		const f = fixture();
		f.values["web_search.model"] = "anthropic/override-model:low";
		const openai: SearchParams[] = [];
		const anthropic: SearchParams[] = [];
		intercept("openai", openai);
		intercept("anthropic", anthropic);
		await webSearchCustomTool.execute(
			"override",
			{ query: "fixture" },
			undefined,
			createCustomToolContext(f.context),
		);
		expect(openai).toHaveLength(0);
		expect(anthropic[0]?.context?.model.provider).toBe("anthropic");
		expect(anthropic[0]?.context?.model.id).toBe("override-model");
		expect(anthropic[0]?.context?.reasoning?.effort).toBe("low");
		expect(f.context.model).toBe(f.active);
	});
	it("rejects indexed mode on the active native adapter without a request", async () => {
		const f = fixture();
		f.values["web_search.mode"] = "indexed";
		const calls: SearchParams[] = [];
		intercept("openai", calls);
		await expect(
			webSearchCustomTool.execute("indexed", { query: "fixture" }, undefined, createCustomToolContext(f.context)),
		).rejects.toThrow("indexed");
		expect(calls).toHaveLength(0);
	});
});
