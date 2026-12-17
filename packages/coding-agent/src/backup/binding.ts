import { captureNextContextExecution, captureXcshToolExecution } from "../services/context-execution";
import type { ContextStatus } from "../services/xcsh-context";
import { delegatedApiBase } from "../services/xcsh-delegated-access";
import { sessionKeyFromUrl } from "../services/xcsh-env";
import type { BackupBinding } from "./service";

type ContextSettings = Parameters<typeof captureNextContextExecution>[0];

export function bindBackup(
	settings: ContextSettings,
	getStatus: () => ContextStatus,
	getWorkspace: () => string,
): BackupBinding {
	const snapshot = captureXcshToolExecution(settings);
	const status = getStatus();
	const workspace = getWorkspace();
	const {
		XCSH_API_URL: apiUrl,
		XCSH_API_TOKEN: apiToken,
		XCSH_CONTEXT_NAME: context,
		XCSH_NAMESPACE: namespace,
	} = snapshot.environment;
	if (
		snapshot.authority !== "context" ||
		!apiUrl ||
		!apiToken ||
		!context ||
		namespace === undefined ||
		status.activeContextName !== context ||
		snapshot.source !== status.activeContextSource
	)
		throw new Error("Select a saved F5 XC context before running /backup.");
	const key = sessionKeyFromUrl(status.activeContextUrl ?? undefined);
	if (
		!key ||
		!status.activeContextUrl ||
		new URL(status.activeContextUrl).protocol !== "https:" ||
		apiUrl !== delegatedApiBase(new URL(status.activeContextUrl).origin, snapshot.delegatedTenant)
	)
		throw new Error("Backup requires a saved F5 XC tenant API endpoint.");
	const assertCurrent = () => {
		const current = captureNextContextExecution(settings);
		const latest = getStatus();
		if (
			latest.contextRevision !== status.contextRevision ||
			latest.activationGeneration !== status.activationGeneration ||
			current.source !== snapshot.source ||
			current.authority !== "context" ||
			current.environment.XCSH_CONTEXT_NAME !== context ||
			current.environment.XCSH_API_URL !== apiUrl ||
			current.environment.XCSH_API_TOKEN !== apiToken ||
			current.environment.XCSH_NAMESPACE !== namespace ||
			current.delegatedTenant?.tenantId !== snapshot.delegatedTenant?.tenantId ||
			getWorkspace() !== workspace
		)
			throw new Error("Backup stopped because the active context or workspace changed.");
	};
	assertCurrent();
	return {
		source: { tenant: snapshot.delegatedTenant?.routeName ?? key.tenant, environment: key.env, context },
		apiUrl,
		apiToken,
		namespace,
		delegatedTenant: snapshot.delegatedTenant,
		assertCurrent,
	};
}
