import { describe, expect, it } from "bun:test";
import { parseSearchArgs } from "../src/cli/web-search-cli";
import Search from "../src/commands/web-search";

describe("web search CLI selection", () => {
	it("keeps search mode/model separate from synthesis model and literal dates", () => {
		const args = parseSearchArgs([
			"q",
			"--mode",
			"cached",
			"--search-model",
			"openai/gpt-6.2-sol",
			"--model",
			"anthropic/claude-opus-5-5",
			"Bun 2021 release",
		]);
		expect(args).toMatchObject({
			query: "Bun 2021 release",
			mode: "cached",
			searchModel: "openai/gpt-6.2-sol",
			synthesizeModel: "anthropic/claude-opus-5-5",
		});
	});
	it("advertises the mode and search-model flags on the actual CLI command", () => {
		expect(Search.flags).toHaveProperty("mode");
		expect(Search.flags).toHaveProperty("search-model");
	});
});

it("accepts every implemented search adapter through the real settings schema", async () => {
	const { SETTINGS_SCHEMA } = await import("../src/config/settings-schema");
	const { Settings } = await import("../src/config/settings");
	const { SEARCH_PROVIDER_ORDER } = await import("../src/web/search/provider");
	for (const provider of SEARCH_PROVIDER_ORDER) {
		expect(SETTINGS_SCHEMA["providers.webSearch"].values as readonly string[]).toContain(provider);
	}
	const settings = Settings.isolated({ "providers.webSearch": "openai" });
	expect(settings.get("providers.webSearch")).toBe("openai");
});
