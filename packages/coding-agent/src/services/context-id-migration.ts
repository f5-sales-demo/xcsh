import { constants, Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	getLocalXCSHContextsDir,
	isContextId,
	isPointerContext,
	newContextId,
	normalizePathForComparison,
	SAVED_CONTEXT_VERSION,
} from "@f5-sales-demo/pi-utils";
import { delegatedRestoreIdentity, isDelegatedTenant } from "./xcsh-delegated-access";
import { deriveTenantFromUrl } from "./xcsh-env";
import { httpsOrigin, ScimCredentialStore, scimBinding } from "./xcsh-scim";

type Source = "global" | "local";
type Json = Record<string, unknown>;
interface DirectoryRow {
	cwd: string;
	name: string;
	source: Source;
	origin: string;
}
interface Profile {
	id: string;
	origin?: string;
	tenant?: string;
	managed: boolean;
	unavailable?: boolean;
}
interface TextChange {
	file: string;
	before: string | null;
	after: string | null;
	mode: number;
}
interface ScimChange {
	oldFile: string;
	newFile: string;
	origin: string;
	oldKey: string;
	oldRevision: string;
	token: string;
}
interface Plan {
	version: 1;
	config: string;
	db: string;
	files: TextChange[];
	rows: { before: DirectoryRow; after: DirectoryRow }[];
	scim: ScimChange[];
	counts: {
		profiles: number;
		links: number;
		staleLinks: number;
		selections: number;
		bindings: number;
		reselect: number;
	};
}
export interface MigrationStores {
	config: string;
	db: string;
	projects: string[];
	sessions: string[];
}

export const RESELECT_CONTEXT = "reselect-required";
const OFFLINE_JOURNAL = ".context-id-migration";
const STARTUP_JOURNAL = ".context-id-startup";
const ALIASES = ".context-id-aliases.json";
type MigrationMode = "preview" | "apply" | "rollback" | "finalize";

interface LegacyAlias {
	project?: string;
	name: string;
	id: string;
	origin: string;
}
const legacyName = /^[a-zA-Z0-9_-]{1,64}$/;

function object(raw: unknown): Json | undefined {
	return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Json) : undefined;
}

function stat(file: string): fs.Stats | undefined {
	try {
		return fs.lstatSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
}

function read(file: string): string | null {
	const info = stat(file);
	if (!info) return null;
	if (!info.isFile()) throw new Error("Expected a regular file in the conversion stores.");
	return fs.readFileSync(file, "utf8");
}

function list(directory: string): fs.Dirent[] {
	const info = stat(directory);
	if (!info) return [];
	if (!info.isDirectory()) throw new Error("Expected a real directory in the conversion stores.");
	return fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
}

function canonical(file: string): string {
	try {
		return fs.realpathSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return path.resolve(file);
	}
}

function sessionFiles(root: string): string[] {
	const info = stat(root);
	if (!info) return [];
	if (info.isFile()) return [root];
	return list(root).flatMap(entry => {
		const file = path.join(root, entry.name);
		if (entry.isDirectory()) return sessionFiles(file);
		return entry.isFile() && file.endsWith(".jsonl") ? [file] : [];
	});
}

function directoryRows(file: string, project?: string): DirectoryRow[] {
	const info = stat(file);
	if (!info) return [];
	if (!info.isFile()) throw new Error("Expected a regular directory-binding database.");
	const queryRows = (db: Database) => {
		if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'directory_context' AND type = 'table'").get()) return [];
		if (project !== undefined)
			return db
				.query<DirectoryRow, [string]>("SELECT cwd, name, source, origin FROM directory_context WHERE cwd = ?")
				.all(project);
		return db.query<DirectoryRow, []>("SELECT cwd, name, source, origin FROM directory_context ORDER BY cwd").all();
	};
	const hasJournal = () => stat(`${file}-wal`) || stat(`${file}-shm`) || stat(`${file}-journal`);
	if (project !== undefined && !hasJournal()) {
		// SQLite's usual read-only connection can create WAL sidecars. Read
		// the checkpointed file by itself only while there is no live journal.
		const uri = pathToFileURL(file);
		uri.searchParams.set("immutable", "1");
		try {
			using db = new Database(uri.href, constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_READONLY);
			const rows = queryRows(db);
			const current = stat(file);
			if (!hasJournal() && current?.ino === info.ino && current.ctimeMs === info.ctimeMs) return rows;
		} catch {
			// A writer may have changed the file. Retry using SQLite's locks.
		}
	}
	using db = new Database(file, { readonly: true });
	db.exec("PRAGMA busy_timeout=5000");
	return queryRows(db);
}

function sessionHeader(raw: string): string | undefined {
	try {
		const header = object(JSON.parse(raw.split("\n", 1)[0]!));
		return header?.type === "session" && typeof header.cwd === "string" && path.isAbsolute(header.cwd)
			? canonical(header.cwd)
			: undefined;
	} catch {
		return undefined;
	}
}

function fileProfile(id: string, data: Json): Profile {
	const apiUrl = typeof data.apiUrl === "string" ? httpsOrigin(data.apiUrl) : undefined;
	if (
		!apiUrl ||
		typeof data.apiToken !== "string" ||
		!data.apiToken ||
		(data.defaultNamespace !== undefined && typeof data.defaultNamespace !== "string")
	)
		throw new Error("A saved profile has invalid fields. Repair it before converting.");
	const managed = data.delegatedTenant !== undefined;
	if (managed && !isDelegatedTenant(data.delegatedTenant))
		throw new Error("A saved profile has an invalid managed tenant binding.");
	return {
		id,
		origin: isDelegatedTenant(data.delegatedTenant) ? delegatedRestoreIdentity(apiUrl, data.delegatedTenant) : apiUrl,
		tenant: deriveTenantFromUrl(apiUrl) ?? undefined,
		managed,
	};
}

function readAliases(config: string): { raw: string | null; aliases: LegacyAlias[] } {
	const file = path.join(config, ALIASES);
	const info = stat(file);
	if (!info) return { raw: null, aliases: [] };
	if (!isPrivate(info) || !info.isFile()) throw new Error("Expected a private context alias file.");
	const raw = read(file)!;
	const parsed: unknown = JSON.parse(raw);
	if (
		!Array.isArray(parsed) ||
		!parsed.every(
			alias =>
				object(alias) &&
				typeof alias.name === "string" &&
				legacyName.test(alias.name) &&
				isContextId(alias.id) &&
				typeof alias.origin === "string" &&
				alias.origin.length > 0 &&
				(alias.project === undefined || (typeof alias.project === "string" && path.isAbsolute(alias.project))),
		)
	)
		throw new Error("The context alias file is invalid.");
	return { raw, aliases: parsed };
}

export function legacyContextAliases(
	config: string,
	cwd: string,
	name: string,
): { id: string; origin: string; source: Source }[] {
	if (!legacyName.test(name)) return [];
	const project = normalizePathForComparison(cwd);
	return readAliases(config)
		.aliases.filter(alias => alias.name === name && (alias.project === undefined || alias.project === project))
		.map(alias => ({ id: alias.id, origin: alias.origin, source: alias.project === undefined ? "global" : "local" }));
}

function isLegacyLink(data: Json, source: Source): data is Json & { context: string } {
	return (
		source === "local" &&
		typeof data.context === "string" &&
		legacyName.test(data.context) &&
		data.apiUrl === undefined &&
		data.apiToken === undefined &&
		data.version === undefined
	);
}

function checkOverrides(value: unknown): void {
	if (value === undefined) return;
	const overrides = object(value);
	if (
		!overrides ||
		(overrides.defaultNamespace !== undefined && typeof overrides.defaultNamespace !== "string") ||
		(overrides.unsetEnv !== undefined && !Array.isArray(overrides.unsetEnv))
	)
		throw new Error("A project link has invalid overrides.");
}

function planMigration(stores: MigrationStores, staging?: string, startup = false): Plan {
	const plan: Plan = {
		version: 1,
		config: stores.config,
		db: stores.db,
		files: [],
		rows: [],
		scim: [],
		counts: { profiles: 0, links: 0, staleLinks: 0, selections: 0, bindings: 0, reselect: 0 },
	};
	const projects = new Set(stores.projects.map(normalizePathForComparison));
	const databaseRows = directoryRows(stores.db, startup ? stores.projects[0] : undefined);
	for (const row of databaseRows) if (path.isAbsolute(row.cwd)) projects.add(normalizePathForComparison(row.cwd));
	const sessions = new Map<string, string>();
	for (const file of new Set(stores.sessions.flatMap(sessionFiles).map(canonical))) {
		const cwd = sessionHeader(read(file) ?? "");
		if (!cwd) continue;
		sessions.set(file, cwd);
		projects.add(normalizePathForComparison(cwd));
	}
	const global = new Map<string, Profile>();
	const local = new Map<string, Map<string, Profile>>();
	const missingProfiles = new Map<string, string>();
	const store = new ScimCredentialStore(stores.config);
	let savedAliases: ReturnType<typeof readAliases> | undefined;
	const getAliases = () => {
		savedAliases ??= readAliases(stores.config);
		return savedAliases.aliases;
	};
	const newAliases: LegacyAlias[] = [];
	const addFile = (file: string, before: string | null, after: string | null, mode = 0o600) => {
		if (before === after) return;
		const index = plan.files.length;
		if (staging) {
			if (before !== null) writeDurableFile(stageFile(staging, index, "before"), before, 0o600);
			if (after !== null) writeDurableFile(stageFile(staging, index, "after"), after, 0o600);
		}
		plan.files.push({
			file,
			before: before === null ? null : digest(before),
			after: after === null ? null : digest(after),
			mode,
		});
	};

	function readCandidate(file: string, name: string, source: Source) {
		const raw = read(file);
		if (raw === null) throw new Error("A profile disappeared during discovery.");
		const data = object(JSON.parse(raw));
		if (!data) throw new Error("A saved profile is not a JSON object.");
		if (isContextId(name) && data.id === name) {
			if (source === "local" && isPointerContext(data) && data.version === undefined) {
				checkOverrides(data.overrides);
				return { raw, data, backing: data.profileId };
			}
			if (data.version === SAVED_CONTEXT_VERSION && data.profileId === undefined) {
				if (typeof data.defaultNamespace !== "string") throw new Error("A saved profile has an invalid namespace.");
				return { raw, data, profile: fileProfile(name, data) };
			}
		}
		if (!legacyName.test(name) || data.id !== undefined || data.profileId !== undefined)
			throw new Error("A saved profile has an unexpected filename or ID.");
		if (isLegacyLink(data, source)) {
			checkOverrides(data.overrides);
			return { raw, data, link: data.context };
		}
		if (
			data.context !== undefined ||
			(data.version !== undefined && data.version !== (data.delegatedTenant === undefined ? 1 : 2))
		)
			throw new Error("A saved profile has an unsupported legacy schema.");
		return { raw, data, profile: fileProfile("", data) };
	}

	function lookup(name: string, project?: string): Profile[] {
		const profiles = project === undefined ? global : local.get(project);
		if (!profiles) return [];
		const found = new Map<string, Profile>();
		const recent = profiles.get(name);
		if (recent?.origin) found.set(recent.id, recent);
		for (const alias of getAliases()) {
			if (alias.name !== name || alias.project !== project) continue;
			const target = profiles.get(alias.id);
			// Retain the identity of a historical alias even when its target changes.
			// This keeps an ambiguous old name from falling through to a newer profile.
			found.set(
				alias.id,
				target?.origin === alias.origin
					? target
					: {
							id: alias.id,
							origin: alias.origin,
							managed: alias.origin.includes("#"),
							tenant: deriveTenantFromUrl(alias.origin) ?? undefined,
							unavailable: true,
						},
			);
		}
		return [...found.values()];
	}

	function planDirectory(dir: string, profiles: Map<string, Profile>, project?: string) {
		const source = project === undefined ? "global" : "local";
		let entries: fs.Dirent[];
		try {
			entries = list(dir);
		} catch (error) {
			if (startup) return;
			throw error;
		}
		for (const entry of entries) {
			if (!entry.name.endsWith(".json")) continue;
			const name = entry.name.slice(0, -5);
			const file = path.join(dir, entry.name);
			let candidate: ReturnType<typeof readCandidate>;
			try {
				candidate = readCandidate(file, name, source);
			} catch (error) {
				if (startup) continue;
				throw error;
			}
			const { raw, data, profile, backing, link } = candidate;
			if (data.id === name) {
				profiles.set(
					name,
					profile ?? { ...global.get(backing!), id: name, managed: global.get(backing!)?.managed ?? false },
				);
				continue;
			}
			const id = newContextId();
			const nextFile = path.join(dir, `${id}.json`);
			if (stat(nextFile)) throw new Error("Generated ID already exists. Retry conversion.");
			const { name: _name, context: _context, ...fields } = data;
			let converted: Profile;
			if (link !== undefined) {
				const matches = lookup(link);
				const backingProfile = matches.length === 1 && !matches[0].unavailable ? matches[0] : undefined;
				let profileId = backingProfile?.id ?? missingProfiles.get(link);
				if (!profileId) {
					profileId = newContextId();
					missingProfiles.set(link, profileId);
				}
				if (!backingProfile) plan.counts.staleLinks++;
				converted = { ...backingProfile, id, managed: backingProfile?.managed ?? false };
				addFile(nextFile, null, JSON.stringify({ ...fields, id, profileId }, null, 2));
				plan.counts.links++;
			} else {
				converted = { ...profile!, id };
				addFile(
					nextFile,
					null,
					JSON.stringify(
						{
							...fields,
							id,
							version: SAVED_CONTEXT_VERSION,
							apiUrl: httpsOrigin(data.apiUrl as string),
							defaultNamespace: data.defaultNamespace ?? "default",
						},
						null,
						2,
					),
				);
				if (!converted.managed && converted.origin) {
					const binding = scimBinding(file, converted.origin);
					const token = binding && store.read(binding);
					if (binding && token)
						plan.scim.push({
							oldFile: file,
							newFile: nextFile,
							origin: binding.origin,
							oldKey: binding.fileKey,
							oldRevision: binding.revision,
							token,
						});
				}
				plan.counts.profiles++;
			}
			profiles.set(name, converted);
			profiles.set(id, converted);
			if (converted.origin) newAliases.push({ project, name, id, origin: converted.origin });
			addFile(file, raw, null, stat(file)!.mode & 0o777);
		}
	}

	function active(file: string, profiles: Map<string, Profile>) {
		let raw: string | null;
		try {
			raw = read(file);
		} catch (error) {
			if (startup) return;
			throw error;
		}
		if (raw === null) return;
		const name = raw.trim();
		if (!name || name === RESELECT_CONTEXT) return;
		const current = profiles.get(name);
		// A UUID could also have been a valid user-selected legacy filename.
		if (isContextId(name) && (!current || current.id === name)) return;
		addFile(file, raw, current?.origin ? current.id : RESELECT_CONTEXT);
		plan.counts.selections++;
		if (!current?.origin) plan.counts.reselect++;
	}

	planDirectory(path.join(stores.config, "contexts"), global);
	active(path.join(stores.config, "active_context"), global);
	for (const project of projects) {
		const profiles = new Map<string, Profile>();
		local.set(project, profiles);
		const dir = getLocalXCSHContextsDir(project);
		planDirectory(dir, profiles, project);
		active(path.join(dir, "active_context"), profiles);
	}

	function binding(cwd: string, name: string, source: unknown, origin: unknown, tenant: unknown) {
		if (name === RESELECT_CONTEXT) return undefined;
		const project = normalizePathForComparison(cwd);
		if (
			isContextId(name) &&
			[global, local.get(project)].every(profiles => {
				const direct = profiles?.get(name);
				return !direct || direct.id === name;
			})
		)
			return undefined;
		const candidates = [
			...(source === undefined || source === "local"
				? lookup(name, project).map(profile => ({ source: "local" as const, profile }))
				: []),
			...(source === undefined || source === "global"
				? lookup(name).map(profile => ({ source: "global" as const, profile }))
				: []),
		].filter(
			({ profile: p }) =>
				p.origin &&
				(typeof origin === "string" && origin
					? p.origin === origin
					: !p.managed && typeof tenant === "string" && p.tenant === tenant),
		);
		plan.counts.bindings++;
		const match = candidates.length === 1 && !candidates[0].profile.unavailable ? candidates[0] : undefined;
		if (!match) plan.counts.reselect++;
		return {
			name: match?.profile.id ?? RESELECT_CONTEXT,
			source: match?.source ?? (source === "local" ? "local" : "global"),
			origin: match?.profile.origin ?? (typeof origin === "string" ? origin : ""),
		} as const;
	}

	for (const before of databaseRows) {
		const result = binding(before.cwd, before.name, before.source, before.origin, undefined);
		if (result) plan.rows.push({ before, after: { cwd: before.cwd, ...result } });
	}
	for (const [file, cwd] of sessions) {
		const raw = read(file);
		if (raw === null || sessionHeader(raw) !== cwd) throw new Error("A session changed during discovery.");
		const updated = raw
			.split(/(?<=\n)/)
			.map(line => {
				let entry: Json | undefined;
				try {
					entry = object(JSON.parse(line));
				} catch {
					return line;
				}
				if (entry?.type !== "context_change" || typeof entry.contextName !== "string") return line;
				const result = binding(cwd, entry.contextName, entry.source, entry.origin, entry.tenant);
				if (!result) return line;
				const ending = line.endsWith("\r\n") ? "\r\n" : line.endsWith("\n") ? "\n" : "";
				return (
					JSON.stringify({
						...entry,
						contextName: result.name,
						source: result.source,
						...(result.origin ? { origin: result.origin } : {}),
					}) + ending
				);
			})
			.join("");
		addFile(file, raw, updated, stat(file)!.mode & 0o777);
	}
	if (newAliases.length) {
		const aliases = getAliases();
		addFile(path.join(stores.config, ALIASES), savedAliases!.raw, JSON.stringify([...aliases, ...newAliases]));
	}
	return plan;
}

function syncDirectory(directory: string): void {
	if (process.platform === "win32") return;
	const fd = fs.openSync(directory, "r");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function removeScratch(scratch: string): void {
	const info = stat(scratch);
	if (!info) return;
	if (!info.isDirectory() || !isPrivate(info)) throw new Error("Unexpected conversion staging path.");
	fs.rmSync(path.join(scratch, "file"), { force: true });
	fs.rmdirSync(scratch);
}

function writeDurableFile(file: string, data: string, mode: number): void {
	const fd = fs.openSync(file, "wx", mode);
	try {
		fs.writeFileSync(fd, data);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function replaceFile(file: string, data: string, mode: number): void {
	const scratch = scratchPath(file);
	removeScratch(scratch);
	fs.mkdirSync(scratch, { mode: 0o700 });
	try {
		const temporary = path.join(scratch, "file");
		writeDurableFile(temporary, data, mode);
		fs.renameSync(temporary, file);
	} finally {
		removeScratch(scratch);
	}
}

function writeAtomic(file: string, data: string, mode: number): void {
	replaceFile(file, data, mode);
	syncDirectory(path.dirname(file));
}

function scratchPath(file: string): string {
	return path.join(path.dirname(file), `.xcsh-convert-${digest(path.basename(file)).slice(0, 24)}`);
}

function digest(data: string): string {
	return createHash("sha256").update(data).digest("hex");
}

function stageFile(staging: string, index: number, state: "before" | "after"): string {
	return path.join(staging, `${index}.${state}`);
}

function applyFiles(plan: Plan, staging: string, rollback: boolean) {
	const changes = [...plan.files.entries()];
	const directories = new Set<string>();
	if (rollback) changes.reverse();
	for (const [index, { file, before, after, mode }] of changes) {
		const from = rollback ? after : before;
		const to = rollback ? before : after;
		const data = read(file);
		const current = data === null ? null : digest(data);
		directories.add(path.dirname(file));
		if (current === to) {
			if (to !== null) removeScratch(scratchPath(file));
			continue;
		}
		if (current !== from)
			throw new Error("A planned file changed outside the converter. Keep the journal and inspect the store.");
		if (to === null) {
			fs.unlinkSync(file);
		} else {
			const staged = read(stageFile(staging, index, rollback ? "before" : "after"));
			if (staged === null || digest(staged) !== to) throw new Error("A staged journal file is missing or corrupt.");
			replaceFile(file, staged, rollback ? mode : 0o600);
		}
	}
	// Only mark the plan applied once the resulting directory entries are durable.
	for (const directory of directories) syncDirectory(directory);
}

function applyRows(plan: Plan, rollback: boolean) {
	if (!plan.rows.length) return;
	using db = new Database(plan.db, { create: false });
	db.exec("PRAGMA busy_timeout=5000");
	db.transaction(() => {
		const query = db.query<DirectoryRow, [string]>(
			"SELECT cwd, name, source, origin FROM directory_context WHERE cwd = ?",
		);
		const update = db.query("UPDATE directory_context SET name = ?, source = ?, origin = ? WHERE cwd = ?");
		for (const { before, after } of plan.rows) {
			const from = rollback ? after : before;
			const to = rollback ? before : after;
			const current = JSON.stringify(query.get(from.cwd));
			if (current === JSON.stringify(to)) continue;
			if (current !== JSON.stringify(from)) throw new Error("A directory binding changed outside the converter.");
			update.run(to.name, to.source, to.origin, to.cwd);
		}
	}).immediate();
}

function applyScim(plan: Plan, rollback: boolean) {
	const store = new ScimCredentialStore(plan.config);
	for (const entry of plan.scim) {
		const binding = scimBinding(rollback ? entry.oldFile : entry.newFile, entry.origin);
		if (!binding) throw new Error("Cannot bind a converted SCIM credential to its profile.");
		const current = store.read(binding);
		if (current !== undefined && current !== entry.token)
			throw new Error("A SCIM credential changed outside the converter.");
		if (current === undefined) store.write(binding, entry.token);
		if (!rollback) store.remove({ fileKey: entry.oldKey, revision: entry.oldRevision, origin: entry.origin });
	}
}

function isPrivate(info: fs.Stats): boolean {
	return process.platform === "win32" || (info.uid === process.getuid?.() && (info.mode & 0o077) === 0);
}

function journalPaths(config: string, name: string) {
	const directory = path.join(config, name);
	return {
		directory,
		filename: path.join(directory, "plan.json"),
		progress: path.join(directory, "progress"),
		staging: path.join(directory, "files"),
	};
}

type Journal = ReturnType<typeof journalPaths>;

function assertPrivateJournal(journal: Journal): void {
	const info = stat(journal.directory);
	if (!info?.isDirectory() || !isPrivate(info)) throw new Error("A private conversion journal is required.");
}

function withMigrationLock<T>(config: string, action: () => T): T {
	fs.mkdirSync(config, { recursive: true, mode: 0o700 });
	// Keep this inode after either journal is removed. A waiting process must
	// acquire the same lock even if the previous owner cleaned up its journal.
	const filename = path.join(config, ".context-id-migration.lock");
	try {
		fs.closeSync(fs.openSync(filename, "wx", 0o600));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const info = stat(filename);
	if (!info?.isFile() || !isPrivate(info)) throw new Error("A private conversion lock is required.");
	using lock = new Database(filename, { create: false });
	lock.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
	try {
		return action();
	} finally {
		lock.exec("ROLLBACK");
	}
}

function hasChanges(plan: Plan): boolean {
	return plan.files.length > 0 || plan.rows.length > 0;
}

function stagePlan(journal: Journal, stores: MigrationStores, startup: boolean): Plan {
	fs.mkdirSync(journal.directory, { mode: 0o700, recursive: true });
	assertPrivateJournal(journal);
	// Staging without a durable plan never changes a store.
	fs.rmSync(journal.staging, { force: true, recursive: true });
	fs.mkdirSync(journal.staging, { mode: 0o700 });
	const plan = planMigration(stores, journal.staging, startup);
	if (hasChanges(plan)) {
		// Stage files are private and unused until the manifest exists. One directory
		// flush after staging keeps every file durable before publishing the plan.
		syncDirectory(journal.staging);
		writeAtomic(journal.filename, JSON.stringify(plan), 0o600);
		syncDirectory(path.dirname(journal.directory));
	}
	return plan;
}

function applyPlan(plan: Plan, journal: Journal, rollback: boolean): void {
	const state = read(journal.progress);
	if (state === "rolling-back" && !rollback) throw new Error("Resume the interrupted rollback before applying.");
	if (state === "rolled-back" && !rollback)
		throw new Error("Finalize the rolled-back journal before making a new plan.");
	if (state === (rollback ? "rolled-back" : "applied")) return;
	writeAtomic(journal.progress, rollback ? "rolling-back" : "applying", 0o600);
	if (rollback) {
		// Remove new SCIM bindings before rollback removes their backing files.
		const store = new ScimCredentialStore(plan.config);
		for (const entry of plan.scim) {
			const current = scimBinding(entry.newFile, entry.origin);
			if (!current) continue;
			const token = store.read(current);
			if (token !== undefined && token !== entry.token)
				throw new Error("A SCIM credential changed outside the converter.");
			if (token !== undefined) store.remove(current);
		}
	}
	applyFiles(plan, journal.staging, rollback);
	applyRows(plan, rollback);
	applyScim(plan, rollback);
	writeAtomic(journal.progress, rollback ? "rolled-back" : "applied", 0o600);
}

function clearJournal(journal: Journal): void {
	// Unlink the plan only after the applied state is durable. If interrupted
	// during cleanup, the next start can discard staging without reapplying it.
	fs.rmSync(journal.filename, { force: true });
	syncDirectory(journal.directory);
	fs.rmSync(journal.directory, { recursive: true });
	syncDirectory(path.dirname(journal.directory));
}

function finishStartupJournal(config: string, journal: Journal): void {
	if (!stat(journal.directory)) return;
	assertPrivateJournal(journal);
	const raw = read(journal.filename);
	if (raw !== null) {
		const plan: Plan = JSON.parse(raw);
		if (plan.version !== 1 || plan.config !== config) throw new Error("The journal belongs to a different store.");
		applyPlan(plan, journal, false);
	}
	clearJournal(journal);
}

function offlineConversionPending(config: string): boolean {
	const journal = journalPaths(config, OFFLINE_JOURNAL);
	if (!stat(journal.filename)) return false;
	const state = read(journal.progress);
	return state !== "applied" && state !== "rolled-back";
}

/** Convert the global store and one project's saved state without scanning session histories. */
export function migrateStartupContexts(config: string, db: string, cwd: string): void {
	config = normalizePathForComparison(config);
	db = normalizePathForComparison(db);
	const stores: MigrationStores = { config, db, projects: [normalizePathForComparison(cwd)], sessions: [] };
	const journal = journalPaths(config, STARTUP_JOURNAL);
	if (!stat(journal.directory) && !offlineConversionPending(config)) {
		const probe = planMigration(stores, undefined, true);
		if (!hasChanges(probe) && !stat(journal.directory) && !offlineConversionPending(config)) return;
	}
	withMigrationLock(config, () => {
		if (offlineConversionPending(config)) throw new Error("Finish the pending offline context conversion.");
		finishStartupJournal(config, journal);
		const probe = planMigration(stores, undefined, true);
		if (!hasChanges(probe)) return;
		const plan = stagePlan(journal, stores, true);
		if (hasChanges(plan)) applyPlan(plan, journal, false);
		clearJournal(journal);
	});
}

export function runContextIdMigration(stores: MigrationStores, mode: MigrationMode) {
	const journal = journalPaths(stores.config, OFFLINE_JOURNAL);
	const startup = journalPaths(stores.config, STARTUP_JOURNAL);
	const summary = (plan: Plan) => ({ mode, ...plan.counts, scim: plan.scim.length, files: plan.files.length });
	if (mode === "preview") {
		if (stat(startup.directory) || offlineConversionPending(stores.config))
			throw new Error(
				"An unfinished conversion exists. Use --apply to resume or start xcsh to complete its conversion.",
			);
		return summary(planMigration(stores));
	}
	return withMigrationLock(stores.config, () => {
		finishStartupJournal(normalizePathForComparison(stores.config), startup);
		const existing = read(journal.filename);
		if (!existing && mode !== "apply") throw new Error("No conversion plan is available.");
		if (existing) assertPrivateJournal(journal);
		const plan: Plan = existing ? JSON.parse(existing) : stagePlan(journal, stores, false);
		if (plan.version !== 1 || plan.config !== stores.config || plan.db !== stores.db)
			throw new Error("The journal belongs to a different set of stores.");
		if (mode === "finalize") {
			const state = read(journal.progress);
			if (state !== "applied" && state !== "rolled-back")
				throw new Error("Finish applying or rolling back before removing the journal.");
			clearJournal(journal);
			return { mode };
		}
		if (!existing && !hasChanges(plan)) {
			clearJournal(journal);
			return summary(plan);
		}
		applyPlan(plan, journal, mode === "rollback");
		// A repeated apply releases staged replacements after an interrupted cleanup.
		if (mode === "apply") {
			for (const [index, edit] of plan.files.entries()) {
				if (edit.after !== null) fs.rmSync(stageFile(journal.staging, index, "after"), { force: true });
			}
		}
		return summary(plan);
	});
}
