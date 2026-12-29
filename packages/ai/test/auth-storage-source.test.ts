import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthCredentialStore, AuthStorage } from "../src/auth-storage";
import { buildAnthropicHeaders } from "../src/providers/anthropic";
import { findAnthropicAuth } from "../src/utils/anthropic-auth";
import { getOAuthProviders } from "../src/utils/oauth";

describe("AuthStorage credential source", () => {
	let directory = "";
	let storage: AuthStorage;
	let store: AuthCredentialStore;
	let previousOpenAIKey: string | undefined;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-auth-source-"));
		store = await AuthCredentialStore.open(path.join(directory, "agent.db"));
		storage = new AuthStorage(store);
		previousOpenAIKey = process.env.OPENAI_API_KEY;
		delete process.env.OPENAI_API_KEY;
	});

	afterEach(async () => {
		store.close();
		if (previousOpenAIKey === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = previousOpenAIKey;
		await fs.rm(directory, { recursive: true, force: true });
	});

	it("reports runtime, stored API key, stored OAuth, environment, and configuration sources", async () => {
		storage.setRuntimeApiKey("runtime-provider", "runtime-secret");
		await storage.set("stored-key", { type: "api_key", key: "stored-secret" });
		await storage.set("openai-codex", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});
		process.env.OPENAI_API_KEY = "environment-secret";
		storage.setFallbackResolver(provider => (provider === "configured-provider" ? "configured-secret" : undefined));

		expect(storage.getCredentialSource("runtime-provider")).toBe("runtime");
		expect(storage.getCredentialSource("stored-key")).toBe("stored-api-key");
		expect(storage.getCredentialSource("openai-codex")).toBe("stored-oauth");
		expect(storage.getCredentialSource("openai")).toBe("environment");
		expect(storage.getCredentialSource("configured-provider")).toBe("configuration");
		expect(storage.listPersistedProviderIds()).toEqual(["openai-codex", "stored-key"]);
		expect(storage.getCredentialSource("missing-provider")).toBeUndefined();
	});
	it("keeps a retired Claude subscription row on disk without selecting it", async () => {
		store.saveOAuth("anthropic", {
			access: "legacy-subscription",
			refresh: "never-refresh",
			expires: Date.now() + 60_000,
		});
		await storage.reload();
		storage.setFallbackResolver(provider => (provider === "anthropic" ? "configured-key" : undefined));

		expect(getOAuthProviders().some(provider => provider.id === "anthropic")).toBe(false);
		expect(storage.getOAuthCredential("anthropic")).toBeUndefined();
		expect(await storage.peekApiKey("anthropic")).toBe("configured-key");
		expect(await storage.getApiKey("anthropic")).toBe("configured-key");
		expect(
			await findAnthropicAuth({
				store,
				environment: { ANTHROPIC_API_KEY: "configured-key", ANTHROPIC_OAUTH_TOKEN: "obsolete-token" },
			}),
		).toMatchObject({ apiKey: "configured-key" });
		expect(store.listAuthCredentials("anthropic").some(row => row.credential.type === "oauth")).toBe(true);
		await expect(
			storage.login("anthropic", {
				onAuth: () => {
					throw new Error("Unexpected authentication request");
				},
				onPrompt: async () => {
					throw new Error("Unexpected credential prompt");
				},
			}),
		).rejects.toThrow(/ANTHROPIC_API_KEY/);
		expect(storage.listPersistedProviderIds()).toContain("anthropic");
		await storage.logout("anthropic");
		expect(storage.listPersistedProviderIds()).not.toContain("anthropic");
		expect(storage.getCredentialSource("anthropic")).toBe("configuration");
	});

	it("keeps the persisted credential and its runtime record when the logout write fails", async () => {
		await storage.set("fixture", { type: "api_key", key: "fixture-key" });
		using db = new Database(path.join(directory, "agent.db"));
		db.run(`CREATE TRIGGER reject_logout BEFORE UPDATE OF disabled_cause ON auth_credentials
				BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);

		await expect(storage.logout("fixture")).rejects.toThrow("still in the credential store");
		expect(storage.listPersistedProviderIds()).toEqual(["fixture"]);
		expect(storage.getCredentialSource("fixture")).toBe("stored-api-key");
	});

	it("rejects a direct Claude subscription token in the API-key slot", () => {
		expect(() => buildAnthropicHeaders({ apiKey: "sk-ant-oat01-test" })).toThrow(/ANTHROPIC_API_KEY/);
		expect(buildAnthropicHeaders({ apiKey: "ordinary-api-key" })["X-Api-Key"]).toBe("ordinary-api-key");
	});
});
