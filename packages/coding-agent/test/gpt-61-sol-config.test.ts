import { describe, expect, it } from "bun:test";
import type { Model } from "@f5-sales-demo/pi-ai";
import { parse } from "yaml";
import { generateModelsYml } from "../src/config/auto-config";
import { filterCurrentBrowserModels } from "../src/config/model-catalog";
import { DEFAULT_MODEL_ROLES } from "../src/config/settings-schema";

describe("GPT-6.1 Sol configuration", () => {
	it("generates a family-filtered split catalog without pinned model IDs", () => {
		const config = parse(
			generateModelsYml("https://proxy.example.com", { apiBasePath: "/api/v1", apiKeyLiteral: "synthetic-key" }),
		);
		expect(config.configVersion).toBe(14);
		expect(config.providers.litellm).toMatchObject({
			apiKey: "synthetic-key",
			baseUrl: "https://proxy.example.com/api/v1",
			discovery: { baseUrl: "https://proxy.example.com/openai/v1", modelFamily: "gpt" },
		});
		expect(config.providers.litellm).not.toHaveProperty("modelAllowlist");
		expect(config.providers.litellm).not.toHaveProperty("models");
	});
	it("uses Sol for main, slow and plan while preserving the small role", () => {
		expect(DEFAULT_MODEL_ROLES).toMatchObject({
			default: "litellm/latest-sol:medium",
			slow: "litellm/latest-sol:high",
			plan: "litellm/latest-sol:high",
			smol: "litellm/gpt-6-luna:low",
		});
	});
	it("shows an advertised Sol in both existing picker groups", () => {
		const models = ["litellm", "openai-codex"].map(provider => ({ provider, id: "gpt-6.1-sol" }) as Model);
		expect(filterCurrentBrowserModels(models)).toEqual(models);
	});
});
