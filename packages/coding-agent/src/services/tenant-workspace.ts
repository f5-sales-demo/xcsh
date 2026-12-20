import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getSessionsDir, normalizePathForComparison, pathIsWithin } from "@f5-sales-demo/pi-utils";
import type { TenantSessionBinding } from "./tenant-session-binding";

export const MANAGED_TENANT_WORKSPACE_LAYOUT = "console-name";

export interface TenantWorkspace {
	readonly binding: TenantSessionBinding;
	readonly cwd: string;
	readonly stateDir: string;
	readonly excludedDir?: string;
	readonly layout?: typeof MANAGED_TENANT_WORKSPACE_LAYOUT;
}

interface TenantWorkspaceOptions {
	agentDir: string;
	delegated: boolean;
	label: string;
}

function requireRealDirectory(directory: string): void {
	if (!fs.lstatSync(directory).isDirectory() || normalizePathForComparison(directory) !== directory) {
		throw new Error("The tenant workspace requires a real directory.");
	}
}

function makeDirectory(directory: string): void {
	createDirectoryExclusively(directory);
	requireRealDirectory(directory);
}

function workspaceId(binding: TenantSessionBinding): string {
	const tenantId = binding.tenant.kind === "managed" ? binding.tenant.tenantId : null;
	return createHash("sha256")
		.update(JSON.stringify([binding.projectRoot, binding.profileId, binding.origin, tenantId]))
		.digest("hex");
}

function reserveDirectoryName(stateDir: string, proposed: string): string {
	const record = path.join(stateDir, "workspace");
	try {
		return fs.readFileSync(record, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const temporary = path.join(stateDir, `workspace-${randomUUID()}.tmp`);
	try {
		fs.writeFileSync(temporary, proposed, { flag: "wx", mode: 0o600 });
		try {
			// Publish the complete record atomically. Another process may win with an earlier route label.
			fs.linkSync(temporary, record);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		return fs.readFileSync(record, "utf8");
	} finally {
		fs.rmSync(temporary, { force: true });
	}
}

function isPortableDirectoryName(name: string): boolean {
	return (
		/^[a-z0-9][a-z0-9_.-]{0,254}$/i.test(name) &&
		!name.endsWith(".") &&
		!/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)
	);
}

function createDirectoryExclusively(directory: string): boolean {
	try {
		fs.mkdirSync(directory, { mode: 0o700 });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

function directoryIdentity(directory: string): string {
	requireRealDirectory(directory);
	const stat = fs.lstatSync(directory, { bigint: true });
	return `${stat.ino}:${stat.birthtimeNs}`;
}

function reserveManagedDirectory(tenants: string, id: string, fullName: string, shortName: string): string {
	const reservations = path.join(tenants, ".xcsh-workspaces");
	makeDirectory(reservations);
	const registry = path.join(reservations, "reservations.sqlite");
	const fd = fs.openSync(
		registry,
		fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
		0o600,
	);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid tenant workspace registry.");
	} finally {
		fs.closeSync(fd);
	}

	const db = new Database(registry);
	let created: { cwd: string; identity: string } | undefined;
	try {
		db.exec("PRAGMA busy_timeout = 5000");
		// The project registry serializes reservation even across separate agent directories.
		// SQLite releases the writer lock if an xcsh process exits during reservation.
		return db
			.transaction(() => {
				db.exec(
					"CREATE TABLE IF NOT EXISTS workspaces (binding TEXT PRIMARY KEY, name TEXT NOT NULL, fallback INTEGER NOT NULL, directory_id TEXT NOT NULL)",
				);
				const record = db
					.query<{ name: string; fallback: number; directory_id: string }, [string]>(
						"SELECT name, fallback, directory_id FROM workspaces WHERE binding = ?",
					)
					.get(id);
				const bindingDir = path.join(reservations, id);
				if (record) {
					if (!isPortableDirectoryName(record.name) || (record.fallback !== 0 && record.fallback !== 1))
						throw new Error("Invalid managed tenant workspace record.");
					const cwd = path.join(record.fallback ? bindingDir : tenants, record.name);
					if (directoryIdentity(cwd) !== record.directory_id)
						throw new Error("The reserved managed tenant workspace was replaced.");
					return cwd;
				}

				const validFullName = isPortableDirectoryName(fullName);
				const name = validFullName
					? fullName
					: isPortableDirectoryName(shortName)
						? shortName
						: `tenant-${shortName.slice(0, 248)}`;
				let cwd = path.join(tenants, name);
				const fallback = !validFullName || !createDirectoryExclusively(cwd);
				if (fallback) {
					makeDirectory(bindingDir);
					cwd = path.join(bindingDir, name);
					if (!createDirectoryExclusively(cwd)) throw new Error("The managed tenant workspace path is occupied.");
				}
				created = { cwd, identity: directoryIdentity(cwd) };
				db.run("INSERT INTO workspaces VALUES (?, ?, ?, ?)", [id, name, Number(fallback), created.identity]);
				return cwd;
			})
			.immediate();
	} catch (error) {
		if (created && directoryIdentity(created.cwd) === created.identity) fs.rmdirSync(created.cwd);
		throw error;
	} finally {
		db.close();
	}
}

/** Prepare a workspace only after the caller has verified its tenant binding. */
export function prepareTenantWorkspace(
	binding: TenantSessionBinding,
	{ agentDir, delegated, label }: TenantWorkspaceOptions,
): TenantWorkspace {
	const project = binding.projectRoot;
	requireRealDirectory(project);
	if (!delegated && binding.tenant.kind === "managed") throw new Error("Managed tenants require Delegated Access.");

	const id = workspaceId(binding);
	const stateDir = path.join(normalizePathForComparison(getSessionsDir(agentDir)), ".tenant-workspaces", id);
	fs.mkdirSync(path.dirname(stateDir), { recursive: true, mode: 0o700 });
	makeDirectory(stateDir);

	const tenants = path.join(project, "tenants");
	if (!delegated) return Object.freeze({ binding, cwd: project, stateDir, excludedDir: tenants });

	makeDirectory(tenants);
	if (binding.tenant.kind === "managed") {
		const managedState = path.join(stateDir, MANAGED_TENANT_WORKSPACE_LAYOUT);
		makeDirectory(managedState);
		const cwd = reserveManagedDirectory(tenants, id, binding.tenant.tenantId, label);
		return Object.freeze({ binding, cwd, stateDir: managedState, layout: MANAGED_TENANT_WORKSPACE_LAYOUT });
	}
	const suffix = id.slice(0, 24);
	const slug =
		label
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.slice(0, 48)
			.replace(/^-+|-+$/g, "") || "tenant";
	const name = reserveDirectoryName(stateDir, `${slug}--${suffix}`);
	if (!/^[a-z0-9][a-z0-9-]{0,47}--[a-f0-9]{24}$/.test(name) || !name.endsWith(`--${suffix}`)) {
		throw new Error("Invalid tenant workspace directory record.");
	}
	const cwd = path.join(tenants, name);
	makeDirectory(cwd);
	return Object.freeze({ binding, cwd, stateDir });
}

/** Check the actual file an admitted tool will use, including paths it might create. */
export function resolveTenantWorkspacePath(workspace: TenantWorkspace, input: string): string {
	const { cwd, excludedDir } = workspace;
	requireRealDirectory(cwd);
	const requested = path.resolve(cwd, input);
	const relative = path.relative(cwd, requested);
	const outside = () => new Error("The path is outside the active tenant workspace.");
	if (
		relative === ".." ||
		relative.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relative) ||
		(excludedDir && pathIsWithin(excludedDir, requested))
	) {
		throw outside();
	}
	let current = cwd;
	for (const component of relative.split(path.sep).filter(Boolean)) {
		current = path.join(current, component);
		try {
			const info = fs.lstatSync(current);
			// A dangling link can point outside the workspace even when realpath would fail.
			if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) throw outside();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
			throw error;
		}
	}
	return requested;
}

/** Read project instruction files at the workspace root without ancestor discovery. */
export async function loadTenantInstructions(
	workspace: TenantWorkspace,
	names: readonly string[],
	signal?: AbortSignal,
): Promise<Array<{ path: string; content: string }>> {
	const files: Array<{ path: string; content: string }> = [];
	for (const name of names) {
		try {
			const file = resolveTenantWorkspacePath(workspace, name);
			if (fs.lstatSync(file).isFile()) {
				files.push({ path: file, content: await fs.promises.readFile(file, { encoding: "utf8", signal }) });
			}
		} catch (error) {
			if (signal?.aborted) throw error;
			// Missing files and paths outside the workspace are not instruction inputs.
		}
	}
	return files;
}
