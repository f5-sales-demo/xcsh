import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthCredentialStore, AuthStorage, type OAuthCredential } from "../src/auth-storage";

const FORMER_CODEX_DISABLED_CAUSE = "unsupported OpenAI Codex OAuth; remove manually with logout";

function syntheticId(...segments: string[]): string {
	return segments.join("-");
}

function createCredential(args: { suffix: string; accountId: string; email: string }): OAuthCredential {
	return {
		type: "oauth",
		access: `access-${args.suffix}`,
		refresh: `refresh-${args.suffix}`,
		expires: Date.now() + 60_000,
		accountId: args.accountId,
		email: args.email,
	};
}

function createCodexToken(args: { accountId: string; email: string }): string {
	const payload = {
		"https://api.openai.com/auth": { chatgpt_account_id: args.accountId },
		"https://api.openai.com/profile": { email: args.email },
	};
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${body}.sig`;
}

function createJwtOnlyCredential(args: { suffix: string; accountId: string; email: string }): OAuthCredential {
	return {
		type: "oauth",
		access: createCodexToken({ accountId: args.accountId, email: args.email }),
		refresh: `refresh-${args.suffix}`,
		expires: Date.now() + 60_000,
		accountId: args.accountId,
	};
}

function countCredentialRows(dbPath: string, provider: string): number {
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db.prepare("SELECT COUNT(*) AS count FROM auth_credentials WHERE provider = ?").get(provider) as
			| { count?: number }
			| undefined;
		return row?.count ?? 0;
	} finally {
		db.close();
	}
}

function readDisabledCauses(dbPath: string, provider: string): string[] {
	const db = new Database(dbPath, { readonly: true });
	try {
		const rows = db
			.prepare(
				"SELECT disabled_cause FROM auth_credentials WHERE provider = ? AND disabled_cause IS NOT NULL ORDER BY id ASC",
			)
			.all(provider) as Array<{ disabled_cause?: string | null }>;
		return rows.flatMap(row => (typeof row.disabled_cause === "string" ? [row.disabled_cause] : []));
	} finally {
		db.close();
	}
}

function readAuthSchemaVersion(dbPath: string): number | null {
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db.prepare("SELECT version FROM auth_schema_version WHERE id = 1").get() as
			| { version?: number }
			| undefined;
		return typeof row?.version === "number" ? row.version : null;
	} finally {
		db.close();
	}
}

function readTableSql(dbPath: string, tableName: string): string | null {
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName) as
			| { sql?: string | null }
			| undefined;
		return row?.sql ?? null;
	} finally {
		db.close();
	}
}

describe("AuthStorage openai-codex email dedupe", () => {
	let tempDir = "";
	let dbPath = "";
	let store: AuthCredentialStore | null = null;
	let authStorage: AuthStorage | null = null;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-auth-email-dedupe-"));
		dbPath = path.join(tempDir, "agent.db");
		store = await AuthCredentialStore.open(dbPath);
		authStorage = new AuthStorage(store);
	});

	afterEach(async () => {
		store?.close();
		store = null;
		authStorage = null;
		dbPath = "";
		if (tempDir) {
			await fs.rm(tempDir, { recursive: true, force: true });
			tempDir = "";
		}
	});

	it("keeps both openai-codex credentials when accountId matches but emails differ", async () => {
		if (!authStorage || !store || !dbPath) throw new Error("test setup failed");

		await authStorage.set("openai-codex", [
			createCredential({
				suffix: "first",
				accountId: syntheticId("shared", "team"),
				email: "first.user@example.com",
			}),
			createCredential({
				suffix: "second",
				accountId: syntheticId("shared", "team"),
				email: "second.user@example.com",
			}),
		]);

		const credentials = store.listAuthCredentials("openai-codex");
		expect(credentials).toHaveLength(2);
		expect(readDisabledCauses(dbPath, "openai-codex")).toEqual([]);
	});

	it("dedupes openai-codex credentials when email matches but accountId differs", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		await authStorage.set("openai-codex", [
			createCredential({
				suffix: "first",
				accountId: syntheticId("account", "a"),
				email: "shared.user@example.com",
			}),
			createCredential({
				suffix: "second",
				accountId: syntheticId("account", "b"),
				email: "shared.user@example.com",
			}),
		]);

		const credentials = store.listAuthCredentials("openai-codex");
		expect(credentials).toHaveLength(1);
		const [remaining] = credentials;
		expect(remaining?.credential.type).toBe("oauth");
		if (remaining?.credential.type !== "oauth") throw new Error("expected oauth credential");
		expect(remaining.credential.accountId).toBe("account-b");
		expect(remaining.credential.email).toBe("shared.user@example.com");
	});

	it("dedupes openai-codex credentials when matching email exists only in JWT profile claim but accountId differs", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		await authStorage.set("openai-codex", [
			createJwtOnlyCredential({
				suffix: "first",
				accountId: syntheticId("account", "a"),
				email: "shared.user@example.com",
			}),
			createJwtOnlyCredential({
				suffix: "second",
				accountId: syntheticId("account", "b"),
				email: "shared.user@example.com",
			}),
		]);

		const credentials = store.listAuthCredentials("openai-codex");
		expect(credentials).toHaveLength(1);
		const [remaining] = credentials;
		expect(remaining?.credential.type).toBe("oauth");
		if (remaining?.credential.type !== "oauth") throw new Error("expected oauth credential");
		expect(remaining.credential.accountId).toBe("account-b");
	});

	it("updates in-place when a codex credential with matching email replaces another account", async () => {
		if (!store || !dbPath) throw new Error("test setup failed");

		store.replaceAuthCredentialsForProvider("openai-codex", [
			createJwtOnlyCredential({
				suffix: "first",
				accountId: syntheticId("account", "a"),
				email: "shared.user@example.com",
			}),
		]);
		store.replaceAuthCredentialsForProvider("openai-codex", [
			createJwtOnlyCredential({
				suffix: "second",
				accountId: syntheticId("account", "b"),
				email: "shared.user@example.com",
			}),
		]);

		// Same email identity key → existing row is updated, not disabled+reinserted
		expect(countCredentialRows(dbPath, "openai-codex")).toBe(1);
		const credentials = store.listAuthCredentials("openai-codex");
		expect(credentials).toHaveLength(1);
		expect(readDisabledCauses(dbPath, "openai-codex")).toEqual([]);
	});

	it("updates in-place via AuthStorage.set when email matches across accounts", async () => {
		if (!authStorage || !store || !dbPath) throw new Error("test setup failed");

		await authStorage.set(
			"openai-codex",
			createCredential({
				suffix: "first",
				accountId: syntheticId("account", "a"),
				email: "shared.user@example.com",
			}),
		);
		await authStorage.set(
			"openai-codex",
			createCredential({
				suffix: "second",
				accountId: syntheticId("account", "b"),
				email: "shared.user@example.com",
			}),
		);

		// Same email identity key → updated in-place, no disabled rows
		expect(countCredentialRows(dbPath, "openai-codex")).toBe(1);
		const credentials = store.listAuthCredentials("openai-codex");
		expect(credentials).toHaveLength(1);
		const [remaining] = credentials;
		expect(remaining?.credential.type).toBe("oauth");
		if (remaining?.credential.type !== "oauth") throw new Error("expected oauth credential");
		expect(remaining.credential.accountId).toBe("account-b");
		expect(remaining.credential.email).toBe("shared.user@example.com");
		expect(readDisabledCauses(dbPath, "openai-codex")).toEqual([]);
	});

	it("does not disable credentials for different accounts with different emails", async () => {
		if (!authStorage || !store || !dbPath) throw new Error("test setup failed");

		const credA = createCredential({
			suffix: "first",
			accountId: syntheticId("account", "a"),
			email: "user-a@example.com",
		});
		const credB = createCredential({
			suffix: "second",
			accountId: syntheticId("account", "b"),
			email: "user-b@example.com",
		});
		const credC = createCredential({
			suffix: "third",
			accountId: syntheticId("account", "c"),
			email: "user-c@example.com",
		});

		// Simulate login flow: each login merges existing + new
		await authStorage.set("openai-codex", credA);
		await authStorage.set("openai-codex", [credA, credB]);
		await authStorage.set("openai-codex", [credA, credB, credC]);

		// All three accounts should remain active — no credential was replaced
		const credentials = store.listAuthCredentials("openai-codex");
		expect(credentials).toHaveLength(3);
		expect(readDisabledCauses(dbPath, "openai-codex")).toEqual([]);
	});

	it("saveOAuth preserves unrelated codex accounts across reauth", async () => {
		if (!store || !dbPath) throw new Error("test setup failed");

		store.saveOAuth(
			"openai-codex",
			createCredential({ suffix: "first", accountId: syntheticId("account", "a"), email: "user-a@example.com" }),
		);
		store.saveOAuth(
			"openai-codex",
			createCredential({ suffix: "second", accountId: syntheticId("account", "b"), email: "user-b@example.com" }),
		);
		store.saveOAuth(
			"openai-codex",
			createCredential({ suffix: "third", accountId: syntheticId("account", "c"), email: "user-c@example.com" }),
		);

		const credentials = store.listAuthCredentials("openai-codex");
		expect(credentials).toHaveLength(3);
		expect(readDisabledCauses(dbPath, "openai-codex")).toEqual([]);
	});

	it("saveOAuth does not delete accounts missing from stale AuthStorage cache", async () => {
		if (!store || !dbPath) throw new Error("test setup failed");

		const staleStore = await AuthCredentialStore.open(dbPath);
		const freshStore = await AuthCredentialStore.open(dbPath);
		const staleAuthStorage = new AuthStorage(staleStore);
		try {
			staleStore.saveOAuth(
				"openai-codex",
				createCredential({ suffix: "first", accountId: syntheticId("account", "a"), email: "user-a@example.com" }),
			);
			await staleAuthStorage.reload();

			// Another writer adds a second account after staleAuthStorage has already cached provider state.
			freshStore.saveOAuth(
				"openai-codex",
				createCredential({ suffix: "second", accountId: syntheticId("account", "b"), email: "user-b@example.com" }),
			);

			// Reauth from the stale process should update only account A, not disable account B.
			staleStore.saveOAuth(
				"openai-codex",
				createCredential({ suffix: "reauth", accountId: syntheticId("account", "a"), email: "user-a@example.com" }),
			);

			expect(staleStore.listAuthCredentials("openai-codex")).toHaveLength(2);
			expect(readDisabledCauses(dbPath, "openai-codex")).toEqual([]);
		} finally {
			staleStore.close();
			freshStore.close();
		}
	});

	it("prunes existing JWT-only codex duplicates on reload when email matches", async () => {
		if (!store) throw new Error("test setup failed");

		store.replaceAuthCredentialsForProvider("openai-codex", [
			createJwtOnlyCredential({
				suffix: "first",
				accountId: syntheticId("account", "a"),
				email: "shared.user@example.com",
			}),
			createJwtOnlyCredential({
				suffix: "second",
				accountId: syntheticId("account", "b"),
				email: "shared.user@example.com",
			}),
		]);

		const reloaded = new AuthStorage(store);
		await reloaded.reload();

		const credentials = store.listAuthCredentials("openai-codex");
		expect(credentials).toHaveLength(1);
		const [remaining] = credentials;
		expect(remaining?.credential.type).toBe("oauth");
		if (remaining?.credential.type !== "oauth") throw new Error("expected oauth credential");
		expect(remaining.credential.accountId).toBe("account-b");
	});

	it("dedupes openai-codex credentials after reload when email matches even if accountId differs", async () => {
		if (!store) throw new Error("test setup failed");

		store.replaceAuthCredentialsForProvider("openai-codex", [
			createCredential({
				suffix: "first",
				accountId: syntheticId("account", "a"),
				email: "shared.user@example.com",
			}),
			createCredential({
				suffix: "second",
				accountId: syntheticId("account", "b"),
				email: "shared.user@example.com",
			}),
		]);

		const reloaded = new AuthStorage(store);
		await reloaded.reload();

		const credentials = store.listAuthCredentials("openai-codex");
		expect(credentials).toHaveLength(1);
		const [remaining] = credentials;
		expect(remaining?.credential.type).toBe("oauth");
		if (remaining?.credential.type !== "oauth") throw new Error("expected oauth credential");
		expect(remaining.credential.accountId).toBe("account-b");
		expect(remaining.credential.email).toBe("shared.user@example.com");
	});

	it("stores the disable cause when a credential is soft-disabled", async () => {
		if (!store || !dbPath) throw new Error("test setup failed");

		store.replaceAuthCredentialsForProvider("openai-codex", [
			createCredential({ suffix: "only", accountId: syntheticId("account", "a"), email: "only@example.com" }),
		]);

		const [credential] = store.listAuthCredentials("openai-codex");
		if (!credential) throw new Error("expected stored credential");

		const disabledCause = "oauth refresh failed: invalid_grant";
		store.deleteAuthCredential(credential.id, disabledCause);

		expect(store.listAuthCredentials("openai-codex")).toHaveLength(0);
		expect(readDisabledCauses(dbPath, "openai-codex")).toEqual([disabledCause]);
	});

	it("keeps previously disabled ChatGPT rows and their identities unchanged", async () => {
		if (!store || !dbPath) throw new Error("test setup failed");

		store.replaceAuthCredentialsForProvider("openai-codex", [
			createCredential({
				suffix: "active",
				accountId: syntheticId("active", "account"),
				email: "shared@example.com",
			}),
		]);
		store.close();
		store = null;

		const db = new Database(dbPath);
		const insert = db.prepare(
			"INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause, identity_key) VALUES (?, ?, ?, ?, ?)",
		);
		insert.run(
			"openai-codex",
			"oauth",
			JSON.stringify(
				createCredential({
					suffix: "duplicate",
					accountId: syntheticId("old", "account"),
					email: "shared@example.com",
				}),
			),
			FORMER_CODEX_DISABLED_CAUSE,
			"email:shared@example.com",
		);
		insert.run(
			"openai-codex",
			"oauth",
			JSON.stringify(
				createCredential({
					suffix: "restore",
					accountId: syntheticId("restore", "account"),
					email: "restore@example.com",
				}),
			),
			FORMER_CODEX_DISABLED_CAUSE,
			"email:restore@example.com",
		);
		insert.run(
			"openai-codex",
			"oauth",
			JSON.stringify(
				createCredential({
					suffix: "invalid",
					accountId: syntheticId("invalid", "account"),
					email: "invalid@example.com",
				}),
			),
			"oauth refresh failed: invalid_grant",
			"email:invalid@example.com",
		);
		db.close();

		const bytes = await fs.readFile(dbPath);
		store = await AuthCredentialStore.open(dbPath);
		expect(store.listAuthCredentials("openai-codex").map(item => item.credential)).toMatchObject([
			{ email: "shared@example.com" },
		]);
		expect(readDisabledCauses(dbPath, "openai-codex")).toEqual([
			FORMER_CODEX_DISABLED_CAUSE,
			FORMER_CODEX_DISABLED_CAUSE,
			"oauth refresh failed: invalid_grant",
		]);
		expect(countCredentialRows(dbPath, "openai-codex")).toBe(4);
		expect(await fs.readFile(dbPath)).toEqual(bytes);
	});

	it("creates fresh auth schema without unixepoch defaults", async () => {
		if (!tempDir) throw new Error("test setup failed");

		const freshDbPath = path.join(tempDir, "fresh-schema-agent.db");
		const freshStore = await AuthCredentialStore.open(freshDbPath);
		try {
			expect(readAuthSchemaVersion(freshDbPath)).toBe(5);
			expect(readTableSql(freshDbPath, "auth_credentials")).not.toContain("unixepoch(");
			expect(readTableSql(freshDbPath, "auth_credentials")).toContain("strftime('%s','now')");
		} finally {
			freshStore.close();
		}
	});

	it.each([null, 1, 3, 4, 6])("rejects auth schema %s before opening it for writes", async version => {
		if (!tempDir) throw new Error("test setup failed");

		const incompatible = path.join(tempDir, "incompatible-agent.db");
		const db = new Database(incompatible);
		db.exec(`
			CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, data TEXT);
			INSERT INTO auth_credentials (data) VALUES ('synthetic credential');
		`);
		if (version !== null) {
			db.exec("CREATE TABLE auth_schema_version (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)");
			db.run("INSERT INTO auth_schema_version VALUES (1, ?)", [version]);
		}
		db.close();
		const bytes = await fs.readFile(incompatible);
		await expect(AuthCredentialStore.open(incompatible)).rejects.toThrow(
			"Start xcsh with PI_CODING_AGENT_DIR set to a fresh profile directory",
		);
		expect(await fs.readFile(incompatible)).toEqual(bytes);
		expect((await fs.readdir(tempDir)).filter(name => name.startsWith("incompatible"))).toEqual([
			"incompatible-agent.db",
		]);
	});
});
