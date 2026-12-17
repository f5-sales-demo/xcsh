import { SessionManager } from "../session/session-manager";
import type { XcTenantScope } from "./tenant-session-binding";
import { prepareTenantWorkspace } from "./tenant-workspace";
import type { ContextService, ContextTarget } from "./xcsh-context";

interface PrepareTenantSessionOptions {
	service: ContextService;
	target: ContextTarget;
	scope: XcTenantScope;
	project: string;
	agentDir: string;
	resume?: boolean;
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
	const sessionManager = await SessionManager.forTenantWorkspace(workspace, resume);
	const namespace = sessionManager.buildSessionContext().activeContextNamespace;
	return {
		sessionManager,
		commit: () => prepared.commit({ namespace, restore: true }),
	};
}
