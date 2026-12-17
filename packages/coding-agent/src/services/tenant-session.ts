import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getSessionsDir, isContextId, normalizePathForComparison } from "@f5-sales-demo/pi-utils";
import { SessionManager } from "../session/session-manager";
import type { XcTenantScope } from "./tenant-session-binding";
import { prepareTenantWorkspace } from "./tenant-workspace";
import type { ContextService, ContextTarget } from "./xcsh-context";
import { isDelegatedTenant } from "./xcsh-delegated-access";

export interface TenantContextSelection {
	readonly target: ContextTarget;
	readonly scope: XcTenantScope;
	readonly resume?: boolean;
	readonly sessionFile?: string;
}

function recentFile(project: string, agentDir: string): string {
	const projectId = createHash("sha256").update(normalizePathForComparison(project)).digest("hex");
	return path.join(getSessionsDir(agentDir), ".tenant-workspaces", `project-${projectId}.json`);
}

function isTenantSelection(value: unknown): value is Pick<TenantContextSelection, "target" | "scope"> {
	if (!value || typeof value !== "object") return false;
	const { target, scope } = value as Partial<TenantContextSelection>;
	return (
		isContextId(target?.name) &&
		(target?.source === "global" || target?.source === "local") &&
		(scope?.kind === "operating" || (scope?.kind === "managed" && isDelegatedTenant(scope)))
	);
}

export function recentTenantSelections(project: string, agentDir: string): TenantContextSelection[] {
	try {
		const records: unknown = JSON.parse(fs.readFileSync(recentFile(project, agentDir), "utf8"));
		return Array.isArray(records) ? records.filter(isTenantSelection) : [];
	} catch {
		return [];
	}
}

export function rememberTenantSelection(project: string, agentDir: string, selection: TenantContextSelection): void {
	const { target, scope } = selection;
	const file = recentFile(project, agentDir);
	const records = recentTenantSelections(project, agentDir).filter(record => {
		if (record.target.name !== target.name || record.target.source !== target.source) return true;
		if (record.scope.kind === "managed") {
			return scope.kind !== "managed" || record.scope.tenantId !== scope.tenantId;
		}
		return scope.kind !== "operating";
	});
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}-${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, JSON.stringify([{ target, scope }, ...records]), { mode: 0o600, flag: "wx" });
		fs.renameSync(temporary, file);
	} finally {
		fs.rmSync(temporary, { force: true });
	}
}

interface PrepareTenantSessionOptions extends TenantContextSelection {
	service: ContextService;
	project: string;
	agentDir: string;
}

/** Stage tenant verification and journal loading while the current session remains active. */
export async function prepareTenantSession(options: PrepareTenantSessionOptions) {
	const { service, target, scope, project, agentDir, resume } = options;
	const prepared = await service.prepareTenantContext(target, scope, project);
	const workspace = prepareTenantWorkspace(prepared.binding, {
		agentDir,
		delegated: prepared.delegated,
		label: prepared.label,
	});
	const sessionManager = await SessionManager.forTenantWorkspace(workspace, options.sessionFile ? false : resume);
	if (options.sessionFile) {
		try {
			await sessionManager.setSessionFile(options.sessionFile);
		} catch (error) {
			await sessionManager.close();
			throw error;
		}
	}
	return {
		sessionManager,
		commit: () =>
			prepared.commit({ namespace: sessionManager.buildSessionContext().activeContextNamespace, restore: true }),
	};
}
