import type { CreateOutcome } from "@f5-sales-demo/pi-resource-management";
import type { AutocompleteItem } from "@f5-sales-demo/pi-tui";
import { sameTenantSessionBinding, type TenantSessionBinding } from "../../services/tenant-session-binding";
import type { XCSHApiClient } from "../../services/xcsh-api-client";
import { ContextService } from "../../services/xcsh-context";
import {
	applyNamespaceReview,
	BUILTIN_NAMESPACES,
	isNamespaceName,
	NAMESPACE_SUBCOMMANDS,
	type NamespaceInventory,
	type NamespaceWrite,
	parseNamespaceCommand,
	prepareNamespaceReview,
} from "../../services/xcsh-namespace";
import { ContextInput, ContextMenu } from "../components/context-picker";
import { NamespacePicker, type NamespacePickerChoice, type NamespacePickerState } from "../components/namespace-picker";
import { runReviewedAction } from "../components/reviewed-action-dialog";
import { sanitizeStatusText } from "../shared";
import type { InteractiveModeContext } from "../types";

interface NamespaceScope {
	binding: TenantSessionBinding;
	generation?: number;
	sessionId: string;
}

interface ScopedInventory {
	scope: NamespaceScope;
	request: AbortController;
	result: Promise<NamespaceInventory | undefined>;
	inventory?: NamespaceInventory;
	settled: boolean;
}

function nameOptions(inventory?: NamespaceInventory): string[] {
	return [
		...new Set([
			...(inventory?.names ?? []).filter(name => !BUILTIN_NAMESPACES.includes(name)),
			...BUILTIN_NAMESPACES,
		]),
	];
}

export function namespaceGuidance(inventory: NamespaceInventory | undefined, current: string | null) {
	if (!inventory) return "retry";
	if (current && !BUILTIN_NAMESPACES.includes(current) && inventory.names.includes(current)) return;
	return inventory.names.some(name => !BUILTIN_NAMESPACES.includes(name)) ? "select" : "create";
}

export class NamespaceController {
	static #controllers = new WeakMap<InteractiveModeContext, NamespaceController>();

	static for(ctx: InteractiveModeContext): NamespaceController {
		let controller = NamespaceController.#controllers.get(ctx);
		if (!controller) {
			controller = new NamespaceController(ctx);
			NamespaceController.#controllers.set(ctx, controller);
		}
		return controller;
	}

	#load?: ScopedInventory;
	#lifetime = new AbortController();

	private constructor(private readonly ctx: InteractiveModeContext) {}

	dispose(): void {
		this.#lifetime.abort();
		this.#load?.request.abort();
	}

	#scope(): NamespaceScope | undefined {
		if (this.#lifetime.signal.aborted || !ContextService.initialized) return;
		const { activeContextBinding: binding, activationGeneration: generation } = ContextService.instance.getStatus();
		const sessionId = this.ctx.sessionManager?.getSessionId?.();
		if (binding && sessionId) return { binding, generation, sessionId };
	}

	#isCurrent(scope: NamespaceScope): boolean {
		const active = this.#scope();
		return (
			active?.generation === scope.generation &&
			active?.sessionId === scope.sessionId &&
			sameTenantSessionBinding(active?.binding, scope.binding)
		);
	}

	#assertCurrent(scope: NamespaceScope): void {
		if (!this.#isCurrent(scope)) throw new Error("The active tenant or session changed. Run /namespace again.");
	}

	#loadInventory(scope: NamespaceScope, force = false): Promise<NamespaceInventory | undefined> {
		if (!this.#isCurrent(scope)) return Promise.resolve(undefined);
		if (!force && this.#load && this.#isCurrent(this.#load.scope) && this.#load.scope.sessionId === scope.sessionId)
			return this.#load.result;
		this.#load?.request.abort();
		const request = new AbortController();
		const client = ContextService.instance.getActiveApiClient();
		const result = Promise.resolve().then(async () => {
			const inventory = await client?.readNamespaceInventory(request.signal).catch(() => undefined);
			if (request.signal.aborted || !this.#isCurrent(scope) || this.#load?.request !== request) return;
			this.#load.inventory = inventory;
			this.#load.settled = true;
			this.ctx.ui.requestRender();
			return inventory;
		});
		this.#load = { scope, request, result, settled: false };
		return result;
	}

	refresh(): void {
		const scope = this.#scope();
		if (scope) void this.#loadInventory(scope);
		else this.#load?.request.abort();
	}

	get guidance(): ReturnType<typeof namespaceGuidance> {
		if (!this.#load?.settled || !this.#isCurrent(this.#load.scope)) return undefined;
		return namespaceGuidance(this.#load.inventory, ContextService.instance.getStatus().activeContextNamespace);
	}

	async complete(prefix: string, signal?: AbortSignal): Promise<AutocompleteItem[] | null> {
		const scope = this.#scope();
		const argument = prefix.trimStart().toLowerCase();
		const match = /^(use|get|update|delete)\s+([a-z0-9-]*)$/.exec(argument);
		if (!match && !/^[a-z0-9-]*$/.test(argument)) return null;
		const inventory = scope ? await this.#loadInventory(scope) : undefined;
		if (signal?.aborted || (scope && !this.#isCurrent(scope))) return null;
		const startsWith = match?.[2] ?? argument;
		const items: AutocompleteItem[] = match
			? []
			: NAMESPACE_SUBCOMMANDS.filter(sub => sub.name.startsWith(startsWith)).map(sub => ({
					value: sub.name,
					label: sub.name,
					description: sub.description,
					unselectedEnter: "submit-typed",
				}));
		if (!scope) return items.length ? items : null;
		for (const name of nameOptions(inventory)) {
			const builtin = BUILTIN_NAMESPACES.includes(name);
			if (!name.startsWith(startsWith) || (match?.[1] === "delete" && builtin)) continue;
			const verb = match?.[1] ?? (NAMESPACE_SUBCOMMANDS.some(sub => sub.name === name) ? "use" : "");
			items.push({
				value: verb ? `${verb} ${name}` : name,
				label: name,
				description: builtin ? "Built-in namespace" : "Namespace",
				unselectedEnter: "submit-typed",
			});
		}
		return items.length ? items : null;
	}

	async handle(args: string): Promise<void> {
		try {
			const command = parseNamespaceCommand(args);
			const scope = this.#scope();
			const service = ContextService.initialized ? ContextService.instance : undefined;
			const client = service?.getActiveApiClient();
			if (!scope || !service || !client) throw new Error("Choose an F5 XC profile with /context first.");
			switch (command.verb) {
				case "pick":
					await this.#pick(scope, service, client);
					break;
				case "use": {
					const inventory = await this.#loadInventory(scope, true);
					this.#assertCurrent(scope);
					if (inventory?.names.includes(command.name)) {
						await this.#commitSelection(scope, service, command.name);
					} else if (inventory?.names.some(name => name.startsWith(command.name))) {
						await this.#pick(scope, service, client, command.name);
					} else {
						await this.#verifyAndSelect(scope, service, client, command.name);
					}
					break;
				}
				case "list": {
					const inventory = await this.#loadInventory(scope, true);
					this.#assertCurrent(scope);
					if (!inventory) throw new Error("Namespace inventory is unavailable. Retry with /namespace list.");
					const status = service.getStatus();
					const tenant =
						scope.binding.tenant.kind === "managed"
							? (status.activeManagedTenant ?? scope.binding.tenant.tenantId)
							: (status.activeContextTenant ?? scope.binding.origin);
					this.ctx.showStatus(
						[
							`Namespace inventory · tenant ${tenant}`,
							`${inventory.names.length} namespaces visible to the active connection · complete response`,
							...inventory.names.map(name =>
								name === status.activeContextNamespace ? `${name} · selected` : name,
							),
						].join("\n"),
						{ dim: false },
					);
					break;
				}
				case "get": {
					const namespace = await client.readNamespace(command.name);
					this.#assertCurrent(scope);
					this.ctx.showStatus(
						namespace
							? JSON.stringify({ metadata: namespace.metadata, spec: namespace.spec }, null, 2)
							: `Namespace ${command.name} was not found.`,
						{ dim: false },
					);
					break;
				}
				default:
					await this.#review(scope, service, client, command);
			}
		} catch (error) {
			if (!this.#lifetime.signal.aborted)
				this.ctx.showError(error instanceof Error ? error.message : "Namespace operation failed.");
		}
	}

	async #pick(scope: NamespaceScope, service: ContextService, client: XCSHApiClient, query?: string): Promise<void> {
		const refresh = () => void this.#loadInventory(scope, true);
		if (query === undefined) refresh();
		const inventory = () => {
			const load = this.#load;
			if (!load || !this.#isCurrent(scope)) return null;
			return load.settled ? (load.inventory?.names ?? null) : undefined;
		};
		const status = service.getStatus();
		const tenant =
			scope.binding.tenant.kind === "managed"
				? `Managed tenant · ${status.activeManagedTenant ?? scope.binding.tenant.tenantId}`
				: `Operating tenant · ${status.activeContextTenant ?? new URL(scope.binding.origin).host}`;
		let state: NamespacePickerState | undefined;
		let message: string | undefined;
		for (;;) {
			const choice = await this.ctx.showHookCustom<NamespacePickerChoice | undefined>(
				(ui, _theme, _keys, done) => {
					const picker = new NamespacePicker(
						inventory,
						service.getStatus().activeContextNamespace,
						refresh,
						result => {
							state = picker.state;
							done(result);
						},
						() => ui.terminal.rows,
						query,
						state,
						tenant,
						message,
					);
					return picker;
				},
				{ overlay: true },
			);
			if (!choice) return;
			this.#assertCurrent(scope);
			const name =
				choice === "manual"
					? await this.ctx.showHookCustom<string | undefined>(
							(ui, _theme, _keys, done) =>
								new ContextInput(
									"Enter exact namespace name",
									"Verify and apply to this session",
									"",
									false,
									done,
									() => ui.terminal.rows,
								),
						)
					: choice.name;
			if (name === undefined) continue;
			try {
				await this.#verifyAndSelect(scope, service, client, name.trim());
				return;
			} catch (error) {
				this.#assertCurrent(scope);
				message = error instanceof Error ? error.message : "Could not verify the namespace.";
			}
		}
	}

	async #verifyAndSelect(
		scope: NamespaceScope,
		service: ContextService,
		client: XCSHApiClient,
		name: string,
	): Promise<void> {
		this.#assertCurrent(scope);
		if (!isNamespaceName(name)) throw new Error("Enter a valid exact namespace name, such as app-prod.");
		const namespace = await client.readNamespace(name, this.#lifetime.signal).catch(() => {
			this.#assertCurrent(scope);
			throw new Error(`Could not verify namespace ${name}. Check access or refresh the namespace list.`);
		});
		this.#assertCurrent(scope);
		if (!namespace) throw new Error(`Namespace ${name} was not found. Edit the name or refresh the namespace list.`);
		await this.#commitSelection(scope, service, name);
	}

	async #commitSelection(scope: NamespaceScope, service: ContextService, name: string): Promise<void> {
		this.#assertCurrent(scope);
		if (name === service.getStatus().activeContextNamespace && !process.env.XCSH_LIVE_QA_POLICY) return;
		const session = this.ctx.sessionManager;
		service.setNamespace(name);
		this.ctx.statusLine?.invalidate();
		this.ctx.updateEditorTopBorder?.();
		this.ctx.ui.requestRender();
		try {
			await session.ensureOnDisk();
			await session.flush();
		} catch {
			if (this.#isCurrent(scope)) this.ctx.showError(`Selected ${name}, but could not save the session journal.`);
		}
	}

	async #review(
		scope: NamespaceScope,
		service: ContextService,
		client: XCSHApiClient,
		write: NamespaceWrite,
	): Promise<void> {
		const status = service.getStatus();
		const tenant = status.activeContextTenant ?? scope.binding.origin;
		const destination = `${tenant} · ${scope.binding.origin}${scope.binding.tenant.kind === "managed" ? ` · ${scope.binding.tenant.tenantId}` : ""}`;
		const signal = this.#lifetime.signal;
		const assertCurrent = () => this.#assertCurrent(scope);
		const prepare = async () => {
			const target = await prepareNamespaceReview(client, write, assertCurrent, signal);
			return {
				target,
				review: {
					identity: write.name,
					scope: destination,
					revision: target.revision,
					changes:
						write.verb === "delete"
							? [{ field: "Namespace", before: write.name, after: "Deleted with all contents" }]
							: [
									{
										field: "Description",
										before: sanitizeStatusText(target.current?.description || "(empty)"),
										after: sanitizeStatusText(write.description || "(empty)"),
									},
								],
					consequence:
						write.verb === "delete"
							? "Cascade deletion permanently removes this namespace and the objects configured in it."
							: `Applies the reviewed change to ${tenant}.`,
				},
			};
		};
		const prepared = await prepare();
		if (write.verb === "create" && prepared.target.current) {
			this.ctx.showStatus(`Namespace ${write.name} already exists. No create request was sent.`, { dim: false });
			return;
		}
		let createOutcome: CreateOutcome | undefined;
		let verified: NamespaceInventory | undefined;
		const outcome = await runReviewedAction(this.ctx, `${write.verb} namespace`, {
			review: prepared.review,
			resolve: async () => {
				const refreshed = await prepare();
				return write.verb === "create" && refreshed.target.current
					? { ...refreshed, review: prepared.review }
					: refreshed;
			},
			execute: async ({ revision }) => {
				const applied = await applyNamespaceReview(client, write, revision, assertCurrent, signal);
				const { confirmed, confirmation, inventory, httpStatus } = applied;
				createOutcome = "createOutcome" in applied ? applied.createOutcome : undefined;
				verified = inventory;
				if (createOutcome) {
					if (!confirmed) throw new Error(confirmation);
					return;
				}
				await this.#loadInventory(scope, true);
				this.#assertCurrent(scope);
				const result =
					httpStatus === undefined ? "Write acknowledgement unavailable" : `Write returned HTTP ${httpStatus}`;
				if (!confirmed) throw new Error(`${result}. ${confirmation}.`);
				if (httpStatus === undefined || httpStatus >= 500 || httpStatus === 408)
					this.ctx.showStatus(`${result}. ${confirmation}.`, { dim: false });
			},
		});
		if (outcome === "busy") {
			this.ctx.showStatus("Another reviewed action is already open.");
			return;
		}
		if ((outcome !== "succeeded" && outcome !== "unresolved") || !this.#isCurrent(scope)) return;
		if (
			write.verb === "delete" &&
			verified &&
			!verified.names.includes(write.name) &&
			service.getStatus().activeContextNamespace === write.name
		) {
			await this.#commitSelection(scope, service, "default");
			if (!this.#isCurrent(scope)) return;
			this.ctx.showStatus(
				`Namespace ${write.name} was deleted. Using default. Run /namespace to choose a replacement.`,
				{ dim: false },
			);
			return;
		}
		if (outcome !== "succeeded") return;
		if (createOutcome?.outcome === "duplicate") {
			this.ctx.showStatus(
				`Namespace ${write.name} already exists.${createOutcome.attempted ? " A named read confirmed it after the create conflict." : " No create request was sent."}`,
				{ dim: false },
			);
			return;
		}
		if (createOutcome?.outcome === "created") {
			await this.#loadInventory(scope, true);
			if (!this.#isCurrent(scope)) return;
		}
		this.ctx.showStatus(
			`Namespace ${write.name} ${write.verb === "delete" ? "deleted" : write.verb === "create" ? "created" : "updated"} and verified.${createOutcome?.warnings?.length ? ` Warning: ${createOutcome.warnings.join(" ")}` : ""}`,
			{ dim: false },
		);
		if (write.verb === "create") {
			const selected = await this.ctx.showHookCustom<number | undefined>(
				(ui, _theme, _keys, done) =>
					new ContextMenu(write.name, ["Keep current namespace", "Use namespace"], done, () => ui.terminal.rows),
				{ overlay: true },
			);
			if (selected === 1) await this.#verifyAndSelect(scope, service, client, write.name);
		}
	}
}
