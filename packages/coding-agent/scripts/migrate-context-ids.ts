/** Offline conversion from named XC profiles to saved IDs. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDbPath, getLocalXCSHContextsDir, getSessionsDir, getXCSHConfigDir } from "../../utils/src/dirs";
import { isContextId, newContextId, SAVED_CONTEXT_VERSION } from "../../utils/src/xcsh-context-resolver";
import { delegatedRestoreIdentity, isDelegatedTenant } from "../src/services/xcsh-delegated-access";
import { deriveTenantFromUrl } from "../src/services/xcsh-env";
import { httpsOrigin, ScimCredentialStore, scimBinding } from "../src/services/xcsh-scim";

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
interface Stores {
	config: string;
	db: string;
	projects: string[];
	sessions: string[];
}

const RESELECT = "reselect-required";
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

function directoryRows(file: string): DirectoryRow[] {
	if (!stat(file)) return [];
	if (!stat(file)?.isFile()) throw new Error("Expected a regular directory-binding database.");
	using db = new Database(file, { readonly: true });
	if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'directory_context' AND type = 'table'").get()) return [];
	return db.query<DirectoryRow, []>("SELECT cwd, name, source, origin FROM directory_context ORDER BY cwd").all();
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

function planMigration(stores: Stores, staging?: string): Plan {
	const plan: Plan = {
		version: 1,
		config: stores.config,
		db: stores.db,
		files: [],
		rows: [],
		scim: [],
		counts: { profiles: 0, links: 0, staleLinks: 0, selections: 0, bindings: 0, reselect: 0 },
	};
	const databaseRows = directoryRows(stores.db);
	const projects = new Set(stores.projects.map(canonical));
	for (const row of databaseRows) if (path.isAbsolute(row.cwd)) projects.add(canonical(row.cwd));
	const sessions = new Map<string, string>();
	for (const file of new Set(stores.sessions.flatMap(sessionFiles).map(canonical))) {
		const cwd = sessionHeader(read(file) ?? "");
		if (!cwd) continue;
		sessions.set(file, cwd);
		projects.add(cwd);
	}
	const global = new Map<string, Profile>();
	const local = new Map<string, Map<string, Profile>>();
	const missingProfiles = new Map<string, string>();
	const store = new ScimCredentialStore(stores.config);
	const addFile = (file: string, before: string | null, after: string | null, mode = 0o600) => {
		if (before === after) return;
		const index = plan.files.length;
		if (staging) {
			if (before !== null) writeAtomic(stageFile(staging, index, "before"), before, 0o600);
			if (after !== null) writeAtomic(stageFile(staging, index, "after"), after, 0o600);
		}
		plan.files.push({
			file,
			before: before === null ? null : digest(before),
			after: after === null ? null : digest(after),
			mode,
		});
	};

	function planDirectory(dir: string, profiles: Map<string, Profile>, source: Source) {
		for (const entry of list(dir)) {
			if (!entry.name.endsWith(".json")) continue;
			const name = entry.name.slice(0, -5);
			const file = path.join(dir, entry.name);
			const raw = read(file);
			if (raw === null) throw new Error("A profile disappeared during discovery.");
			const data = object(JSON.parse(raw));
			if (!data) throw new Error("A saved profile is not a JSON object.");
			if (
				isContextId(name) &&
				data.id === name &&
				(data.version === SAVED_CONTEXT_VERSION || isContextId(data.profileId))
			) {
				profiles.set(
					name,
					typeof data.profileId === "string"
						? { ...global.get(data.profileId), id: name, managed: global.get(data.profileId)?.managed ?? false }
						: fileProfile(name, data),
				);
				continue;
			}
			if (!legacyName.test(name) || data.id !== undefined || data.profileId !== undefined)
				throw new Error("A saved profile has an unexpected filename or ID.");
			const id = newContextId();
			const nextFile = path.join(dir, `${id}.json`);
			if (stat(nextFile)) throw new Error("Generated ID already exists. Retry conversion.");
			const { name: _name, context, ...fields } = data;
			if (typeof context === "string" && data.apiUrl === undefined && source === "local") {
				const backing = global.get(context);
				let profileId = backing?.id ?? missingProfiles.get(context);
				if (!profileId) {
					profileId = newContextId();
					missingProfiles.set(context, profileId);
				}
				if (!backing) plan.counts.staleLinks++;
				profiles.set(name, { ...backing, id, managed: backing?.managed ?? false });
				addFile(nextFile, null, JSON.stringify({ ...fields, id, profileId }, null, 2));
				plan.counts.links++;
			} else {
				if (
					context !== undefined ||
					(data.version !== undefined && data.version !== (data.delegatedTenant === undefined ? 1 : 2))
				)
					throw new Error("A saved profile has an unsupported legacy schema.");
				const profile = fileProfile(id, data);
				profiles.set(name, profile);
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
				if (!profile.managed && profile.origin) {
					const binding = scimBinding(file, profile.origin);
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
			addFile(file, raw, null, stat(file)!.mode & 0o777);
		}
	}

	function active(file: string, profiles: Map<string, Profile>) {
		const raw = read(file);
		if (raw === null) return;
		const name = raw.trim();
		if (!name || name === RESELECT || isContextId(name)) return;
		const current = profiles.get(name);
		addFile(file, raw, current?.origin ? current.id : RESELECT);
		plan.counts.selections++;
		if (!current?.origin) plan.counts.reselect++;
	}

	planDirectory(path.join(stores.config, "contexts"), global, "global");
	active(path.join(stores.config, "active_context"), global);
	for (const project of projects) {
		const profiles = new Map<string, Profile>();
		local.set(project, profiles);
		const dir = getLocalXCSHContextsDir(project);
		planDirectory(dir, profiles, "local");
		active(path.join(dir, "active_context"), profiles);
	}

	function binding(cwd: string, name: string, source: unknown, origin: unknown, tenant: unknown) {
		if (name === RESELECT || isContextId(name)) return undefined;
		const candidates = [
			{ source: "local" as const, profile: local.get(canonical(cwd))?.get(name) },
			{ source: "global" as const, profile: global.get(name) },
		].filter(candidate => {
			const p = candidate.profile;
			return (
				p?.origin &&
				(source === undefined || candidate.source === source) &&
				(typeof origin === "string" && origin !== ""
					? p.origin === origin
					: !p.managed && typeof tenant === "string" && p.tenant === tenant)
			);
		});
		plan.counts.bindings++;
		const match = candidates.length === 1 ? candidates[0] : undefined;
		if (!match) plan.counts.reselect++;
		return {
			name: match?.profile?.id ?? RESELECT,
			source: match?.source ?? (source === "local" ? "local" : "global"),
			origin: match?.profile?.origin ?? (typeof origin === "string" ? origin : ""),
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
	return plan;
}

function syncParent(file: string): void {
	const fd = fs.openSync(path.dirname(file), "r");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function writeAtomic(file: string, data: string, mode: number): void {
	const scratch = fs.mkdtempSync(path.join(path.dirname(file), ".xcsh-convert-"));
	try {
		const temporary = path.join(scratch, "file");
		const fd = fs.openSync(temporary, "wx", mode);
		try {
			fs.writeFileSync(fd, data);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(temporary, file);
		syncParent(file);
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true });
	}
}

function digest(data: string): string {
	return createHash("sha256").update(data).digest("hex");
}

function stageFile(staging: string, index: number, state: "before" | "after"): string {
	return path.join(staging, `${index}.${state}`);
}

function applyFiles(plan: Plan, staging: string, rollback: boolean) {
	const changes = [...plan.files.entries()];
	if (rollback) changes.reverse();
	for (const [index, { file, before, after, mode }] of changes) {
		const from = rollback ? after : before;
		const to = rollback ? before : after;
		const data = read(file);
		const current = data === null ? null : digest(data);
		if (current === to) continue;
		if (current !== from)
			throw new Error("A planned file changed outside the converter. Keep the journal and inspect the store.");
		if (to === null) {
			fs.unlinkSync(file);
			syncParent(file);
		} else {
			const staged = read(stageFile(staging, index, rollback ? "before" : "after"));
			if (staged === null || digest(staged) !== to) throw new Error("A staged journal file is missing or corrupt.");
			writeAtomic(file, staged, rollback ? mode : 0o600);
		}
	}
}

function applyRows(plan: Plan, rollback: boolean) {
	if (!plan.rows.length) return;
	using db = new Database(plan.db, { create: false });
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

function run(stores: Stores, mode: "preview" | "apply" | "rollback" | "finalize") {
	const journal = path.join(stores.config, ".context-id-migration");
	const filename = path.join(journal, "plan.json");
	const progress = path.join(journal, "progress");
	const staging = path.join(journal, "files");
	if (mode === "preview") {
		if (stat(filename) && read(progress) !== "applied")
			throw new Error("An unfinished conversion exists. Use --apply to resume or --rollback to restore.");
		const plan = planMigration(stores);
		return { mode, ...plan.counts, scim: plan.scim.length, files: plan.files.length };
	}
	if (mode === "apply") fs.mkdirSync(journal, { recursive: true, mode: 0o700 });
	const info = stat(journal);
	if (!info?.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
		throw new Error("A private conversion journal is required.");
	using lock = new Database(path.join(journal, "lock.db"));
	lock.exec("BEGIN EXCLUSIVE");
	try {
		const existing = read(filename);
		if (!existing && mode !== "apply") throw new Error("No conversion plan is available.");
		let plan: Plan;
		if (existing) plan = JSON.parse(existing);
		else {
			// A previous process may have stopped while staging. No store files were
			// touched before the manifest became durable.
			fs.rmSync(staging, { force: true, recursive: true });
			fs.mkdirSync(staging, { mode: 0o700 });
			plan = planMigration(stores, staging);
		}
		if (plan.version !== 1 || plan.config !== stores.config || plan.db !== stores.db)
			throw new Error("The journal belongs to a different set of stores.");
		const state = read(progress);
		if (mode === "finalize") {
			if (state !== "applied" && state !== "rolled-back")
				throw new Error("Finish applying or rolling back before removing the journal.");
			fs.rmSync(journal, { recursive: true });
			return { mode };
		}
		if (!existing && !plan.files.length && !plan.rows.length) {
			fs.rmSync(journal, { recursive: true });
			return { mode, ...plan.counts, scim: 0, files: 0 };
		}
		if (!existing) writeAtomic(filename, JSON.stringify(plan), 0o600);
		if (state === "rolling-back" && mode !== "rollback")
			throw new Error("Resume the interrupted rollback before applying.");
		if (state === "rolled-back" && mode !== "rollback")
			throw new Error("Finalize the rolled-back journal before making a new plan.");
		const rollback = mode === "rollback";
		if (state !== (rollback ? "rolled-back" : "applied")) {
			writeAtomic(progress, rollback ? "rolling-back" : "applying", 0o600);
			// Remove new SCIM bindings before rollback removes their backing files.
			if (rollback) {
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
			applyFiles(plan, staging, rollback);
			applyRows(plan, rollback);
			applyScim(plan, rollback);
			writeAtomic(progress, rollback ? "rolled-back" : "applied", 0o600);
		}
		// Once the applied state is durable, rollback needs only the original bytes.
		// A repeated apply releases staged replacements after an interrupted cleanup.
		if (!rollback) {
			for (const [index, edit] of plan.files.entries()) {
				if (edit.after !== null) fs.rmSync(stageFile(staging, index, "after"), { force: true });
			}
		}
		return { mode, ...plan.counts, scim: plan.scim.length, files: plan.files.length };
	} finally {
		lock.exec("ROLLBACK");
	}
}

if (import.meta.main) {
	process.umask(0o077);
	const args = process.argv.slice(2);
	const stores: Stores = {
		config: getXCSHConfigDir(),
		db: getAgentDbPath(),
		projects: [],
		sessions: [getSessionsDir()],
	};
	let mode: "preview" | "apply" | "rollback" | "finalize" = "preview";
	try {
		for (let index = 0; index < args.length; index++) {
			const arg = args[index];
			if (arg === "--help") {
				console.log(
					"bun packages/coding-agent/scripts/migrate-context-ids.ts [--apply|--rollback|--finalize] [--project PATH] [--session PATH] [--sessions-root PATH] [--config PATH] [--db PATH]",
				);
				process.exit(0);
			}
			if (arg === "--apply" || arg === "--rollback" || arg === "--finalize") {
				if (mode !== "preview") throw new Error("Specify one conversion action.");
				mode = arg === "--apply" ? "apply" : arg === "--rollback" ? "rollback" : "finalize";
				continue;
			}
			const value = args[++index];
			if (!value || value.startsWith("--")) throw new Error("A path is required.");
			if (arg === "--project") stores.projects.push(path.resolve(value));
			else if (arg === "--sessions-root") stores.sessions[0] = path.resolve(value);
			else if (arg === "--session") stores.sessions.push(path.resolve(value));
			else if (arg === "--config") stores.config = path.resolve(value);
			else if (arg === "--db") stores.db = path.resolve(value);
			else throw new Error("Unknown conversion option. Use --help.");
		}
		console.log(JSON.stringify(run(stores, mode), null, 2));
	} catch (error) {
		console.error(error instanceof SyntaxError ? "Invalid JSON in the conversion stores." : (error as Error).message);
		process.exitCode = 1;
	}
}
