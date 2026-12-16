import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isContextId } from "@f5-sales-demo/pi-utils";
import { delegatedRestoreIdentity } from "../src/services/xcsh-delegated-access";
import { ScimCredentialStore, scimBinding } from "../src/services/xcsh-scim";

const converter = path.join(import.meta.dir, "../scripts/migrate-context-ids.ts");

test("converts profiles, links, histories, directory bindings and validated SCIM with repeatable rollback", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-id-migration-"));
	try {
		const config = path.join(root, "config");
		const project = path.join(root, "project");
		const sessions = path.join(root, "sessions");
		const database = path.join(root, "agent.db");
		const global = path.join(config, "contexts");
		const local = path.join(project, ".xcsh", "contexts");
		for (const directory of [global, local, sessions]) fs.mkdirSync(directory, { recursive: true });
		const origin = "https://example-corp.example.test";
		const managed = { routeName: "managed", tenantId: "example-tenant-immutable" };
		const managedOrigin = delegatedRestoreIdentity(origin, managed);
		const direct = { apiUrl: origin, apiToken: "synthetic", defaultNamespace: "default" };
		const directFile = path.join(global, "old.json");
		const managedFile = path.join(global, "managed.json");
		const linkFile = path.join(local, "linked.json");
		const sessionFile = path.join(sessions, "test.jsonl");
		const journal = path.join(config, ".context-id-migration");
		const writeJson = (file: string, data: unknown) => fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
		writeJson(directFile, { ...direct, name: "old" });
		writeJson(managedFile, { ...direct, name: "managed", delegatedTenant: managed, version: 2 });
		writeJson(linkFile, { context: "managed", overrides: { defaultNamespace: "project" } });
		fs.writeFileSync(path.join(config, "active_context"), "old");
		fs.writeFileSync(path.join(local, "active_context"), "linked");
		const scim = new ScimCredentialStore(config);
		scim.write(scimBinding(directFile, origin)!, "synthetic-scim");
		using db = new Database(database);
		db.exec("CREATE TABLE directory_context (cwd TEXT PRIMARY KEY, name TEXT, source TEXT, origin TEXT)");
		db.query("INSERT INTO directory_context VALUES (?, ?, ?, ?)").run(project, "linked", "local", managedOrigin);
		const header = { type: "session", cwd: project };
		const valid = {
			type: "context_change",
			contextName: "linked",
			source: "local",
			origin: managedOrigin,
			namespace: "example-runtime",
		};
		const stale = {
			...valid,
			origin: delegatedRestoreIdentity(origin, { ...managed, tenantId: "example-stale-id" }),
		};
		const legacy = {
			type: "context_change",
			contextName: "old",
			tenant: "example-corp",
			namespace: "example-runtime-2",
		};
		const original = [header, valid, stale, legacy].map(value => JSON.stringify(value)).join("\n") + "\n";
		fs.writeFileSync(sessionFile, original);

		const run = (...args: string[]) => {
			const result = Bun.spawnSync(
				[process.execPath, converter, "--config", config, "--db", database, "--sessions-root", sessions, ...args],
				{ stdout: "pipe", stderr: "pipe" },
			);
			expect(result.stderr.toString()).toBe("");
			expect(result.exitCode).toBe(0);
			return JSON.parse(result.stdout.toString());
		};
		expect(run()).toMatchObject({ profiles: 2, links: 1, scim: 1, reselect: 1 });
		expect(fs.existsSync(journal)).toBe(false);
		expect(run("--apply")).toMatchObject({ profiles: 2, links: 1, scim: 1 });
		const directId = fs.readFileSync(path.join(config, "active_context"), "utf8");
		const linkId = fs.readFileSync(path.join(local, "active_context"), "utf8");
		expect([directId, linkId].every(isContextId)).toBe(true);
		const convertedDirect = path.join(global, `${directId}.json`);
		const convertedLink = path.join(local, `${linkId}.json`);
		const pointer = JSON.parse(fs.readFileSync(convertedLink, "utf8"));
		expect(pointer).toMatchObject({ id: linkId, overrides: { defaultNamespace: "project" } });
		expect(isContextId(pointer.profileId)).toBe(true);
		expect(scim.read(scimBinding(convertedDirect, origin)!)).toBe("synthetic-scim");
		const [, restored, blocked, oldDirect] = fs
			.readFileSync(sessionFile, "utf8")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(restored).toMatchObject({ contextName: linkId, source: "local", namespace: "example-runtime" });
		expect(blocked.contextName).toBe("reselect-required");
		expect(oldDirect).toMatchObject({
			contextName: directId,
			source: "global",
			origin,
			namespace: "example-runtime-2",
		});
		expect(db.query("SELECT name FROM directory_context").get()).toEqual({ name: linkId });
		expect(run()).toMatchObject({ files: 0, bindings: 0 });

		// Recreate a partial apply using the exact journal and the original session.
		const plan = JSON.parse(fs.readFileSync(path.join(journal, "plan.json"), "utf8"));
		const sessionIndex = plan.files.findIndex((entry: { file: string }) => entry.file === sessionFile);
		const stagedSession = path.join(journal, "files", `${sessionIndex}.after`);
		expect(fs.existsSync(stagedSession)).toBe(false);
		fs.copyFileSync(sessionFile, stagedSession);
		fs.writeFileSync(sessionFile, original);
		fs.writeFileSync(path.join(journal, "progress"), "applying");
		expect(run("--apply")).toMatchObject({ profiles: 2, links: 1 });
		expect(fs.readFileSync(path.join(config, "active_context"), "utf8")).toBe(directId);
		expect(fs.readFileSync(sessionFile, "utf8")).toContain(linkId);

		run("--rollback");
		expect(fs.readFileSync(sessionFile, "utf8")).toBe(original);
		expect(scim.read(scimBinding(directFile, origin)!)).toBe("synthetic-scim");
		expect(fs.existsSync(convertedDirect)).toBe(false);
		expect(db.query("SELECT name FROM directory_context").get()).toEqual({ name: "linked" });
		run("--finalize");
		expect(fs.existsSync(journal)).toBe(false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
