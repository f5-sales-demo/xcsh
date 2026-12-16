/** TUI renderer for the xcsh_api tool — rich, context-aware visualization for F5 XC API calls. */
import type { Component } from "@f5-sales-demo/pi-tui";
import { renderTable, Text } from "@f5-sales-demo/pi-tui";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import type { Theme, ThemeColor } from "../modes/theme/theme";
import { getSymbolTheme, highlightCode } from "../modes/theme/theme";
import { formatXcshRequestScope, xcshPathNamespace } from "../services/xcsh-request-scope";
import { CachedOutputBlock, F5_TOOL_BORDER_COLOR, renderStatusLine } from "../tui";
import {
	formatErrorMessage,
	formatTimestamp,
	humanizeResourceType,
	addSection as pushSection,
	replaceTabs,
	stripEmpty,
} from "./render-utils";
import type { XcshApiToolDetails } from "./xcsh-api";

const TOOL_TITLE = "XC-API";
const MAX_RESPONSE_LINES = 80;
const MAX_PAYLOAD_LINES = 30;

type XcshApiRenderArgs = {
	method?: string;
	path?: string;
	paths?: string[];
	params?: Record<string, string>;
	payload?: unknown;
};

const METHOD_COLORS: Partial<Record<string, ThemeColor>> = {
	POST: "chromeAccent",
	PUT: "contentAccent",
	PATCH: "contentAccent",
	DELETE: "warning",
};

function statusColor(status: number): ThemeColor {
	return status < 300 ? "success" : status < 400 ? "warning" : "error";
}

function stripProtobufPrefix(message: string): string {
	return message.replace(/^ves\.io\.schema\.\S+:\s*/i, "");
}
function tryPrettyJson(text: string): string | null {
	try {
		return JSON.stringify(JSON.parse(text.trim()), null, 2);
	} catch {
		return null;
	}
}

function tableLines(headers: string[], rows: string[][], width: number, theme: Theme): string[] {
	return renderTable(headers, rows, Math.max(1, width - 3), {
		symbols: getSymbolTheme().table,
		bold: value => theme.bold(value),
		compact: true,
	});
}

function settingFields(data: Record<string, unknown>, keys: string[]): string[] {
	return keys.map(key => `${key}: ${data[key] === undefined ? "Absent" : JSON.stringify(data[key])}`);
}
function buildResourceSummary(
	parsed: Record<string, unknown>,
	_pathParts: string[],
	method: string,
	uiTheme: Theme,
): { label: string; lines: string[] } | null {
	const metadata = parsed.metadata as Record<string, unknown> | undefined;
	const sysMeta = parsed.system_metadata as Record<string, unknown> | undefined;
	if (!metadata || typeof metadata.name !== "string") return null;

	const lines: string[] = [];
	lines.push(uiTheme.fg("toolOutput", `  name:      ${metadata.name}`));
	if (typeof metadata.namespace === "string") lines.push(uiTheme.fg("dim", `  namespace: ${metadata.namespace}`));
	if (typeof sysMeta?.uid === "string") lines.push(uiTheme.fg("dim", `  uid:       ${sysMeta.uid}`));
	const createdAt = sysMeta?.creation_timestamp;
	if (typeof createdAt === "string") lines.push(uiTheme.fg("dim", `  created:   ${formatTimestamp(createdAt)}`));
	const creatorId = sysMeta?.creator_id;
	if (typeof creatorId === "string") lines.push(uiTheme.fg("dim", `  creator:   ${creatorId}`));
	if (metadata.disable === true) lines.push(uiTheme.fg("warning", `  status:    DISABLED`));

	const isMutating = method === "POST" || method === "PUT" || method === "PATCH";
	const label = isMutating ? (method === "POST" ? "Created" : "Updated") : "Summary";
	return { label: uiTheme.fg("toolTitle", label), lines };
}

/**
 * Split the text content from the tool result into its constituent parts.
 *
 * Tool result text format:
 * - Success: `"200 OK\n\ncompactJSON"`
 * - Error:   `"404 Not Found\n\ncompactJSON\n\nguidanceText"`
 *
 * The compact JSON has no internal newlines (produced by `JSON.stringify(JSON.parse(raw))`
 * in xcsh-api.ts), so splitting on `\n\n` is reliable.
 */
function splitResultContent(textContent: string, isError: boolean): { json?: string; guidance?: string; raw: string } {
	// Strip status line prefix (e.g. "200 OK\n\n") only when the first line looks like an HTTP status
	const bodyStart = textContent.indexOf("\n\n");
	const firstLine = textContent.slice(0, bodyStart >= 0 ? bodyStart : textContent.length).trim();
	const isStatusLine = /^\d{3}(\s|$)/.test(firstLine);
	const body = isStatusLine && bodyStart >= 0 ? textContent.slice(bodyStart + 2) : textContent;

	if (!isError) {
		const pretty = tryPrettyJson(body);
		if (pretty) return { json: pretty, raw: body };
		// Body may contain "compactJSON\n\nAI guidance text" — split and discard guidance for display
		const split = body.indexOf("\n\n");
		if (split >= 0) {
			const jsonPart = body.slice(0, split);
			const prettyPart = tryPrettyJson(jsonPart);
			if (prettyPart) return { json: prettyPart, raw: body };
		}
		return { raw: body };
	}

	// Error: body is "compactJSON\n\nguidanceText"
	const guidanceSplit = body.indexOf("\n\n");
	if (guidanceSplit >= 0) {
		const jsonPart = body.slice(0, guidanceSplit);
		const guidancePart = body.slice(guidanceSplit + 2);
		const pretty = tryPrettyJson(jsonPart);
		if (pretty) return { json: pretty, guidance: guidancePart.trim(), raw: body };
		// First part isn't JSON — treat whole body as guidance
		return { guidance: body.trim(), raw: body };
	}

	// No double newline — might be just JSON or just text
	const pretty = tryPrettyJson(body);
	return pretty ? { json: pretty, raw: body } : { guidance: body.trim(), raw: body };
}

export const xcshApiToolRenderer = {
	renderCall(args: XcshApiRenderArgs, _options: RenderResultOptions, uiTheme: Theme): Component {
		const method = args.method ?? "???";
		const methodColor = METHOD_COLORS[method];
		const methodText = methodColor ? uiTheme.fg(methodColor, method) : method;
		const batchPaths = args.paths?.filter(Boolean);
		const description =
			batchPaths && batchPaths.length > 0
				? `${methodText} ${uiTheme.fg("muted", `batch (${batchPaths.length} paths)`)}`
				: `${methodText} ${uiTheme.fg("muted", args.path ?? "\u2026")}`;
		const text = renderStatusLine(
			{
				icon: "pending",
				title: TOOL_TITLE,
				description,
			},
			uiTheme,
		);
		return new Text(text, 0, 0);
	},

	renderResult(
		result: { content: Array<{ type: string; text?: string }>; details?: XcshApiToolDetails; isError?: boolean },
		options: RenderResultOptions,
		uiTheme: Theme,
		args?: XcshApiRenderArgs,
	): Component {
		const details = result.details;
		const method = details?.method ?? args?.method ?? "???";
		const url = details?.url;
		const isError = result.isError === true;
		const context = details?.contextName ? uiTheme.fg("muted", `Context ${details.contextName}`) : undefined;

		// Resolve display path: prefer the resolved URL pathname, fall back to template path
		let displayPath = details?.resolvedPath ?? args?.path ?? "…";
		if (!details?.resolvedPath && url) {
			try {
				displayPath = new URL(url).pathname;
			} catch {
				// Malformed URL — fall through to args.path
			}
		}
		// Path intelligence: extract resource name and compact display path
		const pathParts = displayPath.split("/").filter(Boolean);
		const resourceName = pathParts.at(-1) ?? "";

		const status = details?.status ?? 0;
		const statusText = status > 0 ? `${status}` : "failed";
		const scopeLines = details?.scope
			? [formatXcshRequestScope(details.scope), ...(details.contextName ? [`Context ${details.contextName}`] : [])]
			: [];

		// Fallback: error without structured details (e.g. missing context/credentials)
		if (isError && !details) {
			const errorText = result.content?.find(c => c.type === "text")?.text;
			return new Text(formatErrorMessage(errorText, uiTheme), 0, 0);
		}

		// --- Batch mode: simplified rendering for multi-path concurrent GETs ---
		if (details?.batchSize) {
			const countParts: string[] = [];
			if (details.batchTotalItems !== undefined) countParts.push(`${details.batchTotalItems} confirmed members`);
			if (details.batchExternalVisibleItems)
				countParts.push(`${details.batchExternalVisibleItems} external-visible`);
			if (details.batchUnknownScopeItems) countParts.push(`${details.batchUnknownScopeItems} unknown-scope`);
			const scope = [details.batchTenant, details.batchNamespace].filter(Boolean).join(" / ");
			const batchDesc = details.scope ? "" : [scope, context, countParts.join(", ")].filter(Boolean).join(" · ");
			const successCount = details.batchSuccessCount ?? 0;
			const batchStatus = uiTheme.fg(
				successCount === details.batchSize ? "success" : successCount === 0 ? "error" : "warning",
				`[${successCount}/${details.batchSize} ok]`,
			);
			const batchHeader = renderStatusLine(
				{
					title: TOOL_TITLE,
					titleColor: "contentAccent",
					description: [`GET ${statusText} ${batchStatus}`, batchDesc].filter(Boolean).join(" "),
					meta: details.cacheHit
						? ["Cache hit"]
						: details.durationMs
							? [uiTheme.fg("dim", `${details.durationMs}ms`)]
							: undefined,
				},
				uiTheme,
			);
			const bodyText = result.content?.find(c => c.type === "text")?.text ?? "";
			const bodyLines = (
				options.expanded && details.batchOutcomes ? (tryPrettyJson(bodyText) ?? bodyText) : bodyText
			)
				.split("\n")
				.map(line => replaceTabs(line));
			const batchSections: Array<{ label?: string; lines: string[] }> = [];
			const MAX_BATCH_LINES = 120;
			if (bodyLines.length > MAX_BATCH_LINES) {
				const truncated = bodyLines.slice(0, MAX_BATCH_LINES);
				truncated.push(uiTheme.fg("dim", `\u2026 ${bodyLines.length - MAX_BATCH_LINES} more lines`));
				batchSections.push({ label: uiTheme.fg("toolTitle", "Inventory"), lines: truncated });
			} else {
				batchSections.push({ label: uiTheme.fg("toolTitle", "Inventory"), lines: bodyLines });
			}
			const batchBlock = new CachedOutputBlock();
			return {
				render(width: number): string[] {
					const state = options.isPartial ? "pending" : isError ? "error" : status === 207 ? "warning" : "success";
					const outcomes = details.batchOutcomes;
					const sections = outcomes
						? [
								{ lines: [...scopeLines, countParts.join(", ")].filter(Boolean) },
								{
									label: uiTheme.fg("toolTitle", "Per-path inventory"),
									lines: tableLines(
										["Kind", "HTTP", "Confirmed", "External", "Unknown"],
										outcomes.map(outcome => {
											const namespace = xcshPathNamespace(outcome.path);
											const kind = outcome.path.split("/").at(-1) ?? outcome.path;
											const name =
												namespace && details.scope?.namespaces.length !== 1 ? `${namespace}/${kind}` : kind;
											const { counts, morePages } = outcome;
											return [
												morePages ? `${name} (more pages)` : name,
												outcome.status ? String(outcome.status) : "No response",
												counts === undefined ? "—" : String(counts.confirmed),
												counts === undefined ? "—" : String(counts.external),
												counts === undefined ? "—" : String(counts.unknown),
											];
										}),
										width,
										uiTheme,
									),
								},
								...(options.expanded
									? [
											{ label: "Request paths", lines: [...new Set(outcomes.map(outcome => outcome.path))] },
											...batchSections,
										]
									: []),
							]
						: batchSections;
					return batchBlock.render(
						{ header: batchHeader, state, sections, width, borderColor: F5_TOOL_BORDER_COLOR },
						uiTheme,
					);
				},
				invalidate() {
					batchBlock.invalidate();
				},
			};
		}

		// --- Header: METHOD [STATUS] full-path ---
		const methodColor = METHOD_COLORS[method];
		const methodText = methodColor ? uiTheme.fg(methodColor, method) : method;
		const statusDisplay = details?.errorCodeLabel ? `${statusText} ${details.errorCodeLabel}` : statusText;
		const statusBadge = uiTheme.fg(status > 0 ? statusColor(status) : "error", `[${statusDisplay}]`);

		const meta: string[] = context && !details?.scope ? [context] : [];
		if (isError && details?.requestId) meta.push(uiTheme.fg("dim", `req:${details.requestId.slice(0, 8)}`));
		if (details?.retried) meta.push(uiTheme.fg("warning", "retried"));

		const header = renderStatusLine(
			{
				title: TOOL_TITLE,
				titleColor: "contentAccent",
				description: `${methodText} ${statusBadge} ${uiTheme.fg("muted", displayPath)}`,
				meta: meta.length > 0 ? meta : undefined,
			},
			uiTheme,
		);

		// --- Body sections ---
		const { json, guidance, raw } = splitResultContent(
			result.content?.find(c => c.type === "text")?.text ?? "",
			isError,
		);
		const sections: Array<{ label?: string; lines: string[] }> = scopeLines.length ? [{ lines: scopeLines }] : [];

		const addSection = (label: string, lines: string[], maxLines?: number): void => {
			pushSection(sections, label, lines, uiTheme, maxLines);
		};

		// Section: Request payload — show resolved body (actual JSON sent to API)
		if (method !== "GET" && (details?.resolvedPayload || args?.payload)) {
			try {
				const payloadSource = details?.resolvedPayload ? JSON.parse(details.resolvedPayload) : args?.payload;
				const prettyPayload = JSON.stringify(payloadSource, null, 2);
				const payloadLines = highlightCode(prettyPayload, "json");
				const sanitized = payloadLines.map(line => replaceTabs(line));
				addSection("Request", sanitized, MAX_PAYLOAD_LINES);
			} catch {
				// Payload not serializable — skip section
			}
		}

		// Section: Response body — syntax-highlighted JSON or plain text
		// Parse JSON once for all intelligence branches
		const emptyBody = json === "{}" || (!json && (!raw.trim() || raw.trim() === "{}"));
		const parsed =
			json && !emptyBody
				? (() => {
						try {
							return JSON.parse(json) as Record<string, unknown>;
						} catch {
							return null;
						}
					})()
				: null;
		const emptyList = Array.isArray(parsed?.items) && (parsed!.items as unknown[]).length === 0;
		const namespaceInventory = displayPath === "/api/web/namespaces";
		const tenantSettings = displayPath === "/api/web/namespaces/system/tenant/settings";
		const itemRows =
			details?.scope && !isError && Array.isArray(parsed?.items)
				? (parsed.items as Record<string, unknown>[]).map(item => {
						const metadata = item?.metadata as Record<string, unknown> | undefined;
						const name = String(item?.name ?? metadata?.name ?? "Unavailable");
						const state = item?.state ?? item?.status;
						return [
							name,
							namespaceInventory
								? name === details.scope?.activeNamespace
									? "Active"
									: ""
								: typeof state === "string"
									? state
									: item?.disabled === true || metadata?.disable === true
										? "Disabled"
										: item?.disabled === false || metadata?.disable === false
											? "Enabled"
											: "Absent",
						];
					})
				: undefined;
		const settingsKeys = ["sso_enabled", "scim_enabled", "otp_enabled", "otp_status", "max_credentials_expiry"];
		const isScopedDetail = Boolean(details?.scope && method === "GET" && !isError);

		if (tenantSettings && json && !isError) {
			const settings = parsed ?? {};
			addSection("Tenant settings", settingFields(settings, settingsKeys));
			if (options.expanded) {
				const otherKeys = Object.keys(settings).filter(key => !settingsKeys.includes(key));
				if (otherKeys.length) addSection("Other returned fields", settingFields(settings, otherKeys));
			}
		} else if ((emptyBody || emptyList) && !guidance) {
			if (emptyList) {
				addSection("Response", [uiTheme.fg("dim", "No items found.")]);
			}
			// Empty mutation bodies ({}) are handled by the Result section below \u2014 no Response section needed
		} else if (json && parsed) {
			// Branch 1: List response with named items — compact summary
			const items = parsed.items;
			if (itemRows?.length) {
				if (parsed.next_page) addSection("Pagination", ["More pages available."]);
			} else if (Array.isArray(items) && items.length > 0) {
				const itemEntries = (items as Array<Record<string, unknown>>)
					.map(item => {
						const name = typeof item.name === "string" ? item.name : null;
						return name ? { name, disabled: item.disabled === true } : null;
					})
					.filter(Boolean) as Array<{ name: string; disabled: boolean }>;
				if (itemEntries.length > 0) {
					const maxListItems = 20;
					const displayed = itemEntries.slice(0, maxListItems);
					const summaryLines = displayed.map(({ name, disabled }) =>
						disabled
							? `  ${uiTheme.fg("dim", name)} ${uiTheme.fg("warning", "DISABLED")}`
							: uiTheme.fg("toolOutput", `  ${name}`),
					);
					if (itemEntries.length > maxListItems)
						summaryLines.push(uiTheme.fg("dim", `  … and ${itemEntries.length - maxListItems} more`));
					addSection(`Response (${itemEntries.length} items)`, summaryLines, maxListItems + 1);
				}
			} else {
				// Branch 2: Single resource with metadata — summary + noise-reduced JSON
				const summary = !isError ? buildResourceSummary(parsed, pathParts, method, uiTheme) : null;
				if (summary) sections.push(summary);
				const spec = parsed.spec;
				const showConfigFields =
					isScopedDetail &&
					pathParts.at(-2) === "tenant_configurations" &&
					spec &&
					typeof spec === "object" &&
					!Array.isArray(spec);
				if (showConfigFields) {
					const config = spec as Record<string, unknown>;
					const keys = Object.keys(config).filter(key => /session|expir/i.test(key));
					if (keys.length) addSection("Session and credential settings", settingFields(config, keys));
				}
				const isMutating = method === "POST" || method === "PUT" || method === "PATCH";

				// Determine if JSON body should be suppressed
				let apiErrorMessage: string | undefined;
				if (isError && typeof parsed.message === "string" && parsed.message) {
					apiErrorMessage = stripProtobufPrefix(parsed.message);
				}
				const skipJsonBody = (summary && isMutating) || (isError && (apiErrorMessage || guidance));

				// Show extracted API error for errors without statusGuidance (400, 422, etc.)
				if (apiErrorMessage && !guidance) {
					addSection("Error", [uiTheme.fg("error", apiErrorMessage)]);
				}

				if (!skipJsonBody && (options.expanded || !isScopedDetail || !summary)) {
					const displayJson = JSON.stringify(stripEmpty(parsed), null, 2) ?? json;
					const jsonLines = displayJson.split("\n");
					const highlighted = isError
						? jsonLines.map(line => uiTheme.fg("dim", replaceTabs(line)))
						: highlightCode(displayJson, "json").map(line => replaceTabs(line));

					let keyCount: number | undefined;
					if (typeof parsed === "object" && !Array.isArray(parsed)) keyCount = Object.keys(parsed).length;
					const responseLabel =
						keyCount !== undefined && keyCount > 0 ? `Response (${keyCount} keys)` : "Response";
					addSection(responseLabel, highlighted, MAX_RESPONSE_LINES);
				}
			}
		} else if (json) {
			// Non-parseable JSON — render raw
			const highlighted = isError
				? json.split("\n").map(line => uiTheme.fg("dim", replaceTabs(line)))
				: highlightCode(json, "json").map(line => replaceTabs(line));
			addSection("Response", highlighted);
		} else if (raw.trim() && !guidance) {
			// Non-JSON, non-guidance body
			addSection(
				"Response",
				raw
					.trim()
					.split("\n")
					.map(line => uiTheme.fg("toolOutput", replaceTabs(line))),
			);
		}

		// Section: Result — human-readable glyph status at the bottom of the panel
		{
			const resultLines: string[] = [];
			const infoIcon = uiTheme.styledSymbol("status.success", "chromeAccent");
			const errorIcon = uiTheme.styledSymbol("status.error", "error");

			if (isError) {
				if (details?.replacementId)
					resultLines.push(
						uiTheme.fg(
							"warning",
							`Replacement ${details.replacementId}: ${details.replacementStage ?? "pending"}. Resume this ID; do not DELETE again.`,
						),
					);
				const apiMessage =
					parsed && typeof parsed.message === "string" ? stripProtobufPrefix(parsed.message) : undefined;
				const errorLabel = apiMessage ?? (status > 0 ? `Request failed (${status})` : "Request failed");
				resultLines.push(`${errorIcon} ${uiTheme.fg("warning", errorLabel)}`);
				if (guidance) resultLines.push(`  ${uiTheme.fg("dim", `Try: ${guidance}`)}`);
			} else if (details?.replacementStage === "complete" && parsed) {
				resultLines.push(`${infoIcon} Recreated ${details.resourceLabel ?? resourceName}`);
				resultLines.push(
					uiTheme.fg(
						"dim",
						`Verified type ${String(parsed.targetSelections)} and new UID ${String(parsed.newUid)}`,
					),
				);
				resultLines.push(uiTheme.fg("warning", "Cutover caused downtime; the VIP may have changed."));
			} else if (details?.mutationVerb && details?.resourceLabel) {
				resultLines.push(`${infoIcon} ${details.mutationVerb} ${details.resourceLabel}`);
			} else if (method === "GET" && parsed) {
				const items = parsed.items;
				if (Array.isArray(items)) {
					const rawType = pathParts.at(-1) ?? "items";
					const typeLabel = humanizeResourceType(rawType);
					const plural = items.length === 1 ? typeLabel : `${typeLabel}s`;
					resultLines.push(`${infoIcon} ${items.length} ${plural}`);
				} else {
					const rawType = pathParts.at(-2) ?? "";
					const name = resourceName ?? "";
					const label = rawType && name ? `${humanizeResourceType(rawType)} '${name}'` : displayPath;
					resultLines.push(`${infoIcon} Loaded ${label}`);
				}
			} else if (status >= 200 && status < 300) {
				resultLines.push(`${infoIcon} OK`);
			}

			if (resultLines.length > 0) addSection("Result", resultLines);
		}

		// --- Render with CachedOutputBlock ---
		const outputBlock = new CachedOutputBlock();

		return {
			render(width: number): string[] {
				const state = options.isPartial ? "pending" : isError ? "error" : "success";
				return outputBlock.render(
					{
						header,
						state,
						sections: itemRows?.length
							? [
									...sections.slice(0, 1),
									{
										label: uiTheme.fg("toolTitle", namespaceInventory ? "Visible namespaces" : "Objects"),
										lines: tableLines(
											[
												namespaceInventory ? "Namespace" : "Name",
												namespaceInventory ? "Selection" : "State",
											],
											options.expanded ? itemRows : itemRows.slice(0, 10),
											width,
											uiTheme,
										).concat(
											!options.expanded && itemRows.length > 10 ? [`${itemRows.length - 10} more rows`] : [],
										),
									},
									...sections.slice(1),
								]
							: sections,
						width,
						borderColor: F5_TOOL_BORDER_COLOR,
					},
					uiTheme,
				);
			},
			invalidate() {
				outputBlock.invalidate();
			},
		};
	},
	mergeCallAndResult: true,
	inline: true,
};
