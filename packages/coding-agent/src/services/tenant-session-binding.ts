import { normalizeApiUrl, normalizePathForComparison } from "@f5-sales-demo/pi-utils";
import type { DelegatedTenant } from "./xcsh-delegated-access";

export type XcTenantScope = { readonly kind: "operating" } | ({ readonly kind: "managed" } & DelegatedTenant);

export interface TenantSessionBinding {
	readonly projectRoot: string;
	readonly profileId: string;
	readonly origin: string;
	readonly tenant: { readonly kind: "operating" } | { readonly kind: "managed"; readonly tenantId: string };
}

export function createTenantSessionBinding(
	project: string,
	profileId: string,
	apiUrl: string,
	scope: XcTenantScope,
): TenantSessionBinding {
	return Object.freeze({
		projectRoot: normalizePathForComparison(project),
		profileId,
		origin: normalizeApiUrl(apiUrl),
		tenant: Object.freeze(
			scope.kind === "managed" ? { kind: "managed", tenantId: scope.tenantId } : { kind: "operating" },
		),
	});
}

export function sameTenantSessionBinding(
	a: TenantSessionBinding | undefined,
	b: TenantSessionBinding | undefined,
): boolean {
	return (
		!!a &&
		!!b &&
		a.projectRoot === b.projectRoot &&
		a.profileId === b.profileId &&
		a.origin === b.origin &&
		((a.tenant?.kind === "operating" && b.tenant?.kind === "operating") ||
			(a.tenant?.kind === "managed" && b.tenant?.kind === "managed" && a.tenant.tenantId === b.tenant.tenantId))
	);
}
