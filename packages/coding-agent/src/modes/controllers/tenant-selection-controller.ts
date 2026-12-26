import type { AutocompleteItem } from "@f5-sales-demo/pi-tui";
import { saveVerifiedConnection } from "../../services/context-operations";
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
	type DelegatedTenant,
	discoverManagedTenants,
	findManagedTenantById,
	isDelegatedTenant,
	type ManagedTenantPage,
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

function hasManagedRows(page: ManagedTenantPage): boolean {
	return page.kind === "available" && (page.tenants.length > 0 || page.next !== undefined);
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
	#discoverySequence = 0;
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
		const applied = service.appliedDelegatedConnection;
		if (!applied) return;
		const status = service.getStatus();
		try {
			const connection = service.resolveTarget({ name: applied.name });
			if (
				connection.delegatedAccess &&
				connection.apiUrl === applied.apiUrl &&
				connection.apiToken === applied.apiToken
			)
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
		void this.#discover(profile.connection, "", undefined, signal);
	}

	async #discover(connection: XCSHContext, query: string, cursor: string | undefined, signal: AbortSignal) {
		const profile = this.#appliedProfile();
		const sequence = ++this.#discoverySequence;
		const page = await discoverManagedTenants(connection.apiUrl, connection.apiToken, query, cursor, signal);
		if (
			profile &&
			sameConnection(profile.connection, connection) &&
			page.kind === "available" &&
			!signal.aborted &&
			sequence > this.#availabilitySequence &&
			sameAppliedProfile(profile, this.#appliedProfile())
		) {
			const hadDestinations = sameAppliedProfile(this.#available, profile);
			if (hasManagedRows(page)) {
				this.#available = profile;
				this.#availabilitySequence = sequence;
			} else if (!query && !cursor) {
				this.#available = undefined;
				this.#availabilitySequence = sequence;
			}
			if (hadDestinations !== sameAppliedProfile(this.#available, profile)) this.ctx.ui.requestRender();
		}
		return page;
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
				: await this.#discover(profile.connection, route, undefined, request);
		if (request.aborted || !sameAppliedProfile(profile, this.#appliedProfile())) return null;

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
			const profile = this.#appliedProfile();
			if (!profile) throw new ContextError("Select a saved profile with Delegated Access in /context first.");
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
				await this.#selectAndApply(
					service,
					target,
					connection,
					assertCurrent,
					true,
					selector === "--operating"
						? operating
						: selector
							? await this.#resolveRoute(connection, selector)
							: undefined,
					!selector,
				);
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
		let connection = service.resolveTarget(target);
		if (expectedOrigin && connection.apiUrl !== expectedOrigin)
			throw new ContextError("Saved profile endpoint changed. Select the intended profile again.");
		const generation = service.getStatus().activationGeneration;
		const assertCurrent = () => {
			this.#lifetime.signal.throwIfAborted();
			const latest = service.resolveTarget(target);
			if (
				latest.apiUrl !== connection.apiUrl ||
				latest.apiToken !== connection.apiToken ||
				latest.delegatedAccess !== connection.delegatedAccess ||
				service.getStatus().activationGeneration !== generation
			)
				throw new ContextError("Profile selection changed. Select the intended profile again.");
		};
		return this.#runSelection(async () => {
			let discovered = false;
			let selected = scope;
			if (scope) {
				// Recalled scopes and same-origin key rotations still verify the
				// explicit destination through the tenant handoff below.
				const page = await this.#discover(connection, "", undefined, this.#lifetime.signal);
				discovered = hasManagedRows(page);
			} else {
				selected = await this.#chooseScope(connection, true, assertCurrent, !connection.delegatedAccess, () => {
					discovered = true;
				});
			}
			if (!selected) return false;
			if (selected.kind === "managed" && discovered && !connection.delegatedAccess) {
				assertCurrent();
				const { context, raw } = service.reviewTarget(target);
				await saveVerifiedConnection(service, target, { ...context, delegatedAccess: true }, raw);
				connection = service.resolveTarget(target);
			}
			return this.#selectAndApply(service, target, connection, assertCurrent, false, selected);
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

		const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(15000)]);
		const seen = new Set<string>();
		const matches = new Map<string, DelegatedTenant>();
		let cursor: string | undefined;
		do {
			const page = await this.#discover(connection, routeName, cursor, signal);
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
		skipEmpty: boolean,
		assertCurrent: () => void,
		allowPlain = false,
		onManaged?: () => void,
	): Promise<XcTenantScope | undefined> {
		const signal = this.#lifetime.signal;
		const load = async (query: string, cursor: string | undefined, request: AbortSignal) => {
			const page = await this.#discover(connection, query, cursor, request);
			if (!request.aborted && hasManagedRows(page)) onManaged?.();
			return page;
		};
		const page = await load("", undefined, signal);
		if (signal.aborted) return;
		assertCurrent();
		if (skipEmpty && page.kind === "available" && !hasManagedRows(page)) return operating;
		if (allowPlain && page.kind === "unavailable") return operating;
		let message: string | undefined;
		for (;;) {
			const choice = await this.ctx.showHookCustom<ManagedTenantChoice | undefined>(
				(ui, _theme, _keys, done) =>
					new ManagedTenantPicker(
						`Use ${contextProfileScope(connection)}`,
						(query, cursor, request) => load(query, cursor, AbortSignal.any([signal, request])),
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
		scope?: XcTenantScope,
		recover = true,
	): Promise<boolean> {
		let tenant =
			scope ??
			(connection.delegatedAccess ? await this.#chooseScope(connection, !withinProfile, assertCurrent) : operating);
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
					tenant = await this.#chooseScope(connection, false, assertCurrent);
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
