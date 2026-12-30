import { expect, it } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, parseDocument } from "yaml";
import {
	generateModelsYml,
	inspectLiteLLMConnection,
	readLiteLLMConfig,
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

it("preserves unstamped routes even when they match the old generator", async () => {
	const extra = "  custom:\n    apiKey: CUSTOM_API_KEY\n";
	await withModels(generated + extra, async models => {
		expect(inspectLiteLLMConnection(models)).toEqual({
			managed: false,
			preserved: ["litellm", "anthropic"],
			obsolete: false,
		});
		expect(() => readLiteLLMConfig(models)).toThrow("manually configured");
		expect(await removeLiteLLMConnection(models)).toEqual(["litellm", "anthropic"]);
		expect(await readFile(models, "utf8")).toBe(generated + extra);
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
		expect(inspectLiteLLMConnection(models)).toEqual({ managed: true, preserved: ["anthropic"], obsolete: false });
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
		expect(inspectLiteLLMConnection(models)).toEqual({
			managed: false,
			preserved: ["litellm", "anthropic"],
			obsolete: false,
		});
		expect(await removeLiteLLMConnection(models)).toEqual(["litellm", "anthropic"]);
		expect(await readFile(models, "utf8")).toBe(manual);
	});
});

it("reads only a stamped primary and reconnects without exposing or replacing manual routes", async () => {
	await withModels("providers: {}\n", async models => {
		await updateLiteLLMConnection(models, generated);
		if (process.platform !== "win32") expect((await stat(models)).mode & 0o777).toBe(0o600);
		expect(readLiteLLMConfig(models)).toEqual({ baseUrl: "https://gateway.example.test", apiKey: "fixture-key" });
		const updated = generateModelsYml("https://new-gateway.example.test", { apiKeyLiteral: 'synthetic:"escaped"' });
		await updateLiteLLMConnection(models, updated);
		expect(readLiteLLMConfig(models)).toEqual({
			baseUrl: "https://new-gateway.example.test",
			apiKey: 'synthetic:"escaped"',
		});
		await removeLiteLLMConnection(models);
		expect(readLiteLLMConfig(models)).toBeUndefined();
	});
});

it("blocks obsolete generated profiles before reading a credential or changing YAML", async () => {
	const obsolete = generated.replace("configVersion: 14", "configVersion: 13");
	await withModels(obsolete, async models => {
		expect(inspectLiteLLMConnection(models).obsolete).toBe(true);
		expect(() => readLiteLLMConfig(models)).toThrow("reconnect LiteLLM through /model");
		await expect(updateLiteLLMConnection(models, generated)).rejects.toThrow("reconnect LiteLLM through /model");
		await expect(removeLiteLLMConnection(models)).rejects.toThrow("reconnect LiteLLM through /model");
		expect(await readFile(models, "utf8")).toBe(obsolete);
	});
});
