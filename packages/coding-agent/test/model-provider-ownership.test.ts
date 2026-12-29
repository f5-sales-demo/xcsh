import { expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, parseDocument } from "yaml";
import {
	generateModelsYml,
	inspectLiteLLMConnection,
	removeLiteLLMConnection,
	updateLiteLLMConnection,
} from "../src/config/auto-config";

const generated = generateModelsYml("https://gateway.example.test", { apiKeyLiteral: "fixture-key" });

async function withModels(content: string, run: (models: string) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), "xcsh-model-ownership-"));
	try {
		const models = join(dir, "models.yml");
		await writeFile(models, content);
		await run(models);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

it("recognizes matching legacy generated routes and preserves other providers", async () => {
	const extra = "  custom:\n    apiKey: CUSTOM_API_KEY\n";
	await withModels(generated + extra, async models => {
		expect(inspectLiteLLMConnection(models)).toEqual({ managed: true, preserved: [] });
		expect(await removeLiteLLMConnection(models)).toEqual([]);
		expect(parse(await readFile(models, "utf8")).providers).toEqual({ custom: { apiKey: "CUSTOM_API_KEY" } });
		expect(await removeLiteLLMConnection(models)).toEqual([]);
	});
});

it("records just the routes it writes within a manually authored file", async () => {
	const manual = `# Hand-maintained
providers:
  anthropic:
    baseUrl: https://gateway.example.test/anthropic
    apiKey: MY_ANTHROPIC_API_KEY
    api: anthropic-messages
    discovery:
      type: openai-compat
      modelFamily: claude
`;
	await withModels(manual, async models => {
		await updateLiteLLMConnection(models, generated);
		expect(inspectLiteLLMConnection(models)).toEqual({ managed: true, preserved: ["anthropic"] });
		expect(await removeLiteLLMConnection(models)).toEqual(["anthropic"]);
		const after = await readFile(models, "utf8");
		expect(after).toContain("# Hand-maintained");
		expect(parse(after).providers).toEqual(parse(manual).providers);
		expect(await removeLiteLLMConnection(models)).toEqual(["anthropic"]);
	});
});

it("preserves edited LiteLLM routes and rejects replacement of a manual primary", async () => {
	await withModels("providers: {}\n", async models => {
		await updateLiteLLMConnection(models, generated);
		const document = parseDocument(await readFile(models, "utf8"));
		document.setIn(["providers", "litellm", "modelAllowlist"], ["custom"]);
		await writeFile(models, String(document));
		await expect(updateLiteLLMConnection(models, generated)).rejects.toThrow("manually configured");
		expect(await removeLiteLLMConnection(models)).toEqual(["litellm"]);
		expect(parse(await readFile(models, "utf8")).providers.litellm.modelAllowlist).toEqual(["custom"]);
	});
});

it("preserves manually configured routes even when they match a gateway layout", async () => {
	const manual = generated.replace(/^#.*\n/, "");
	await withModels(manual, async models => {
		expect(inspectLiteLLMConnection(models)).toEqual({ managed: false, preserved: ["litellm", "anthropic"] });
		expect(await removeLiteLLMConnection(models)).toEqual(["litellm", "anthropic"]);
		expect(await readFile(models, "utf8")).toBe(manual);
	});
});
