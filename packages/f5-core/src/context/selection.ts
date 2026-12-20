import { validateXcshApiCredentials } from "@f5-sales-demo/pi-utils/xcsh-auth";
import { isContextId } from "@f5-sales-demo/pi-utils/xcsh-profile";
import { ContextError, type ProfileStore } from "./profile-store";
import { savedContextOrigin } from "./saved-context-schema";
import {
	type DelegatedTenant,
	findManagedTenantById,
	hasDiscoverableManagedTenants,
	isManagedTenantId,
	validateDelegatedNamespaces,
} from "./xcsh-delegated-access";
import { isNamespaceName } from "./xcsh-namespace";

export type TenantSelection = { readonly kind: "operating" } | { readonly kind: "managed"; readonly tenantId: string };

export interface SavedSelection {
	readonly profileId: string;
	readonly origin: string;
	readonly tenant: TenantSelection;
	readonly namespace: string;
}

export const CONTEXT_HANDOFF_VERSION = 1;
export const CONTEXT_HANDOFF_ENV = "XCSH_EDITOR_CONTEXT";

export interface ContextHandoff {
	readonly selection: SavedSelection | null;
	readonly suppressInherited: boolean;
}

export function parseSavedSelection(value: unknown): SavedSelection {
	const selection = value as Partial<SavedSelection> | null;
	if (
		selection &&
		isContextId(selection.profileId) &&
		typeof selection.origin === "string" &&
		savedContextOrigin(selection.origin) === selection.origin &&
		isNamespaceName(selection.namespace) &&
		(selection.tenant?.kind === "operating" ||
			(selection.tenant?.kind === "managed" && isManagedTenantId(selection.tenant.tenantId)))
	) {
		const { profileId, origin, tenant, namespace } = selection;
		return {
			profileId,
			origin,
			tenant: tenant.kind === "managed" ? { kind: "managed", tenantId: tenant.tenantId } : { kind: "operating" },
			namespace,
		};
	}
	throw new ContextError("The saved editor context is invalid. Select a profile again.");
}

export function serializeContextHandoff({ selection, suppressInherited }: ContextHandoff): string {
	return JSON.stringify({
		version: CONTEXT_HANDOFF_VERSION,
		selection: selection === null ? null : parseSavedSelection(selection),
		suppressInherited,
	});
}

export function parseContextHandoff(raw: string): ContextHandoff {
	try {
		const { version, selection, suppressInherited } = JSON.parse(raw);
		if (version === CONTEXT_HANDOFF_VERSION && typeof suppressInherited === "boolean")
			return { selection: selection === null ? null : parseSavedSelection(selection), suppressInherited };
	} catch {
		// Malformed input can contain data that must not be echoed.
	}
	throw new ContextError("The editor context handoff is invalid or requires an xcsh upgrade.");
}

export async function verifyDraftCredentials(
	apiUrl: string,
	apiToken: string,
	options: { signal?: AbortSignal; deferDiscovery?: boolean } = {},
) {
	const origin = savedContextOrigin(apiUrl);
	if (!origin) throw new ContextError("Tenant URL must be HTTPS without embedded credentials.");
	const validation = await validateXcshApiCredentials({
		apiUrl: origin,
		apiToken,
		timeoutMs: 5000,
		signal: options.signal,
	});
	const delegatedAccess =
		validation.status === "connected" && !options.signal?.aborted && !options.deferDiscovery
			? await hasDiscoverableManagedTenants(origin, apiToken, options.signal)
			: undefined;
	return { validation, delegatedAccess };
}

export async function verifyProfileSelection(
	store: ProfileStore,
	selection: SavedSelection,
	options: { signal?: AbortSignal; expectedRoute?: string } = {},
) {
	const target = { name: selection.profileId };
	const { context, raw } = store.reviewTarget(target);
	if (context.apiUrl !== selection.origin) throw new ContextError("Saved endpoint changed. Select the profile again.");
	let delegatedTenant: DelegatedTenant | undefined;
	if (selection.tenant.kind === "managed") {
		if (context.delegatedAccess) {
			delegatedTenant = await findManagedTenantById(
				context.apiUrl,
				context.apiToken,
				selection.tenant.tenantId,
				options.signal,
			);
		}
		if (!delegatedTenant || (options.expectedRoute && delegatedTenant.routeName !== options.expectedRoute)) {
			throw new ContextError("The managed tenant route changed or is unavailable. Select the tenant again.");
		}
	}
	const validation = delegatedTenant
		? await validateDelegatedNamespaces(context.apiUrl, context.apiToken, delegatedTenant, {
				timeoutMs: 5000,
				signal: options.signal,
			})
		: await validateXcshApiCredentials({
				apiUrl: context.apiUrl,
				apiToken: context.apiToken,
				timeoutMs: 5000,
				signal: options.signal,
			});
	if (validation.status !== "connected" || options.signal?.aborted) {
		throw new ContextError("Unable to verify the selected tenant. Select the profile again.");
	}
	const assertCurrent = () => {
		if (store.reviewTarget(target).raw !== raw) throw new ContextError("Saved profile changed. Select it again.");
	};
	assertCurrent();
	const defaultNamespace = validation.namespaces?.includes(selection.namespace) ? selection.namespace : "default";
	return { context: { ...context, delegatedTenant, defaultNamespace }, assertCurrent, raw };
}
