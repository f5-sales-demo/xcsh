import { getProjectDir, t } from "@f5-sales-demo/pi-utils";
import { cleanProfileText } from "../modes/components/context-profile-display";
import { type ContextProfileList, listContextProfiles } from "../modes/components/context-profile-list";
import { initTheme, theme } from "../modes/theme/theme";
import {
	executeContextOperation,
	parseSlashEnvAssignments,
	parseSlashEnvKeys,
	readContextImport,
	updateContextEnvironment,
} from "./context-operations";
import { ContextError, ContextService, type ContextTarget, contextProfileScope, contextSelector } from "./xcsh-context";
import { type DelegatedTenant, delegatedApiBase } from "./xcsh-delegated-access";
import { AUTH_ENV_KEYS, isSensitiveEnvKey, RESERVED_ENV_KEYS } from "./xcsh-env";
import {
	formatAuthIndicator,
	formatExpiration,
	formatRelativeTime,
	formatRotation,
	renderContextMessage,
	renderXCSHTable,
	type TableRow,
} from "./xcsh-table";

interface CommandContext {
	showContextProfileList?(list: ContextProfileList): void;
	showProfileReport?(message: string, selector?: string): void;
	showStatus(msg: string, options?: { dim?: boolean }): void;
	showError(msg: string): void;
	editor: { setText(text: string): void };
	statusLine?: { invalidate(): void };
	updateEditorTopBorder?(): void;
	ui?: { requestRender(): void };
}

export async function handleContextCommand(
	command: { name: string; args: string; text: string },
	ctx: CommandContext,
	cwd = getProjectDir(),
	target?: ContextTarget,
	managed?: DelegatedTenant,
): Promise<void> {
	const [sub, ...rest] = command.args.trim().split(/\s+/);
	const arg = rest.join(" ");
	const service = await ContextService.getOrInit();
	const action = sub?.toLowerCase();
	if (!action || action === "list") {
		const list = listContextProfiles(service);
		if (ctx.showContextProfileList) ctx.showContextProfileList(list);
		else {
			if (!theme) await initTheme();
			ctx.showStatus(list.render(process.stdout.columns || 120).join("\n"), { dim: false });
		}
		return;
	}

	ctx.editor.setText("");

	switch (action) {
		case "activate":
			return handleActivate(ctx, service, arg, cwd);
		case "validate":
			return handleValidate(ctx, service, arg, target, managed);
		case "show":
			return handleShow(ctx, service, arg, target, managed);
		case "status":
			return handleStatus(ctx, service);
		case "create":
			return ctx.showError("Use /context create for the wizard or xcsh context create URL --token-stdin.");
		case "rename":
			return ctx.showError("Selectors are derived from saved settings. Use /context edit SELECTOR.");
		case "delete":
			return ctx.showError("Use /context delete SELECTOR --confirm.");
		case "export":
			return handleExport(ctx, service, rest);
		case "import": {
			// Pass the raw args string (everything after the "import" subcommand)
			// rather than the whitespace-tokenized `rest`. Inline JSON values can
			// contain runs of whitespace inside string literals (tabs, multiple
			// spaces) that `command.args.trim().split(/\s+/).join(" ")` would
			// collapse — corrupting the bytes before JSON.parse.
			const rawImportArgs = command.args.trim().replace(/^\S+\s*/, "");
			return handleImport(ctx, service, rawImportArgs);
		}
		case "env":
			return handleEnvSubcommand(ctx, service, rest);
		default:
			ctx.showError("Use /context to choose a saved context or /context activate SELECTOR to select it directly.");
	}
}

/** Strip control characters to prevent TUI corruption from malformed context JSON */
function sanitize(value: string): string {
	return value.replace(/[\x00-\x1f\x7f]/g, "");
}

function splitArgs(args: string[], knownFlags: Set<string>): { positionals: string[]; flags: Set<string> } {
	const positionals: string[] = [];
	const flags = new Set<string>();
	for (const a of args) {
		if (knownFlags.has(a)) flags.add(a);
		else positionals.push(a);
	}
	return { positionals, flags };
}

async function handleActivate(ctx: CommandContext, service: ContextService, name: string, cwd: string): Promise<void> {
	if (!name) {
		ctx.showError(t("context.activate.usage"));
		return;
	}
	try {
		if (name === "-") await service.activatePrevious(cwd);
		else await service.activate(name, undefined, cwd);
		ctx.statusLine?.invalidate();
		ctx.updateEditorTopBorder?.();
		ctx.ui?.requestRender();
	} catch (error) {
		ctx.showError(error instanceof ContextError ? error.message : "Could not select the saved profile.");
	}
}

function labeledReport(ctx: CommandContext, rows: TableRow[]): void {
	const content = rows.map(({ key, value }) => `${cleanProfileText(key)}: ${cleanProfileText(value)}`).join("\n");
	const selector = rows.find(row => row.key === "Selector")?.value;
	if (ctx.showProfileReport) ctx.showProfileReport(content, selector);
	else ctx.showStatus(content, { dim: false });
}

async function handleShow(
	ctx: CommandContext,
	service: ContextService,
	name: string,
	selected?: ContextTarget,
	managed?: DelegatedTenant,
): Promise<void> {
	try {
		const target = selected ?? (name ? service.selectTarget(name) : service.activeTarget);
		if (!target) return ctx.showError(t("context.show.noActive"));
		const context = service.resolveTarget(target);
		const active = !name && !selected ? service.getStatus() : undefined;
		const tenant = active?.activeContextBinding?.tenant;
		const route =
			managed ??
			(tenant?.kind === "managed" && active?.activeManagedTenant
				? { ...tenant, routeName: active.activeManagedTenant }
				: undefined);
		const rows: TableRow[] = [
			{ key: route ? "Operating connection" : "Profile", value: contextProfileScope(context) },
			...(route ? [{ key: "Managed tenant ID", value: route.tenantId }] : []),
			{ key: "API URL", value: delegatedApiBase(context.apiUrl, route) },
			{ key: "Selector", value: contextSelector(context) },
			...(active?.activeContextNamespace ? [{ key: "Namespace", value: active.activeContextNamespace }] : []),
			{ key: "API token", value: "••••" },
		];

		const authKeys: readonly string[] = AUTH_ENV_KEYS;
		for (const [key, value] of Object.entries(context.env ?? {})) {
			if (!authKeys.includes(key) && RESERVED_ENV_KEYS.has(key)) continue;
			rows.push({
				key,
				value: isSensitiveEnvKey(key) || context.sensitiveKeys?.includes(key) ? "••••" : value,
			});
		}
		const metadata = context.metadata;
		if (metadata?.createdAt) rows.push({ key: "Created", value: formatRelativeTime(metadata.createdAt) });
		if (metadata?.expiresAt) rows.push({ key: "Expires", value: formatExpiration(metadata.expiresAt) });
		if (metadata?.lastRotatedAt)
			rows.push({ key: "Last rotated", value: formatRelativeTime(metadata.lastRotatedAt) });
		if (metadata?.rotateAfterDays) {
			rows.push({ key: "Rotation", value: formatRotation(metadata.rotateAfterDays, metadata.lastRotatedAt) });
		}
		for (const source of context.knowledgeSources ?? []) {
			rows.push({ key: `Knowledge (${source.label ?? source.type ?? "source"})`, value: source.url });
		}
		if (context.includeSkills?.length) rows.push({ key: "Include skills", value: context.includeSkills.join(", ") });
		if (context.excludeSkills?.length) rows.push({ key: "Exclude skills", value: context.excludeSkills.join(", ") });
		labeledReport(ctx, rows);
	} catch (error) {
		if (error instanceof ContextError) return ctx.showError(error.message);
		throw error;
	}
}

async function handleValidate(
	ctx: CommandContext,
	service: ContextService,
	name: string,
	target?: ContextTarget,
	managed?: DelegatedTenant,
): Promise<void> {
	if (!name && !target) return ctx.showError(t("context.validate.usage"));
	try {
		const selected = target ?? service.selectTarget(name);
		const context = service.resolveTarget(selected);
		const result = await service.validateToken({
			apiUrl: context.apiUrl,
			apiToken: context.apiToken,
			delegatedTenant: managed,
			timeoutMs: 5000,
		});
		labeledReport(ctx, [
			{
				key: "Result",
				value:
					result.failureReason === "tenant_mismatch"
						? "Managed tenant identity could not be verified"
						: formatAuthIndicator(result.status, result.latencyMs, result.errorClass),
			},
			{
				key: "Checked",
				value: managed
					? `Namespace access for managed tenant ${managed.routeName}`
					: "Operating tenant namespace access",
			},
			{ key: managed ? "Operating connection" : "Profile", value: contextProfileScope(context) },
			{ key: "Selector", value: contextSelector(context) },
		]);
	} catch (error) {
		ctx.showError(error instanceof Error ? error.message : String(error));
	}
}

async function handleStatus(ctx: CommandContext, service: ContextService): Promise<void> {
	const status = service.getStatus();
	if (!status.isConfigured) {
		ctx.showStatus(t("context.status.notConfigured"), { dim: false });
		return;
	}
	const auth = await service.validateToken({ timeoutMs: 3000 });
	labeledReport(ctx, [
		{ key: "Status", value: formatAuthIndicator(auth.status, auth.latencyMs, auth.errorClass) },
		...(status.activeContextTenant
			? [{ key: status.activeManagedTenant ? "Operating tenant" : "Tenant", value: status.activeContextTenant }]
			: []),
		...(status.activeManagedTenant ? [{ key: "Managed tenant", value: status.activeManagedTenant }] : []),
		...(status.activeContextSelector ? [{ key: "Selector", value: status.activeContextSelector }] : []),
		{ key: "Credentials", value: status.credentialSource === "context" ? "Saved profile" : "Environment" },
		...(status.activeContextNamespace ? [{ key: "Namespace", value: status.activeContextNamespace }] : []),
	]);
}

const EXPORT_KNOWN_FLAGS = new Set(["--include-token"]);

async function handleExport(ctx: CommandContext, service: ContextService, args: string[]): Promise<void> {
	const { positionals, flags } = splitArgs(args, EXPORT_KNOWN_FLAGS);
	if (positionals.length > 1) {
		ctx.showError(t("context.export.usage"));
		return;
	}
	const includeToken = flags.has("--include-token");
	try {
		const target = positionals[0] ? service.selectTarget(positionals[0]) : undefined;
		const bundle = await executeContextOperation(service, { action: "export", target, includeToken });
		ctx.showStatus(JSON.stringify(bundle, null, 2));
	} catch (err) {
		ctx.showError(err instanceof ContextError ? err.message : String(err));
	}
}

async function handleImport(ctx: CommandContext, service: ContextService, rawArgs: string): Promise<void> {
	try {
		const imported = readContextImport(rawArgs);
		if (!imported) return ctx.showError(t("context.import.usage"));
		const result = await executeContextOperation(service, { action: "import", ...imported });
		if (!("imported" in result)) throw new ContextError("Import returned no saved contexts.");
		const bodyLines: string[] = [];
		bodyLines.push(`Imported ${result.imported.length} context${result.imported.length === 1 ? "" : "s"}:`);
		for (const name of result.imported) bodyLines.push(`  + ${name}`);
		if (result.overwritten.length > 0) {
			bodyLines.push(`Overwrote ${result.overwritten.length}: ${result.overwritten.join(", ")}`);
		}
		if (result.skipped.length) bodyLines.push(`Skipped ${result.skipped.length} identical profiles.`);
		ctx.showStatus(renderContextMessage("import", bodyLines.join("\n")), { dim: false });
	} catch (err) {
		ctx.showError(err instanceof ContextError ? err.message : String(err));
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Environment Variable Management
// ═══════════════════════════════════════════════════════════════════════════

async function handleEnvSubcommand(ctx: CommandContext, service: ContextService, args: string[]): Promise<void> {
	const [action, ...rest] = args;
	const arg = rest.join(" ");
	switch (action?.toLowerCase()) {
		case "list":
			return handleEnvList(ctx, service);
		case "set":
			return handleEnvSet(ctx, service, arg);
		case "unset":
			return handleEnvUnset(ctx, service, arg);
		default:
			ctx.showError(t("context.env.unknownAction", { action: action ?? "" }));
	}
}

async function handleEnvList(ctx: CommandContext, service: ContextService): Promise<void> {
	const status = service.getStatus();
	const target = service.activeTarget;
	if (!target) {
		ctx.showError(t("context.env.noActive"));
		return;
	}
	let context: ReturnType<ContextService["resolveTarget"]>;
	try {
		context = service.resolveTarget(target);
	} catch (error) {
		return ctx.showError(error instanceof ContextError ? error.message : String(error));
	}
	if (!context?.env || Object.keys(context.env).length === 0) {
		ctx.showStatus(
			renderContextMessage(`${status.activeContextScope ?? "Profile"} env`, "No custom environment variables."),
			{ dim: false },
		);
		return;
	}
	const rows: TableRow[] = [];
	for (const [key, value] of Object.entries(context.env)) {
		const sensitive = isSensitiveEnvKey(key) || (context.sensitiveKeys ?? []).includes(key);
		rows.push({ key: sanitize(key), value: sensitive ? "••••" : sanitize(value) });
	}
	ctx.showStatus(renderXCSHTable(`${status.activeContextScope ?? "Profile"} env`, rows), { dim: false });
}

async function handleEnvSet(ctx: CommandContext, service: ContextService, args: string): Promise<void> {
	const vars = parseSlashEnvAssignments(args);
	const keys = Object.keys(vars);
	if (keys.length === 0) {
		ctx.showError(t("context.env.set.usage"));
		return;
	}
	const status = service.getStatus();
	const target = service.activeTarget;
	if (!target) {
		ctx.showError(t("context.env.noActive"));
		return;
	}
	try {
		const result = await updateContextEnvironment(service, target, { env: vars });
		const sensitive = service.getActiveSensitiveKeys();
		const bodyLines: string[] = [];
		bodyLines.push(
			`Set ${keys.length} variable${keys.length > 1 ? "s" : ""} on '${status.activeContextScope ?? "the selected profile"}':`,
		);
		for (const key of keys) {
			const lock = result.sensitive.includes(key) ? " (auto-sensitive)" : "";
			const displayValue = sensitive.has(key) || isSensitiveEnvKey(key) ? "***" : vars[key];
			bodyLines.push(`  ${key}=${displayValue}${lock}`);
		}
		ctx.showStatus(renderContextMessage(status.activeContextScope ?? "Profile", bodyLines.join("\n")), {
			dim: false,
		});
		ctx.statusLine?.invalidate();
	} catch (err) {
		ctx.showError(err instanceof ContextError ? err.message : String(err));
	}
}

async function handleEnvUnset(ctx: CommandContext, service: ContextService, args: string): Promise<void> {
	const keys = parseSlashEnvKeys(args);
	if (keys.length === 0) {
		ctx.showError(t("context.env.unset.usage"));
		return;
	}
	const status = service.getStatus();
	const target = service.activeTarget;
	if (!target) {
		ctx.showError(t("context.env.noActive"));
		return;
	}
	try {
		const result = await updateContextEnvironment(service, target, { unset: keys });
		if (result.removed.length === 0) {
			ctx.showStatus(renderContextMessage(status.activeContextScope ?? "Profile", "No matching variables found."), {
				dim: false,
			});
			return;
		}
		ctx.showStatus(
			renderContextMessage(
				status.activeContextScope ?? "Profile",
				`Removed ${result.removed.length} variable${result.removed.length > 1 ? "s" : ""} from '${status.activeContextScope ?? "the selected profile"}':\n${result.removed.map(k => `  ${k}`).join("\n")}`,
			),
			{ dim: false },
		);
		ctx.statusLine?.invalidate();
	} catch (err) {
		ctx.showError(err instanceof ContextError ? err.message : String(err));
	}
}
