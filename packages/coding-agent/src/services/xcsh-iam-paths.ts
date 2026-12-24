const custom = "/api/web/custom/namespaces/system";
const system = "/api/web/namespaces/system";

export const iamCollections = {
	users: { path: `${custom}/user_roles`, label: "Users", route: "route-6d7d2c5bb4655a5617d2" },
	groups: { path: `${custom}/user_groups`, label: "Groups", route: "route-3fa89be8d50ff3dd3bcc" },
	roles: { path: `${custom}/roles`, label: "Roles", route: "route-3e251ef8144dd689044a" },
	tenantAccess: { path: `${system}/allowed_tenants`, label: "Tenant Access", route: "route-d5f12ff40cc19144a391" },
	apiGroups: { path: `${system}/api_groups`, label: "API Groups", route: "route-fbb5d2b7d475dadc31a3" },
	serviceCredentials: {
		path: `${system}/service_credentials`,
		label: "Service Credentials",
		route: "route-7876e2ef969a95e9ac07",
	},
} as const;

export type IamCollection = keyof typeof iamCollections;
export const iamCollectionNames = Object.keys(iamCollections) as IamCollection[];
export const iamLastLoginPath = `${system}/tenant/idm/events/last_login`;
export const iamElementsPath = `${system}/api_group_elements?report_fields=methods,path_regex`;

export function iamListPath(collection: IamCollection, inventoryOnly: boolean): string {
	const { path } = iamCollections[collection];
	if (inventoryOnly) return path;
	if (collection === "tenantAccess") return `${path}?report_fields=tenant_id,allowed_groups,status`;
	if (collection === "apiGroups") return `${path}?report_fields=elements`;
	return path;
}

const nameSegment = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}$/;

export function iamNamedPath(collection: IamCollection, name: string): string | undefined {
	if (collection !== "users" && nameSegment.test(name)) return `${iamCollections[collection].path}/${name}`;
}

export function isIamReadPath(path: string): boolean {
	if (path === iamLastLoginPath || path === iamElementsPath) return true;
	return iamCollectionNames.some(collection => {
		const base = iamCollections[collection].path;
		return (
			path === base ||
			path === iamListPath(collection, false) ||
			(path.startsWith(`${base}/`) && path === iamNamedPath(collection, path.slice(base.length + 1)))
		);
	});
}
