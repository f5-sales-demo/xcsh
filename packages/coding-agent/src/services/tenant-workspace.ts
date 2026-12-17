import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getSessionsDir, normalizePathForComparison, pathIsWithin } from "@f5-sales-demo/pi-utils";
import type { TenantSessionBinding } from "./tenant-session-binding";

export interface TenantWorkspace {
	readonly binding: TenantSessionBinding;
	readonly cwd: string;
	readonly stateDir: string;
	readonly excludedDir?: string;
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
	try {
		fs.mkdirSync(directory, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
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
