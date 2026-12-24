import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	getConfigRootDir,
	getSessionsDir,
	getXCSHConfigDir,
	normalizePathForComparison,
	pathIsWithin,
} from "@f5-sales-demo/pi-utils";
import { resolveToCwd } from "../tools/path-utils";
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
	const reservations = path.join(tenants, WORKSPACE_REGISTRY_DIR);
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
	if (!LEGACY_WORKSPACE_NAME.test(name) || !name.endsWith(`--${suffix}`)) {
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
	assertUnlinkedPath(cwd, relative, outside);
	return requested;
}

/** The physical project and tenant working directory each have their own neighboring directories. */
export function tenantSiblingDirectories(workspace: TenantWorkspace): string[] {
	const denied = new Set<string>();
	for (const root of new Set([workspace.binding.projectRoot, workspace.cwd])) {
		const parent = path.dirname(root);
		if (parent === root) continue;
		for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
			const candidate = path.join(parent, entry.name);
			if (entry.isDirectory() && !isWithin(candidate, root)) denied.add(candidate);
		}
	}
	return [...denied].sort();
}

function assertUnlinkedPath(root: string, relative: string, outside: () => Error): void {
	let current = root;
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
}

const WORKSPACE_REGISTRY_DIR = ".xcsh-workspaces";
const LEGACY_WORKSPACE_NAME = /^[a-z0-9][a-z0-9-]{0,47}--[a-f0-9]{24}$/;

function comparisonPath(file: string): string {
	if (process.platform === "darwin") return file.normalize("NFC").toLowerCase();
	return process.platform === "win32" ? file.toLowerCase() : file;
}

function isWithin(root: string, candidate: string): boolean {
	const relative = path.relative(comparisonPath(root), comparisonPath(candidate));
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isTenantDirectory(directory: string): boolean {
	if (fs.existsSync(path.join(directory, WORKSPACE_REGISTRY_DIR))) return true;
	// Older direct workspaces only reserved their names in the agent state directory.
	try {
		return fs.readdirSync(directory).some(name => LEGACY_WORKSPACE_NAME.test(name));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return false;
		throw error;
	}
}

/** Admit ordinary files while excluding tenant workspaces, state, and credential stores. */
export function createTenantReadPathResolver(
	workspace: TenantWorkspace,
	operatorAgentDir: string,
	contextConfigDir = getXCSHConfigDir(),
): (absolutePath: string) => string {
	const tenantDirectory = path.join(workspace.binding.projectRoot, "tenants");
	const home = os.homedir();
	const protectedRoots = [
		operatorAgentDir,
		getConfigRootDir(),
		getXCSHConfigDir(),
		contextConfigDir,
		path.dirname(getSessionsDir(operatorAgentDir)),
		workspace.stateDir,
		path.join(home, ".ssh"),
		path.join(home, ".aws"),
		path.join(home, ".azure"),
		path.join(home, ".kube"),
		path.join(home, ".netrc"),
		path.join(home, ".config", "gcloud"),
		...(process.platform === "linux" ? ["/proc", "/sys", "/dev"] : []),
	];
	const denied = () => new Error("The path is in protected tenant or credential state.");
	const check = (candidate: string) => {
		if (
			protectedRoots.some(root => isWithin(root, candidate) || isWithin(normalizePathForComparison(root), candidate))
		) {
			throw denied();
		}
		const own = workspace.cwd !== workspace.binding.projectRoot && isWithin(workspace.cwd, candidate);
		for (let current = candidate; ; current = path.dirname(current)) {
			const name = comparisonPath(path.basename(current));
			if (name === ".tenant-workspaces" || name === ".env" || name.startsWith(".env.")) throw denied();
			if (name === "tenants" && !(own && isWithin(tenantDirectory, current))) {
				if (isWithin(tenantDirectory, current) || isTenantDirectory(current)) throw denied();
			}
			if (path.dirname(current) === current) break;
		}
	};

	return absolutePath => {
		requireRealDirectory(workspace.cwd);
		check(path.resolve(absolutePath));
		const resolved = normalizePathForComparison(absolutePath);
		check(resolved);
		try {
			const stat = fs.lstatSync(resolved);
			if ((!stat.isFile() && !stat.isDirectory()) || (stat.isFile() && stat.nlink > 1)) throw denied();
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
		}
		return resolved;
	};
}

/** Admit ordinary named writes without crossing into adjacent projects or another tenant workspace. */
export function createTenantWritePathResolver(
	workspace: TenantWorkspace,
	resolveReadablePath: (absolutePath: string) => string,
): (input: string) => string {
	const project = workspace.binding.projectRoot;
	const parent = path.dirname(project);
	const outside = () =>
		new Error("The path is outside the active tenant workspace and belongs to a protected location.");
	const assertExternalLocation = (file: string) => {
		const relative = path.relative(parent, file);
		if (isWithin(project, file) || (isWithin(parent, file) && relative.includes(path.sep))) throw outside();
	};

	return input => {
		const requested = path.resolve(resolveToCwd(input, workspace.cwd));
		if (isWithin(workspace.cwd, requested)) return resolveTenantWorkspacePath(workspace, requested);
		assertExternalLocation(requested);
		const resolved = resolveReadablePath(requested);
		assertExternalLocation(resolved);
		const root = path.parse(resolved).root;
		assertUnlinkedPath(root, path.relative(root, resolved), outside);
		return resolved;
	};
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
