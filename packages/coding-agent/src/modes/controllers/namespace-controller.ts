import { createHash } from "node:crypto";
import type { AutocompleteItem } from "@f5-sales-demo/pi-tui";
import { sameTenantSessionBinding, type TenantSessionBinding } from "../../services/tenant-session-binding";
import type { XCSHApiClient } from "../../services/xcsh-api-client";
import { ContextService } from "../../services/xcsh-context";
import {
	BUILTIN_NAMESPACES,
	isNamespaceName,
	NAMESPACE_SUBCOMMANDS,
	type NamespaceInventory,
	type NamespaceObject,
	type NamespaceWrite,
	namespaceWritePayload,
	parseNamespaceCommand,
} from "../../services/xcsh-namespace";
import { ContextInput, ContextMenu } from "../components/context-picker";
import { NamespacePicker, type NamespacePickerChoice } from "../components/namespace-picker";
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
					await this.#pick(scope, service);
					break;
				case "use":
					await this.#select(
						scope,
						service,
						command.name,
						this.#load && this.#isCurrent(this.#load.scope) ? this.#load.inventory : undefined,
					);
					break;
				case "list": {
					const inventory = await this.#loadInventory(scope, true);
					this.#assertCurrent(scope);
					if (!inventory) throw new Error("Namespace inventory is unavailable. Retry with /namespace list.");
					const status = service.getStatus();
					const tenant = status.activeContextTenant ?? scope.binding.origin;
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

	async #pick(scope: NamespaceScope, service: ContextService): Promise<void> {
		let inventory = await this.#loadInventory(scope, true);
		for (;;) {
			this.#assertCurrent(scope);
			const current = service.getStatus().activeContextNamespace;
			const choice = await this.ctx.showHookCustom<NamespacePickerChoice | undefined>(
				(ui, _theme, _keys, done) =>
					new NamespacePicker(nameOptions(inventory), current, !!inventory, done, () => ui.terminal.rows),
				{ overlay: true },
			);
			if (!choice) return;
			this.#assertCurrent(scope);
			if (choice === "retry") {
				inventory = await this.#loadInventory(scope, true);
				continue;
			}
			const name =
				choice === "manual"
					? await this.ctx.showHookCustom<string | undefined>(
							(ui, _theme, _keys, done) =>
								new ContextInput(
									"Session namespace",
									"Applies to future turns in this session",
									current ?? "default",
									false,
									done,
									() => ui.terminal.rows,
								),
						)
					: choice.name;
			if (name) await this.#select(scope, service, name, inventory);
			return;
		}
	}

	async #select(
		scope: NamespaceScope,
		service: ContextService,
		name: string,
		inventory?: NamespaceInventory,
	): Promise<void> {
		this.#assertCurrent(scope);
		if (!isNamespaceName(name)) throw new Error("Enter a valid namespace name, such as app-prod.");
		const changed = name !== service.getStatus().activeContextNamespace;
		service.setNamespace(name);
		if (changed) await this.ctx.sessionManager.ensureOnDisk();
		if (!this.#isCurrent(scope)) return;
		this.ctx.statusLine?.invalidate();
		this.ctx.updateEditorTopBorder?.();
		this.ctx.ui.requestRender();
		if (!inventory?.names.includes(name))
			this.ctx.showStatus(`Selected ${name}. The tenant inventory did not verify this name.`, { dim: false });
	}

	/** Cascade deletion can be accepted before the read APIs converge. Retry only reads. */
	async #verifyWrite(
		scope: NamespaceScope,
		client: XCSHApiClient,
		write: NamespaceWrite,
		before: NamespaceObject | undefined,
		tenantId: string | undefined,
		denied: boolean,
	): Promise<{ confirmed: boolean; confirmation: string; inventory?: NamespaceInventory }> {
		const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(12_000)]);
		let confirmation = "A fresh read could not verify the outcome";
		let inventory: NamespaceInventory | undefined;
		for (const delay of denied ? [0] : [0, 250, 750, 1_500, 2_500, 3_000]) {
			if (delay) await Bun.sleep(delay);
			this.#assertCurrent(scope);
			if (signal.aborted) break;
			try {
				const [list, actual] = await Promise.all([
					client.readNamespaceInventory(signal),
					client.readNamespace(write.name, signal, tenantId),
				]);
				if ((tenantId && list.tenantId !== tenantId) || list.names.includes(write.name) !== Boolean(actual))
					continue;
				inventory = list;
				if (!actual) {
					confirmation = "A fresh read confirms the namespace is absent";
					if (write.verb === "delete") return { confirmed: true, confirmation, inventory };
				} else if (before?.uid && actual.uid !== before.uid) {
					confirmation = "A fresh read found a different namespace at that name";
					break;
				} else if (write.verb === "delete") {
					confirmation = "A fresh read confirms the namespace is still present";
				} else if (actual.description === (write.description ?? "")) {
					confirmation = "A fresh read confirms the requested namespace state";
					return { confirmed: true, confirmation, inventory };
				} else {
					confirmation = "A fresh read found the namespace with a different description";
				}
			} catch {
				// A new approval always starts with its own fresh, scope-qualified read.
			}
		}
		return { confirmed: false, confirmation, inventory };
	}

	async #review(
		scope: NamespaceScope,
		service: ContextService,
		client: XCSHApiClient,
		write: NamespaceWrite,
	): Promise<void> {
		if (BUILTIN_NAMESPACES.includes(write.name) && write.verb !== "update")
			throw new Error(`${write.name} is a built-in namespace and cannot be created or deleted.`);
		const status = service.getStatus();
		const tenant = status.activeContextTenant ?? scope.binding.origin;
		const destination = `${tenant} · ${scope.binding.origin}${scope.binding.tenant.kind === "managed" ? ` · ${scope.binding.tenant.tenantId}` : ""}`;
		const signal = this.#lifetime.signal;
		const prepare = async () => {
			this.#assertCurrent(scope);
			const inventory = await client.readNamespaceInventory(signal);
			const current = await client.readNamespace(write.name, signal, inventory.tenantId);
			this.#assertCurrent(scope);
			if (inventory.names.includes(write.name) !== Boolean(current))
				throw new Error("Namespace inventory and object read disagree. Refresh before proceeding.");
			if (write.verb === "create" && current)
				throw new Error("That namespace already exists. Use /namespace get or /namespace use.");
			if (write.verb !== "create" && !current) throw new Error("That namespace is absent from the active tenant.");
			const payload = namespaceWritePayload(write, current);
			return {
				target: { current, payload, tenantId: inventory.tenantId },
				review: {
					identity: write.name,
					scope: destination,
					revision: createHash("sha256")
						.update(JSON.stringify({ tenantId: inventory.tenantId, current, payload }))
						.digest("hex"),
					changes:
						write.verb === "delete"
							? [{ field: "Namespace", before: write.name, after: "Deleted with all contents" }]
							: [
									{
										field: "Description",
										before: sanitizeStatusText(current?.description || "(empty)"),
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
		let verified: NamespaceInventory | undefined;
		const outcome = await runReviewedAction(this.ctx, `${write.verb} namespace`, {
			review: prepared.review,
			resolve: prepare,
			execute: async ({ current, payload, tenantId }) => {
				this.#assertCurrent(scope);
				const httpStatus = await client.writeNamespace(write, payload, signal).catch(() => undefined);
				const denied = httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408;
				const { confirmed, confirmation, inventory } = await this.#verifyWrite(
					scope,
					client,
					write,
					current,
					tenantId,
					denied,
				);
				verified = inventory;
				await this.#loadInventory(scope, true);
				this.#assertCurrent(scope);
				const result =
					httpStatus === undefined ? "Write acknowledgement unavailable" : `Write returned HTTP ${httpStatus}`;
				if (!confirmed || denied) throw new Error(`${result}. ${confirmation}.`);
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
			await this.#select(scope, service, "default", verified);
			this.ctx.showStatus(
				`Namespace ${write.name} was deleted. Using default. Run /namespace to choose a replacement.`,
				{ dim: false },
			);
			return;
		}
		if (outcome !== "succeeded") return;
		this.ctx.showStatus(
			`Namespace ${write.name} ${write.verb === "delete" ? "deleted" : write.verb === "create" ? "created" : "updated"} and verified.`,
			{ dim: false },
		);
		if (write.verb === "create") {
			const selected = await this.ctx.showHookCustom<number | undefined>(
				(ui, _theme, _keys, done) =>
					new ContextMenu(write.name, ["Keep current namespace", "Use namespace"], done, () => ui.terminal.rows),
				{ overlay: true },
			);
			if (selected === 1) await this.#select(scope, service, write.name, verified);
		}
	}
}
