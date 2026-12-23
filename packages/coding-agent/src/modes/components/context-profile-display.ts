import { isContextId } from "@f5-sales-demo/pi-utils";
import { savedContextOrigin } from "../../services/saved-context-schema";
import type { XcTenantScope } from "../../services/tenant-session-binding";
import { type ContextChoice, type ContextTarget, contextSelectionCommands } from "../../services/xcsh-context";
import { delegatedApiBase, isDelegatedTenant } from "../../services/xcsh-delegated-access";
import { sessionKeyFromUrl } from "../../services/xcsh-env";

export interface ContextProfileChoice extends ContextChoice {
	scope?: XcTenantScope;
	earlierSession?: boolean;
}

export const cleanProfileText = (value: string) => Bun.stripANSI(value).replace(/[\p{Cc}\p{Bidi_Control}]/gu, "");

export function contextProfileRows(
	choices: ContextProfileChoice[],
	active: ContextTarget | null,
	activeManagedTenantId?: string,
	suggested?: ContextTarget,
) {
	const unique = new Map(
		choices
			.filter(({ target, context }) => context && isContextId(target.name) && savedContextOrigin(context.apiUrl))
			.map(choice => [choice.target.name, choice]),
	);
	const commands = new Map(
		contextSelectionCommands({ choices: [...unique.values()] }).map(entry => [entry.target.name, entry]),
	);
	return choices.map(choice => {
		const { target, context, scope, error, duplicates } = choice;
		const command = commands.get(target.name);
		const origin = context && savedContextOrigin(context.apiUrl);
		const route = isDelegatedTenant(scope) ? scope : undefined;
		const name = command?.scope ?? cleanProfileText(target.name);
		const connection = command?.needsId ? `${name} · ${command.idPrefix}` : name;
		const label = route
			? `${connection} → ${route.routeName}`
			: scope?.kind === "operating"
				? `${connection} · Operating tenant`
				: connection;
		const api = origin && new URL(origin);
		const session = sessionKeyFromUrl(origin);
		const endpoint = api && (!session || api.port) ? api.host : session?.env === "staging" ? "Staging" : undefined;
		const activeProfile =
			target.name === active?.name && scope?.kind !== "operating" && activeManagedTenantId === route?.tenantId;
		const earlier = !activeProfile && (choice.earlierSession || scope || suggested?.name === target.name);
		const available = !!origin && !error && (scope?.kind !== "managed" || !!route);
		const status = available
			? [activeProfile && "Active", earlier && "Earlier session", duplicates?.length && "Duplicate credentials"]
			: ["Unavailable"];
		const expiry = context?.metadata?.expiresAt;
		const expiresAt = expiry ? Date.parse(expiry) : Number.NaN;
		const details = [
			...(error ? [cleanProfileText(error)] : []),
			...(available
				? [
						activeProfile ? "Active profile" : earlier ? "Earlier session available" : "Saved profile",
						route
							? `Managed tenant · ${route.routeName}`
							: context?.delegatedAccess && !scope
								? "Choose an operating or managed tenant."
								: "Operating tenant",
					]
				: []),
			...(route ? [`Tenant ID: ${route.tenantId}`] : []),
			...(Number.isFinite(expiresAt) ? [`Credential expiry: ${new Date(expiresAt).toISOString()}`] : []),
		];
		const annotation = [endpoint, ...status].filter(Boolean).join(" · ");
		return {
			choice,
			command,
			annotation,
			key: JSON.stringify([target.name, scope?.kind, route?.tenantId]),
			label,
			summary: annotation ? `${label} · ${annotation}` : label,
			search: [label, target.name, command?.exactValue, origin, origin && delegatedApiBase(origin, route)]
				.filter((value): value is string => !!value)
				.map(value => value.toLowerCase()),
			active: available && activeProfile,
			available,
			details,
		};
	});
}
