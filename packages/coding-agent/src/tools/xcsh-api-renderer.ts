/** TUI presentation for the xcsh_api tool. */
import { type Component, renderTable, Text, truncateToWidth } from "@f5-sales-demo/pi-tui";
import { isContextId } from "@f5-sales-demo/pi-utils";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { getSymbolTheme, type Theme, type ThemeColor } from "../modes/theme/theme";
import { xcshPathname, xcshQueryKind } from "../services/xcsh-api-paths";
import { auditContinuationLines } from "../services/xcsh-audit-cursors";
import {
	formatXcshRequestScope,
	xcshDisplayPath,
	xcshPathIsTenantWide,
	xcshPathNamespace,
} from "../services/xcsh-request-scope";
import { CachedOutputBlock, F5_TOOL_BORDER_COLOR, renderStatusLine } from "../tui";
import { formatErrorMessage, formatTimestamp, humanizeResourceType, addSection as pushSection } from "./render-utils";
import type { XcshApiToolDetails } from "./xcsh-api";
import {
	apiEvidence,
	apiFields,
	apiRequestEvidence,
	configPreview,
	displayApiText,
	parseApiJson,
	summarizeXcshQuery,
} from "./xcsh-api-presentation";

const TOOL_TITLE = "XC-API";
const MAX_RESPONSE_LINES = 80;

type XcshApiRenderArgs = {
	method?: string;
	path?: string;
	paths?: string[];
	params?: Record<string, string>;
	payload?: unknown;
};

type Section = { label?: string; lines: string[] };
type ApiResult = { content: Array<{ type: string; text?: string }>; details?: XcshApiToolDetails; isError?: boolean };

const METHOD_COLORS: Partial<Record<string, ThemeColor>> = {
	POST: "chromeAccent",
	PUT: "contentAccent",
	PATCH: "contentAccent",
	DELETE: "warning",
};

function methodLabel(method: string, theme: Theme): string {
	const color = METHOD_COLORS[method];
	return color ? theme.fg(color, method) : displayApiText(method);
}

function resultComponent(
	header: string,
	sections: Section[],
	state: "pending" | "success" | "error" | "warning",
	theme: Theme,
	collection?: { headers: string[]; rows: string[][]; label: string },
): Component {
	const block = new CachedOutputBlock();
	return {
		render(width) {
			const content = collection
				? [
						...sections,
						{
							label: theme.fg("toolTitle", collection.label),
							lines: renderTable(
								collection.headers,
								collection.rows,
								Math.max(1, width - 3),
								{ symbols: getSymbolTheme().table, bold: value => theme.bold(value), compact: true },
								["left", "left"],
								[{ minWidth: 10 }, { minWidth: collection.headers[1].length }],
							),
						},
					]
				: sections;
			return block.render({ header, state, sections: content, width, borderColor: F5_TOOL_BORDER_COLOR }, theme);
		},
		invalidate() {
			block.invalidate();
		},
	};
}

/** Retain the saved result format of an optional HTTP line, JSON, and optional guidance. */
function resultContent(text: string): { value: unknown; raw: string; guidance?: string } {
	const raw = text.replace(/^\d{3}(?:[ \t][^\n]*)?\n\n/, "").trim();
	const value = parseApiJson(raw);
	if (value !== undefined) return { value, raw };
	const split = raw.indexOf("\n\n");
	if (split >= 0) {
		const leading = parseApiJson(raw.slice(0, split));
		if (leading !== undefined) return { value: leading, raw, guidance: raw.slice(split + 2).trim() };
	}
	return { value: undefined, raw };
}

function settingFields(data: Record<string, unknown>, keys: string[]): string[] {
	return keys.flatMap(key => {
		const value = data[key];
		if (value === undefined) return [`${key}: Absent`];
		if (key === "max_credentials_expiry") {
			const duration = apiFields(value);
			const seconds = duration?.seconds;
			if (typeof seconds === "number" || (typeof seconds === "string" && /^\d+$/.test(seconds))) {
				return [`${key}.seconds: ${seconds}`];
			}
		}
		return apiEvidence({ [key]: value }, 10);
	});
}

function batchSections(
	details: XcshApiToolDetails,
	text: string,
	expanded: boolean,
	theme: Theme,
	scope: string[],
): Section[] {
	const counts = [];
	if (details.batchTotalItems !== undefined) counts.push(`${details.batchTotalItems} confirmed members`);
	if (details.batchExternalVisibleItems) counts.push(`${details.batchExternalVisibleItems} external-visible`);
	if (details.batchUnknownScopeItems) counts.push(`${details.batchUnknownScopeItems} unknown-scope`);
	const sections: Section[] = [{ lines: [...scope, counts.join(", ")].filter(Boolean) }];
	const outcomes = details.batchOutcomes;
	const { value, raw } = resultContent(text);
	if (!outcomes) {
		const legacy = apiFields(value);
		if (legacy) pushSection(sections, "Inventory", apiEvidence(legacy, 30), theme);
		else if (value === undefined && raw)
			pushSection(
				sections,
				"Inventory",
				raw
					.split("\n")
					.slice(0, 30)
					.map(line => displayApiText(line)),
				theme,
			);
		return sections;
	}

	const lines = outcomes.flatMap(({ path, status, counts, morePages }) => {
		const namespace = xcshPathNamespace(path);
		const kind = xcshPathname(path).split("/").at(-1) ?? path;
		const label = namespace && details.scope?.namespaces.length !== 1 ? `${namespace}/${kind}` : kind;
		const outcome = status ? `HTTP ${status}` : "No HTTP response";
		const membership = counts
			? `${counts.confirmed} confirmed${counts.external ? ` · ${counts.external} external-visible` : ""}${counts.unknown ? ` · ${counts.unknown} unknown-scope` : ""}`
			: "counts unavailable";
		const summary = `${displayApiText(label)} · ${outcome} · ${membership}`;
		return morePages ? [summary, "  More pages available."] : [summary];
	});
	const partial = outcomes.some(
		outcome => !outcome.counts || outcome.morePages || outcome.status < 200 || outcome.status >= 300,
	);
	if (partial) sections[0]!.lines.push("Inventory incomplete.");
	pushSection(sections, "Per-path inventory", lines, theme, expanded ? 60 : 12);
	if (expanded) {
		pushSection(
			sections,
			"Request paths",
			[...new Set(outcomes.map(outcome => xcshDisplayPath(outcome.path)))],
			theme,
			60,
		);
		// The existing successful batch format is a semantic inventory and relationship summary.
		// Failed batches have a JSON envelope with raw API bodies and are represented above by status.
		if (value === undefined && raw)
			pushSection(
				sections,
				"Inventory evidence",
				raw.split("\n").map(line => displayApiText(line)),
				theme,
				MAX_RESPONSE_LINES,
			);
	}
	return sections;
}

export const xcshApiToolRenderer = {
	renderCall(args: XcshApiRenderArgs, _options: RenderResultOptions, theme: Theme): Component {
		const batch = args.paths?.filter(Boolean).length;
		const path = batch ? `batch (${batch} paths)` : xcshDisplayPath(args.path ?? "…");
		const description = `${methodLabel(args.method ?? "???", theme)} ${theme.fg("muted", path)}`;
		return new Text(renderStatusLine({ icon: "pending", title: TOOL_TITLE, description }, theme), 0, 0);
	},

	renderResult(result: ApiResult, options: RenderResultOptions, theme: Theme, args?: XcshApiRenderArgs): Component {
		const details = result.details;
		const method = details?.method ?? args?.method ?? "???";
		const status = details?.status ?? 0;
		const skipped = details?.writeAttempted === false;
		const isError = result.isError === true || (!skipped && status >= 400);
		const text = result.content.find(entry => entry.type === "text")?.text ?? "";
		const expanded = options.expanded;
		if (isError && !details)
			return new Text(formatErrorMessage(displayApiText(text.split("\n\n")[0] ?? "", 600), theme), 0, 0);

		let resolvedPath = details?.resolvedPath;
		if (!resolvedPath && details?.url) {
			try {
				const url = new URL(details.url);
				resolvedPath = url.pathname === "/" ? undefined : url.pathname;
			} catch {
				// Saved cards might only have the input path.
			}
		}
		const path = xcshPathname(resolvedPath ?? args?.path ?? "…");
		const query = xcshQueryKind(method, path);
		const namespace = xcshPathNamespace(path);
		let scope = details?.scope;
		if (!details?.batchSize && (query || !scope)) {
			if (namespace) scope = { ...scope, namespaces: [namespace], tenantWide: false };
			else if (xcshPathIsTenantWide(path)) scope = { ...scope, namespaces: [], tenantWide: true };
		}
		const contextLabel =
			details?.contextScope ?? (isContextId(details?.contextName) ? undefined : details?.contextName);
		const requestNamespace = scope?.namespaces[0];
		const requestSelector =
			scope?.tenant && scope.tenantWide === false && scope.namespaces.length === 1 && requestNamespace
				? [scope.tenant, requestNamespace].map(part => encodeURIComponent(part.toWellFormed())).join(":")
				: undefined;
		const context =
			contextLabel && contextLabel !== requestSelector ? `Context ${displayApiText(contextLabel)}` : undefined;
		const scopeLines = [scope ? formatXcshRequestScope(scope) : undefined, context]
			.filter((line): line is string => line !== undefined)
			.map(line => displayApiText(line, 400));

		if (details?.traffic) {
			const { traffic } = details;
			const limit = expanded ? 100 : 12;
			const coverage = traffic.sources.every(source => source.coverage === "complete") ? "success" : "warning";
			const sections: Section[] = [
				{ lines: [...scopeLines, `HTTP load balancer ${displayApiText(traffic.loadBalancer)}`] },
			];
			for (const source of traffic.sources) {
				const lines = [
					`${source.window.start} to ${source.window.end}`,
					`Coverage: ${source.coverage} · Matching: ${source.matching ?? "unavailable"}`,
					...source.buckets.slice(0, limit).map(row => `${displayApiText(row.key)}: ${row.count}`),
				];
				if (source.buckets.length > limit) lines.push(`… ${source.buckets.length - limit} more buckets`);
				if (source.coverage === "complete" && !source.buckets.length) lines.push("No buckets returned.");
				if (source.coverage === "unavailable")
					lines.push(source.status ? `HTTP ${source.status}` : "No HTTP response");
				if (expanded) {
					lines.push(`POST ${source.path}`, traffic.filter);
					if (source.requestId) lines.push(`Request ID: ${source.requestId}`);
				}
				sections.push({ label: source.label, lines });
			}
			const header = renderStatusLine(
				{ title: TOOL_TITLE, titleColor: "contentAccent", description: "LB traffic" },
				theme,
			);
			return resultComponent(header, sections, coverage, theme);
		}

		if (details?.trace) {
			const { trace } = details;
			const sections: Section[] = [
				{
					lines: [...scopeLines, `Request ${trace.requestId}`, `${trace.startTime} to ${trace.endTime}`],
				},
			];
			for (const source of trace.sources) {
				const lines = [`Coverage: ${source.coverage} · Exact records: ${source.records.length}`];
				for (const record of source.records) {
					lines.push(
						[
							record.time,
							record.httpStatus ? `HTTP ${record.httpStatus}` : undefined,
							record.action ? `Action: ${record.action}` : undefined,
							record.eventType,
						]
							.filter(Boolean)
							.join(" · ") || "Disposition unavailable",
					);
				}
				if (!source.records.length && source.coverage === "complete") lines.push("No exact match.");
				if (source.coverage === "unavailable")
					lines.push(source.httpStatus ? `HTTP ${source.httpStatus}` : "No HTTP response");
				if (expanded) {
					lines.push(`POST ${source.path}`);
					if (source.readId) lines.push(`Read ID: ${source.readId}`);
				}
				sections.push({ label: source.label, lines });
			}
			if (trace.configuration.length || trace.configurationNote) {
				const lines = trace.configuration.flatMap(ref => [
					`${ref.kind} ${ref.namespace}/${ref.name} · ${ref.verified ? "verified" : "unavailable"}`,
					`Retrieved ${ref.retrievedAt}`,
					...(expanded && ref.readId ? [`GET ${ref.path}`, `Read ID: ${ref.readId}`] : []),
				]);
				if (trace.configurationNote) lines.push(trace.configurationNote);
				sections.push({ label: "Current configuration", lines });
			}
			const header = renderStatusLine(
				{ title: TOOL_TITLE, titleColor: "contentAccent", description: "Request trace" },
				theme,
			);
			const incomplete =
				trace.sources.some(source => source.coverage !== "complete") ||
				trace.configuration.some(ref => !ref.verified) ||
				!!trace.configurationNote;
			return resultComponent(header, sections, incomplete ? "warning" : "success", theme);
		}

		if (details?.audit) {
			const { audit } = details;
			const lines = [
				...scopeLines,
				`${audit.kind} ${audit.name}`,
				`${audit.startTime} to ${audit.endTime}`,
				`Scan: ${audit.scanned}/${audit.matching ?? "unknown"} namespace records · ${audit.coverage}`,
				`Returned object changes: ${audit.changes.length}`,
			];
			if (audit.problems?.length) {
				lines.push(
					`Coverage gaps: ${audit.problems.join(", ")}`,
					`Page matching totals: ${audit.pages.map(page => page.matching ?? "unavailable").join(" / ")}`,
				);
			}
			const limit = expanded ? 25 : 6;
			const sections: Section[] = [{ lines }];
			for (const change of audit.changes.slice(0, limit)) {
				sections.push({
					label: [change.time ?? "Time unavailable", change.operation, change.actor ?? "Actor unavailable"].join(
						" · ",
					),
					lines: [
						...(change.status ? [`Recorded status: ${change.status}`] : []),
						`Field diff: ${change.diff}`,
						...change.fields.map(
							field =>
								`${field.field}: ${field.before ?? "Before unavailable"} → ${field.after ?? "After unavailable"}`,
						),
					],
				});
			}
			if (audit.changes.length > limit) sections.push({ lines: [`… ${audit.changes.length - limit} more changes`] });
			if (expanded) {
				sections.push({
					label: "Audit reads",
					lines: audit.pages.map(
						page =>
							`POST ${page.path} · ${page.status || "No HTTP response"}${page.requestId ? ` · ${page.requestId}` : ""}`,
					),
				});
			}
			const header = renderStatusLine(
				{ title: TOOL_TITLE, titleColor: "contentAccent", description: "Configuration changes" },
				theme,
			);
			return resultComponent(header, sections, audit.coverage === "complete" ? "success" : "warning", theme);
		}

		if (details?.batchSize) {
			const succeeded = details.batchSuccessCount ?? 0;
			const state = options.isPartial
				? "pending"
				: isError
					? "error"
					: succeeded < details.batchSize
						? "warning"
						: "success";
			const count = theme.fg(state === "pending" ? "dim" : state, `[${succeeded}/${details.batchSize} ok]`);
			const legacy = !details.scope ? [details.batchTenant, details.batchNamespace].filter(Boolean).join(" / ") : "";
			const header = renderStatusLine(
				{
					title: TOOL_TITLE,
					titleColor: "contentAccent",
					description: `GET ${status || "failed"} ${count}`,
					meta: details.cacheHit ? ["Cache hit"] : undefined,
				},
				theme,
			);
			if (legacy) scopeLines.push(displayApiText(legacy));
			return resultComponent(header, batchSections(details, text, expanded, theme, scopeLines), state, theme);
		}

		const statusText = [status || (isError ? "failed" : "pending"), details?.errorCodeLabel]
			.filter(Boolean)
			.join(" ");
		const statusColor = isError
			? "error"
			: skipped
				? "success"
				: status >= 300
					? "warning"
					: status
						? "success"
						: "dim";
		const shortPath = namespace
			? path.slice(path.indexOf(`/namespaces/${namespace}`) + `/namespaces/${namespace}/`.length) || path
			: path;
		const header = renderStatusLine(
			{
				title: TOOL_TITLE,
				titleColor: "contentAccent",
				description: `${methodLabel(method, theme)} ${theme.fg(statusColor, `[${statusText}]`)} ${theme.fg("muted", shortPath)}`,
				meta: details?.retried ? [theme.fg("warning", "retried")] : undefined,
			},
			theme,
		);
		const sections: Section[] = scopeLines.length ? [{ lines: scopeLines }] : [];
		const addSection = (label: string, lines: string[], maxLines?: number) => {
			if (lines.length) pushSection(sections, label, lines, theme, maxLines);
		};
		const { value, raw, guidance } = resultContent(text);
		const payload = details?.resolvedPayload ? parseApiJson(details.resolvedPayload) : args?.payload;
		const request = expanded || query ? apiRequestEvidence(details?.url ?? args?.path, payload) : [];
		if (query && !expanded) {
			const filter = request.find(line => line.startsWith("filter: "));
			if (filter) addSection("Filter", [filter.slice("filter: ".length)]);
		}
		const fields = apiFields(value);
		const kind = path.split("/").at(-2) ?? "";
		const name = path.split("/").at(-1) ?? "";
		const metadata = apiFields(fields?.metadata);
		const spec = apiFields(fields?.spec);
		let collection: { headers: string[]; rows: string[][]; label: string } | undefined;
		const statusLine = (label: string, icon: "status.success" | "status.error" = "status.success") =>
			`${theme.styledSymbol(icon, icon === "status.success" ? "chromeAccent" : "error")} ${label}`;

		const preflight = details?.mutationPreflight;
		if (expanded && preflight) {
			addSection("Before write", [
				`${preflight.status === undefined ? "No HTTP response" : `HTTP ${preflight.status}`} · ${preflight.outcome}`,
				...(preflight.reason ? [displayApiText(preflight.reason, 420)] : []),
			]);
		}
		const readback = details?.mutationReadback;
		if (skipped && !isError) {
			addSection("Result", [statusLine("Already absent · no delete sent")]);
		} else if (readback) {
			const verified = readback.outcome === "verified";
			const outcome = verified
				? `${details.mutationVerb} · ${method === "DELETE" ? "absence" : "configuration"} verified`
				: `Write accepted · ${readback.outcome === "mismatch" ? "readback mismatch" : "verification unavailable"}`;
			addSection("Result", [
				statusLine(outcome, verified ? "status.success" : "status.error"),
				...(details.resourceLabel ? [displayApiText(details.resourceLabel)] : []),
			]);
			if (expanded) {
				addSection("Readback", [
					`${readback.status === undefined ? "No HTTP response" : `HTTP ${readback.status}`} · ${readback.attempts} ${readback.attempts === 1 ? "attempt" : "attempts"}`,
					...(readback.reason ? [displayApiText(readback.reason, 420)] : []),
				]);
				if (value !== undefined) addSection("Write response", apiEvidence(value, MAX_RESPONSE_LINES));
			}
		} else if (isError) {
			const apiMessage = fields?.message ?? apiFields(fields?.error)?.message ?? fields?.error;
			const plainCause = value === undefined && !raw.startsWith("<") ? raw : undefined;
			const cause =
				typeof apiMessage === "string" ? apiMessage.replace(/^ves\.io\.schema\.\S+:\s*/i, "") : plainCause;
			const lines = [
				statusLine(
					displayApiText(cause || (status ? `Request failed (${status})` : "Request failed"), 600),
					"status.error",
				),
			];
			if (details?.replacementId)
				lines.push(
					displayApiText(
						`Replacement ${details.replacementId}: ${details.replacementStage ?? "pending"}. Resume this ID; do not DELETE again.`,
					),
				);
			const action = guidance?.replace(/^\[[A-Z_]+\]\s*/, "");
			if (action && action !== cause) lines.push(`Try: ${displayApiText(action, 420)}`);
			addSection("Result", lines);
		} else if (query) {
			if (details?.auditContinuation)
				addSection(
					"Audit continuation",
					auditContinuationLines(details.auditContinuation).map(line => displayApiText(line, 400)),
				);
			const querySections = details?.queryCoverage
				? [{ label: "Coverage", lines: details.queryCoverage }]
				: summarizeXcshQuery(query, fields ?? {}, expanded);
			for (const section of querySections) {
				addSection(section.label, section.lines, MAX_RESPONSE_LINES);
			}
			if (status >= 200 && status < 300) addSection("Result", [statusLine("Query completed")]);
		} else if (details?.replacementStage === "complete" && fields) {
			addSection("Result", [
				statusLine(`Recreated ${displayApiText(details.resourceLabel ?? name)}`),
				displayApiText(`Verified type ${String(fields.targetSelections)} and new UID ${String(fields.newUid)}`),
				theme.fg("warning", "Cutover caused downtime; the VIP may have changed."),
			]);
		} else if (path === "/api/web/namespaces/system/tenant/settings" && fields) {
			const keys = ["sso_enabled", "scim_enabled", "otp_enabled", "otp_status", "max_credentials_expiry"];
			addSection("Tenant settings", settingFields(fields, keys));
			if (expanded)
				addSection(
					"Other returned fields",
					apiEvidence(
						Object.fromEntries(Object.entries(fields).filter(([key]) => !keys.includes(key))),
						MAX_RESPONSE_LINES,
					),
				);
		} else if (Array.isArray(fields?.items)) {
			const items = fields.items;
			const limit = expanded ? 60 : 10;
			const inventory = path === "/api/web/namespaces";
			const morePages = Boolean(fields.next_page || fields.next_page_token || fields.continue || fields.has_more);
			addSection("Result", [
				statusLine(items.length === 0 ? "No items returned." : `Returned: ${items.length}`),
				...(morePages ? ["More pages available. Counts cover the returned page."] : []),
			]);
			if (Array.isArray(fields.errors) && fields.errors.length)
				addSection("Inventory", [`Incomplete · ${fields.errors.length} reported errors.`]);
			const rows = items.slice(0, limit).map(item => {
				const entry = apiFields(item);
				const meta = apiFields(entry?.metadata);
				const fullName = displayApiText(String(entry?.name ?? meta?.name ?? "Unavailable"));
				const name = expanded ? fullName : truncateToWidth(fullName, 32);
				const state = entry?.state ?? entry?.status;
				const disabled = entry?.disabled ?? meta?.disable;
				return [
					name,
					inventory
						? fullName === scope?.activeNamespace
							? "Active"
							: ""
						: typeof state === "string"
							? displayApiText(state)
							: disabled === true
								? "Disabled"
								: disabled === false
									? "Enabled"
									: "Unavailable",
				];
			});
			if (rows.length) {
				if (items.length > limit) rows.push([`… ${items.length - limit} more rows`, ""]);
				collection = {
					headers: inventory ? ["Namespace", "Selection"] : ["Name", "State"],
					rows,
					label: inventory ? "Visible namespaces" : "Objects",
				};
			}
		} else {
			if (typeof metadata?.name === "string") {
				const system = apiFields(fields?.system_metadata);
				const identity = [`Name: ${displayApiText(metadata.name)}`];
				if (typeof metadata.namespace === "string")
					identity.push(`Namespace: ${displayApiText(metadata.namespace)}`);
				if (typeof metadata.disable === "boolean")
					identity.push(`Configured state: ${metadata.disable ? "Disabled" : "Enabled"}`);
				if (expanded && typeof system?.uid === "string") identity.push(`UID: ${displayApiText(system.uid)}`);
				if (expanded && typeof system?.creation_timestamp === "string")
					identity.push(`Created: ${displayApiText(formatTimestamp(system.creation_timestamp))}`);
				addSection("Summary", identity);
			}
			if (method === "GET" && spec) {
				const preview = configPreview(kind, spec);
				for (const section of preview) addSection(section.label, section.lines);
				if (kind === "tenant_configurations") {
					const keys = Object.keys(spec).filter(key => /session|expir/i.test(key));
					addSection("Session and credential settings", settingFields(spec, keys));
				}
				if (expanded) addSection("Configuration evidence", apiEvidence(spec, MAX_RESPONSE_LINES));
				if (expanded && fields?.status !== undefined) addSection("Observed status", apiEvidence(fields.status, 12));
			} else if (value !== undefined && (!details?.mutationVerb || expanded)) {
				addSection("Response fields", apiEvidence(value, expanded ? MAX_RESPONSE_LINES : 12));
			} else if (raw && !details?.mutationVerb) {
				addSection("Response", ["Response fields unavailable."]);
			}
			if (details?.mutationVerb && details.resourceLabel) {
				addSection("Result", [statusLine(`${details.mutationVerb} ${displayApiText(details.resourceLabel)}`)]);
			} else if (method === "GET" && fields) {
				const label =
					typeof metadata?.name === "string" ? `${humanizeResourceType(kind)} '${metadata.name}'` : path;
				addSection("Result", [statusLine(`Loaded ${displayApiText(label)}`)]);
			} else if (status >= 200 && status < 300) {
				addSection("Result", [statusLine("OK")]);
			}
		}

		if (expanded)
			addSection(skipped ? "Requested operation" : "Effective request", [`${method} ${path}`, ...request]);
		const state = options.isPartial
			? "pending"
			: isError
				? "error"
				: status >= 300 || details?.auditContinuation?.note
					? "warning"
					: "success";
		return resultComponent(header, sections, state, theme, collection);
	},
	mergeCallAndResult: true,
	inline: true,
};
