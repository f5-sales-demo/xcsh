import type { ContextExecutionSnapshot } from "./context-execution";
import { isTenantQueryPost, xcshDisplayPath, xcshPathname } from "./xcsh-api-paths";
import { deriveTenantFromUrl } from "./xcsh-env";

/** Display metadata only. The credential-bearing execution snapshot stays private. */
export interface XcshRequestScope {
	tenant?: string;
	namespaces: string[];
	tenantWide: boolean;
	activeNamespace?: string;
}

export { xcshDisplayPath };

/** Some endpoints use the system namespace as a route to all tenant records. */
export function xcshPathIsTenantWide(path: string): boolean {
	const pathname = xcshPathname(path);
	return (
		pathname === "/api/web/namespaces/system/tenant/settings" ||
		isTenantQueryPost(pathname) ||
		/^\/api\/data\/namespaces\/system\/(?:all_ns_alerts|app_security\/all_ns_(?:events|search))(?:\/|$)/.test(
			pathname,
		) ||
		/^\/api\/data\/namespaces\/system\/audit_logs(?:\/(?:scroll|aggregation))?$/.test(pathname) ||
		/^\/api\/data\/namespaces\/system\/alerts\/history(?:\/aggregation)?$/.test(pathname)
	);
}

export function xcshPathNamespace(path: string): string | undefined {
	const pathname = xcshPathname(path);
	if (xcshPathIsTenantWide(pathname)) return;
	return /^\/api\/(?:config(?:\/dns)?|web|data)\/namespaces\/([^/{}]+)(?:\/|$)/.exec(pathname)?.[1];
}

export function xcshRequestScope(execution: ContextExecutionSnapshot, paths: string[]): XcshRequestScope {
	const { environment, delegatedTenant } = execution;
	const namespaces = paths.map(xcshPathNamespace);
	return {
		tenant: delegatedTenant?.routeName ?? deriveTenantFromUrl(environment.XCSH_API_URL ?? "") ?? undefined,
		namespaces: [...new Set(namespaces.filter((namespace): namespace is string => namespace !== undefined))],
		tenantWide: paths.length === 0 || namespaces.includes(undefined),
		activeNamespace: paths.some(path => xcshDisplayPath(path) === "/api/web/namespaces")
			? xcshDisplayPath(environment.XCSH_NAMESPACE ?? "") || undefined
			: undefined,
	};
}

export function formatXcshRequestScope(scope: XcshRequestScope): string {
	const pathScopes = [
		...scope.namespaces.map(namespace => `Namespace ${namespace}`),
		...(scope.tenantWide ? ["Tenant-wide"] : []),
	];
	return [
		`Tenant ${scope.tenant ?? "unavailable"}`,
		...pathScopes,
		...(scope.activeNamespace ? [`Active namespace ${scope.activeNamespace}`] : []),
	].join(" · ");
}
