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
	profileDirectoryWarnings,
} from "../../services/xcsh-context";
import { type DelegatedTenant, isDelegatedTenant } from "../../services/xcsh-delegated-access";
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
import { contextProfileRows } from "../components/context-profile-display";
import { runReviewedAction } from "../components/reviewed-action-dialog";
import { ReportDetailsComponent } from "../components/selector-frame";
import type { InteractiveModeContext } from "../types";
import { reviewClipboardAction } from "../utils/clipboard-action";
import { activeTenantScope, TenantSelectionController } from "./tenant-selection-controller";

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
				scope: activeTenantScope(service),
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
			if (listing.choices.length || listing.unreadable) return this.#picker();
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
		const scope = activeTenantScope(service);
		const choices = contextProfileRows(
			listing.choices,
			service.activeTarget,
			scope.kind === "managed" ? scope.tenantId : undefined,
		);
		const available = choices.filter(choice => choice.available);
		for (const row of choices.filter(choice => !choice.available))
			this.#ctx.showStatus([row.summary, ...row.details].join(" · "));
		if (!available.length) return undefined;
		const index = await this.#menu(
			"Choose a profile",
			available.map(row => row.summary),
		);
		return index === undefined ? undefined : available[index]?.choice.target;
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
						if (base.context?.delegatedAccess) choices.push({ ...base, scope: record.scope });
						else if (record.scope.kind === "operating") choices[index] = { ...base, earlierSession: true };
					}
				}
				const result = await this.#ctx.showHookCustom<
					import("../components/context-picker").ContextPickerResult | undefined
				>(
					(ui, _theme, _keys, done) => {
						let open = true;
						const activeScope = activeTenantScope(service);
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
							activeScope.kind === "managed" ? activeScope.tenantId : undefined,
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
					try {
						await this.#actions(result.target, result.origin, result.scope);
					} catch (error) {
						this.#ctx.showError(error instanceof Error ? error.message : String(error));
					}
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
			if (this.#ctx.switchTenantContext) {
				this.#draftActivated = false;
				const recalled = previous ? service.previousTenantSelection() : undefined;
				const selected = recalled?.target ?? target;
				if (!selected) throw new ContextError("No previous context. Select a connection first.");
				this.#draftActivated = await TenantSelectionController.for(this.#ctx).applyProfile(
					service,
					selected,
					recalled?.scope ?? scope,
					recalled?.expectedOrigin ?? expectedOrigin,
				);
				return;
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
							scope: activeTenantScope(service),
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
				if (result.status === "connected") {
					this.#ctx.showTenantOverview?.();
				} else {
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
	async #actions(target: ContextTarget, origin?: string, scope?: XcTenantScope): Promise<void> {
		const service = await ContextService.getOrInit();
		const listing = service.inspectChoices();
		const rows = contextProfileRows(listing.choices, null);
		const label = rows.find(row => row.choice.target.name === target.name)?.label ?? "Profile";
		const managed = isDelegatedTenant(scope) ? scope : undefined;
		const index = await this.#menu(managed ? `${label} → ${managed.routeName}` : label, [
			"Details",
			"Validate",
			"Edit profile",
			"Delete profile",
			"Environment",
		]);
		if (index === undefined) return;
		if (index === 0 || index === 1) {
			const context = service.resolveTarget(target);
			if (context.apiUrl !== origin || (managed && !context.delegatedAccess))
				throw new ContextError("The profile changed. Reopen /context and select it again.");
			return this.#profileReport(index === 0 ? "show" : "validate", target, managed);
		}
		if (index === 2) return this.#edit(target);
		await this.#guided(index === 3 ? "delete" : "env", [], target);
	}

	async #profileReport(args: "show" | "validate", target: ContextTarget, managed?: DelegatedTenant): Promise<void> {
		const { handleContextCommand } = await import("../../services/xcsh-context-command");
		await this.#runReportCommand({ name: "context", args, text: `/context ${args}` }, (command, ctx) =>
			handleContextCommand(command, ctx, this.#launchProject(), target, managed),
		);
	}
	async #manage(): Promise<void> {
		const labels = [
			"Create profile",
			"Edit profile",
			"Delete profile",
			"Environment",
			"Import bundle",
			"Export bundle",
		];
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
			return this.#profileReport("validate", target);
		}
		if (sub === "delete") {
			const active = service.activeTarget;
			if (active?.name === target.name)
				throw new ContextError("Cannot delete the active profile. Switch profiles first.");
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
		const value = await this.#input(`Value for ${key}`, "Saved on the selected profile", "", isSensitiveEnvKey(key));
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
		const activeScope = applyEditedConnection ? activeTenantScope(service) : undefined;
		let applyAfterEdit = false;
		let savedDraft: string | undefined;
		let savedRaw: string | undefined;
		const label =
			contextProfileRows(service.inspectChoices().choices, null).find(row => row.choice.target.name === target.name)
				?.label ?? contextProfileScope(context);
		await this.#openDraft(
			context,
			label,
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
		if (applyAfterEdit) {
			const edited = service.resolveTarget(target);
			const retained =
				edited.apiUrl === context.apiUrl && (activeScope?.kind !== "managed" || edited.delegatedAccess)
					? activeScope
					: undefined;
			await this.#activate(target, false, true, retained, edited.apiUrl);
		}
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
				showProfileReport(message: string, selector?: string): void;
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
		let selector: string | undefined;
		await handleContextCommand(command, {
			showProfileReport: (message, exactSelector) => {
				report = message;
				selector = exactSelector;
			},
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
		const title = { show: "Profile details", status: "F5 XC status", validate: "Profile validation" }[
			action.split(/\s+/, 1)[0].toLowerCase() as "show" | "status" | "validate"
		];
		const copy = await this.#ctx.showHookCustom<boolean>(
			(ui, _theme, _keys, done) =>
				new ReportDetailsComponent(
					title ?? "Saved profiles",
					title ? "" : `/context ${action}`,
					report!,
					() => done(false),
					() => ui.terminal.rows,
					undefined,
					selector ? () => done(true) : undefined,
				),
		);
		if (copy && selector) {
			const exactSelector = selector;
			await reviewClipboardAction(this.#ctx, {
				title: "profile selector copy",
				identity: `profile-selector:${exactSelector}`,
				label: "Profile selector",
				success: "Copied profile selector.",
				reopen: "Reopen the profile report to try again.",
				current: () => true,
				resolveText: () => exactSelector,
			});
		}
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
						{
							initial,
							scope,
							activate,
							deferDiscovery: !!this.#ctx.switchTenantContext,
							onExisting: target => done(target),
						},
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
		const existing = await this.#openDraft(undefined, "", async (context, shouldActivate) => {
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
