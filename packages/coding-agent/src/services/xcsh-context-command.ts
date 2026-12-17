import { getProjectDir, t } from "@f5-sales-demo/pi-utils";
import { type ContextProfileList, listContextProfiles } from "../modes/components/context-profile-list";
import { initTheme, theme } from "../modes/theme/theme";
import {
	executeContextOperation,
	parseSlashEnvAssignments,
	parseSlashEnvKeys,
	readContextImport,
	updateContextEnvironment,
} from "./context-operations";
import { ContextError, ContextService, type ContextTarget, contextProfileScope, profileLocation } from "./xcsh-context";
import {
	AUTH_ENV_KEYS,
	deriveTenantFromUrl,
	isSensitiveEnvKey,
	RESERVED_ENV_KEYS,
	XCSH_API_TOKEN,
	XCSH_API_URL,
	XCSH_TENANT,
} from "./xcsh-env";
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
): Promise<void> {
	const [sub, ...rest] = command.args.trim().split(/\s+/);
	const arg = rest.join(" ");
	const service = await ContextService.getOrInit(undefined, cwd);
	const action = sub?.toLowerCase();
	if (!action || action === "list") {
		const list = listContextProfiles(service, cwd);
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
			return handleValidate(ctx, service, arg, cwd, target);
		case "show":
			return handleShow(ctx, service, arg, cwd, target);
		case "status":
			return handleStatus(ctx, service);
		case "create":
			return ctx.showError("Use /context create for the wizard or xcsh context create URL --token-stdin.");
		case "rename":
			return ctx.showError("Selectors are derived from saved settings. Use /context edit SELECTOR.");
		case "delete":
			return ctx.showError("Use /context delete SELECTOR --confirm.");
		case "export":
			return handleExport(ctx, service, rest, cwd);
		case "import": {
			// Pass the raw args string (everything after the "import" subcommand)
			// rather than the whitespace-tokenized `rest`. Inline JSON values can
			// contain runs of whitespace inside string literals (tabs, multiple
			// spaces) that `command.args.trim().split(/\s+/).join(" ")` would
			// collapse — corrupting the bytes before JSON.parse.
			const rawImportArgs = command.args.trim().replace(/^\S+\s*/, "");
			return handleImport(ctx, service, rawImportArgs, cwd);
		}
		case "link":
			return ctx.showError("Use /context link GLOBAL_SELECTOR.");
		case "unlink":
			return handleUnlink(ctx, service, cwd);
		case "env":
			return handleEnvSubcommand(ctx, service, rest, cwd);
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

async function handleUnlink(ctx: CommandContext, service: ContextService, cwd: string): Promise<void> {
	try {
		const result = await executeContextOperation(service, { action: "unlink" }, cwd);
		ctx.showStatus("repaired" in result ? "Removed the invalid project selection." : "Removed the project link.");
	} catch (error) {
		ctx.showError(error instanceof Error ? error.message : String(error));
	}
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
	} catch (err) {
		if (err instanceof ContextError && name !== "-" && err.message.includes("not found")) {
			ctx.showError(t("context.activate.notFound", { name }));
		} else {
			ctx.showError(err instanceof ContextError ? err.message : String(err));
		}
	}
}

async function handleShow(
	ctx: CommandContext,
	service: ContextService,
	name: string,
	cwd: string,
	selected?: ContextTarget,
): Promise<void> {
	let context: ReturnType<ContextService["resolveTarget"]>;
	let target: ContextTarget;
	try {
		const resolved = selected ?? (name ? service.selectTarget(name, cwd) : service.activeTarget);
		if (!resolved) return ctx.showError(t("context.show.noActive"));
		target = resolved;
		context = service.resolveTarget(target, cwd);
	} catch (error) {
		if (error instanceof ContextError) return ctx.showError(error.message);
		throw error;
	}

	// Derive tenant from URL
	const tenant = deriveTenantFromUrl(context.apiUrl) ?? "";

	const active = !name && !selected ? service.getStatus() : undefined;
	const auth = { status: "unknown" as const, latencyMs: undefined, errorClass: undefined };

	// Build table rows — auth section first
	const rows: TableRow[] = [
		{ key: "Storage", value: profileLocation(target.source) },
		{ key: XCSH_TENANT, value: sanitize(tenant) },
		...(active?.activeManagedTenant ? [{ key: "Managed tenant", value: sanitize(active.activeManagedTenant) }] : []),
		...(active?.activeContextNamespace ? [{ key: "Namespace", value: sanitize(active.activeContextNamespace) }] : []),
		{ key: XCSH_API_URL, value: sanitize(context.apiUrl) },
		{ key: XCSH_API_TOKEN, value: service.maskToken(context.apiToken) },
	];

	// Auth-related env vars
	const authKeys: readonly string[] = AUTH_ENV_KEYS;
	for (const key of authKeys) {
		const value = context.env?.[key];
		if (value) {
			rows.push({
				key: sanitize(key),
				value:
					isSensitiveEnvKey(key) || context.sensitiveKeys?.includes(key)
						? service.maskToken(value)
						: sanitize(value),
			});
		}
	}

	// Auth status indicator
	rows.push({ key: "Status", value: formatAuthIndicator(auth.status, auth.latencyMs, auth.errorClass) });

	// Track where environment section starts
	const envDividerIndex = rows.length;

	if (context.env) {
		for (const [key, value] of Object.entries(context.env)) {
			if (authKeys.includes(key) || RESERVED_ENV_KEYS.has(key)) continue;
			rows.push({
				key: sanitize(key),
				value:
					isSensitiveEnvKey(key) || context.sensitiveKeys?.includes(key)
						? service.maskToken(value)
						: sanitize(value),
			});
		}
	}

	// Metadata section (only rendered when at least one field is present)
	const metaRows: TableRow[] = [];
	if (context.metadata?.createdAt) {
		metaRows.push({ key: "Created", value: formatRelativeTime(context.metadata.createdAt) });
	}
	if (context.metadata?.expiresAt) {
		metaRows.push({ key: "Expires", value: formatExpiration(context.metadata.expiresAt) });
	}
	if (context.metadata?.lastRotatedAt) {
		metaRows.push({ key: "Last Rotated", value: formatRelativeTime(context.metadata.lastRotatedAt) });
	}
	if (context.metadata?.rotateAfterDays) {
		metaRows.push({
			key: "Rotation",
			value: formatRotation(context.metadata.rotateAfterDays, context.metadata?.lastRotatedAt),
		});
	}

	if (context.knowledgeSources && context.knowledgeSources.length > 0) {
		for (const src of context.knowledgeSources) {
			const label = src.label ?? src.type ?? "source";
			metaRows.push({ key: `Knowledge (${label})`, value: sanitize(src.url) });
		}
	}
	if (context.includeSkills && context.includeSkills.length > 0) {
		metaRows.push({ key: "Include Skills", value: sanitize(context.includeSkills.join(", ")) });
	}
	if (context.excludeSkills && context.excludeSkills.length > 0) {
		metaRows.push({ key: "Exclude Skills", value: sanitize(context.excludeSkills.join(", ")) });
	}

	const dividers: Array<{ before: number; label: string }> = [];
	if (rows.length > envDividerIndex) dividers.push({ before: envDividerIndex, label: "Environment" });
	if (metaRows.length > 0) {
		dividers.push({ before: rows.length, label: "Metadata" });
		rows.push(...metaRows);
	}

	ctx.showStatus(renderXCSHTable(contextProfileScope(context), rows, { dividers }), { dim: false });
}

async function handleValidate(
	ctx: CommandContext,
	service: ContextService,
	name: string,
	cwd: string,
	target?: ContextTarget,
): Promise<void> {
	if (!name && !target) {
		ctx.showError(t("context.validate.usage"));
		return;
	}
	try {
		const selected = target ?? service.selectTarget(name, cwd);
		const context = service.resolveTarget(selected, cwd);
		const result = await executeContextOperation(service, { action: "validate", target: selected }, cwd);
		if (!("status" in result)) throw new ContextError("Validation returned no status.");
		const tenant = deriveTenantFromUrl(context.apiUrl) ?? "";
		const rows: TableRow[] = [
			{ key: XCSH_TENANT, value: sanitize(tenant) },
			{ key: XCSH_API_URL, value: sanitize(context.apiUrl) },
			{ key: XCSH_API_TOKEN, value: service.maskToken(context.apiToken) },
			{ key: "Status", value: formatAuthIndicator(result.status, result.latencyMs, result.errorClass) },
		];
		ctx.showStatus(renderXCSHTable(`${contextProfileScope(context)} (validation only)`, rows), { dim: false });
	} catch (err) {
		ctx.showError(err instanceof ContextError ? err.message : String(err));
	}
}

async function handleStatus(ctx: CommandContext, service: ContextService): Promise<void> {
	const status = service.getStatus();
	if (!status.isConfigured) {
		ctx.showStatus(renderContextMessage("status", t("context.status.notConfigured")), { dim: false });
		return;
	}
	const auth = await service.validateToken({ timeoutMs: 3000 });
	const rows: TableRow[] = [
		{ key: "Tenant", value: status.activeContextTenant ?? "(unknown)" },
		...(status.activeManagedTenant ? [{ key: "Managed tenant", value: status.activeManagedTenant }] : []),
		{ key: "Source", value: status.credentialSource },
		{ key: "API URL", value: status.activeContextUrl ?? "(not set)" },
		{ key: "Namespace", value: status.activeContextNamespace ?? "(not set)" },
		{ key: "Status", value: formatAuthIndicator(auth.status, auth.latencyMs, auth.errorClass) },
	];
	ctx.showStatus(renderXCSHTable(status.activeContextScope ?? "status", rows), { dim: false });
}

const EXPORT_KNOWN_FLAGS = new Set(["--include-token"]);

async function handleExport(ctx: CommandContext, service: ContextService, args: string[], cwd: string): Promise<void> {
	const { positionals, flags } = splitArgs(args, EXPORT_KNOWN_FLAGS);
	if (positionals.length > 1) {
		ctx.showError(t("context.export.usage"));
		return;
	}
	const includeToken = flags.has("--include-token");
	try {
		const target = positionals[0] ? service.selectTarget(positionals[0], cwd, "global") : undefined;
		const bundle = await executeContextOperation(service, { action: "export", target, includeToken }, cwd);
		ctx.showStatus(JSON.stringify(bundle, null, 2));
	} catch (err) {
		ctx.showError(err instanceof ContextError ? err.message : String(err));
	}
}

async function handleImport(ctx: CommandContext, service: ContextService, rawArgs: string, cwd: string): Promise<void> {
	try {
		const imported = readContextImport(rawArgs);
		if (!imported) return ctx.showError(t("context.import.usage"));
		const result = await executeContextOperation(service, { action: "import", ...imported }, cwd);
		if (!("imported" in result)) throw new ContextError("Import returned no saved contexts.");
		const bodyLines: string[] = [];
		bodyLines.push(`Imported ${result.imported.length} context${result.imported.length === 1 ? "" : "s"}:`);
		for (const name of result.imported) bodyLines.push(`  + ${name}`);
		if (result.overwritten.length > 0) {
			bodyLines.push(`Overwrote ${result.overwritten.length}: ${result.overwritten.join(", ")}`);
		}
		ctx.showStatus(renderContextMessage("import", bodyLines.join("\n")), { dim: false });
		// Invalidate TUI chrome IF the active context was overwritten. The
		// service's importContexts re-activates the active context when an
		// overwrite touches it, which means #activeContext, bash.environment,
		// and cached auth metadata all mutated. The status-line segment and
		// editor top-border are handler-driven (not listener-driven), so
		// without this the chrome advertises the old tenant until another
		// command triggers a refresh. Match the pattern in handleRename.
		const activeName = service.getStatus().activeContextName;
		if (activeName && result.overwritten.includes(activeName)) {
			ctx.statusLine?.invalidate();
			ctx.updateEditorTopBorder?.();
			ctx.ui?.requestRender();
		}
	} catch (err) {
		ctx.showError(err instanceof ContextError ? err.message : String(err));
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Environment Variable Management
// ═══════════════════════════════════════════════════════════════════════════

async function handleEnvSubcommand(
	ctx: CommandContext,
	service: ContextService,
	args: string[],
	cwd: string,
): Promise<void> {
	const [action, ...rest] = args;
	const arg = rest.join(" ");
	switch (action?.toLowerCase()) {
		case "list":
			return handleEnvList(ctx, service, cwd);
		case "set":
			return handleEnvSet(ctx, service, arg, cwd);
		case "unset":
			return handleEnvUnset(ctx, service, arg, cwd);
		default:
			ctx.showError(t("context.env.unknownAction", { action: action ?? "" }));
	}
}

async function handleEnvList(ctx: CommandContext, service: ContextService, cwd: string): Promise<void> {
	const status = service.getStatus();
	const target = service.activeTarget;
	if (!target) {
		ctx.showError(t("context.env.noActive"));
		return;
	}
	let context: ReturnType<ContextService["resolveTarget"]>;
	try {
		context = service.resolveTarget(target, cwd);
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
		rows.push({ key: sanitize(key), value: sensitive ? service.maskToken(value) : sanitize(value) });
	}
	ctx.showStatus(renderXCSHTable(`${status.activeContextScope ?? "Profile"} env`, rows), { dim: false });
}

async function handleEnvSet(ctx: CommandContext, service: ContextService, args: string, cwd: string): Promise<void> {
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
		const result = await updateContextEnvironment(service, target, { env: vars, allowLegacyEnvKeys: true }, cwd);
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

async function handleEnvUnset(ctx: CommandContext, service: ContextService, args: string, cwd: string): Promise<void> {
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
		const result = await updateContextEnvironment(service, target, { unset: keys }, cwd);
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
