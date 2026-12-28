import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import { ModelRegistry } from "../src/config/model-registry";
import { isModelFamilyId } from "../src/routing/model-families";
import { AuthStorage } from "../src/session/auth-storage";

test("unsupported models cannot enter the product registry from legacy config or extensions", async () => {
	const dir = await mkdtemp(join(tmpdir(), "xcsh-provider-policy-"));
	const modelsFile = join(dir, "models.yml");
	const auth = await AuthStorage.create(join(dir, "auth.db"));
	try {
		auth.setRuntimeApiKey("anthropic", "synthetic-legacy-key");
		auth.setRuntimeApiKey("ollama", "synthetic-legacy-key");
		await Bun.write(
			modelsFile,
			[
				"providers:",
				"  anthropic:",
				'    baseUrl: "https://api.anthropic.com"',
				"    api: anthropic-messages",
				"    apiKey: synthetic-legacy-key",
				"  ollama:",
				'    baseUrl: "http://127.0.0.1:11434"',
				"    api: openai-completions",
				"    auth: none",
				"    discovery:",
				"      type: ollama",
				"",
			].join("\n"),
		);
		const registry = new ModelRegistry(auth, modelsFile, { supportedModelsOnly: true });
		expect(registry.getError()).toBeUndefined();
		expect(registry.getConfiguredProviderIds().size).toBe(0);
		expect(registry.getDiscoverableProviders()).not.toContain("ollama");
		expect(registry.getProviderAccessState("anthropic").configured).toBe(false);
		const directClaude = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		expect(registry.find(directClaude.provider, directClaude.id)).toBeUndefined();
		expect(await registry.getApiKey(directClaude)).toBeUndefined();
		expect(() => registry.registerProvider("ollama", {}, "fixture")).toThrow("cannot be registered");
		expect(() => registry.registerProvider("openai-codex", { api: "openai-completions" }, "fixture")).toThrow(
			"cannot be registered",
		);
		expect(isModelFamilyId("google-vertex/gemini")).toBe(false);
		expect(auth.hasAuth("anthropic")).toBe(true);
	} finally {
		auth.close();
		await rm(dir, { recursive: true, force: true });
	}
});
