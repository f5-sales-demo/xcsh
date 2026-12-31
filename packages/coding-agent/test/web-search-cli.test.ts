import { describe, expect, it, vi } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@f5-sales-demo/pi-ai";
import { getAgentDbPath, getAgentDir, setAgentDir } from "@f5-sales-demo/pi-utils";
import { parseCommandArgv } from "@f5-sales-demo/pi-utils/cli";
import { parseSearchArgs, runSearchCommand } from "../src/cli/web-search-cli";
import Search from "../src/commands/web-search";

describe("web search CLI selection", () => {
	it("chooses one registered family and preserves literal dates", () => {
		expect(
			parseSearchArgs(["q", "--mode", "cached", "--model-family", "openai-codex/openai", "Bun 2021 release"]),
		).toMatchObject({
			query: "Bun 2021 release",
			mode: "cached",
			modelFamily: "openai-codex/openai",
		});
		expect(() => parseSearchArgs(["q", "--search-model", "openai/gpt-6.2-sol", "fixture"])).toThrow("--model-family");
	});
	it("advertises access mode and family selection on the actual CLI command", () => {
		expect(Search.flags).toHaveProperty("mode");
		expect(Search.flags).toHaveProperty("model-family");
		expect(Search.aliases).toContain("web-search");
	});
	it("routes the documented web-search alias through the root CLI", () => {
		const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "web-search", "--help"]);
		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString()).toContain("Test web search providers");
		expect(result.stdout.toString()).toContain("--model-family");
	});
	it("parses repeatable hosted search controls on both command names", () => {
		for (const command of ["q", "web-search"]) {
			const args = parseSearchArgs([
				command,
				"--allow-domain",
				"docs.example",
				"--block-domain",
				"spam.example",
				"--search-content-type",
				"image",
				"--search-content-type",
				"text",
				"--image-max-results",
				"3",
				"--no-image-caption",
				"--no-location-default",
				"--anthropic-tool-version",
				"20260318",
				"--anthropic-response-inclusion",
				"excluded",
				"bridge images",
			]);
			expect(args).toMatchObject({
				allowedDomains: ["docs.example"],
				blockedDomains: ["spam.example"],
				searchContentTypes: ["image", "text"],
				imageMaxResults: 3,
				imageCaption: false,
				noLocationDefault: true,
				anthropicToolVersion: "20260318",
				anthropicResponseInclusion: "excluded",
			});
		}
		for (const flag of [
			"allow-domain",
			"block-domain",
			"search-content-type",
			"image-max-results",
			"anthropic-tool-version",
			"anthropic-response-inclusion",
			"no-location-default",
		]) {
			expect(Search.flags).toHaveProperty(flag);
		}
	});
	it("parses the real command's repeatable flags without merging values into the query", () => {
		const parsed = parseCommandArgv(
			[
				"--allow-domain",
				"docs.example",
				"--allow-domain",
				"api.example",
				"--search-content-type",
				"image",
				"--search-content-type",
				"text",
				"--image-caption",
				"--location-country",
				"CA",
				"bridge photos",
			],
			Search,
		);
		expect(parsed.flags["allow-domain"]).toEqual(["docs.example", "api.example"]);
		expect(parsed.flags["search-content-type"]).toEqual(["image", "text"]);
		expect(parsed.flags["image-caption"]).toBe(true);
		expect(parsed.flags["location-country"]).toBe("CA");
		expect(parsed.args.query).toEqual(["bridge photos"]);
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
	const anthroSettings = Settings.isolated({
		"web_search.anthropic.tool_version": "20260318",
		"web_search.anthropic.dynamic_filtering": true,
		"web_search.anthropic.response_inclusion": "excluded",
	});
	expect(anthroSettings.get("web_search.anthropic.tool_version")).toBe("20260318");
	expect(anthroSettings.get("web_search.anthropic.dynamic_filtering")).toBe(true);
	expect(anthroSettings.get("web_search.anthropic.response_inclusion")).toBe("excluded");
});

it("loads saved Abliteration credentials and discovers the requested search route on a cold start", async () => {
	const temporary = mkdtempSync(join(tmpdir(), "xcsh-abliteration-q-"));
	const previousAgentDir = getAgentDir();
	const previousAgentOverride = process.env.PI_CODING_AGENT_DIR;
	const previousExit = process.exitCode;
	const requests: string[] = [];
	const receiptUrl = "https://www.iana.org/help/example-domains";
	const preconnect = fetch.preconnect;
	const fixtureFetch = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const url = new URL(input instanceof Request ? input.url : input);
				expect(url.origin).toBe("https://api.abliteration.ai");
				requests.push(url.pathname);
				const headers = new Headers(init?.headers);
				if (url.pathname === "/v1/models") {
					expect(headers.get("Authorization")).toBe("Bearer fixture-project-key");
					return Response.json({
						data: [
							"abliterated-model-large-flash",
							"abliterated-model-large-flash-v2",
							"abliterated-model-large-v2",
							"arlen-1",
						].map(id => ({
							id,
							display_name: id,
							is_ready: true,
							access: { available: true, locked: false },
							input_modalities: ["text", "image"],
							context_length: 1_000_000,
							max_output_length: 16_000,
						})),
					});
				}
				expect(url.pathname).toBe("/v1/chat/completions");
				expect(JSON.parse(String(init?.body)).model).toBe("abliterated-model-large-flash-v2");
				expect(headers.get("authorization")).toBe("Bearer fixture-project-key");
				return Response.json({
					id: "search_fixture",
					choices: [
						{
							finish_reason: "stop",
							message: {
								content: "IANA reserves example domains for documentation.",
								annotations: [{ type: "url_citation", url_citation: { url: receiptUrl, title: "IANA" } }],
							},
						},
					],
				});
			},
			{ preconnect },
		),
	);
	let stdout = "";
	const output = vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
		stdout += String(chunk);
		return true;
	});
	try {
		setAgentDir(temporary);
		const auth = await AuthStorage.create(getAgentDbPath());
		try {
			await auth.set("abliteration", { type: "api_key", key: "fixture-project-key" });
		} finally {
			auth.close();
		}
		process.exitCode = undefined;
		await runSearchCommand({
			query: "Find the IANA example domains page.",
			provider: "abliteration",
			mode: "live",
			modelFamily: "abliteration/abliteration",
			expanded: true,
			synthesize: false,
		});
		expect(requests).toContain("/v1/models");
		expect(requests.at(-1)).toBe("/v1/chat/completions");
		expect(stdout).toContain(receiptUrl);
		expect(process.exitCode ?? 0).toBe(0);
	} finally {
		setAgentDir(previousAgentDir);
		if (previousAgentOverride === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentOverride;
		fixtureFetch.mockRestore();
		output.mockRestore();
		process.exitCode = previousExit;
		rmSync(temporary, { recursive: true, force: true });
	}
}, 20_000);
