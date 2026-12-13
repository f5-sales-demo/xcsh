import type { ContextChangeEntry, SessionContext } from "../session/session-manager";
import type { ContextChoice, ContextService, ContextTarget, XCSHContext } from "./xcsh-context";
import { deriveTenantFromUrl, normalizeApiUrl } from "./xcsh-env";

export interface DirectoryContext extends ContextTarget {
	origin: string;
}

export function directoryContext(target: ContextTarget, context: XCSHContext): DirectoryContext {
	return { ...target, origin: normalizeApiUrl(context.apiUrl) };
}

/** Returns false when a previously selected target can no longer be restored. */
export async function activateInteractiveStartupContext(
	service: ContextService,
	cwd: string,
	options: {
		explicit?: ContextTarget;
		remembered?: DirectoryContext;
		restored?: SessionContext;
		onUnavailable?: (name: string) => void;
	},
): Promise<boolean> {
	if (options.explicit) {
		await service.activate(options.explicit, undefined, cwd);
		return true;
	}
	const { restored, remembered } = options;
	let name: string | null | undefined;
	try {
		name = restored ? restored.activeContextName : (remembered?.name ?? service.readProjectActive(cwd));
		if (name == null) return true;
		const source = restored ? (restored.activeContextSource ?? "global") : (remembered?.source ?? "local");
		await service.activate(
			{ name, source },
			{
				expectedOrigin: restored ? restored.activeContextOrigin : remembered?.origin,
				expectedTenant: restored?.activeContextTenant,
			},
			cwd,
		);
		if (restored?.activeContextNamespace) service.setNamespace(restored.activeContextNamespace);
	} catch {
		if (name) options.onUnavailable?.(name);
		return false;
	}
	return true;
}

export function suggestHistoricalContext(
	entry: ContextChangeEntry | undefined,
	choices: readonly ContextChoice[],
): ContextTarget | undefined {
	if (!entry) return undefined;
	return choices.find(
		({ context, target, error }) =>
			!error &&
			context &&
			target.name === entry.contextName &&
			target.source === (entry.source ?? "global") &&
			(entry.origin
				? normalizeApiUrl(context.apiUrl) === entry.origin
				: deriveTenantFromUrl(context.apiUrl) === entry.tenant),
	)?.target;
}
