import { getProjectDir } from "@f5-sales-demo/pi-utils";
import type { ContextChangeEntry, SessionContext, SessionManager } from "../session/session-manager";
import type { ContextChoice, ContextService, ContextTarget, TokenValidationResult, XCSHContext } from "./xcsh-context";

export interface DirectoryContext extends ContextTarget {
	origin: string;
}

/** Saved connection management stays rooted at the project that opened the tenant workspace. */
export function getContextProjectRoot(manager?: Pick<SessionManager, "getCwd" | "tenantWorkspace">): string {
	return manager?.tenantWorkspace?.binding.projectRoot ?? manager?.getCwd?.() ?? getProjectDir();
}

export function directoryContext(target: ContextTarget, context: XCSHContext): DirectoryContext {
	return { ...target, origin: context.apiUrl };
}

/** Returns false when a previously selected target can no longer be restored. */
export async function activateInteractiveStartupContext(
	service: ContextService,
	cwd: string,
	options: {
		explicit?: { selector: string; source?: ContextTarget["source"] };
		remembered?: DirectoryContext;
		restored?: SessionContext;
		onUnavailable?: (name: string) => void;
	},
): Promise<boolean> {
	if (options.explicit) {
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
		name = restored ? restored.activeContextName : (remembered?.name ?? service.readProjectActive(cwd));
		if (name == null) {
			if (restored) service.clearRestoredContext();
			return true;
		}
		if (restored) {
			const { target, ...identity } = service.restoreSavedTarget(
				{
					name,
					source: restored.activeContextSource,
					owner: restored.activeContextBinding,
					route: restored.activeContextRoute,
				},
				cwd,
			);
			await service.activate(
				target,
				{
					...identity,
					restore: { namespace: restored.activeContextNamespace },
				},
				cwd,
			);
		} else if (remembered) {
			await service.activate({ name, source: remembered.source }, { expectedOrigin: remembered.origin }, cwd);
		} else {
			await service.activate({ name, source: "local" }, undefined, cwd);
		}
	} catch {
		service.clearRestoredContext(true);
		if (name) options.onUnavailable?.(name);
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
			entry.contextBinding?.origin === context.apiUrl,
	)?.target;
}
