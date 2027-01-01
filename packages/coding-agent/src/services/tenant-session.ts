import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getSessionsDir, isContextId, normalizePathForComparison } from "@f5-sales-demo/pi-utils";
import { type SessionInfo, SessionManager } from "../session/session-manager";
import { savedContextOrigin } from "./saved-context-schema";
import type { XcTenantScope } from "./tenant-session-binding";
import { prepareTenantWorkspace } from "./tenant-workspace";
import type { ContextService, ContextTarget } from "./xcsh-context";
import { isDelegatedTenant } from "./xcsh-delegated-access";

export interface TenantContextSelection {
	readonly target: ContextTarget;
	readonly scope: XcTenantScope;
	readonly resume?: boolean;
	readonly sessionFile?: string;
	readonly expectedSession?: Pick<SessionInfo, "id" | "fileIdentity">;
	readonly expectedOrigin?: string;
	readonly showOverview?: boolean;
	readonly statusMessage?: string;
}

function recentFile(project: string, agentDir: string): string {
	const projectId = createHash("sha256").update(normalizePathForComparison(project)).digest("hex");
	return path.join(getSessionsDir(agentDir), ".tenant-workspaces", `login-project-${projectId}.json`);
}

export type RecentTenantSelection = Pick<TenantContextSelection, "target" | "scope"> & { origin: string };

function isTenantSelection(value: unknown): value is RecentTenantSelection {
	if (!value || typeof value !== "object") return false;
	const { target, scope, origin } = value as Partial<RecentTenantSelection>;
	return (
		isContextId(target?.name) &&
		typeof origin === "string" &&
		savedContextOrigin(origin) === origin &&
		(scope?.kind === "operating" || (scope?.kind === "managed" && isDelegatedTenant(scope)))
	);
}

function readRecentSelections(project: string, agentDir: string): unknown[] | null | undefined {
	try {
		const records: unknown = JSON.parse(fs.readFileSync(recentFile(project, agentDir), "utf8"));
		return Array.isArray(records) ? records : null;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
	}
}

/** An invalid newest entry requires a selection even when older entries remain valid. */
export function latestTenantSelection(project: string, agentDir: string): RecentTenantSelection | null | undefined {
	const records = readRecentSelections(project, agentDir);
	if (!records) return records;
	if (!records.length) return undefined;
	return isTenantSelection(records[0]) ? records[0] : null;
}

export function recentTenantSelections(project: string, agentDir: string): RecentTenantSelection[] {
	return readRecentSelections(project, agentDir)?.filter(isTenantSelection) ?? [];
}

export function rememberTenantSelection(project: string, agentDir: string, selection: RecentTenantSelection): void {
	const { target, scope, origin } = selection;
	const file = recentFile(project, agentDir);
	const records = recentTenantSelections(project, agentDir).filter(record => {
		if (record.target.name !== target.name) return true;
		if (record.scope.kind === "managed") {
			return scope.kind !== "managed" || record.scope.tenantId !== scope.tenantId;
		}
		return scope.kind !== "operating";
	});
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}-${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, JSON.stringify([{ target: { name: target.name }, scope, origin }, ...records]), {
			mode: 0o600,
			flag: "wx",
		});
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
	const prepared = await service.prepareTenantContext(target, scope, project, options.expectedOrigin);
	const workspace = prepareTenantWorkspace(prepared.binding, {
		agentDir,
		delegated: prepared.delegated,
		label: prepared.label,
	});
	const sessionManager = await SessionManager.forTenantWorkspace(workspace, options.sessionFile ? false : resume);
	if (options.sessionFile) {
		try {
			await sessionManager.setSessionFile(options.sessionFile, options.expectedSession);
		} catch (error) {
			await sessionManager.close();
			throw error;
		}
	}
	return {
		selection: { target, scope, origin: prepared.binding.origin },
		sessionManager,
		commit: (namespace?: string) =>
			prepared.commit({
				namespace: namespace ?? sessionManager.buildSessionContext().activeContextNamespace,
				restore: true,
			}),
	};
}
