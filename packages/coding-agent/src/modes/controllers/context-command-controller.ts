import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
	getLocalXCSHActiveContextPath,
	getLocalXCSHContextPath,
	getProjectDir,
	isContextId,
	isPointerContext,
} from "@f5-sales-demo/pi-utils";
import { type ContextOperation, executeContextOperation } from "../../services/context-operations";
import { directoryContext, suggestHistoricalContext } from "../../services/directory-context";
import type { ContextTarget, XCSHContext } from "../../services/xcsh-context";
import {
	ContextError,
	ContextService,
	contextScope,
	contextSelectionCommands,
	profileDirectoryWarnings,
	profileLocation,
} from "../../services/xcsh-context";
import { isSensitiveEnvKey } from "../../services/xcsh-env";
import { SessionManager } from "../../session/session-manager";
import { expandTilde } from "../../tools/path-utils";
import { ContextAddWizard, validationFailureMessage } from "../components/context-add-wizard";
import { ContextInput, ContextMenu, ContextPicker, contextActionsKey } from "../components/context-picker";
import type { ActionReview } from "../components/reviewed-action";
import { runReviewedAction } from "../components/reviewed-action-dialog";
import { ReportDetailsComponent } from "../components/selector-frame";
import type { InteractiveModeContext } from "../types";

interface ContextReviewTarget {
	command: { name: string; args: string; text: string };
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function contextSummary(context: XCSHContext | undefined): string {
	if (!context) return "Absent";
	return `${context.apiUrl}${context.delegatedTenant ? ` → ${context.delegatedTenant.routeName}` : ""} · namespace ${context.defaultNamespace || "(none)"} · credential masked`;
}

function parseEnvAssignments(text: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const match of text.matchAll(/([A-Za-z_][A-Za-z0-9_]*)=(\S+)/g)) result[match[1]] = match[2];
	return result;
}

function parseEnvNames(text: string): string[] {
	return text.split(/\s+/).filter(value => /^[A-Za-z_][A-Za-z0-9_]*$/.test(value));
}

function displayEnvValue(context: XCSHContext | undefined, key: string, value: string | undefined): string {
	if (value === undefined) return "Absent";
	if (isSensitiveEnvKey(key) || context?.sensitiveKeys?.includes(key)) return "•••• (masked)";
	return value;
}

function importSource(rawArgs: string): { parsed: unknown; overwrite: boolean; source: string } | undefined {
	let source = rawArgs.trim();
	let overwrite = false;
	if (source.startsWith("--overwrite")) {
		const after = source.slice("--overwrite".length);
		if (after === "" || /^\s/.test(after)) {
			overwrite = true;
			source = after.trimStart();
		}
	}
	if (source.endsWith("--overwrite")) {
		const before = source.slice(0, -"--overwrite".length);
		if (before === "" || /\s$/.test(before)) {
			overwrite = true;
			source = before.trimEnd();
		}
	}
	if (!source) return undefined;
	if (source.startsWith("{")) return { parsed: JSON.parse(source), overwrite, source: "inline JSON" };
	const filePath = expandTilde(source, process.env.HOME);
	return { parsed: JSON.parse(fs.readFileSync(filePath, "utf8")), overwrite, source: filePath };
}

export class ContextCommandController {
	#ctx: InteractiveModeContext;
	#pickerActive = false;
	#draftActivated = false;

	constructor(ctx: InteractiveModeContext) {
		this.#ctx = ctx;
	}

	async handleGuidedSetup(returnToDashboard = false): Promise<void> {
		const service = await ContextService.getOrInit(undefined, getProjectDir());
		if (!service.getStatus().activeContextName) {
			const listing = service.inspectChoices(this.#ctx.sessionManager?.getCwd?.() ?? getProjectDir());
			if (listing.choices.length || listing.unreadable.length) {
				if (returnToDashboard || listing.unreadable.length || listing.choices.some(choice => choice.error))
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
		const cwd = this.#ctx.sessionManager?.getCwd?.() ?? getProjectDir();
		if (sub === "list") {
			const { handleContextCommand } = await import("../../services/xcsh-context-command");
			return handleContextCommand(command, this.#ctx, cwd);
		}
		const service = await ContextService.getOrInit(undefined, cwd);
		if (!sub || (sub === "activate" && !tokens[1])) return this.#picker();
		if (sub === "-" && tokens.length === 1) return this.#activate(undefined, true);
		const select = () => {
			const [, selector, flag, source, ...extra] = tokens;
			if (
				!selector ||
				extra.length ||
				(flag && (flag !== "--source" || (source !== "local" && source !== "global")))
			)
				throw new ContextError(`Usage: /context ${sub} SELECTOR [--source local|global]`);
			return service.selectTarget(selector, cwd, source as ContextTarget["source"] | undefined);
		};
		try {
			if (sub === "rename")
				throw new ContextError("Selectors are derived from saved settings. Use /context edit SELECTOR.");
			if (sub === "create" || sub === "wizard") {
				if (tokens.length !== 1)
					throw new ContextError("Use /context create for the wizard or xcsh context create URL --token-stdin.");
				void this.#handleWizard();
				return;
			}
			if (sub === "activate")
				return tokens[1] === "-" && tokens.length === 2
					? this.#activate(undefined, true)
					: this.#activate(select());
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
			if (sub === "link") {
				if (!tokens[1]) return this.#guided("link");
				if (tokens.length !== 2) throw new ContextError("Usage: /context link GLOBAL_SELECTOR");
				return await this.#reviewOperation({
					action: "link",
					target: service.selectTarget(tokens[1], cwd, "global"),
				});
			}
			if (["namespace", "validate", "import", "export", "env"].includes(sub) && tokens.length === 1)
				return this.#guided(sub);
		} catch (error) {
			this.#ctx.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		if (sub === "namespace" && tokens[1]) {
			this.#selectNamespace(service, tokens.slice(1).join(" "));
			return;
		}
		if (sub === "env") {
			const action = tokens[1]?.toLowerCase();
			const activeTarget = service.activeTarget;
			if (action === "set" || action === "unset") {
				const values = tokens.slice(2);
				if (!values.length) return this.#guided(action);
				if (activeTarget?.source === "local") {
					return this.#reviewOperation({
						action: "env",
						target: activeTarget,
						...(action === "set" ? { env: parseEnvAssignments(values.join(" ")) } : { unset: values }),
					});
				}
			}
			if (action === "list" && activeTarget?.source === "local") {
				const result = await executeContextOperation(service, { action: "env", target: activeTarget }, cwd);
				this.#ctx.showStatus(JSON.stringify(result, null, 2));
				return;
			}
		}
		const { handleContextCommand } = await import("../../services/xcsh-context-command");
		let prepared: { review: ActionReview; target: ContextReviewTarget } | undefined;
		try {
			prepared = await this.#prepareMutation(command);
		} catch (error) {
			this.#ctx.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		if (!prepared) {
			if (this.#isReportCommand(command.args))
				await this.#runReportCommand(command, (input, ctx) => handleContextCommand(input, ctx, cwd));
			else await handleContextCommand(command, this.#ctx, cwd);
			return;
		}
		const outcome = await runReviewedAction(this.#ctx, "context change", {
			review: prepared.review,
			resolve: () => this.#prepareMutation(command),
			execute: async target => handleContextCommand(target.command, this.#ctx, cwd),
		});
		if (outcome === "succeeded") this.#invalidateIntegrations();
		else if (outcome === "busy") this.#ctx.showStatus("Another reviewed action is already open.");
		else if (outcome === "unresolved")
			this.#ctx.showError("The context change remains unresolved. Reopen /context to review and retry it.");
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
	async #chooseTarget(sources?: readonly ContextTarget["source"][]): Promise<ContextTarget | undefined> {
		const cwd = this.#ctx.sessionManager?.getCwd?.() ?? getProjectDir();
		const service = await ContextService.getOrInit(undefined, cwd);
		const listing = service.inspectChoices(cwd, sources);
		for (const message of profileDirectoryWarnings(listing)) this.#ctx.showStatus(message);
		const choices = listing.choices.filter(choice => choice.context && !choice.error);
		if (!choices.length) return undefined;
		const index = await this.#menu(
			"Choose a profile",
			choices.map(choice => `${contextScope(choice.context!)} · ${profileLocation(choice.target.source)}`),
		);
		return index === undefined ? undefined : choices[index]?.target;
	}
	async #picker(): Promise<void> {
		if (this.#pickerActive) return;
		this.#pickerActive = true;
		try {
			const manager = this.#ctx.sessionManager;
			const settings = this.#ctx.session?.settings;
			const cwd = manager?.getCwd?.() ?? getProjectDir();
			const service = await ContextService.getOrInit(undefined, cwd);
			const history =
				manager?.isPersisted?.() && !settings?.getStorage()?.getDirectoryContext(cwd)
					? SessionManager.findLatestContextChange(
							cwd,
							[manager.getSessionDir(), SessionManager.getDefaultSessionDir(cwd, settings?.getAgentDir())],
							manager.getSessionFile(),
						).catch(() => undefined)
					: undefined;
			let state: import("../components/context-picker").ContextPickerState | undefined;
			for (;;) {
				const listing = service.inspectChoices(cwd);
				const choices = listing.choices;
				const result = await this.#ctx.showHookCustom<
					import("../components/context-picker").ContextPickerResult | undefined
				>((ui, _theme, _keys, done) => {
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
					);
					void history?.then(entry => {
						if (!open || settings?.getStorage()?.getDirectoryContext(cwd)) return;
						picker.setSuggestedTarget(suggestHistoricalContext(entry, choices));
						ui.requestRender();
					});
					return picker;
				});
				if (!result) return;
				if (result.action === "activate") {
					await this.#activate(result.target);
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
	async #activate(target?: ContextTarget, previous = false, reportOnly = true): Promise<void> {
		try {
			const manager = this.#ctx.sessionManager;
			const cwd = manager?.getCwd?.() ?? getProjectDir();
			const service = await ContextService.getOrInit(undefined, cwd);
			const context = previous
				? await service.activatePrevious(cwd)
				: await service.activate(target!, undefined, cwd);
			const active = service.activeTarget;
			if (active && manager?.isPersisted?.()) {
				try {
					this.#ctx.session?.settings
						?.getStorage()
						?.recordDirectoryContext(cwd, directoryContext(active, context));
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
	async #actions(target: ContextTarget): Promise<void> {
		const cwd = this.#ctx.sessionManager?.getCwd?.() ?? getProjectDir();
		const service = await ContextService.getOrInit(undefined, cwd);
		const label = `${contextScope(service.resolveTarget(target, cwd))} · ${profileLocation(target.source)}`;
		const index = await this.#menu(label, [
			"Details",
			"Validate",
			"Edit",
			"Session namespace",
			"Delete",
			"Environment",
			"Link to project",
		]);
		if (index === undefined) return;
		if (index === 0 || index === 1) {
			const result = await executeContextOperation(
				service,
				{ action: index === 0 ? "show" : "validate", target },
				cwd,
			);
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
		else await this.#guided(["", "", "", "namespace", "delete", "env", "link"][index], [], target);
	}
	async #manage(): Promise<void> {
		const labels = [
			"Create context",
			"Edit",
			"Delete",
			"Project link",
			"Unlink project",
			"Environment",
			"Import bundle",
			"Export bundle",
		];
		const index = await this.#menu("Manage profiles", labels);
		if (index === 0) return this.#handleWizard();
		if (index === 1) return this.#edit();
		if (index !== undefined)
			await this.#guided(["", "", "delete", "link", "unlink", "env", "import", "export"][index]);
	}
	async #reviewOperation(op: ContextOperation): Promise<void> {
		const cwd = this.#ctx.sessionManager?.getCwd?.() ?? getProjectDir();
		const service = await ContextService.getOrInit(undefined, cwd);
		const prepare = async () => {
			const file = op.target ? service.targetPath(op.target, cwd) : undefined;
			const raw = file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
			return {
				target: op,
				review: {
					identity: `context:${op.target?.source ?? "global"}:${op.target?.name ?? op.action}`,
					scope:
						op.target?.source === "local"
							? `Project-local configuration · ${cwd}`
							: "Global context configuration",
					revision: digest({
						raw,
						op,
						active: op.action === "link" ? service.readProjectActive(cwd) : undefined,
						contexts: op.action === "import" ? await service.listContexts() : undefined,
					}),
					changes: [
						...(op.action === "delete" && op.target
							? [
									{
										field: "Profile",
										before: contextSummary(service.resolveTarget(op.target, cwd)),
										after: "Permanently removed",
									},
								]
							: [{ field: "Operation", before: "Saved configuration", after: op.action }]),
						...(op.action === "link" && op.target
							? [
									{
										field: "Linked global profile",
										before: "Absent",
										after: contextScope(service.resolveTarget(op.target, cwd)),
									},
								]
							: []),
						...(op.namespace !== undefined
							? [
									{
										field: "Default namespace",
										before: op.target ? service.resolveTarget(op.target, cwd).defaultNamespace : "Absent",
										after: op.namespace,
									},
								]
							: []),
						...Object.entries(op.env ?? {}).map(([key, value]) => ({
							field: key,
							before: "Saved value",
							after:
								isSensitiveEnvKey(key) ||
								(op.target && service.resolveTarget(op.target, cwd).sensitiveKeys?.includes(key))
									? "Masked replacement"
									: value,
						})),
						...(op.unset ?? []).map(key => ({ field: key, before: "Saved value", after: "Removed" })),
						...(op.action === "import"
							? [
									{
										field: "Bundle",
										before: "Current global contexts",
										after: "Import global contexts; conflicting IDs require explicit overwrite",
									},
								]
							: []),
					],
					consequence: "Applies only the specified saved change. Credentials remain masked.",
				},
			};
		};
		const prepared = await prepare();
		await runReviewedAction(this.#ctx, "context change", {
			review: prepared.review,
			resolve: prepare,
			execute: async operation => {
				const result = await executeContextOperation(service, operation, cwd);
				if (result && typeof result === "object" && "status" in result && result.status !== "connected")
					throw new Error("Credential validation failed; saved configuration is unchanged.");
				const label =
					result && typeof result === "object" && "selector" in result && typeof result.selector === "string"
						? result.selector.split("@", 1)[0]
						: op.action;
				this.#ctx.showStatus(`Saved ${label}`);
			},
		});
	}
	#selectNamespace(service: ContextService, value: string): void {
		try {
			service.setNamespace(value);
		} catch (error) {
			if (!(error instanceof ContextError)) throw error;
			this.#ctx.showStatus(error.message, { dim: false });
			return;
		}
		this.#ctx.statusLine?.invalidate();
		this.#ctx.updateEditorTopBorder?.();
		this.#ctx.ui.requestRender();
	}
	async #guided(sub: string, args: string[] = [], selected?: ContextTarget): Promise<void> {
		const cwd = this.#ctx.sessionManager?.getCwd?.() ?? getProjectDir();
		const service = await ContextService.getOrInit(undefined, cwd);
		if (sub === "import") {
			const source = args[0] ?? (await this.#input("Import bundle", "Enter a file path or complete bundle JSON"));
			if (!source) return;
			let bundle: unknown;
			try {
				bundle = JSON.parse(source.startsWith("{") ? source : fs.readFileSync(expandTilde(source), "utf8"));
			} catch {
				this.#ctx.showError("Import must contain valid JSON.");
				return;
			}
			return this.#reviewOperation({ action: "import", bundle });
		}
		if (sub === "export") {
			const target = selected ?? (await this.#chooseTarget(["global"]));
			if (!target) return;
			const result = await executeContextOperation(service, { action: "export", target }, cwd);
			this.#ctx.showStatus(JSON.stringify(result, null, 2));
			return;
		}
		if (sub === "namespace") {
			const namespaces = service.getCachedNamespaces();
			const index = await this.#menu("Session namespace", [...namespaces, "Enter namespace"]);
			if (index === undefined) return;
			const value =
				index < namespaces.length
					? namespaces[index]
					: await this.#input(
							"Session namespace",
							"Applies to future turns",
							service.getStatus().activeContextNamespace ?? "default",
						);
			if (value) {
				this.#selectNamespace(service, value);
			}
			return;
		}
		const target =
			selected ?? (await this.#chooseTarget(sub === "link" ? ["global"] : sub === "unlink" ? ["local"] : undefined));
		if (!target) return;
		if (sub === "validate") {
			const result = await executeContextOperation(service, { action: "validate", target }, cwd);
			this.#ctx.showStatus(JSON.stringify(result, null, 2));
			return;
		}
		if (sub === "delete") {
			const active = service.activeTarget;
			if (active?.name === target.name && active.source === target.source)
				throw new ContextError("Cannot delete the active context. Switch first.");
			return this.#reviewOperation({ action: "delete", target, confirm: true });
		}
		if (sub === "link") {
			if (target.source !== "global") throw new ContextError("Choose a global profile to create a project link.");
			return this.#reviewOperation({ action: "link", target });
		}
		if (sub === "unlink") return this.#reviewOperation({ action: "unlink", target });
		const action =
			sub === "unset"
				? 1
				: sub === "set"
					? 0
					: await this.#menu("Environment", ["Set variable", "Remove variable", "View variables"]);
		if (action === undefined) return;
		if (action === 2) {
			const result = await executeContextOperation(service, { action: "env", target }, cwd);
			this.#ctx.showStatus(JSON.stringify(result, null, 2));
			return;
		}
		const key = await this.#input("Environment variable", "Non-reserved XCSH_ key");
		if (!key) return;
		if (action === 1) return this.#reviewOperation({ action: "env", target, unset: [key] });
		const value = await this.#input(`Value for ${key}`, "Saved on the selected context", "", isSensitiveEnvKey(key));
		if (value === undefined) return;
		return this.#reviewOperation({ action: "env", target, env: { [key]: value } });
	}
	async #edit(selected?: ContextTarget): Promise<void> {
		const cwd = this.#ctx.sessionManager?.getCwd?.() ?? getProjectDir();
		const service = await ContextService.getOrInit(undefined, cwd);
		let target = selected ?? (await this.#chooseTarget());
		if (!target) return;
		let file = service.targetPath(target, cwd);
		let original = fs.readFileSync(file, "utf8");
		const parsed = JSON.parse(original);
		if (target.source === "local" && isPointerContext(parsed)) {
			const action = await this.#menu("Edit project link", [
				"Local namespace",
				"Local environment",
				`Global URL/token · ${parsed.profileId}`,
			]);
			if (action === 0) {
				const value = await this.#input(
					"Default namespace",
					"Stored only in this project pointer",
					service.resolveTarget(target, cwd).defaultNamespace,
				);
				if (value !== undefined) await this.#reviewOperation({ action: "edit", target, namespace: value });
				return;
			}
			if (action === 1) return this.#guided("env", [], target);
			if (action !== 2) return;
			target = { name: parsed.profileId, source: "global" };
			file = service.targetPath(target, cwd);
			original = fs.readFileSync(file, "utf8");
		}
		const context = service.resolveTarget(target, cwd);
		const editTarget = target;
		let savedDraft: string | undefined;
		await this.#openDraft(
			context,
			`${profileLocation(target.source)} profile · ${contextScope(context)}`,
			async (draft, activate) => {
				if (savedDraft && savedDraft !== digest(draft)) throw new Error("Draft changed after saving. Reopen Edit.");
				if (!savedDraft) {
					await service.saveTarget(editTarget, draft, original, cwd);
					savedDraft = digest(draft);
					original = fs.readFileSync(file, "utf8");
				}
				if (fs.readFileSync(file, "utf8") !== original) throw new Error("Saved context changed. Reopen Edit.");
				if (activate) await this.#activate(editTarget, false, false);
				else this.#ctx.showStatus(`Saved ${contextScope(draft)}`);
			},
		);
	}

	#invalidateIntegrations(): void {
		for (const handle of this.#ctx.session?.extensionRunner?.getAllRegisteredIntegrations() ?? [])
			handle.invalidate();
	}

	#isReportCommand(args: string): boolean {
		const [sub = "", nested = ""] = args.trim().toLowerCase().split(/\s+/);
		if (["", "show", "status", "validate", "export"].includes(sub)) return true;
		if (sub === "env" && ["", "list"].includes(nested)) return true;
		const knownMutation = [
			"create",
			"delete",
			"import",
			"namespace",
			"link",
			"unlink",
			"set",
			"add",
			"unset",
			"remove",
			"clear",
			"activate",
			"-",
		];
		return !knownMutation.includes(sub) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(args.trim());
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

	async #prepareMutation(command: {
		name: string;
		args: string;
		text: string;
	}): Promise<{ review: ActionReview; target: ContextReviewTarget } | undefined> {
		const raw = command.args.trim();
		const [subRaw = "", ...rest] = raw.split(/\s+/);
		const sub = subRaw.toLowerCase();
		const service = await ContextService.getOrInit(undefined, getProjectDir());
		const contexts = await service.listContexts();
		const byName = new Map(contexts.map(context => [context.name, context]));
		const status = service.getStatus();
		const revision = (proposal: unknown) => digest({ contexts, status, proposal });
		const target = { command };
		if (sub === "namespace") {
			const namespace = rest.join(" ");
			if (!namespace || !status.activeContextName) return undefined;
			const current = byName.get(status.activeContextName);
			if (!current || status.activeContextNamespace === namespace) return undefined;
			return {
				target,
				review: {
					identity: `context:${current.name}`,
					scope: "Active F5 XC context · current process only",
					revision: revision({ namespace }),
					changes: [
						{
							field: "Effective namespace",
							before: status.activeContextNamespace || "(none)",
							after: namespace,
						},
						{
							field: "Saved default namespace",
							before: current.defaultNamespace || "(none)",
							after: `${current.defaultNamespace || "(none)"} (unchanged)`,
						},
					],
					consequence:
						"Changes the effective namespace for subsequent resource operations in this process. No context file is written; reactivation or restart restores the saved default.",
				},
			};
		}

		const envAction = sub === "env" ? rest[0]?.toLowerCase() : undefined;
		const envTail = rest.slice(1).join(" ");
		if (envAction === "set") {
			const vars = parseEnvAssignments(envTail);
			if (!Object.keys(vars).length || !status.activeContextName) return undefined;
			const current = byName.get(status.activeContextName);
			if (!current) return undefined;
			return {
				target,
				review: {
					identity: `context:${current.name}`,
					scope: "Active F5 XC context · saved environment",
					revision: revision({ vars }),
					changes: Object.entries(vars).map(([key, value]) => ({
						field: `Environment ${key}`,
						before: displayEnvValue(current, key, current.env?.[key]),
						after: displayEnvValue(current, key, value),
					})),
					consequence:
						"Persists these environment values for future commands; secret-looking values remain masked in this review.",
				},
			};
		}
		if (envAction === "unset") {
			const keys = parseEnvNames(envTail);
			if (!keys.length || !status.activeContextName) return undefined;
			const current = byName.get(status.activeContextName);
			if (!current) return undefined;
			const present = keys.filter(key => current.env?.[key] !== undefined);
			if (!present.length) return undefined;
			return {
				target,
				review: {
					identity: `context:${current.name}`,
					scope: "Active F5 XC context · saved environment",
					revision: revision({ keys: present }),
					changes: present.map(key => ({
						field: `Environment ${key}`,
						before: displayEnvValue(current, key, current.env?.[key]),
						after: "Removed",
					})),
					consequence: "Removes only the listed saved environment values from the active context.",
				},
			};
		}

		if (sub === "import") {
			const imported = importSource(raw.replace(/^import\s*/i, ""));
			if (!imported) return undefined;
			const value = imported.parsed as { contexts?: unknown };
			const records = Array.isArray(value?.contexts) ? (value.contexts as Array<Record<string, unknown>>) : [];
			const names = records.map(record => String(record.id ?? "(missing ID)"));
			return {
				target,
				review: {
					identity: `context-import:${names.join(",") || "bundle"}`,
					scope: "Global F5 XC context configuration",
					revision: revision({ imported: imported.parsed, overwrite: imported.overwrite }),
					changes: records.map(record => {
						const name = String(record.id ?? "(missing ID)");
						return {
							field: `Context ${name}`,
							before: contextSummary(byName.get(name)),
							after: `${String(record.apiUrl ?? "(invalid endpoint)")} · namespace ${String(record.defaultNamespace ?? "default")} · credential masked`,
						};
					}),
					consequence: `Imports ${records.length} credential-bearing context file(s) from ${imported.source}${imported.overwrite ? "; existing profile IDs will be replaced" : "; conflicts will fail without replacement"}.`,
				},
			};
		}

		if (sub === "unlink") {
			const activePath = getLocalXCSHActiveContextPath(getProjectDir());
			if (!fs.existsSync(activePath)) return undefined;
			const name = fs.readFileSync(activePath, "utf8").trim();
			const safeName = isContextId(name);
			const pointerPath = safeName ? getLocalXCSHContextPath(name, getProjectDir()) : undefined;
			const proposal = {
				name,
				active: fs.readFileSync(activePath, "utf8"),
				pointer: pointerPath && fs.existsSync(pointerPath) ? fs.readFileSync(pointerPath, "utf8") : null,
			};
			return {
				target,
				review: {
					identity: `context-link:${name}`,
					scope: `Project-local context pointers · ${getProjectDir()}`,
					revision: revision(proposal),
					changes: [
						...(safeName ? [{ field: "Local context pointer", before: name, after: "Removed" }] : []),
						{ field: "Local active context", before: name, after: "Removed" },
					],
					consequence: safeName
						? "Removes only project-local pointer files; the global context and credential remain saved."
						: "Repairs a corrupt project-local active-context file by removing only that file. No path is derived from the invalid contents, and global contexts remain saved.",
				},
			};
		}

		return undefined;
	}

	async #openDraft(
		initial: XCSHContext | undefined,
		scope: string,
		save: (draft: XCSHContext, activate: boolean) => Promise<void>,
	): Promise<void> {
		this.#draftActivated = false;
		await this.#ctx
			.showHookCustom<boolean>(
				(ui, _theme, _keys, done) =>
					new ContextAddWizard(
						async (draft, activate) => {
							await save(draft, activate);
							this.#draftActivated = activate;
							this.#invalidateIntegrations();
							done(!activate);
						},
						() => done(false),
						() => ui.requestRender(),
						{ initial, scope },
					),
			)
			.then(savedOnly => {
				if (savedOnly && !this.#pickerActive) void this.#picker();
			})
			.catch(error => this.#ctx.showError(error instanceof Error ? error.message : "Draft failed"));
	}

	async #handleWizard(): Promise<void> {
		const service = await ContextService.getOrInit();
		let saved: string | undefined;
		let savedDraft: string | undefined;
		await this.#openDraft(undefined, "Global saved configuration", async (context, shouldActivate) => {
			if (!saved)
				await service.saveTarget(
					{ name: context.name, source: "global" },
					{ ...context, version: context.version ?? 1, metadata: { createdAt: new Date().toISOString() } },
					null,
				);
			if (savedDraft && savedDraft !== digest(context))
				throw new Error("Draft changed after saving. Reopen Edit to review the saved context.");
			savedDraft ??= digest(context);
			saved ??= fs.readFileSync(service.targetPath({ name: context.name, source: "global" }), "utf8");
			if (fs.readFileSync(service.targetPath({ name: context.name, source: "global" }), "utf8") !== saved)
				throw new Error("Saved context changed. Reopen the editor.");
			if (shouldActivate) await this.#activate({ name: context.name, source: "global" }, false, false);
			else this.#ctx.showStatus(`Saved ${contextScope(context)}`);
		});
	}
}
