export const WHOAMI_PATH = "/api/web/custom/namespaces/system/whoami";
export const LEGACY_WHOAMI_PATH = "/api/web/custom/namespaces/{namespace}/whoami";
export const WHOAMI_NAMESPACE_GUIDANCE = `WhoAmI requires the system namespace. Use GET ${WHOAMI_PATH}.`;

export function resolveWhoamiPath(path: string, namespace: string | undefined): string {
	const match = path.match(/^\/api\/web\/custom\/namespaces\/([^/]+)\/whoami\/?(\?.*)?$/);
	if (!match) return path;
	if ((match[1] !== "{namespace}" && match[1] !== "system") || (namespace !== undefined && namespace !== "system"))
		throw new Error(WHOAMI_NAMESPACE_GUIDANCE);
	return `${WHOAMI_PATH}${match[2] ?? ""}`;
}
