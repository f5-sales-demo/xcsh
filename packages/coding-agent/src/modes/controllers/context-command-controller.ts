import { createHash } from "node:crypto";
import { isContextId, t } from "@f5-sales-demo/pi-utils";
import {
	type ContextOperation,
	executeContextOperation,
	parseSlashEnvAssignments,
	parseSlashEnvKeys,
	readContextImport,
	saveVerifiedConnection,
} from "../../services/context-operations";
import { getContextProjectRoot, suggestHistoricalContext } from "../../services/directory-context";
import { recentTenantSelections, rememberTenantSelection } from "../../services/tenant-session";
import type { XcTenantScope } from "../../services/tenant-session-binding";
import type { ContextTarget, XCSHContext } from "../../services/xcsh-context";
import {
	ContextError,
	ContextService,
	contextProfileScope,
	contextScope,
	contextSelectionCommands,
	profileDirectoryWarnings,
} from "../../services/xcsh-context";
import { discoverManagedTenants, findManagedTenantById } from "../../services/xcsh-delegated-access";
import { isSensitiveEnvKey } from "../../services/xcsh-env";
import { SessionManager } from "../../session/session-manager";
import { ContextAddWizard, validationFailureMessage } from "../components/context-add-wizard";
import {
	ContextInput,
	ContextMenu,
	ContextPicker,
	type ContextPickerChoice,
	contextActionsKey,
} from "../components/context-picker";
import { ManagedTenantPicker } from "../components/managed-tenant-picker";
import { runReviewedAction } from "../components/reviewed-action-dialog";
import { ReportDetailsComponent } from "../components/selector-frame";
import type { InteractiveModeContext } from "../types";

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function contextSummary(context: XCSHContext | undefined): string {
	if (!context) return "Absent";
	return `${context.apiUrl}${context.delegatedTenant ? ` → ${context.delegatedTenant.routeName}` : ""} · credential masked`;
}

export class ContextCommandController {
	#ctx: InteractiveModeContext;
	#pickerActive = false;
	#draftActivated = false;

	constructor(ctx: InteractiveModeContext) {
		this.#ctx = ctx;
	}

	#launchProject(): string {
		return getContextProjectRoot(this.#ctx.sessionManager);
	}

	#activeScope(service: ContextService): XcTenantScope {
		const status = service.getStatus();
		const tenant = status.activeContextBinding?.tenant;
		return tenant?.kind === "managed" && status.activeManagedTenant
			? { kind: "managed", tenantId: tenant.tenantId, routeName: status.activeManagedTenant }
			: { kind: "operating" };
	}

	async handleTenantResume(): Promise<void> {
		const service = ContextService.instance;
		const target = service.activeTarget;
		const apply = this.#ctx.switchTenantContext;
		if (!target || !apply) return;
		const sessions = await this.#ctx.sessionManager.listTenantWorkspaceSessions();
		const index = await this.#menu("Resume tenant session", [
			"New session",
			...sessions.map(session => session.name.replace(/[\p{Cc}]/gu, " ").slice(0, 100)),
		]);
		if (index === undefined) return;
		try {
			await apply({
				target,
				scope: this.#activeScope(service),
				expectedOrigin: service.getStatus().activeContextBinding?.origin,
				resume: false,
				sessionFile: index > 0 ? sessions[index - 1]?.path : undefined,
			});
		} catch (error) {
			this.#ctx.showError(error instanceof Error ? error.message : "Unable to resume the tenant session.");
		}
	}

	async handleGuidedSetup(returnToDashboard = false): Promise<void> {
		const service = await ContextService.getOrInit();
		if (!service.getStatus().activeContextName) {
			const listing = service.inspectChoices();
			if (listing.choices.length || listing.unreadable) {
				if (returnToDashboard || listing.unreadable || listing.choices.some(choice => choice.error))
					return this.#picker();
				this.#ctx.showStatus(
					[
						"Choose a saved profile",
						...contextSelectionCommands(listing).map(({ value }) => `  /context activate ${value}`),
						"",
						"Create an XC tenant authentication profile",
						"  /context wizard",
					].join("\n"),
				);
				return;
			}
		}
		if (returnToDashboard) await this.#handleWizard();
		else void this.#handleWizard();
	}

	async handle(command: { name: string; args: string; text: string }): Promise<void> {
		const tokens = command.args.trim().split(/\s+/);
		const sub = tokens[0]?.toLowerCase();
		const cwd = this.#launchProject();
		if (sub === "list") {
			const { handleContextCommand } = await import("../../services/xcsh-context-command");
			return handleContextCommand(command, this.#ctx, cwd);
		}
		const service = await ContextService.getOrInit();
		if (!sub || (sub === "activate" && !tokens[1])) return this.#picker();
		if (sub === "-" && tokens.length === 1) return this.#activate(undefined, true);
		const readSelector = () => {
			const [, selector] = tokens;
			if (!selector || tokens.length !== 2) throw new ContextError(`Usage: /context ${sub} SELECTOR`);
			return selector;
		};
		const select = () => service.selectTarget(readSelector());
		try {
			if (sub === "namespace") throw new ContextError("Use /namespace [NAME] to select the session namespace.");
			if (sub === "create" || sub === "wizard") {
				if (tokens.length !== 1)
					throw new ContextError("Use /context create for the wizard or xcsh context create URL --token-stdin.");
				void this.#handleWizard();
				return;
			}
			if (sub === "activate") {
				const selector = readSelector();
				if (selector === "-") return this.#activate(undefined, true);
				const profile = service.selectProfile(selector);
				return this.#activate({ name: profile.name }, false, true, undefined, profile.apiUrl);
			}
			if (sub === "edit") {
				void this.#edit(tokens[1] ? select() : undefined).catch(error => this.#ctx.showError(String(error)));
				return;
			}
			if ((sub === "show" || sub === "validate") && tokens[1]) {
				const { handleContextCommand } = await import("../../services/xcsh-context-command");
				const target = select();
				return this.#runReportCommand(command, (input, ctx) => handleContextCommand(input, ctx, cwd, target));
			}
			if (sub === "delete") {
				const index = tokens.indexOf("--confirm");
				if (index !== -1) tokens.splice(index, 1);
				return await this.#guided("delete", [], tokens[1] ? select() : undefined);
			}
			if (sub === "import" && tokens.length > 1)
				return await this.#reviewImport(command.args.trim().replace(/^\S+\s*/, ""));
			if (["validate", "import", "export", "env"].includes(sub) && tokens.length === 1) return this.#guided(sub);
			if (sub === "env") {
				const action = tokens[1]?.toLowerCase();
				if (action === "set" || action === "unset") {
					const values = tokens.slice(2);
					if (!values.length) return this.#guided(action);
					const change =
						action === "set"
							? { env: parseSlashEnvAssignments(values.join(" ")) }
							: { unset: parseSlashEnvKeys(values.join(" ")) };
					if (Object.keys(change.env ?? {}).length === 0 && !change.unset?.length)
						throw new ContextError(t(action === "set" ? "context.env.set.usage" : "context.env.unset.usage"));
					if (!service.activeTarget) throw new ContextError(t("context.env.noActive"));
					return await this.#reviewOperation(() => {
						const target = service.activeTarget;
						if (!target) return undefined;
						return {
							action: "env",
							target,
							...change,
						};
					});
				}
			}
		} catch (error) {
			this.#ctx.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		const { handleContextCommand } = await import("../../services/xcsh-context-command");
		await this.#runReportCommand(command, (input, ctx) => handleContextCommand(input, ctx, cwd));
	}

	async #input(title: string, detail = "", value = "", masked = false): Promise<string | undefined> {
		return this.#ctx.showHookCustom<string | undefined>(
			(ui, _theme, _keys, done) => new ContextInput(title, detail, value, masked, done, () => ui.terminal.rows),
		);
	}
	async #menu(title: string, labels: string[]): Promise<number | undefined> {
		return this.#ctx.showHookCustom<number | undefined>(
			(ui, _theme, _keys, done) => new ContextMenu(title, labels, done, () => ui.terminal.rows),
		);
	}
	async #chooseTarget(): Promise<ContextTarget | undefined> {
		const service = await ContextService.getOrInit();
		const listing = service.inspectChoices();
		for (const message of profileDirectoryWarnings(listing)) this.#ctx.showStatus(message);
		const choices = contextSelectionCommands(listing);
		if (!choices.length) return undefined;
		const index = await this.#menu(
			"Choose a profile",
			choices.map(
				({ scope, context, needsId, idPrefix }) => `${scope} · ${context.apiUrl}${needsId ? ` · ${idPrefix}` : ""}`,
			),
		);
		return index === undefined ? undefined : choices[index]?.target;
	}
	async #picker(): Promise<void> {
		if (this.#pickerActive) return;
		this.#pickerActive = true;
		try {
			const manager = this.#ctx.sessionManager;
			const settings = this.#ctx.session?.settings;
			const cwd = this.#launchProject();
			const service = await ContextService.getOrInit();
			const recent = settings ? recentTenantSelections(cwd, settings.getAgentDir()) : [];
			const history =
				manager?.isPersisted?.() && !recent.length
					? SessionManager.findLatestContextChange(
							cwd,
							[manager.getSessionDir(), SessionManager.getDefaultSessionDir(cwd, settings?.getAgentDir())],
							manager.getSessionFile(),
						).catch(() => undefined)
					: undefined;
			let state: import("../components/context-picker").ContextPickerState | undefined;
			for (;;) {
				const listing = service.inspectChoices();
				const choices: ContextPickerChoice[] = [...listing.choices];
				if (this.#ctx.switchTenantContext && settings) {
					for (const record of recent) {
						const index = listing.choices.findIndex(
							choice => choice.target.name === record.target.name && choice.context?.apiUrl === record.origin,
						);
						const base = choices[index];
						if (!base) continue;
						if (record.scope.kind === "operating") choices[index] = { ...base, earlierSession: true };
						else if (base.context?.delegatedAccess) choices.push({ ...base, scope: record.scope });
					}
				}
				const result = await this.#ctx.showHookCustom<
					import("../components/context-picker").ContextPickerResult | undefined
				>(
					(ui, _theme, _keys, done) => {
						let open = true;
						const picker = new ContextPicker(
							choices,
							service.activeTarget,
							result => {
								open = false;
								state = picker.state;
								done(result);
							},
							() => ui.terminal.rows,
							state,
							profileDirectoryWarnings(listing),
							this.#activeScope(service).kind === "managed"
								? (service.getStatus().activeContextBinding?.tenant as { tenantId?: string })?.tenantId
								: undefined,
						);
						void history?.then(entry => {
							if (!open) return;
							picker.setSuggestedTarget(suggestHistoricalContext(entry, choices));
							ui.requestRender();
						});
						return picker;
					},
					{ overlay: true },
				);
				if (!result) return;
				if (result.action === "activate") {
					await this.#activate(result.target, false, true, result.scope, result.origin);
					if (this.#ctx.switchTenantContext && !this.#draftActivated) continue;
					return;
				}
				if (result.action === "create") {
					await this.#handleWizard();
					if (this.#draftActivated) return;
					continue;
				}
				if (result.action === "manage") {
					await this.#manage();
					continue;
				}
				if (result.action === "actions") {
					await this.#actions(result.target);
					if (this.#draftActivated) return;
				}
			}
		} finally {
			this.#pickerActive = false;
		}
	}
	async #activate(
		target?: ContextTarget,
		previous = false,
		reportOnly = true,
		scope?: XcTenantScope,
		expectedOrigin?: string,
	): Promise<void> {
		try {
			const manager = this.#ctx.sessionManager;
			const cwd = this.#launchProject();
			const service = await ContextService.getOrInit();
			const apply = this.#ctx.switchTenantContext;
			if (apply) {
				this.#draftActivated = false;
				const recalled = previous ? service.previousTenantSelection() : undefined;
				const selected = recalled?.target ?? target;
				if (!selected) throw new ContextError("No previous context. Select a connection first.");
				const connection = service.resolveTarget(selected);
				const origin = recalled?.expectedOrigin ?? expectedOrigin ?? connection.apiUrl;
				if (connection.apiUrl !== origin)
					throw new ContextError("Saved profile endpoint changed. Select the intended profile again.");
				let tenant = recalled?.scope ?? scope;
				if (!tenant)
					tenant = connection.delegatedAccess ? await this.#chooseTenantScope(connection) : { kind: "operating" };
				if (!tenant) return;
				for (;;) {
					try {
						await apply({ target: selected, scope: tenant, expectedOrigin: origin });
						this.#draftActivated = true;
						return;
					} catch (error) {
						if (tenant.kind !== "managed") throw error;
						this.#ctx.showError(error instanceof Error ? error.message : "Unable to apply the managed tenant.");
						const recovery = await this.#menu("Managed tenant unavailable", [
							"Search managed tenants",
							"Retry this tenant",
						]);
						if (recovery === undefined) return;
						if (recovery === 0) {
							tenant = await this.#chooseTenantScope(connection);
							if (!tenant) return;
						} else {
							const refreshed = await findManagedTenantById(
								connection.apiUrl,
								connection.apiToken,
								tenant.tenantId,
							);
							if (refreshed) tenant = { kind: "managed", ...refreshed };
						}
					}
				}
			}
			const oldTarget = service.activeTarget;
			const oldStatus = service.getStatus();
			const namespace =
				target &&
				oldTarget?.name === target.name &&
				service.resolveTarget(target).apiUrl === oldStatus.activeContextUrl
					? oldStatus.activeContextNamespace
					: undefined;
			const context = previous
				? await service.activatePrevious(cwd)
				: await service.activate(
						target!,
						{ expectedOrigin, scope, ...(namespace ? { restore: { namespace } } : {}) },
						cwd,
					);
			const active = service.activeTarget;
			if (active && manager?.isPersisted?.()) {
				try {
					const agentDir = this.#ctx.session?.settings?.getAgentDir();
					if (agentDir)
						rememberTenantSelection(cwd, agentDir, {
							target: active,
							origin: context.apiUrl,
							scope: this.#activeScope(service),
						});
				} catch {
					this.#ctx.showStatus("Profile applied for this session. Could not remember it for this directory.");
				}
			}
			if (context.delegatedTenant) this.#ctx.showStatus(`Applied ${contextScope(context)}`);
			const generation = service.getStatus().activationGeneration;
			const currentWork = this.#ctx.session?.currentWorkContextName;
			const currentScope = this.#ctx.session?.currentWorkContextScope;
			if (currentWork !== context.name && currentScope)
				this.#ctx.showStatus(`Current work: ${currentScope} · Next turn: ${contextScope(context)}`);
			this.#ctx.statusLine?.invalidate();
			this.#ctx.updateEditorTopBorder?.();
			this.#invalidateIntegrations();
			void service.validateToken({ timeoutMs: 5000 }).then(result => {
				if (service.getStatus().activationGeneration !== generation) return;
				if (result.status !== "connected") {
					this.#ctx.showStatus(
						`${validationFailureMessage(result.failureReason)}\nOpen the picker and press ${contextActionsKey()} for profile actions.\n/context`,
						{ dim: false },
					);
				}
				this.#ctx.statusLine?.invalidate();
				this.#ctx.updateEditorTopBorder?.();
				this.#ctx.ui.requestRender();
			});
		} catch (error) {
			if (!reportOnly) throw error;
			this.#ctx.showError(error instanceof Error ? error.message : "Selection failed");
		}
	}
	async #chooseTenantScope(connection: XCSHContext): Promise<XcTenantScope | undefined> {
		return this.#ctx.showHookCustom<XcTenantScope | undefined>(
			(ui, _theme, _keys, done) =>
				new ManagedTenantPicker(
					`Use ${contextProfileScope(connection)}`,
					(query, cursor, signal) =>
						discoverManagedTenants(connection.apiUrl, connection.apiToken, query, cursor, signal),
					done,
					() => ui.requestRender(),
					() => ui.terminal.rows,
				),
		);
	}

	async #actions(target: ContextTarget): Promise<void> {
		const service = await ContextService.getOrInit();
		const label = `${contextProfileScope(service.resolveTarget(target))} · ${target.name}`;
		const index = await this.#menu(label, ["Details", "Validate", "Edit", "Delete", "Environment"]);
		if (index === undefined) return;
		if (index === 0 || index === 1) {
			const result = await executeContextOperation(service, { action: index === 0 ? "show" : "validate", target });
			await this.#ctx.showHookCustom<void>(
				(ui, _theme, _keys, done) =>
					new ReportDetailsComponent(
						index === 0 ? "Profile details" : "Connection result",
						label,
						JSON.stringify(result, null, 2),
						() => done(),
						() => ui.terminal.rows,
					),
			);
		} else if (index === 2) await this.#edit(target);
		else await this.#guided(["", "", "", "delete", "env"][index], [], target);
	}
	async #manage(): Promise<void> {
		const labels = ["Create context", "Edit", "Delete", "Environment", "Import bundle", "Export bundle"];
		const index = await this.#menu("Manage profiles", labels);
		if (index === 0) return this.#handleWizard();
		if (index === 1) return this.#edit();
		if (index !== undefined) await this.#guided(["", "", "delete", "env", "import", "export"][index]);
	}
	async #reviewOperation(operation: ContextOperation | (() => ContextOperation | undefined)): Promise<void> {
		const service = await ContextService.getOrInit();
		const prepare = async () => {
			const op = typeof operation === "function" ? operation() : operation;
			if (!op) return undefined;
			const contexts = op.action === "import" ? await service.listContexts() : undefined;
			const current = op.action === "env" && op.target ? service.resolveTarget(op.target) : undefined;
			const raw = op.target ? service.reviewTarget(op.target).raw : null;
			return {
				target: op,
				review: {
					identity: `context:${op.target?.name ?? op.action}`,
					scope: "Saved profiles",
					revision: digest({ raw, current, op, contexts }),
					changes: [
						...(op.action === "delete" && op.target
							? [
									{
										field: "Profile",
										before: contextSummary(service.resolveTarget(op.target)),
										after: "Permanently removed",
									},
								]
							: [{ field: "Operation", before: "Saved configuration", after: op.action }]),
						...Object.entries(op.env ?? {}).map(([key, value]) => ({
							field: key,
							before: "Saved value",
							after:
								isSensitiveEnvKey(key) || current?.sensitiveKeys?.includes(key) ? "Masked replacement" : value,
						})),
						...(op.unset ?? []).map(key => ({ field: key, before: "Saved value", after: "Removed" })),
						...(op.action === "import" ? this.#importChanges(op.bundle, contexts ?? [], op.overwrite) : []),
					],
					consequence: "Applies the reviewed change to the saved profile store.",
				},
			};
		};
		const prepared = await prepare();
		if (!prepared) return;
		const outcome = await runReviewedAction(this.#ctx, "context change", {
			review: prepared.review,
			resolve: prepare,
			execute: async operation => {
				const result = await executeContextOperation(service, operation);
				if (result && typeof result === "object" && "status" in result && result.status !== "connected")
					throw new Error("Credential validation failed; saved configuration is unchanged.");
				if ("imported" in result) {
					this.#ctx.showStatus(
						`Imported ${result.imported.length}, replaced ${result.overwritten.length}, skipped ${result.skipped.length}.`,
					);
				} else {
					const label =
						"selector" in result && result.selector ? result.selector.split("@", 1)[0] : operation.action;
					this.#ctx.showStatus(`Saved ${label}`);
				}
			},
		});
		if (outcome === "succeeded") {
			this.#invalidateIntegrations();
			this.#ctx.statusLine?.invalidate();
			this.#ctx.updateEditorTopBorder?.();
			this.#ctx.ui.requestRender();
		} else if (outcome === "busy") this.#ctx.showStatus("Another reviewed action is already open.");
		else if (outcome === "unresolved")
			this.#ctx.showError("The context change remains unresolved. Reopen /context to review and retry it.");
	}

	#importChanges(bundle: unknown, saved: XCSHContext[], overwrite?: boolean) {
		const records = (bundle as { contexts?: unknown } | null)?.contexts;
		const ids = Array.isArray(records)
			? records.map((record: { id?: unknown } | null) => record?.id).filter(isContextId)
			: [];
		return [
			{
				field: "Bundle",
				before: "Saved profiles",
				after: overwrite ? "Import with replacement" : "Import new records",
			},
			...ids.map(id => ({
				field: `Context ${id}`,
				before: contextSummary(saved.find(context => context.name === id)),
				after: overwrite ? "Save imported record" : "Add if absent",
			})),
		];
	}

	async #reviewImport(source: string): Promise<void> {
		await this.#reviewOperation(() => {
			const imported = readContextImport(source);
			if (!imported) throw new ContextError(t("context.import.usage"));
			return { action: "import", ...imported };
		});
	}

	async handleNamespace(args: string): Promise<void> {
		const service = await ContextService.getOrInit();
		const status = service.getStatus();
		if (!status.activeContextName) {
			this.#ctx.showStatus("No active context. Run `/context activate SELECTOR` to select one.", { dim: false });
			return;
		}
		let value = args.trim();
		if (!value) {
			const namespaces = service.getCachedNamespaces();
			const index = await this.#menu("Session namespace", [...namespaces, "Enter namespace"]);
			if (index === undefined) return;
			value =
				index < namespaces.length
					? namespaces[index]!
					: ((await this.#input(
							"Session namespace",
							"Applies to future turns in this session",
							status.activeContextNamespace ?? "default",
						)) ?? "");
		}
		if (!value) return;
		if (service.getStatus().activationGeneration !== status.activationGeneration) {
			this.#ctx.showStatus("The active context changed. Run /namespace again.", { dim: false });
			return;
		}
		if (this.#selectNamespace(service, value) && value !== status.activeContextNamespace) {
			await this.#ctx.sessionManager?.ensureOnDisk?.();
		}
	}

	#selectNamespace(service: ContextService, value: string): boolean {
		try {
			service.setNamespace(value);
		} catch (error) {
			if (!(error instanceof ContextError)) throw error;
			this.#ctx.showStatus(error.message, { dim: false });
			return false;
		}
		this.#ctx.statusLine?.invalidate();
		this.#ctx.updateEditorTopBorder?.();
		this.#ctx.ui.requestRender();
		return true;
	}
	async #guided(sub: string, args: string[] = [], selected?: ContextTarget): Promise<void> {
		const service = await ContextService.getOrInit();
		if (sub === "import") {
			const source = args[0] ?? (await this.#input("Import bundle", "Enter a file path or complete bundle JSON"));
			if (!source) return;
			try {
				await this.#reviewImport(source);
			} catch (error) {
				this.#ctx.showError(error instanceof Error ? error.message : "Unable to import contexts.");
			}
			return;
		}
		if (sub === "export") {
			const target = selected ?? (await this.#chooseTarget());
			if (!target) return;
			const result = await executeContextOperation(service, { action: "export", target });
			this.#ctx.showStatus(JSON.stringify(result, null, 2));
			return;
		}

		const target = selected ?? (await this.#chooseTarget());
		if (!target) return;
		if (sub === "validate") {
			const result = await executeContextOperation(service, { action: "validate", target });
			this.#ctx.showStatus(JSON.stringify(result, null, 2));
			return;
		}
		if (sub === "delete") {
			const active = service.activeTarget;
			if (active?.name === target.name) throw new ContextError("Cannot delete the active context. Switch first.");
			return this.#reviewOperation({ action: "delete", target, confirm: true });
		}
		const action =
			sub === "unset"
				? 1
				: sub === "set"
					? 0
					: await this.#menu("Environment", ["Set variable", "Remove variable", "View variables"]);
		if (action === undefined) return;
		if (action === 2) {
			const result = await executeContextOperation(service, { action: "env", target });
			this.#ctx.showStatus(JSON.stringify(result, null, 2));
			return;
		}
		const key = await this.#input("Environment variable", "Non-reserved environment key");
		if (!key) return;
		if (action === 1) return this.#reviewOperation({ action: "env", target, unset: [key] });
		const value = await this.#input(`Value for ${key}`, "Saved on the selected context", "", isSensitiveEnvKey(key));
		if (value === undefined) return;
		return this.#reviewOperation({ action: "env", target, env: { [key]: value } });
	}
	async #edit(selected?: ContextTarget): Promise<void> {
		const service = await ContextService.getOrInit();
		const target = selected ?? (await this.#chooseTarget());
		if (!target) return;
		const { context, raw: original } = service.reviewTarget(target);
		const active = service.activeTarget;
		const applyEditedConnection = active?.name === target.name;
		const activeScope = applyEditedConnection ? this.#activeScope(service) : undefined;
		let applyAfterEdit = false;
		let savedDraft: string | undefined;
		let savedRaw: string | undefined;
		await this.#openDraft(
			context,
			`${contextProfileScope(context)} · ${target.name}`,
			async (draft, activate) => {
				if (savedDraft && savedDraft !== digest(draft)) throw new Error("Draft changed after saving. Reopen Edit.");
				if (!savedDraft) {
					await saveVerifiedConnection(service, target, draft, original);
					savedDraft = digest(draft);
					savedRaw = service.reviewTarget(target).raw;
				}
				if (service.reviewTarget(target).raw !== savedRaw) throw new Error("Saved context changed. Reopen Edit.");

				if (activate && this.#ctx.switchTenantContext) applyAfterEdit = true;
				else if (activate) await this.#activate(target, false, false);
				else this.#ctx.showStatus(`Saved ${contextProfileScope(draft)}`);
			},
			applyEditedConnection,
		);
		if (applyAfterEdit) await this.#activate(target, false, true, activeScope);
	}

	#invalidateIntegrations(): void {
		for (const handle of this.#ctx.session?.extensionRunner?.getAllRegisteredIntegrations() ?? [])
			handle.invalidate();
	}

	async #runReportCommand(
		command: { name: string; args: string; text: string },
		handleContextCommand: (
			command: { name: string; args: string; text: string },
			ctx: {
				showStatus(message: string, options?: { dim?: boolean }): void;
				showError(message: string): void;
				editor: { setText(text: string): void };
				statusLine?: { invalidate(): void };
				updateEditorTopBorder?(): void;
				ui?: { requestRender(): void };
			},
		) => Promise<void>,
	): Promise<void> {
		let report: string | undefined;
		await handleContextCommand(command, {
			showStatus: message => {
				report = message;
			},
			showError: message => this.#ctx.showError(message),
			editor: this.#ctx.editor,
			statusLine: this.#ctx.statusLine,
			updateEditorTopBorder: this.#ctx.updateEditorTopBorder?.bind(this.#ctx),
			ui: this.#ctx.ui,
		});
		if (!report) return;
		report = Bun.stripANSI(report)
			.split("\n")
			.filter(line => !/^[╭╰]/.test(line))
			.map(line => line.replace(/^│\s?/, "").replace(/\s*│$/, ""))
			.join("\n");
		const action = command.args.trim() || "list";
		await this.#ctx.showHookCustom<void>(
			(ui, _theme, _keys, done) =>
				new ReportDetailsComponent(
					"Saved contexts",
					`/context ${action}`,
					report!,
					() => done(),
					() => ui.terminal.rows,
				),
		);
	}

	async #openDraft(
		initial: XCSHContext | undefined,
		scope: string,
		save: (draft: XCSHContext, activate: boolean) => Promise<void>,
		activate = true,
	): Promise<ContextTarget | undefined> {
		this.#draftActivated = false;
		return this.#ctx
			.showHookCustom<ContextTarget | undefined>(
				(ui, _theme, _keys, done) =>
					new ContextAddWizard(
						async (draft, activate) => {
							await save(draft, activate);
							this.#draftActivated = activate && !this.#ctx.switchTenantContext;
							this.#invalidateIntegrations();
							done(undefined);
						},
						() => done(undefined),
						() => ui.requestRender(),
						{ initial, scope, activate, onExisting: target => done(target) },
					),
			)
			.catch(error => {
				this.#ctx.showError(error instanceof Error ? error.message : "Draft failed");
				return undefined;
			});
	}

	async #handleWizard(): Promise<void> {
		const service = await ContextService.getOrInit();
		let saved: string | undefined;
		let savedDraft: string | undefined;
		let applySaved: ContextTarget | undefined;
		const existing = await this.#openDraft(undefined, "Saved profile", async (context, shouldActivate) => {
			if (!saved) await saveVerifiedConnection(service, { name: context.name }, context, null);
			if (savedDraft && savedDraft !== digest(context))
				throw new Error("Draft changed after saving. Reopen Edit to review the saved context.");
			savedDraft ??= digest(context);
			saved ??= service.reviewTarget({ name: context.name }).raw;
			if (service.reviewTarget({ name: context.name }).raw !== saved)
				throw new Error("Saved context changed. Reopen the editor.");
			if (shouldActivate) {
				const target = { name: context.name };
				if (this.#ctx.switchTenantContext) applySaved = target;
				else {
					await this.#activate(target, false, false);
					this.#ctx.showStatus(`Connected to ${contextProfileScope(context)}`);
				}
			}
		});
		if (existing) await this.#actions(existing);
		else if (applySaved) await this.#activate(applySaved);
	}
}
