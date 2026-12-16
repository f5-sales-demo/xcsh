import type { ContextChangeEntry, SessionContext } from "../session/session-manager";
import { RESELECT_CONTEXT } from "./context-id-migration";
import {
	type ContextChoice,
	type ContextService,
	type ContextTarget,
	contextRestoreIdentity,
	type TokenValidationResult,
	type XCSHContext,
} from "./xcsh-context";
import { deriveTenantFromUrl } from "./xcsh-env";

export interface DirectoryContext extends ContextTarget {
	origin: string;
}

export function directoryContext(target: ContextTarget, context: XCSHContext): DirectoryContext {
	return { ...target, origin: contextRestoreIdentity(context) };
}

/** Returns false when a previously selected target can no longer be restored. */
export async function activateInteractiveStartupContext(
	service: ContextService,
	cwd: string,
	options: {
		explicit?: { selector: string; source?: ContextTarget["source"] };
		profilesPrepared?: boolean;
		remembered?: DirectoryContext;
		restored?: SessionContext;
		onUnavailable?: (name: string) => void;
	},
): Promise<boolean> {
	if (options.explicit) {
		if (!options.profilesPrepared) service.prepareSavedProfiles(cwd);
		await service.activate(
			service.selectTarget(options.explicit.selector, cwd, options.explicit.source),
			undefined,
			cwd,
		);
		return true;
	}
	const { restored, remembered } = options;
	let name: string | null | undefined;
	try {
		if (!options.profilesPrepared) service.prepareSavedProfiles(cwd);
		name = restored ? restored.activeContextName : (remembered?.name ?? service.readProjectActive(cwd));
		if (name == null) {
			if (restored) service.clearRestoredContext();
			return true;
		}
		if (restored || remembered) {
			const { target, ...identity } = service.restoreSavedTarget(
				{
					name,
					source: restored ? restored.activeContextSource : remembered?.source,
					origin: restored ? restored.activeContextOrigin : remembered?.origin,
					tenant: restored?.activeContextTenant,
				},
				cwd,
			);
			await service.activate(
				target,
				{
					...identity,
					restore: restored ? { namespace: restored.activeContextNamespace } : undefined,
				},
				cwd,
			);
		} else {
			await service.activate({ name, source: "local" }, undefined, cwd);
		}
	} catch {
		service.clearRestoredContext(true);
		if (name && name !== RESELECT_CONTEXT) options.onUnavailable?.(name);
		return false;
	}
	return true;
}

/** Probe only the credentials selected for this frame, after the editor can accept input. */
export function validateInteractiveStartupContext(
	service: ContextService,
	inputReady: Promise<void> | undefined,
	isDisposing: () => boolean,
): Promise<TokenValidationResult> | undefined {
	const environment = service.getEnvironmentCredentialState();
	if (!service.activeTarget && environment !== "usable" && environment !== "rejected") return undefined;
	const generation = service.getStatus().activationGeneration;
	return Promise.resolve(inputReady)
		.then(() => {
			if (service.getStatus().activationGeneration !== generation || isDisposing())
				return { status: "unknown" as const };
			return service.validateToken();
		})
		.catch(() => ({ status: "offline" as const }));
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
				? contextRestoreIdentity(context) === entry.origin
				: !context.delegatedTenant && deriveTenantFromUrl(context.apiUrl) === entry.tenant),
	)?.target;
}
