import { type Component, getKeybindings, renderTable, truncateToWidth, visibleWidth } from "@f5-sales-demo/pi-tui";
import { asRecord, isRecord, pluralize } from "@f5-sales-demo/pi-utils";
import { formatKeyHints, KEYBINDINGS } from "../config/keybindings";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { getSymbolTheme, type Theme } from "../modes/theme/theme";
import { CachedOutputBlock, F5_TOOL_BORDER_COLOR, type OutputBlockSection, renderStatusLine } from "../tui";
import { formatTimestamp } from "./render-utils";
import { displayApiText } from "./xcsh-api-presentation";

const TITLE = "Tenant context";
const EXPAND = "app.tools.expand";
const ACTION_LABELS = {
	validate: "Checked the saved profile in place.",
	activate: "Applied the saved profile and checked the connection.",
	status: "Read the active selection and its cached connection check.",
	list: "Enumerated saved F5 Distributed Cloud profiles.",
};
const AUTH_LABELS = {
	connected: "Connected",
	unknown: "Unverified",
	offline: "Offline",
	auth_error: "Authentication failed",
};

type Fields = Record<string, unknown>;
type Action = keyof typeof ACTION_LABELS;
type Auth = keyof typeof AUTH_LABELS;
type Table = { label: string; headers: string[]; rows: string[][] };
type ContextResult = { content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean };

function text(value: unknown): string | undefined {
	return typeof value === "string" ? displayApiText(value, Infinity) || undefined : undefined;
}

function endpoint(value: unknown, restore = false): string | undefined {
	const url = typeof value === "string" ? URL.parse(value) : null;
	if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined;
	if (restore && /^\/managed_tenant\/[a-z0-9-]+$/.test(url.pathname) && /^#[0-9a-f]{64}$/.test(url.hash)) {
		return url.origin + url.pathname + url.hash;
	}
	return url.origin;
}

function selector(value: unknown): string | undefined {
	const label = text(value);
	return label && /^https?:\/\//i.test(label) ? endpoint(label) : label;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function time(value: unknown): string | undefined {
	const millis = finiteNumber(value);
	if (millis === undefined) return undefined;
	const date = new Date(millis);
	return Number.isNaN(date.getTime()) ? undefined : formatTimestamp(date.toISOString());
}

function auth(fields: Fields | null): Auth | undefined {
	const value = fields?.authStatus;
	return typeof value === "string" && Object.hasOwn(AUTH_LABELS, value) ? (value as Auth) : undefined;
}

function parseResult(value: string): Fields | null {
	try {
		return asRecord(JSON.parse(value));
	} catch {
		return null;
	}
}

function fields(
	label: string,
	entries: ReadonlyArray<readonly [string, string | number | boolean | undefined]>,
): Table {
	return {
		label,
		headers: ["Field", "Value"],
		rows: entries.flatMap(([name, value]) => (value !== undefined ? [[name, String(value)]] : [])),
	};
}

function statusTables(status: Fields, state: Auth): Table[] {
	const binding = asRecord(status.activeContextBinding);
	const tenant = asRecord(binding?.tenant);
	const latency = finiteNumber(status.authLatencyMs);
	return [
		fields("Selection", [
			["Profile", text(status.activeContextName)],
			["Selector", selector(status.activeContextSelector)],
			["Storage source", status.activeContextName ? text(status.activeContextSource) : undefined],
			["Scope", text(status.activeContextScope)],
			["Endpoint", endpoint(status.activeContextUrl)],
			["Operating tenant", text(status.activeContextTenant)],
			["Managed tenant", text(status.activeManagedTenant)],
			[
				"Namespace",
				text(status.activeContextNamespace) ?? (status.isConfigured === true ? "Not selected" : undefined),
			],
		]),
		fields("Connection check", [
			["Status", AUTH_LABELS[state]],
			["Configured", typeof status.isConfigured === "boolean" ? (status.isConfigured ? "Yes" : "No") : undefined],
			["Credential source", text(status.credentialSource)],
			["Checked at", time(status.authCheckedAt)],
			["Latency", latency === undefined ? undefined : `${latency} ms`],
			["Token health", text(status.tokenHealth)],
		]),
		fields("Session binding", [
			["Project root", text(binding?.projectRoot)],
			["Profile ID", text(binding?.profileId)],
			["Origin", endpoint(binding?.origin)],
			["Tenant kind", text(tenant?.kind)],
			["Managed tenant ID", text(tenant?.tenantId)],
			["Restore identity", endpoint(status.activeContextRestoreIdentity, true)],
			["Activation generation", finiteNumber(status.activationGeneration)],
			["Context revision", finiteNumber(status.contextRevision)],
		]),
	];
}

function describeFailure(raw: string): string {
	// Service errors can interpolate the supplied selector. Use fixed diagnostics for those errors.
	const message = raw.replace(/^(?:Error|ContextError):\s*/, "").trim();
	if (message.startsWith("Ambiguous context "))
		return "Several saved profiles match. Run /context list and use the exact selector and storage source.";
	if (message.startsWith("Context '") && message.endsWith("Run /context list to inspect available contexts.")) {
		return "The saved profile was not found or its configuration is invalid. Inspect /context list.";
	}
	const known = [
		"Invalid context operation; activation requires a saved context selector",
		"Context selection approval unavailable",
		"Context selection declined",
		"Context selection cancelled",
		"Context selection cancelled after activation; inspect status before continuing",
		"Context changed during validation; inspect status before querying resources",
		"Context selection changed during approval. Inspect and retry the selection.",
		"Context selection changed during verification. Inspect and retry the selection.",
		"Plan mode: context selection cannot change",
		"Tenant endpoint is invalid; edit its HTTPS URL before activation.",
		"Unable to verify the saved managed tenant. Select the profile and recheck its Delegated Access.",
	];
	return known.includes(message)
		? message
		: "The context operation failed. Inspect /context status and the saved profiles.";
}

function summaryLine(description: string, theme: Theme, width: number, expandable = false, scope?: string): string {
	const line = renderStatusLine({ title: TITLE, description }, theme);
	const summary = scope ? `${line} · ${theme.fg("toolOutput", scope)}` : line;
	const bindings = getKeybindings();
	const keys = bindings.getDefinition(EXPAND) ? bindings.getKeys(EXPAND) : KEYBINDINGS[EXPAND].defaultKeys;
	const hint = expandable ? formatKeyHints(keys) : "";
	const hinted = hint ? `${summary} ${theme.fg("dim", `(${hint} for details)`)}` : summary;
	return visibleWidth(hinted) <= width ? hinted : truncateToWidth(summary, width);
}

export const xcshContextToolRenderer = {
	inline: true,
	mergeCallAndResult: true,

	renderCall(_args: unknown, _options: RenderResultOptions, theme: Theme): Component {
		return { render: width => [summaryLine("Pending…", theme, width)], invalidate() {} };
	},

	renderResult(result: ContextResult, options: RenderResultOptions, theme: Theme, args: unknown): Component {
		const request = asRecord(args);
		const action = request?.action;
		const operation =
			typeof action === "string" && Object.hasOwn(ACTION_LABELS, action) ? (action as Action) : undefined;
		const raw = result.content
			.filter(part => part.type === "text")
			.map(part => part.text ?? "")
			.join("\n");
		const parsed = parseResult(raw);
		const details = asRecord(result.details);
		let summary = "Details unavailable";
		let note = "This result does not contain recognized tenant context details.";
		let scope: string | undefined;
		let requestedSelector: string | undefined;
		let tables: Table[] = [];
		if (result.isError) {
			summary = "Tool error";
			note = describeFailure(raw);
		} else if (operation === "list") {
			const profiles = parsed?.contexts ?? details?.contexts;
			const rows = Array.isArray(profiles) && profiles.every(isRecord) ? profiles : undefined;
			const savedCount = finiteNumber(details?.contextCount);
			const count =
				rows?.length ??
				(savedCount !== undefined && Number.isSafeInteger(savedCount) && savedCount >= 0 ? savedCount : undefined);
			if (count !== undefined) {
				summary = `${count} saved ${pluralize("profile", count)}`;
				note = rows ? ACTION_LABELS.list : "The saved profile rows are unavailable in this result.";
				if (rows?.length) {
					tables = [
						{
							label: "Saved profiles",
							headers: ["Selector", "Storage source", "Endpoint", "Namespace", "Managed tenant"],
							rows: rows.map(profile => [
								selector(profile.selector) ?? "—",
								text(profile.source) ?? "—",
								endpoint(profile.apiUrl) ?? "—",
								text(profile.namespace) ?? "—",
								text(profile.managedTenant) ?? "—",
							]),
						},
					];
				}
			}
		} else if (operation === "validate") {
			const profile = auth(details) ? details : parsed;
			const state = auth(profile);
			if (profile && state) {
				summary = state === "connected" ? "Saved profile verified" : AUTH_LABELS[state];
				scope = selector(profile.selector);
				requestedSelector = scope;
				note = ACTION_LABELS.validate;
				const latency = finiteNumber(profile.latencyMs);
				tables = [
					fields("Saved profile", [
						["Endpoint", endpoint(profile.apiUrl)],
						["Saved namespace", text(profile.namespace)],
						["Managed tenant", text(profile.managedTenant)],
						["Connection", AUTH_LABELS[state]],
						["Latency", latency === undefined ? undefined : `${latency} ms`],
					]),
				];
			}
		} else if (operation) {
			const status = auth(details) ? details : parsed;
			const state = auth(status);
			if (status && state) {
				const tenant = text(status.activeManagedTenant) ?? text(status.activeContextTenant);
				const namespace = text(status.activeContextNamespace);
				const missing = status.isConfigured === false || status.credentialSource === "none";
				if (!missing) scope = tenant && namespace ? `${tenant}:${namespace}` : tenant;
				if (operation === "activate") requestedSelector = selector(request?.selector);
				summary = missing
					? "No active context"
					: state === "connected"
						? operation === "activate"
							? "Verified"
							: "Connected (last check)"
						: AUTH_LABELS[state];
				note =
					operation === "activate" && state === "unknown"
						? "Applied the saved profile. Connection verification is unavailable."
						: ACTION_LABELS[operation];
				tables = statusTables(status, state);
			}
		}

		const requestTable = fields("Request", [
			["Action", operation],
			["Selector", requestedSelector],
			["Storage source", request?.source === "local" || request?.source === "global" ? request.source : undefined],
		]);
		const block = new CachedOutputBlock();
		return {
			render(width) {
				if (options.isPartial) return [summaryLine("Pending…", theme, width)];
				if (!options.expanded || width < 5) return [summaryLine(summary, theme, width, true, scope)];
				const sections: OutputBlockSection[] = [{ lines: [note] }];
				for (const table of [requestTable, ...tables]) {
					if (!table.rows.length) continue;
					sections.push({
						label: theme.fg("toolTitle", table.label),
						lines: renderTable(table.headers, table.rows, width - 3, {
							symbols: getSymbolTheme().table,
							bold: value => theme.bold(value),
							compact: true,
						}),
					});
				}
				return block.render(
					{
						header: summaryLine(summary, theme, width, false, scope),
						sections,
						width,
						borderColor: F5_TOOL_BORDER_COLOR,
					},
					theme,
				);
			},
			invalidate() {
				block.invalidate();
			},
		};
	},
};
