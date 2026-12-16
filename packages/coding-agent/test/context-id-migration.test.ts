import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isContextId, normalizePathForComparison } from "@f5-sales-demo/pi-utils";
import { legacyContextAliases, migrateStartupContexts } from "../src/services/context-id-migration";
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
		const original = `${[header, valid, stale, legacy].map(value => JSON.stringify(value)).join("\n")}\n`;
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

function startupFixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-startup-context-"));
	const config = path.join(root, "config");
	const global = path.join(config, "contexts");
	const project = path.join(root, "project");
	const local = path.join(project, ".xcsh", "contexts");
	const other = path.join(root, "other");
	const otherLocal = path.join(other, ".xcsh", "contexts");
	const dbPath = path.join(root, "agent.db");
	for (const directory of [global, local, otherLocal]) fs.mkdirSync(directory, { recursive: true });
	const origin = "https://example-operating.example.test";
	const direct = { apiUrl: origin, apiToken: "synthetic", defaultNamespace: "system" };
	const tenant = { routeName: "example-managed", tenantId: "managed-example-immutable" };
	const managedOrigin = delegatedRestoreIdentity(origin, tenant);
	const write = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value));
	write(path.join(global, "direct.json"), { ...direct, version: 1 });
	write(path.join(global, "managed.json"), { ...direct, delegatedTenant: tenant, version: 2 });
	for (const dir of [local, otherLocal]) {
		write(path.join(dir, "linked.json"), { context: "managed", overrides: { defaultNamespace: "project" } });
		fs.writeFileSync(path.join(dir, "active_context"), "linked");
	}
	const active = path.join(config, "active_context");
	fs.writeFileSync(active, "direct");
	const binding = new Database(dbPath);
	binding.exec("CREATE TABLE directory_context (cwd TEXT PRIMARY KEY, name TEXT, source TEXT, origin TEXT)");
	const insert = binding.query("INSERT INTO directory_context VALUES (?, ?, ?, ?)");
	insert.run(normalizePathForComparison(project), "linked", "local", managedOrigin);
	insert.run(normalizePathForComparison(other), "linked", "local", managedOrigin);
	binding.close();
	const journal = path.join(config, ".context-id-startup");
	return {
		root,
		config,
		global,
		local,
		project,
		other,
		otherLocal,
		active,
		journal,
		dbPath,
		origin,
		managedOrigin,
		run: (cwd = project) => migrateStartupContexts(config, dbPath, cwd),
		remove: () => fs.rmSync(root, { recursive: true, force: true }),
	};
}

test("startup converts just the open stores and leaves current, malformed, and future files intact", () => {
	const f = startupFixture();
	try {
		const unknown = {
			"malformed.json": "{",
			"future.json": JSON.stringify({ apiUrl: f.origin, apiToken: "synthetic", version: 44 }),
			"future-link.json": JSON.stringify({ context: "direct", version: 44 }),
			"malformed-link.json": JSON.stringify({ context: "direct", overrides: { unsetEnv: true } }),
		};
		for (const [name, raw] of Object.entries(unknown)) fs.writeFileSync(path.join(f.local, name), raw);
		const currentId = "8cb79baf-a170-46cb-89fe-1f5fffd7570c";
		const currentRaw = JSON.stringify({
			id: currentId,
			version: 3,
			apiUrl: f.origin,
			apiToken: "synthetic",
			defaultNamespace: "already-v3",
		});
		const currentFile = path.join(f.global, `${currentId}.json`);
		fs.writeFileSync(currentFile, currentRaw);
		const sessionFile = path.join(f.root, "session.jsonl");
		const sessionEntry = JSON.stringify({
			type: "context_change",
			contextName: "linked",
			source: "local",
			origin: f.managedOrigin,
		});
		fs.writeFileSync(sessionFile, sessionEntry);
		const oldFile = path.join(f.global, "direct.json");
		const scim = new ScimCredentialStore(f.config);
		scim.write(scimBinding(oldFile, f.origin)!, "synthetic-scim");
		const oldFetch = globalThis.fetch;
		let requests = 0;
		globalThis.fetch = Object.assign(
			async () => {
				requests++;
				throw new Error("Unexpected network request");
			},
			{ preconnect: oldFetch.preconnect },
		);
		try {
			f.run();
		} finally {
			globalThis.fetch = oldFetch;
		}
		expect(requests).toBe(0);
		const directId = fs.readFileSync(f.active, "utf8");
		const projectId = fs.readFileSync(path.join(f.local, "active_context"), "utf8");
		const convertedFile = path.join(f.global, `${directId}.json`);
		expect([directId, projectId].every(isContextId)).toBe(true);
		expect(scim.read(scimBinding(convertedFile, f.origin)!)).toBe("synthetic-scim");
		expect(fs.readFileSync(sessionFile, "utf8")).toBe(sessionEntry);
		expect(fs.readFileSync(currentFile, "utf8")).toBe(currentRaw);
		expect(fs.readFileSync(path.join(f.otherLocal, "active_context"), "utf8")).toBe("linked");
		for (const [name, raw] of Object.entries(unknown))
			expect(fs.readFileSync(path.join(f.local, name), "utf8")).toBe(raw);
		expect(legacyContextAliases(f.config, f.project, "linked")).toEqual([
			{ id: projectId, origin: f.managedOrigin, source: "local" },
		]);
		expect(legacyContextAliases(f.config, f.other, "linked")).toEqual([]);
		if (process.platform !== "win32")
			expect(fs.statSync(path.join(f.config, ".context-id-aliases.json")).mode & 0o777).toBe(0o600);
		using db = new Database(f.dbPath);
		const row = db.query<{ name: string }, [string]>("SELECT name FROM directory_context WHERE cwd = ?");
		expect(row.get(normalizePathForComparison(f.project))?.name).toBe(projectId);
		expect(row.get(normalizePathForComparison(f.other))?.name).toBe("linked");
		f.run(f.other);
		// The linked global profile was converted on an earlier launch.
		expect(row.get(normalizePathForComparison(f.other))?.name).toBe(
			fs.readFileSync(path.join(f.otherLocal, "active_context"), "utf8"),
		);
		const snapshot = () =>
			[f.config, f.global, f.local, f.otherLocal].flatMap(dir =>
				fs
					.readdirSync(dir)
					.sort()
					.map(entry => {
						const { ino, mtimeNs, ctimeNs } = fs.lstatSync(path.join(dir, entry), { bigint: true });
						return { entry, ino, mtimeNs, ctimeNs };
					}),
			);
		const before = snapshot();
		f.run();
		expect(snapshot()).toEqual(before);
		expect(fs.existsSync(f.journal)).toBe(false);
	} finally {
		f.remove();
	}
});

test("startup does not create SQLite sidecars in an idle current store", () => {
	const f = startupFixture();
	try {
		f.run();
		using db = new Database(f.dbPath);
		db.exec("PRAGMA journal_mode=WAL");
		db.close();
		expect(fs.existsSync(`${f.dbPath}-wal`)).toBe(false);
		expect(fs.existsSync(`${f.dbPath}-shm`)).toBe(false);
		f.run();
		expect(fs.existsSync(`${f.dbPath}-wal`)).toBe(false);
		expect(fs.existsSync(`${f.dbPath}-shm`)).toBe(false);
	} finally {
		f.remove();
	}
});

test("startup resumes interrupted conversion and concurrent launches agree on IDs", async () => {
	const f = startupFixture();
	const module = path.join(import.meta.dir, "../src/services/context-id-migration.ts");
	const launcher = path.join(f.root, "start.ts");
	fs.writeFileSync(
		launcher,
		`import { migrateStartupContexts } from ${JSON.stringify(module)};
		migrateStartupContexts(process.argv[2], process.argv[3], process.argv[4]);`,
	);
	const start = () =>
		Bun.spawn([process.execPath, launcher, f.config, f.dbPath, f.project], {
			stdout: "pipe",
			stderr: "pipe",
		});
	const workers: ReturnType<typeof start>[] = [];
	try {
		let directId: string;
		using db = new Database(f.dbPath);
		db.exec("BEGIN IMMEDIATE");
		try {
			const interrupted = start();
			workers.push(interrupted);
			const deadline = Date.now() + 3500;
			do {
				await Bun.sleep(15);
			} while (Date.now() < deadline && !isContextId(fs.readFileSync(f.active, "utf8")));
			directId = fs.readFileSync(f.active, "utf8");
			expect(isContextId(directId)).toBe(true);
			expect(fs.existsSync(path.join(f.journal, "plan.json"))).toBe(true);
			interrupted.kill("SIGKILL");
			await interrupted.exited;
		} finally {
			db.exec("ROLLBACK");
		}
		const contenders = [start(), start(), start()];
		workers.push(...contenders);
		for (const child of contenders) {
			expect(await new Response(child.stderr).text()).toBe("");
			expect(await child.exited).toBe(0);
		}
		expect(fs.readFileSync(f.active, "utf8")).toBe(directId);
		expect(legacyContextAliases(f.config, f.project, "direct")).toEqual([
			{ id: directId, origin: f.origin, source: "global" },
		]);
		expect(fs.readdirSync(f.global)).toHaveLength(2);
		expect(fs.existsSync(f.journal)).toBe(false);
	} finally {
		for (const child of workers) if (child.exitCode === null) child.kill();
		await Promise.all(workers.map(child => child.exited));
		f.remove();
	}
}, 15000);
