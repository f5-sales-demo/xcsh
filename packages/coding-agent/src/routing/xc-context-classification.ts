import type { ContextExecutionSnapshot } from "../services/context-execution";
import type { ContextStatus } from "../services/xcsh-context";
import type { ManagedTenantPage } from "../services/xcsh-delegated-access";

export type XcContextMode = "unbound" | "environment" | "operating" | "management" | "managed";

export function classifyXcContext(execution?: ContextExecutionSnapshot): XcContextMode {
	if (!execution?.environment.XCSH_API_URL) return "unbound";
	if (execution.authority !== "context") return "environment";
	if (!execution.environment.XCSH_LOGIN_PROFILE) return "unbound";
	if (execution.delegatedTenant) return "managed";
	return execution.delegatedAccess ? "management" : "operating";
}

export function xcContextTenant(execution?: ContextExecutionSnapshot): string | undefined {
	return execution?.delegatedTenant?.routeName ?? execution?.environment.XCSH_TENANT;
}

type XcContextIntent =
	| { kind: "status" | "managed-tenants" }
	| { kind: "conflict"; message: string }
	| { kind: "scoped"; question: string };

const statusRequest =
	/^(?:(?:which|what) (?:xc )?tenant (?:am i (?:operating in|using|connected to)|is (?:active|selected))|(?:what is|show(?: me)?|describe) (?:my |the )?(?:current |active )?(?:xc )?(?:tenant(?: scope)?|operating tenant|management tenant|managed tenant|context scope)|am i (?:using|in) (?:the |a )?(?:delegated access|managed tenant|operating tenant|management tenant))$/i;
const managementRequest =
	/^(?:(?:list|show(?: me)?|which are) (?:the |my |all )?(?:managed tenants|tenants i manage)|(?:does|can) (?:this|the active|my) (?:context|tenant|profile) (?:have managed tenants|manage tenants))$/i;
const scopedOperation =
	/^(?:please\s+)?(?:(?:(?:can|could|would) you\s+)?(?:list|show|read|get|compare|summarize|inspect|describe|find|analyze|check|count|display)|how many|what are|which)\b/i;
const namedTenant =
	/\b(?:in|from|within|against|for)\s+(?:the\s+)?tenant\s+(?:(?:named|called)\s+)?(?!(?:scope|level|settings|configuration)\b)([a-z0-9][a-z0-9-]*)\b/gi;
const tenantQualifier =
	/\b(?:in|from|within|against|for)\s+(?:the\s+)?(?:active\s+|selected\s+|current\s+)?(operating|management|managed)\s+tenant\b(?:\s+(?:(?:named|called)\s+)?(?!(?:and|in|for|with|where|by|that|then|namespace)\b)([a-z0-9][a-z0-9-]*))?/gi;

export function resolveXcContextIntent(
	question: string,
	mode: XcContextMode,
	activeTenant?: string | null,
): XcContextIntent | undefined {
	const text = question.trim().replace(/[?.!]$/, "");
	if (statusRequest.test(text)) return { kind: "status" };
	if (managementRequest.test(text)) return { kind: "managed-tenants" };
	if (!scopedOperation.test(text)) return;
	if (/\bacross\s+(?:all|every|multiple)\s+(?:managed\s+)?tenants?\b/i.test(text))
		return { kind: "conflict", message: "Select one tenant with /login or /tenant before reading its resources." };

	const qualifiers = [...text.matchAll(tenantQualifier)];
	const named = [...text.matchAll(namedTenant)];
	if (!qualifiers.length && !named.length) return;
	const conflict = {
		kind: "conflict" as const,
		message:
			"The request targets a different tenant scope. Select it with /login or /tenant before reading its resources.",
	};
	if (
		named.some(
			([, name]) =>
				mode === "unbound" || mode === "environment" || name.toLowerCase() !== activeTenant?.toLowerCase(),
		)
	)
		return conflict;
	for (const [, qualifier, name] of qualifiers) {
		const scope = qualifier.toLowerCase();
		const matchesMode = scope === "operating" ? mode === "operating" || mode === "management" : scope === mode;
		if (!matchesMode || (name && name.toLowerCase() !== activeTenant?.toLowerCase())) return conflict;
	}
	return {
		kind: "scoped",
		question: question
			.replace(tenantQualifier, "")
			.replace(namedTenant, "")
			.replace(/[ \t]{2,}/g, " ")
			.trim(),
	};
}

export function describeXcContext(
	mode: XcContextMode,
	status: ContextStatus | undefined,
	page: ManagedTenantPage | undefined,
	list: boolean,
): string {
	if (mode === "unbound" || mode === "environment")
		return "Select a saved F5 XC login profile with /login to identify its tenant scope.";
	const active = mode === "managed" ? status?.activeManagedTenant : status?.activeContextTenant;
	const parent = status?.activeOperatingTenant;
	const namespace = status?.activeContextNamespace;
	const scope =
		mode === "managed"
			? `Managed tenant${active ? ` ${active}` : ""} via operating tenant${parent ? ` ${parent}` : ""}.`
			: `Operating tenant${active ? ` ${active}` : ""}.`;
	const facts = namespace ? [scope, `Namespace ${namespace}.`] : [scope];
	if (mode === "operating") facts.push("Delegated Access is not configured on this saved connection.");
	if (mode === "management") facts.push("This connection is configured for Delegated Access.");
	if (list) {
		if (page?.kind === "available") {
			const names = [...new Set(page.tenants.map(tenant => tenant.routeName))].sort();
			facts.push(
				names.length ? `Managed tenants: ${names.join(", ")}.` : "The management API returned no managed tenants.",
			);
			if (page.next) facts.push("More managed tenants are available in the /tenant picker.");
		} else if (mode !== "operating")
			facts.push("Managed tenant discovery is unavailable. Use /tenant to check access.");
	}
	return facts.join(" ");
}
