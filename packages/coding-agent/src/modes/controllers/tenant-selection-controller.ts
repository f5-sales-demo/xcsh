import type { AutocompleteItem } from "@f5-sales-demo/pi-tui";
import { getContextProjectRoot } from "../../services/directory-context";
import type { XcTenantScope } from "../../services/tenant-session-binding";
import {
	ContextError,
	ContextService,
	type ContextTarget,
	contextProfileScope,
	type XCSHContext,
} from "../../services/xcsh-context";
import {
	checkDelegatedAccess,
	type DelegatedAccessAvailability,
	type DelegatedTenant,
	discoverManagedTenants,
	findManagedTenantById,
	isDelegatedTenant,
	type ManagedTenantPage,
	TENANT_SELECTION_DEADLINE_MS,
} from "../../services/xcsh-delegated-access";
import { ContextInput, ContextMenu } from "../components/context-picker";
import { type ManagedTenantChoice, ManagedTenantPicker } from "../components/managed-tenant-picker";
import type { InteractiveModeContext } from "../types";

const operating = { kind: "operating" } as const;
const usage = "/tenant [ROUTE | ROUTE@TENANT_ID | --operating]";

export function activeTenantScope(service: ContextService): XcTenantScope {
	const status = service.getStatus();
	const tenant = status.activeContextBinding?.tenant;
	return tenant?.kind === "managed" && status.activeManagedTenant
		? { ...tenant, routeName: status.activeManagedTenant }
		: operating;
}

interface AppliedProfile {
	connection: XCSHContext;
	generation: number | undefined;
}

function sameConnection(a: XCSHContext, b: XCSHContext): boolean {
	return a.name === b.name && a.apiUrl === b.apiUrl && a.apiToken === b.apiToken;
}

function sameAppliedProfile(a: AppliedProfile | undefined, b: AppliedProfile | undefined): boolean {
	return !!a && !!b && a.generation === b.generation && sameConnection(a.connection, b.connection);
}

export class TenantSelectionController {
	static #controllers = new WeakMap<InteractiveModeContext, TenantSelectionController>();

	static for(ctx: InteractiveModeContext): TenantSelectionController {
		const existing = TenantSelectionController.#controllers.get(ctx);
		if (existing) return existing;
		const controller = new TenantSelectionController(ctx);
		TenantSelectionController.#controllers.set(ctx, controller);
		return controller;
	}

	#lifetime = new AbortController();
	#profileRequests = new AbortController();
	#available?: AppliedProfile;
	#availabilitySequence = 0;
	#selecting = false;

	private constructor(private readonly ctx: InteractiveModeContext) {}

	dispose(): void {
		this.#lifetime.abort();
	}

	#appliedProfile(): AppliedProfile | undefined {
		if (!this.ctx.switchTenantContext || !this.ctx.sessionManager?.isPersisted() || !ContextService.initialized)
			return;
		const service = ContextService.instance;
		const applied = service.appliedOperatingConnection;
		if (!applied) return;
		const status = service.getStatus();
		try {
			const connection = service.resolveTarget({ name: applied.name });
			if (connection.apiUrl === applied.apiUrl && connection.apiToken === applied.apiToken)
				return { connection, generation: status.activationGeneration };
		} catch {
			// A removed or unreadable profile must be reselected through /context.
		}
	}

	get available(): boolean {
		return !this.#lifetime.signal.aborted && sameAppliedProfile(this.#available, this.#appliedProfile());
	}

	refreshAvailability(): void {
		this.#profileRequests.abort();
		this.#profileRequests = new AbortController();
		this.#available = undefined;
		const profile = this.#appliedProfile();
		if (!profile || this.#lifetime.signal.aborted) return;
		const signal = AbortSignal.any([this.#profileRequests.signal, this.#lifetime.signal]);
		void this.#checkActive(profile, signal);
	}

	async #checkActive(profile: AppliedProfile, signal: AbortSignal): Promise<DelegatedAccessAvailability> {
		const sequence = ++this.#availabilitySequence;
		const { apiUrl, apiToken } = profile.connection;
		const result = await checkDelegatedAccess(apiUrl, apiToken, signal);
		if (
			!signal.aborted &&
			sequence === this.#availabilitySequence &&
			sameAppliedProfile(profile, this.#appliedProfile())
		) {
			const wasAvailable = this.available;
			this.#available = result.kind === "available" ? profile : undefined;
			if (wasAvailable !== this.available) this.ctx.ui.requestRender();
		}
		return result;
	}

	async complete(prefix: string, signal?: AbortSignal): Promise<AutocompleteItem[] | null> {
		const profile = this.#available;
		const route = prefix.trimStart().toLowerCase();
		if (!profile || !this.available || !/^[a-z0-9-]*$/.test(route)) return null;

		const request = AbortSignal.any([
			this.#lifetime.signal,
			this.#profileRequests.signal,
			...(signal ? [signal] : []),
		]);
		const page =
			route.startsWith("-") && route.length > 1
				? undefined
				: await discoverManagedTenants(
						profile.connection.apiUrl,
						profile.connection.apiToken,
						route,
						undefined,
						request,
					);
		if (request.aborted || !this.available || !sameAppliedProfile(profile, this.#appliedProfile())) return null;

		const items: AutocompleteItem[] = "--operating".startsWith(route)
			? [{ value: "--operating", label: "Operating tenant", unselectedEnter: "submit-typed" }]
			: [];
		if (page?.kind === "available") {
			for (const tenant of page.tenants.filter(tenant => tenant.routeName.startsWith(route))) {
				const value = `${tenant.routeName}@${tenant.tenantId}`;
				if (!items.some(item => item.value === value))
					items.push({
						value,
						label: tenant.routeName,
						description: tenant.tenantId,
						unselectedEnter: "submit-typed",
					});
			}
		}
		return items.length ? items : null;
	}

	async handle(args: string): Promise<void> {
		try {
			if (this.ctx.sessionManager && !this.ctx.sessionManager.isPersisted())
				throw new ContextError("Tenant switching requires a saved session. Restart xcsh without --no-session.");
			const profile = this.#appliedProfile();
			if (!profile) throw new ContextError("Select or reapply a saved profile in /context first.");
			const service = ContextService.instance;
			const { connection } = profile;
			const target = { name: connection.name };
			const selector = args.trim();
			await this.#runSelection(async () => {
				const assertCurrent = () => {
					this.#lifetime.signal.throwIfAborted();
					if (!sameAppliedProfile(profile, this.#appliedProfile()))
						throw new ContextError("The active profile changed. Run /tenant again.");
				};
				const signal = AbortSignal.any([this.#lifetime.signal, this.#profileRequests.signal]);
				const availability = await this.#checkActive(profile, signal);
				assertCurrent();
				if (availability.kind !== "available") {
					// Allow a user already in a managed tenant to return to the operating scope.
					if (selector !== "--operating" || activeTenantScope(service).kind !== "managed")
						throw new ContextError(availability.message);
					await this.#selectAndApply(service, target, connection, assertCurrent, true, operating);
					return;
				}
				const selected =
					selector === "--operating"
						? operating
						: selector
							? await this.#resolveRoute(connection, selector)
							: await this.#chooseScope(connection, availability.page, assertCurrent);
				await this.#selectAndApply(service, target, connection, assertCurrent, true, selected, !selector);
			});
		} catch (error) {
			if (!this.#lifetime.signal.aborted)
				this.ctx.showError(error instanceof Error ? error.message : "Unable to switch tenant.");
		}
	}

	async applyProfile(
		service: ContextService,
		target: ContextTarget,
		scope?: XcTenantScope,
		expectedOrigin?: string,
	): Promise<boolean> {
		const connection = service.resolveTarget(target);
		if (expectedOrigin && connection.apiUrl !== expectedOrigin)
			throw new ContextError("Saved profile endpoint changed. Select the intended profile again.");
		const generation = service.getStatus().activationGeneration;
		const assertCurrent = () => {
			this.#lifetime.signal.throwIfAborted();
			const latest = service.resolveTarget(target);
			if (
				latest.apiUrl !== connection.apiUrl ||
				latest.apiToken !== connection.apiToken ||
				service.getStatus().activationGeneration !== generation
			)
				throw new ContextError("Profile selection changed. Select the intended profile again.");
		};
		return this.#runSelection(async () => {
			if (scope) return this.#selectAndApply(service, target, connection, assertCurrent, false, scope);
			const availability = await checkDelegatedAccess(connection.apiUrl, connection.apiToken, this.#lifetime.signal);
			assertCurrent();
			if (availability.kind !== "available") {
				return this.#selectAndApply(
					service,
					target,
					connection,
					assertCurrent,
					false,
					operating,
					false,
					availability.kind === "error" ? availability.message : undefined,
				);
			}
			const selected = await this.#chooseScope(connection, availability.page, assertCurrent);
			return this.#selectAndApply(service, target, connection, assertCurrent, false, selected, true);
		});
	}

	async #runSelection<T>(select: () => Promise<T>): Promise<T> {
		if (this.#selecting) throw new ContextError("A tenant selection is already in progress.");
		this.#selecting = true;
		try {
			return await select();
		} finally {
			this.#selecting = false;
		}
	}

	async #resolveRoute(connection: XCSHContext, selector: string): Promise<XcTenantScope> {
		const [route, id, ...extra] = selector.split("@");
		const routeName = route.toLowerCase();
		if (extra.length || !isDelegatedTenant({ routeName, tenantId: id ?? "selector" }))
			throw new ContextError(`Usage: ${usage}`);

		const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(TENANT_SELECTION_DEADLINE_MS)]);
		const seen = new Set<string>();
		const matches = new Map<string, DelegatedTenant>();
		let cursor: string | undefined;
		do {
			const page = await discoverManagedTenants(connection.apiUrl, connection.apiToken, routeName, cursor, signal);
			signal.throwIfAborted();
			if (page.kind !== "available")
				throw new ContextError(page.kind === "error" ? page.message : "Managed tenant discovery is unavailable.");
			for (const tenant of page.tenants) {
				if (tenant.routeName === routeName) matches.set(tenant.tenantId, tenant);
			}
			cursor = page.next;
			if (cursor && seen.has(cursor)) throw new ContextError("Managed tenant discovery repeated a page cursor.");
			if (cursor) seen.add(cursor);
		} while (cursor);

		if (matches.size > 1)
			throw new ContextError("The managed tenant route is ambiguous. Use /tenant to choose a scope.");
		const tenant = matches.values().next().value;
		if (id !== undefined && tenant?.tenantId !== id)
			throw new ContextError("The managed tenant route changed. Run /tenant and select it again.");
		if (!tenant) throw new ContextError("No managed tenant matches that route. Use /tenant to search.");
		return { kind: "managed", ...tenant };
	}

	async #chooseScope(
		connection: XCSHContext,
		page: ManagedTenantPage,
		assertCurrent: () => void,
	): Promise<XcTenantScope | undefined> {
		const signal = this.#lifetime.signal;
		let message: string | undefined;
		for (;;) {
			const choice = await this.ctx.showHookCustom<ManagedTenantChoice | undefined>(
				(ui, _theme, _keys, done) =>
					new ManagedTenantPicker(
						`Use ${contextProfileScope(connection)}`,
						(query, cursor, request) =>
							discoverManagedTenants(
								connection.apiUrl,
								connection.apiToken,
								query,
								cursor,
								AbortSignal.any([signal, request]),
							),
						done,
						() => ui.requestRender(),
						() => ui.terminal.rows,
						page,
						message,
					),
				{ overlay: true },
			);
			if (choice !== "manual") return choice;
			const route = await this.ctx.showHookCustom<string | undefined>(
				(ui, _theme, _keys, done) =>
					new ContextInput("Enter exact tenant route", usage, "", false, done, () => ui.terminal.rows),
			);
			assertCurrent();
			if (route === undefined) continue;
			try {
				if (route.trim() === "--operating") return operating;
				const scope = await this.#resolveRoute(connection, route.trim());
				assertCurrent();
				return scope;
			} catch (error) {
				assertCurrent();
				message = error instanceof Error ? error.message : "Could not verify the tenant.";
			}
		}
	}

	async #selectAndApply(
		service: ContextService,
		target: ContextTarget,
		connection: XCSHContext,
		assertCurrent: () => void,
		withinProfile: boolean,
		scope: XcTenantScope | undefined,
		recover = false,
		statusMessage?: string,
	): Promise<boolean> {
		let tenant = scope;
		for (; tenant; ) {
			assertCurrent();
			try {
				const current = activeTenantScope(service);
				if (
					withinProfile &&
					current.kind === tenant.kind &&
					(tenant.kind === "operating" ||
						(current.kind === "managed" &&
							current.tenantId === tenant.tenantId &&
							current.routeName === tenant.routeName))
				) {
					await service.prepareTenantContext(
						target,
						tenant,
						getContextProjectRoot(this.ctx.sessionManager),
						connection.apiUrl,
					);
					assertCurrent();
					this.ctx.showStatus("Already using this tenant.");
				} else {
					await this.ctx.switchTenantContext!({
						target,
						scope: tenant,
						expectedOrigin: connection.apiUrl,
						showOverview: true,
						...(statusMessage ? { statusMessage } : {}),
					});
				}
				return true;
			} catch (error) {
				if (tenant.kind !== "managed" || !recover) throw error;
				assertCurrent();
				this.ctx.showError(error instanceof Error ? error.message : "Unable to apply the managed tenant.");
				const recovery = await this.ctx.showHookCustom<number | undefined>(
					(ui, _theme, _keys, done) =>
						new ContextMenu(
							"Managed tenant unavailable",
							["Search managed tenants", "Retry this tenant"],
							done,
							() => ui.terminal.rows,
						),
				);
				if (recovery === undefined) return false;
				if (recovery === 0) {
					const result = await checkDelegatedAccess(connection.apiUrl, connection.apiToken, this.#lifetime.signal);
					assertCurrent();
					if (result.kind !== "available") throw new ContextError(result.message);
					tenant = await this.#chooseScope(connection, result.page, assertCurrent);
				} else {
					const refreshed = await findManagedTenantById(
						connection.apiUrl,
						connection.apiToken,
						tenant.tenantId,
						this.#lifetime.signal,
					);
					if (refreshed) tenant = { kind: "managed", ...refreshed };
				}
			}
		}
		return false;
	}
}
