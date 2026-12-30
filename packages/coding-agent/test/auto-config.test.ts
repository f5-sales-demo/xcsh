import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	CURRENT_CONFIG_VERSION,
	generateModelsYml,
	hasLiteLLMEnv,
	probeLiteLLMConnection,
} from "../src/config/auto-config";

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["LITELLM_BASE_URL", "LITELLM_API_KEY"];

function saveEnv() {
	for (const key of ENV_KEYS) {
		savedEnv[key] = process.env[key];
	}
}

function restoreEnv() {
	for (const key of ENV_KEYS) {
		if (savedEnv[key] !== undefined) {
			process.env[key] = savedEnv[key];
		} else {
			delete process.env[key];
		}
	}
}

function setEnv(baseUrl: string, apiKey: string) {
	process.env.LITELLM_BASE_URL = baseUrl;
	process.env.LITELLM_API_KEY = apiKey;
}

function clearEnv() {
	delete process.env.LITELLM_BASE_URL;
	delete process.env.LITELLM_API_KEY;
}

beforeEach(saveEnv);
afterEach(restoreEnv);

describe("hasLiteLLMEnv()", () => {
	test("returns true when both vars are set with valid URL", () => {
		setEnv("https://proxy.example.com", "sk-abc123");
		expect(hasLiteLLMEnv()).toBe(true);
	});

	test("returns true for http:// URLs", () => {
		setEnv("http://localhost:4000", "sk-abc123");
		expect(hasLiteLLMEnv()).toBe(true);
	});

	test("returns false when LITELLM_BASE_URL is missing", () => {
		delete process.env.LITELLM_BASE_URL;
		process.env.LITELLM_API_KEY = "sk-abc123";
		expect(hasLiteLLMEnv()).toBe(false);
	});

	test("returns false when LITELLM_API_KEY is missing", () => {
		process.env.LITELLM_BASE_URL = "https://proxy.example.com";
		delete process.env.LITELLM_API_KEY;
		expect(hasLiteLLMEnv()).toBe(false);
	});

	test("returns false when both vars are missing", () => {
		clearEnv();
		expect(hasLiteLLMEnv()).toBe(false);
	});

	test("returns false for empty string LITELLM_BASE_URL", () => {
		setEnv("", "sk-abc123");
		expect(hasLiteLLMEnv()).toBe(false);
	});

	test("returns false for empty string LITELLM_API_KEY", () => {
		setEnv("https://proxy.example.com", "");
		expect(hasLiteLLMEnv()).toBe(false);
	});

	test("returns false for whitespace-only LITELLM_BASE_URL", () => {
		setEnv("   ", "sk-abc123");
		expect(hasLiteLLMEnv()).toBe(false);
	});

	test("returns false for invalid URL scheme (ftp://)", () => {
		setEnv("ftp://proxy.example.com", "sk-abc123");
		expect(hasLiteLLMEnv()).toBe(false);
	});

	test("returns false for bare hostname without scheme", () => {
		setEnv("proxy.example.com", "sk-abc123");
		expect(hasLiteLLMEnv()).toBe(false);
	});

	test("handles URL with trailing slashes", () => {
		setEnv("https://proxy.example.com///", "sk-abc123");
		expect(hasLiteLLMEnv()).toBe(true);
	});

	test("handles URL with path components", () => {
		setEnv("https://proxy.example.com/v1/api", "sk-abc123");
		expect(hasLiteLLMEnv()).toBe(true);
	});
});

// =========================================================================
// generateModelsYml()
// =========================================================================

describe("generateModelsYml()", () => {
	test("generates valid YAML with anthropic and litellm providers", () => {
		const yml = generateModelsYml("https://proxy.example.com");
		expect(yml).toContain("providers:");
		expect(yml).toContain("anthropic:");
		expect(yml).toContain('baseUrl: "https://proxy.example.com/anthropic"');
		expect(yml).toContain("litellm:");
		expect(yml).toContain('baseUrl: "https://proxy.example.com/v1"');
		expect(yml).toContain("type: openai-compat");
		expect(yml).toContain("apiKey: LITELLM_API_KEY");
		expect(yml).toContain("modelFamily: gpt");
	});

	test("strips trailing slashes from baseUrl", () => {
		const yml = generateModelsYml("https://proxy.example.com/");
		expect(yml).toContain("https://proxy.example.com/anthropic");
	});

	test("handles localhost URL", () => {
		const yml = generateModelsYml("http://localhost:4000");
		expect(yml).toContain('baseUrl: "http://localhost:4000/anthropic"');
		expect(yml).toContain('baseUrl: "http://localhost:4000/v1"');
	});

	test("uses custom apiBasePath when provided", () => {
		const yml = generateModelsYml("https://proxy.example.com", { apiBasePath: "/api/v1" });
		expect(yml).toContain('baseUrl: "https://proxy.example.com/api/v1"');
		expect(yml).toContain("type: openai-compat");
	});

	test("does not contain literal API key values", () => {
		const yml = generateModelsYml("https://proxy.example.com");
		expect(yml).not.toContain("sk-");
		expect(yml).toContain("LITELLM_API_KEY"); // Reference, not value
	});
});

// =========================================================================
// generateConfigYml()
// =========================================================================

describe("probeLiteLLMConnection()", () => {
	test("returns model list on successful probe at /v1/models", async () => {
		const calls: Array<{ body: RequestInit["body"]; method: string; url: string }> = [];
		const mockFetch = async (url: string, init?: RequestInit) => {
			expect(init?.headers).toHaveProperty("Authorization", "Bearer sk-test123");
			calls.push({ body: init?.body, method: init?.method ?? "GET", url });
			if (init?.method === "POST") {
				return new Response(JSON.stringify({ detail: "model is required" }), { status: 422 });
			}
			return new Response(
				JSON.stringify({
					data: [
						{ id: "claude-sonnet-4-6", object: "model" },
						{ id: "gpt-5.4", object: "model" },
					],
				}),
				{ status: 200 },
			);
		};
		const result = await probeLiteLLMConnection("https://proxy.example.com", "sk-test123", {
			fetch: mockFetch as unknown as typeof globalThis.fetch,
		});
		expect(result.reachable).toBe(true);
		expect(result.models).toContain("claude-sonnet-4-6");
		expect(result.models).toContain("gpt-5.4");
		expect(result.apiBasePath).toBe("/v1");
		expect(result.error).toBeUndefined();
		expect(calls).toEqual([
			{ body: undefined, method: "GET", url: "https://proxy.example.com/v1/models" },
			{ body: "{}", method: "POST", url: "https://proxy.example.com/v1/chat/completions" },
		]);
	});

	test("selects the Open WebUI /api route only after its chat endpoint accepts POST", async () => {
		const calls: Array<{ method: string; url: string }> = [];
		const mockFetch = async (url: string, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			calls.push({ method, url });
			if (url.endsWith("/api/models") && method === "GET") {
				return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-6" }] }), { status: 200 });
			}
			if (url.endsWith("/api/chat/completions") && method === "POST") {
				return new Response(JSON.stringify({ detail: "model is required" }), { status: 422 });
			}
			// The web frontend returns HTML for /v1/*.
			return new Response("<!doctype html><html>...</html>", { status: 200 });
		};
		const result = await probeLiteLLMConnection("https://proxy.example.com", "sk-test123", {
			fetch: mockFetch as unknown as typeof globalThis.fetch,
		});
		expect(result.reachable).toBe(true);
		expect(result.models).toContain("claude-sonnet-4-6");
		expect(result.apiBasePath).toBe("/api");
		expect(calls).toContainEqual({ method: "POST", url: "https://proxy.example.com/api/chat/completions" });
	});

	test("rejects a models-only /api/v1 management route whose chat endpoint returns 405", async () => {
		const mockFetch = async (url: string, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/v1/models") && method === "GET") {
				return new Response(JSON.stringify({ data: [{ id: "managed-model-record" }] }), { status: 200 });
			}
			if (url.endsWith("/api/v1/chat/completions") && method === "POST") {
				return new Response(JSON.stringify({ detail: "Method Not Allowed" }), { status: 405 });
			}
			return new Response("Not Found", { status: 404 });
		};
		const result = await probeLiteLLMConnection("https://proxy.example.com", "sk-test123", {
			fetch: mockFetch as unknown as typeof globalThis.fetch,
		});
		expect(result.reachable).toBe(false);
		expect(result.models).toHaveLength(0);
		expect(result.error).toContain("405");
	});

	test("retains a matching /api/v1 route when both model listing and chat POST are supported", async () => {
		const mockFetch = async (url: string, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/v1/models") && method === "GET") {
				return new Response(JSON.stringify({ data: [{ id: "private-model" }] }), { status: 200 });
			}
			if (url.endsWith("/api/v1/chat/completions") && method === "POST") {
				return new Response(JSON.stringify({ detail: "messages are required" }), { status: 400 });
			}
			return new Response("Not Found", { status: 404 });
		};

		const result = await probeLiteLLMConnection("https://proxy.example.com", "sk-test123", {
			fetch: mockFetch as unknown as typeof globalThis.fetch,
		});

		expect(result).toEqual({ reachable: true, models: ["private-model"], apiBasePath: "/api/v1" });
	});

	test("returns unreachable when all endpoints fail", async () => {
		const mockFetch = async () => {
			throw new Error("ECONNREFUSED");
		};
		const result = await probeLiteLLMConnection("https://proxy.example.com", "sk-test123", {
			fetch: mockFetch as unknown as typeof globalThis.fetch,
		});
		expect(result.reachable).toBe(false);
		expect(result.models).toHaveLength(0);
		expect(result.error).toBeDefined();
	});

	test("returns unreachable on 401 Unauthorized from all endpoints", async () => {
		const mockFetch = async () => new Response("Unauthorized", { status: 401 });
		const result = await probeLiteLLMConnection("https://proxy.example.com", "bad-key", {
			fetch: mockFetch as unknown as typeof globalThis.fetch,
		});
		expect(result.reachable).toBe(false);
		expect(result.models).toHaveLength(0);
		expect(result.error).toContain("401");
	});

	test("returns unreachable on 500 Server Error from all endpoints", async () => {
		const mockFetch = async () => new Response("Internal Server Error", { status: 500 });
		const result = await probeLiteLLMConnection("https://proxy.example.com", "sk-test123", {
			fetch: mockFetch as unknown as typeof globalThis.fetch,
		});
		expect(result.reachable).toBe(false);
		expect(result.models).toHaveLength(0);
		expect(result.error).toContain("500");
	});

	test("tries fallback when first endpoint returns empty data array", async () => {
		const mockFetch = async (url: string) => {
			if (url.includes("/api/models")) {
				return new Response(JSON.stringify({ data: [{ id: "gpt-5.4" }] }), { status: 200 });
			}
			return new Response(JSON.stringify({ data: [] }), { status: 200 });
		};
		const result = await probeLiteLLMConnection("https://proxy.example.com", "sk-test123", {
			fetch: mockFetch as unknown as typeof globalThis.fetch,
		});
		expect(result.reachable).toBe(true);
		expect(result.models).toContain("gpt-5.4");
		expect(result.apiBasePath).toBe("/api");
	});

	test("handles malformed JSON response by trying fallback", async () => {
		const mockFetch = async (url: string) => {
			if (url.includes("/api/models")) {
				return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-6" }] }), { status: 200 });
			}
			return new Response("not json", { status: 200 });
		};
		const result = await probeLiteLLMConnection("https://proxy.example.com", "sk-test123", {
			fetch: mockFetch as unknown as typeof globalThis.fetch,
		});
		expect(result.reachable).toBe(true);
		expect(result.apiBasePath).toBe("/api");
	});
});

describe("generateModelsYml() always includes litellm discovery", () => {
	test("filters Claude chat families and separates discovery from inference", () => {
		const yaml = generateModelsYml("https://proxy.example.com");
		const document = Bun.YAML.parse(yaml) as any;
		expect(document.providers.anthropic).not.toHaveProperty("modelAllowlist");
		expect(document.providers.anthropic.discovery.modelFamily).toBe("claude");
		expect(document.providers.anthropic.baseUrl).toBe("https://proxy.example.com/anthropic");
		expect(document.providers.anthropic.discovery.baseUrl).toBe("https://proxy.example.com/openai/v1");
	});
	test("always includes litellm discovery provider", () => {
		const yaml = generateModelsYml("https://proxy.example.com");
		expect(yaml).toContain("litellm:");
		expect(yaml).toContain("discovery:");
		expect(yaml).toContain("type: openai-compat");
		expect(yaml).toContain("api: openai-completions");
		expect(yaml).toContain("apiKey: LITELLM_API_KEY");
		expect(yaml).toContain("anthropic:");
		expect(yaml).toContain("https://proxy.example.com/anthropic");
	});

	test("uses default /v1 base path without options", () => {
		const yaml = generateModelsYml("https://proxy.example.com");
		expect(yaml).toContain('baseUrl: "https://proxy.example.com/v1"');
	});

	test("uses custom apiBasePath when provided", () => {
		const yaml = generateModelsYml("https://proxy.example.com", { apiBasePath: "/api/v1" });
		expect(yaml).toContain('baseUrl: "https://proxy.example.com/api/v1"');
	});

	test("config version is always included", () => {
		const yaml = generateModelsYml("https://proxy.example.com");
		expect(yaml).toContain(`configVersion: ${CURRENT_CONFIG_VERSION}`);
	});
});
